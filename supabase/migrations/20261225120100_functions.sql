-- QueueHold transactional state machine.
--
-- Every state transition lives in exactly one function here. Each one:
--   * takes row locks in a fixed order (product -> inventory_unit -> reservation -> waitlist)
--     so concurrent callers serialize instead of deadlocking,
--   * decides using now() -- the database's own transaction timestamp -- and never a value
--     supplied by a caller,
--   * commits before any Stripe HTTP call happens, and
--   * is idempotent: calling it twice with the same arguments is safe.
--
-- All functions are SECURITY DEFINER with search_path = '' and fully schema-qualified names.
-- Execution grants are assigned in the RLS migration; default PUBLIC execute is revoked there.

-- ---------------------------------------------------------------------------
-- helpers
-- ---------------------------------------------------------------------------

create function public.is_admin() returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.admin_users a where a.user_id = (select auth.uid())
  );
$$;

comment on function public.is_admin() is
  'True when the current JWT belongs to a registered administrator. Used by RLS policies.';

-- Fixed-window counter. Returns true when the call is within budget.
create function public.consume_rate_limit(
  p_bucket text,
  p_limit integer,
  p_window_seconds integer
) returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  v_count integer;
  v_cutoff timestamptz := now() - pg_catalog.make_interval(secs => p_window_seconds);
begin
  insert into public.rate_limits as rl (bucket, window_start, count)
  values (p_bucket, now(), 1)
  on conflict (bucket) do update
    set window_start = case when rl.window_start < v_cutoff then now() else rl.window_start end,
        count        = case when rl.window_start < v_cutoff then 1 else rl.count + 1 end
  returning rl.count into v_count;

  return v_count <= p_limit;
end;
$$;

-- ---------------------------------------------------------------------------
-- allocation
-- ---------------------------------------------------------------------------

-- Assigns every AVAILABLE unit of a product to the longest-waiting eligible customers,
-- FIFO by waitlist_entries.position. Creates reservations in CREATING, records the
-- pending create_payment_intent operation, and writes the durable notification that will
-- carry the private link. The caller (an Edge Function) then creates the PaymentIntents
-- and calls activate_reservation for each.
--
-- Concurrency: the product row is locked FOR UPDATE for the whole call, so two allocators
-- cannot see the same AVAILABLE unit. The partial unique indexes on reservations are the
-- backstop if this lock is ever removed.
create function public.allocate_available_inventory(
  p_product_id uuid,
  p_limit integer default null,
  p_purchase_base_url text default 'http://localhost:5173',
  p_actor text default 'system:allocator'
) returns setof public.allocation_result
language plpgsql security definer set search_path = ''
as $$
declare
  v_product  public.products%rowtype;
  v_unit     public.inventory_units%rowtype;
  v_entry    public.waitlist_entries%rowtype;
  v_customer public.customers%rowtype;
  v_token    text;
  v_res_id   uuid;
  v_idem     text;
  v_url      text;
  v_made     integer := 0;
  v_row      public.allocation_result;
begin
  -- ponytail: a single product-level lock is ample for one SKU. Shard per inventory_unit
  -- only if one product ever needs genuinely parallel allocation throughput.
  select * into v_product from public.products where id = p_product_id for update;
  if not found then
    raise exception 'unknown product %', p_product_id using errcode = 'P0002';
  end if;

  loop
    exit when p_limit is not null and v_made >= p_limit;

    -- Oldest available jacket first; deterministic so tests are reproducible.
    select * into v_unit
      from public.inventory_units u
     where u.product_id = p_product_id
       and u.state = 'AVAILABLE'
     order by u.created_at, u.id
     limit 1
     for update;
    exit when not found;

    -- Longest-waiting customer who does not already hold or own this product.
    -- The NOT EXISTS is belt-and-braces: a customer with a live reservation is already
    -- OFFERED rather than WAITING. It stops a unique-index violation from aborting the
    -- whole allocation batch if that ever drifts.
    select * into v_entry
      from public.waitlist_entries w
     where w.product_id = p_product_id
       and w.state = 'WAITING'
       and not exists (
             select 1
               from public.reservations r
              where r.product_id = p_product_id
                and r.customer_id = w.customer_id
                and r.state <> 'EXPIRED'
           )
     order by w.position
     limit 1
     for update;
    exit when not found;

    select * into v_customer from public.customers c where c.id = v_entry.customer_id;

    -- 32 bytes of CSPRNG, hex encoded: URL safe, 64 chars, ~256 bits.
    v_token := pg_catalog.encode(extensions.gen_random_bytes(32), 'hex');
    v_url   := p_purchase_base_url || '/r/' || v_token;

    insert into public.reservations (
      product_id, inventory_unit_id, customer_id, waitlist_entry_id,
      token_hash, state, amount_minor, currency, ttl_seconds
    ) values (
      p_product_id, v_unit.id, v_entry.customer_id, v_entry.id,
      extensions.digest(v_token, 'sha256'), 'CREATING',
      v_product.price_minor, v_product.currency, v_product.reservation_ttl_seconds
    ) returning id into v_res_id;

    update public.inventory_units set state = 'HELD' where id = v_unit.id;
    update public.waitlist_entries set state = 'OFFERED' where id = v_entry.id;

    -- Durable record of the external call we are about to make, written BEFORE it happens.
    v_idem := 'pi_create:' || v_res_id::text;
    insert into public.payment_operations (reservation_id, kind, idempotency_key, next_attempt_at)
    values (v_res_id, 'create_payment_intent', v_idem, now() + pg_catalog.make_interval(secs => 60));

    -- The plaintext token lives here and nowhere else. Admin-only by RLS.
    insert into public.notifications (
      customer_id, reservation_id, kind, to_address, subject, body, purchase_url
    ) values (
      v_entry.customer_id, v_res_id, 'reservation_offer', v_customer.email,
      v_product.name || ' is reserved for you',
      'A ' || v_product.name || ' is held in your name for '
        || (v_product.reservation_ttl_seconds / 60)::text
        || ' minutes. Complete your purchase using your private link.',
      v_url
    );

    insert into public.audit_logs (actor, action, product_id, inventory_unit_id, reservation_id, customer_id, detail)
    values (p_actor, 'reservation.allocated', p_product_id, v_unit.id, v_res_id, v_entry.customer_id,
            pg_catalog.jsonb_build_object('waitlist_position', v_entry.position,
                                          'ttl_seconds', v_product.reservation_ttl_seconds));

    v_row := (v_res_id, v_token, v_entry.customer_id, v_customer.email, v_customer.full_name,
              v_unit.id, v_product.price_minor, v_product.currency, v_idem);
    return next v_row;

    v_made := v_made + 1;
  end loop;
end;
$$;

-- Admin action: add N physical jackets, then immediately offer them down the queue.
create function public.restock_inventory(
  p_product_id uuid,
  p_quantity integer,
  p_purchase_base_url text default 'http://localhost:5173',
  p_actor text default 'admin'
) returns setof public.allocation_result
language plpgsql security definer set search_path = ''
as $$
declare
  v_existing integer;
  i integer;
begin
  if p_quantity < 1 or p_quantity > 1000 then
    raise exception 'restock quantity % out of range', p_quantity using errcode = '22023';
  end if;

  perform 1 from public.products p where p.id = p_product_id for update;
  if not found then
    raise exception 'unknown product %', p_product_id using errcode = 'P0002';
  end if;

  select pg_catalog.count(*)::integer into v_existing
    from public.inventory_units u where u.product_id = p_product_id;

  for i in 1 .. p_quantity loop
    insert into public.inventory_units (product_id, serial)
    values (p_product_id, 'JKT-' || pg_catalog.lpad((v_existing + i)::text, 3, '0'));
  end loop;

  insert into public.audit_logs (actor, action, product_id, detail)
  values (p_actor, 'inventory.restocked', p_product_id,
          pg_catalog.jsonb_build_object('quantity', p_quantity));

  return query
    select * from public.allocate_available_inventory(p_product_id, null, p_purchase_base_url, p_actor);
end;
$$;

-- ---------------------------------------------------------------------------
-- activation: CREATING -> HELD. The 30 minute clock starts here, not at allocation,
-- because this is the first instant the private link can actually be paid.
-- ---------------------------------------------------------------------------

create function public.activate_reservation(
  p_reservation_id uuid,
  p_payment_intent_id text,
  p_client_secret text default null,
  p_status public.payment_status default 'requires_payment_method',
  p_livemode boolean default false
) returns setof public.activation_result
language plpgsql security definer set search_path = ''
as $$
declare
  v_res public.reservations%rowtype;
  v_pay public.payments%rowtype;
  v_out public.activation_result;
begin
  if p_livemode then
    raise exception 'live mode payments are refused by this application' using errcode = '42501';
  end if;

  select * into v_res from public.reservations r where r.id = p_reservation_id for update;
  if not found then
    return next ('not_found', p_reservation_id, null, now())::public.activation_result;
  return;
  end if;

  select * into v_pay from public.payments p where p.reservation_id = p_reservation_id;

  if v_res.state <> 'CREATING' then
    -- Already activated. Idempotent, but only if it is the SAME PaymentIntent: a different
    -- id here means a duplicate intent was created and must never be silently adopted.
    if found and v_pay.stripe_payment_intent_id is distinct from p_payment_intent_id then
      return next ('payment_intent_mismatch', p_reservation_id, v_res.expires_at, now())::public.activation_result;
  return;
    end if;
    v_out := (case when v_res.state = 'HELD' then 'already_active' else 'not_activatable' end,
              p_reservation_id, v_res.expires_at, now());
    return next v_out;
    return;
  end if;

  if found and v_pay.stripe_payment_intent_id is distinct from p_payment_intent_id then
    return next ('payment_intent_mismatch', p_reservation_id, null, now())::public.activation_result;
  return;
  end if;

  insert into public.payments (
    reservation_id, stripe_payment_intent_id, client_secret, status,
    amount_minor, currency, livemode
  ) values (
    p_reservation_id, p_payment_intent_id, p_client_secret, p_status,
    v_res.amount_minor, v_res.currency, false
  )
  on conflict (reservation_id) do update
    set client_secret = excluded.client_secret,
        status        = excluded.status;

  update public.reservations
     set state        = 'HELD',
         activated_at = now(),
         expires_at   = now() + pg_catalog.make_interval(secs => v_res.ttl_seconds)
   where id = p_reservation_id
   returning * into v_res;

  update public.payment_operations
     set status = 'succeeded', completed_at = now()
   where reservation_id = p_reservation_id and kind = 'create_payment_intent';

  insert into public.audit_logs (actor, action, product_id, inventory_unit_id, reservation_id, customer_id, detail)
  values ('system:allocator', 'reservation.activated', v_res.product_id, v_res.inventory_unit_id,
          p_reservation_id, v_res.customer_id,
          pg_catalog.jsonb_build_object('payment_intent_id', p_payment_intent_id,
                                        'expires_at', v_res.expires_at));

  return next ('activated', p_reservation_id, v_res.expires_at, now())::public.activation_result;
  return;
end;
$$;

-- ---------------------------------------------------------------------------
-- the deadline race
-- ---------------------------------------------------------------------------

-- THE capture gate. Succeeds only while now() < expires_at, strictly.
-- At or after expires_at this returns 'expired' and expiration owns the jacket.
create function public.claim_payment_capture(p_reservation_id uuid)
returns setof public.capture_claim
language plpgsql security definer set search_path = ''
as $$
declare
  v_res  public.reservations%rowtype;
  v_pay  public.payments%rowtype;
  v_now  timestamptz := now();
  v_idem text;
begin
  -- Both this and claim_reservation_expiry contend for the same row lock. Whichever
  -- transaction wins the lock leaves the reservation out of HELD, so the loser's
  -- predicate can no longer be true. There is no window between the two.
  select * into v_res from public.reservations r where r.id = p_reservation_id for update;
  if not found then
    return next ('not_found', p_reservation_id, null, null, null, null, null, v_now)::public.capture_claim;
  return;
  end if;

  if v_res.state = 'SOLD' then
    select * into v_pay from public.payments p where p.reservation_id = p_reservation_id;
    return next ('already_sold', p_reservation_id, v_pay.stripe_payment_intent_id,
            v_res.amount_minor, v_res.currency, null, v_res.expires_at, v_now)::public.capture_claim;
  return;
  end if;

  if v_res.state = 'CAPTURING' then
    select * into v_pay from public.payments p where p.reservation_id = p_reservation_id;
    return next ('already_claimed', p_reservation_id, v_pay.stripe_payment_intent_id,
            v_res.amount_minor, v_res.currency, 'capture:' || p_reservation_id::text,
            v_res.expires_at, v_now)::public.capture_claim;
  return;
  end if;

  if v_res.state in ('CLOSING', 'EXPIRED') then
    return next ('expired', p_reservation_id, null, v_res.amount_minor, v_res.currency,
            null, v_res.expires_at, v_now)::public.capture_claim;
  return;
  end if;

  if v_res.state = 'QUARANTINED' then
    return next ('quarantined', p_reservation_id, null, v_res.amount_minor, v_res.currency,
            null, v_res.expires_at, v_now)::public.capture_claim;
  return;
  end if;

  if v_res.state = 'CREATING' then
    return next ('not_ready', p_reservation_id, null, v_res.amount_minor, v_res.currency,
            null, null, v_now)::public.capture_claim;
  return;
  end if;

  -- state = 'HELD'
  -- Strict less-than. Exactly at expires_at, expiration wins. This is the tie-break.
  if v_now >= v_res.expires_at then
    return next ('expired', p_reservation_id, null, v_res.amount_minor, v_res.currency,
            null, v_res.expires_at, v_now)::public.capture_claim;
  return;
  end if;

  select * into v_pay from public.payments p where p.reservation_id = p_reservation_id;
  if not found then
    return next ('no_payment_intent', p_reservation_id, null, v_res.amount_minor, v_res.currency,
            null, v_res.expires_at, v_now)::public.capture_claim;
  return;
  end if;

  update public.reservations set state = 'CAPTURING' where id = p_reservation_id;

  v_idem := 'capture:' || p_reservation_id::text;
  insert into public.payment_operations as po (reservation_id, kind, idempotency_key, next_attempt_at)
  values (p_reservation_id, 'capture', v_idem, now() + pg_catalog.make_interval(secs => 60))
  on conflict (reservation_id, kind) do update
    set status = 'pending',
        next_attempt_at = now() + pg_catalog.make_interval(secs => 60),
        attempts = po.attempts + 1;

  insert into public.audit_logs (actor, action, product_id, inventory_unit_id, reservation_id, customer_id, detail)
  values ('system:payments', 'capture.claimed', v_res.product_id, v_res.inventory_unit_id,
          p_reservation_id, v_res.customer_id,
          pg_catalog.jsonb_build_object('claimed_at', v_now, 'expires_at', v_res.expires_at,
                                        'margin_ms', extract(epoch from (v_res.expires_at - v_now)) * 1000));

  return next ('claimed', p_reservation_id, v_pay.stripe_payment_intent_id, v_res.amount_minor,
          v_res.currency, v_idem, v_res.expires_at, v_now)::public.capture_claim;
  return;
end;
$$;

-- Capture call came back as a definite failure (card declined at capture, intent no longer
-- capturable). Hand the reservation back so the customer can retry if time remains.
create function public.release_capture_claim(p_reservation_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_res public.reservations%rowtype;
begin
  select * into v_res from public.reservations r where r.id = p_reservation_id for update;
  if not found then return 'not_found'; end if;
  if v_res.state <> 'CAPTURING' then return 'not_capturing'; end if;

  update public.payment_operations
     set status = 'failed', last_error = p_reason, completed_at = now()
   where reservation_id = p_reservation_id and kind = 'capture';

  update public.payments set status = 'requires_payment_method', last_error = p_reason
   where reservation_id = p_reservation_id;

  if now() < v_res.expires_at then
    update public.reservations set state = 'HELD', failure_code = p_reason where id = p_reservation_id;
    insert into public.audit_logs (actor, action, reservation_id, customer_id, detail)
    values ('system:payments', 'capture.released_to_held', p_reservation_id, v_res.customer_id,
            pg_catalog.jsonb_build_object('reason', p_reason));
    return 'released_to_held';
  end if;

  -- Out of time while we were capturing. The PaymentIntent still needs cancelling.
  update public.reservations set state = 'CLOSING', failure_code = p_reason where id = p_reservation_id;
  insert into public.payment_operations as po (reservation_id, kind, idempotency_key, next_attempt_at)
  values (p_reservation_id, 'cancel', 'cancel:' || p_reservation_id::text,
          now() + pg_catalog.make_interval(secs => 60))
  on conflict (reservation_id, kind) do update
    set status = 'pending',
        next_attempt_at = now() + pg_catalog.make_interval(secs => 60),
        attempts = po.attempts + 1;
  insert into public.audit_logs (actor, action, reservation_id, customer_id, detail)
  values ('system:payments', 'capture.released_to_closing', p_reservation_id, v_res.customer_id,
          pg_catalog.jsonb_build_object('reason', p_reason));
  return 'released_to_closing';
end;
$$;

-- THE expiry gate. Succeeds only at or after expires_at.
create function public.claim_reservation_expiry(p_reservation_id uuid)
returns setof public.expiry_claim
language plpgsql security definer set search_path = ''
as $$
declare
  v_res  public.reservations%rowtype;
  v_pay  public.payments%rowtype;
  v_idem text := 'cancel:' || p_reservation_id::text;
begin
  select * into v_res from public.reservations r where r.id = p_reservation_id for update;
  if not found then
    return next ('not_found', p_reservation_id, null, null)::public.expiry_claim;
  return;
  end if;

  if v_res.state = 'CLOSING' then
    select * into v_pay from public.payments p where p.reservation_id = p_reservation_id;
    return next ('already_claimed', p_reservation_id, v_pay.stripe_payment_intent_id, v_idem)::public.expiry_claim;
  return;
  end if;

  if v_res.state = 'EXPIRED' then
    return next ('already_expired', p_reservation_id, null, null)::public.expiry_claim;
  return;
  end if;

  -- CAPTURING wins outright: once capture is claimed, expiry may not touch this jacket
  -- until the payment outcome is resolved.
  if v_res.state in ('CAPTURING', 'SOLD', 'QUARANTINED') then
    return next ('not_expirable', p_reservation_id, null, null)::public.expiry_claim;
  return;
  end if;

  if v_res.state = 'CREATING' then
    return next ('not_expirable', p_reservation_id, null, null)::public.expiry_claim;
  return;
  end if;

  -- state = 'HELD'. Mirror image of the capture predicate: >= here, < there.
  if now() < v_res.expires_at then
    return next ('not_due', p_reservation_id, null, null)::public.expiry_claim;
  return;
  end if;

  update public.reservations set state = 'CLOSING' where id = p_reservation_id;

  insert into public.payment_operations as po (reservation_id, kind, idempotency_key, next_attempt_at)
  values (p_reservation_id, 'cancel', v_idem, now() + pg_catalog.make_interval(secs => 60))
  on conflict (reservation_id, kind) do update
    set status = 'pending',
        next_attempt_at = now() + pg_catalog.make_interval(secs => 60),
        attempts = po.attempts + 1;

  select * into v_pay from public.payments p where p.reservation_id = p_reservation_id;

  insert into public.audit_logs (actor, action, product_id, inventory_unit_id, reservation_id, customer_id, detail)
  values ('system:expiry', 'expiry.claimed', v_res.product_id, v_res.inventory_unit_id,
          p_reservation_id, v_res.customer_id,
          pg_catalog.jsonb_build_object('expires_at', v_res.expires_at, 'claimed_at', now()));

  return next ('claimed', p_reservation_id, v_pay.stripe_payment_intent_id, v_idem)::public.expiry_claim;
  return;
end;
$$;

-- Batch sweep for the scheduled worker. SKIP LOCKED makes concurrent workers safe:
-- a row already locked by another worker is simply not seen by this one.
create function public.claim_due_expirations(p_limit integer default 50)
returns setof public.expiry_claim
language plpgsql security definer set search_path = ''
as $$
declare
  v_id uuid;
begin
  for v_id in
    select r.id from public.reservations r
     where r.state = 'HELD' and r.expires_at <= now()
     order by r.expires_at
     limit p_limit
     for update skip locked
  loop
    return query select * from public.claim_reservation_expiry(v_id);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- finalisation
-- ---------------------------------------------------------------------------

create function public.quarantine_reservation(p_reservation_id uuid, p_reason text)
returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_res public.reservations%rowtype;
begin
  select * into v_res from public.reservations r where r.id = p_reservation_id for update;
  if not found then return 'not_found'; end if;
  if v_res.state in ('SOLD', 'EXPIRED') then return 'terminal'; end if;
  if v_res.state = 'QUARANTINED' then return 'already_quarantined'; end if;

  update public.reservations
     set state = 'QUARANTINED', quarantine_reason = p_reason
   where id = p_reservation_id;

  -- The jacket is deliberately NOT returned to the pool.
  update public.inventory_units
     set state = 'QUARANTINED', quarantine_reason = p_reason
   where id = v_res.inventory_unit_id;

  update public.payment_operations
     set status = 'quarantined', last_error = p_reason
   where reservation_id = p_reservation_id and status = 'pending';

  insert into public.audit_logs (actor, action, product_id, inventory_unit_id, reservation_id, customer_id, detail)
  values ('system:reconciler', 'ALERT.quarantined', v_res.product_id, v_res.inventory_unit_id,
          p_reservation_id, v_res.customer_id,
          pg_catalog.jsonb_build_object('reason', p_reason, 'prior_state', v_res.state));

  return 'quarantined';
end;
$$;

-- Stripe confirmed the money is captured. Record the sale atomically.
-- Verifies the PaymentIntent, amount and currency against OUR records first: a Stripe
-- event is evidence, never authority.
create function public.finalize_sale(
  p_reservation_id uuid,
  p_payment_intent_id text,
  p_amount_captured_minor integer,
  p_currency text,
  p_event_id text default null
) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_res public.reservations%rowtype;
  v_pay public.payments%rowtype;
  v_unexpected boolean := false;
begin
  select * into v_res from public.reservations r where r.id = p_reservation_id for update;
  if not found then return 'not_found'; end if;

  select * into v_pay from public.payments p where p.reservation_id = p_reservation_id;
  if not found or v_pay.stripe_payment_intent_id is distinct from p_payment_intent_id then
    return 'payment_intent_mismatch';
  end if;

  if v_res.state = 'SOLD' then
    return 'already_sold';   -- idempotent: duplicate webhook, duplicate confirm, retry
  end if;

  if p_amount_captured_minor is distinct from v_res.amount_minor then
    perform public.quarantine_reservation(p_reservation_id, 'amount_mismatch');
    return 'amount_mismatch';
  end if;

  if pg_catalog.lower(p_currency) is distinct from v_res.currency then
    perform public.quarantine_reservation(p_reservation_id, 'currency_mismatch');
    return 'currency_mismatch';
  end if;

  if v_res.state = 'CLOSING' then
    -- Expiry won the race but the capture succeeded anyway (cancel lost, or a late
    -- webhook). The jacket has NOT been released yet -- inventory is only freed in
    -- finalize_cancellation -- so honouring the sale is both safe and correct.
    -- Raise an operational alert rather than refund.
    v_unexpected := true;
  elsif v_res.state <> 'CAPTURING' then
    -- EXPIRED / QUARANTINED / HELD / CREATING: the jacket may already belong to someone
    -- else. Never sell it twice; quarantine for human reconciliation.
    perform public.quarantine_reservation(p_reservation_id, 'unexpected_success_in_state_' || v_res.state::text);
    insert into public.audit_logs (actor, action, reservation_id, detail)
    values ('system:reconciler', 'ALERT.unexpected_capture', p_reservation_id,
            pg_catalog.jsonb_build_object('state', v_res.state, 'payment_intent_id', p_payment_intent_id,
                                          'event_id', p_event_id));
    return 'unexpected_success';
  end if;

  update public.payments
     set status = 'succeeded',
         amount_captured_minor = p_amount_captured_minor,
         last_event_id = coalesce(p_event_id, last_event_id),
         last_error = null
   where reservation_id = p_reservation_id;

  update public.reservations
     set state = 'SOLD', finalized_at = now()
   where id = p_reservation_id;

  update public.inventory_units set state = 'SOLD' where id = v_res.inventory_unit_id;
  update public.waitlist_entries set state = 'PURCHASED' where id = v_res.waitlist_entry_id;

  update public.payment_operations
     set status = 'succeeded', completed_at = now()
   where reservation_id = p_reservation_id and kind = 'capture';
  update public.payment_operations
     set status = 'failed', last_error = 'superseded by successful capture', completed_at = now()
   where reservation_id = p_reservation_id and kind = 'cancel' and status = 'pending';

  insert into public.notifications (customer_id, reservation_id, kind, to_address, subject, body)
  select v_res.customer_id, p_reservation_id, 'purchase_confirmed', c.email,
         'Your purchase is confirmed',
         'Payment received. Your jacket is reserved for dispatch.'
    from public.customers c where c.id = v_res.customer_id
  on conflict do nothing;

  insert into public.audit_logs (actor, action, product_id, inventory_unit_id, reservation_id, customer_id, detail)
  values ('system:payments', case when v_unexpected then 'ALERT.sale_after_expiry_claim' else 'sale.finalized' end,
          v_res.product_id, v_res.inventory_unit_id, p_reservation_id, v_res.customer_id,
          pg_catalog.jsonb_build_object('payment_intent_id', p_payment_intent_id,
                                        'amount_minor', p_amount_captured_minor,
                                        'event_id', p_event_id,
                                        'prior_state', v_res.state));

  return case when v_unexpected then 'sold_after_expiry_claim' else 'sold' end;
end;
$$;

-- The PaymentIntent is confirmed dead. Only now may the jacket go back in the pool.
-- p_result: 'canceled' (Stripe confirmed), 'ambiguous' (timeout / unknown -> quarantine).
create function public.finalize_cancellation(
  p_reservation_id uuid,
  p_result text default 'canceled',
  p_detail text default null
) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_res public.reservations%rowtype;
begin
  if p_result not in ('canceled', 'ambiguous') then
    raise exception 'invalid cancellation result %', p_result using errcode = '22023';
  end if;

  select * into v_res from public.reservations r where r.id = p_reservation_id for update;
  if not found then return 'not_found'; end if;
  if v_res.state = 'EXPIRED' then return 'already_expired'; end if;
  if v_res.state = 'QUARANTINED' then return 'already_quarantined'; end if;
  if v_res.state = 'SOLD' then return 'already_sold'; end if;
  if v_res.state <> 'CLOSING' then return 'not_closing'; end if;

  if p_result = 'ambiguous' then
    -- Inventory stays locked. A timer reaching zero is not a reason to resell a jacket
    -- whose authorisation might still capture.
    return public.quarantine_reservation(p_reservation_id,
             coalesce(p_detail, 'stripe_cancel_ambiguous'));
  end if;

  update public.reservations
     set state = 'EXPIRED', finalized_at = now()
   where id = p_reservation_id;

  update public.inventory_units set state = 'AVAILABLE' where id = v_res.inventory_unit_id;
  update public.waitlist_entries set state = 'MISSED' where id = v_res.waitlist_entry_id;

  update public.payments
     set status = 'canceled', last_error = p_detail
   where reservation_id = p_reservation_id;

  update public.payment_operations
     set status = 'succeeded', completed_at = now()
   where reservation_id = p_reservation_id and kind = 'cancel';

  insert into public.notifications (customer_id, reservation_id, kind, to_address, subject, body)
  select v_res.customer_id, p_reservation_id, 'reservation_expired', c.email,
         'Your reservation has expired',
         'Your hold has ended and the item has been offered to the next person in line.'
    from public.customers c where c.id = v_res.customer_id
  on conflict do nothing;

  insert into public.audit_logs (actor, action, product_id, inventory_unit_id, reservation_id, customer_id, detail)
  values ('system:expiry', 'reservation.expired', v_res.product_id, v_res.inventory_unit_id,
          p_reservation_id, v_res.customer_id,
          pg_catalog.jsonb_build_object('detail', p_detail));

  return 'expired';
end;
$$;

-- ---------------------------------------------------------------------------
-- public read path (anonymous, token addressed)
-- ---------------------------------------------------------------------------

-- The only thing an unauthenticated visitor may call. Returns nothing identifying beyond
-- the customer the token already belongs to, and withholds the client secret unless the
-- reservation is genuinely payable right now.
--
-- effective_state applies the deadline on read, so a stalled expiry worker can never make
-- a dead link look alive. It is advisory only: claim_payment_capture re-decides under lock.
create function public.get_reservation_by_token(p_token text)
returns setof public.public_reservation
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_res  public.reservations%rowtype;
  v_prod public.products%rowtype;
  v_pay  public.payments%rowtype;
  v_cust public.customers%rowtype;
  v_eff  public.reservation_state;
  v_now  timestamptz := now();
begin
  -- Tokens are 32 bytes hex. Anything else cannot match; do not hash arbitrary input.
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then
    return;
  end if;

  select * into v_res from public.reservations r
   where r.token_hash = extensions.digest(p_token, 'sha256');
  if not found then
    return;
  end if;

  select * into v_prod from public.products p where p.id = v_res.product_id;
  select * into v_cust from public.customers c where c.id = v_res.customer_id;
  select * into v_pay  from public.payments  p where p.reservation_id = v_res.id;

  v_eff := case
             when v_res.state = 'HELD' and v_now >= v_res.expires_at then 'EXPIRED'::public.reservation_state
             else v_res.state
           end;

  return next (
    v_res.id,
    v_res.state,
    v_eff,
    v_prod.name,
    v_prod.description,
    v_res.amount_minor,
    v_res.currency,
    v_res.expires_at,
    v_now,
    case when v_eff = 'HELD' then v_pay.client_secret else null end,
    v_pay.status,
    v_cust.full_name,
    v_cust.email
  )::public.public_reservation;
  return;
end;
$$;
