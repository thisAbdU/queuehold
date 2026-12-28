-- Multi-quantity reservations, and partial offers as their natural consequence.
--
-- A customer asks for 1, 2 or 3 jackets when joining the queue. If fewer are available
-- when their turn comes, they are offered what there is -- a partial offer -- rather than
-- being skipped. One reservation, one PaymentIntent, one thirty-minute deadline,
-- whatever the quantity.
--
-- The invariant moves rather than weakening. `reservations.inventory_unit_id` was a
-- single FK carrying two partial unique indexes; a reservation now holds N jackets, so
-- the claim lives on a join table that carries its own per-unit state. One partial unique
-- index on that table is still the whole of "never oversell":
--
--   unique (inventory_unit_id) where state in ('HELD','SOLD')
--
-- A jacket can be claimed by at most one reservation that still wants it. RELEASED and
-- REFUNDED units fall out of the index and become allocatable again, which is exactly
-- what expiry and partial refunds need. Per-unit state is also what makes a partial
-- refund expressible at all: refunding one jacket of three moves one row.
--
-- Backward compatibility: every existing reservation is backfilled as a single-unit row
-- with quantity 1, so historical records read identically through the new shape. A
-- QUARANTINED reservation keeps its unit 'HELD' -- deliberately still claimed, never
-- released on an unknown outcome.

-- ---------------------------------------------------------------------------
-- quantities
-- ---------------------------------------------------------------------------

-- Bumped whenever inventory arrives from somewhere other than a customer's own pass.
-- Used by the partial-offer rules in the next migration; defined here because
-- restock_inventory below has to increment it.
alter table public.products
  add column allocation_round integer not null default 0;

comment on column public.products.allocation_round is
  'Incremented when inventory becomes available from restock, expiry or refund. A '
  'customer who passes on a partial offer is excluded until this moves, so the jackets '
  'they just declined are not offered straight back to them.';

alter table public.waitlist_entries
  add column quantity_requested integer not null default 1
    constraint waitlist_quantity_in_range check (quantity_requested between 1 and 3),
  -- Set when the customer passes on a partial offer (next migration). Allocation skips
  -- the entry while it equals the product's current round.
  add column passed_round integer;

comment on column public.waitlist_entries.quantity_requested is
  'How many jackets this customer wants. 1-3, validated here and in the browser. The '
  'database is the authority; no request body sets it on a reservation.';

alter table public.reservations
  -- How many jackets this reservation actually holds. Always equals the number of
  -- reservation_units rows that are still HELD or SOLD at allocation time.
  add column quantity integer not null default 1
    constraint reservation_quantity_positive check (quantity > 0),
  -- What the customer originally asked for. quantity < quantity_requested is a partial
  -- offer, and is the only thing that distinguishes one.
  add column quantity_requested integer not null default 1
    constraint reservation_requested_in_range check (quantity_requested between 1 and 3),
  -- Per-jacket price snapshot. amount_minor stays the total, so every existing amount
  -- check, every webhook comparison and every capture verification is unchanged.
  add column unit_amount_minor integer;

update public.reservations set unit_amount_minor = amount_minor where unit_amount_minor is null;

alter table public.reservations
  alter column unit_amount_minor set not null,
  add constraint reservation_unit_price_positive check (unit_amount_minor > 0),
  add constraint reservation_offer_within_request check (quantity <= quantity_requested),
  -- The total is derived, never independently supplied.
  add constraint reservation_amount_is_unit_times_quantity
    check (amount_minor = unit_amount_minor * quantity);

-- ---------------------------------------------------------------------------
-- reservation_units — the claim, one row per jacket
-- ---------------------------------------------------------------------------

create type public.reservation_unit_state as enum (
  'HELD',      -- claimed by a live reservation
  'SOLD',      -- paid for
  'RELEASED',  -- hold ended without a sale; jacket back in the pool
  'REFUNDED'   -- sold and later refunded; jacket back in the pool
);

create table public.reservation_units (
  id                uuid primary key default gen_random_uuid(),
  reservation_id    uuid not null references public.reservations (id) on delete restrict,
  inventory_unit_id uuid not null references public.inventory_units (id) on delete restrict,
  state             public.reservation_unit_state not null default 'HELD',
  created_at        timestamptz not null default now(),
  released_at       timestamptz,
  unique (reservation_id, inventory_unit_id),
  constraint reservation_unit_release_pairs
    check ((state in ('RELEASED', 'REFUNDED')) = (released_at is not null))
);

-- INVARIANT: a jacket is claimed by at most one reservation that still wants it. This is
-- the whole of "never oversell", and it holds with every line of TypeScript deleted.
create unique index reservation_units_one_live_per_unit
  on public.reservation_units (inventory_unit_id)
  where state in ('HELD', 'SOLD');

create index reservation_units_by_reservation
  on public.reservation_units (reservation_id);

-- Deny by default like every other table: administrators read, service_role writes.
alter table public.reservation_units enable row level security;
alter table public.reservation_units force row level security;
create policy admin_read on public.reservation_units
  for select to authenticated using (public.is_admin());
-- Supabase grants ALL on a new table in `public` to anon and authenticated by default,
-- exactly as it does for functions. Strip it before granting what we actually intend.
revoke all on public.reservation_units from anon, authenticated;
grant select on public.reservation_units to authenticated;
alter publication supabase_realtime add table public.reservation_units;

-- Backfill: every historical reservation held exactly one jacket.
insert into public.reservation_units (reservation_id, inventory_unit_id, state, created_at, released_at)
select r.id,
       r.inventory_unit_id,
       case r.state
         when 'SOLD'    then 'SOLD'
         when 'EXPIRED' then 'RELEASED'
         else 'HELD'     -- includes QUARANTINED: still claimed, deliberately
       end::public.reservation_unit_state,
       r.created_at,
       case when r.state = 'EXPIRED' then coalesce(r.finalized_at, r.updated_at) end
  from public.reservations r;

-- The old single-unit invariants are now expressed on reservation_units.
drop index public.reservations_one_active_per_unit;
drop index public.reservations_one_sale_per_unit;
alter table public.reservations drop column inventory_unit_id;

-- ---------------------------------------------------------------------------
-- composite types
-- ---------------------------------------------------------------------------

drop function public.restock_inventory(uuid, integer, text, text, text);
drop function public.allocate_available_inventory(uuid, integer, text, text);
drop type public.allocation_result;

create type public.allocation_result as (
  reservation_id     uuid,
  purchase_token     text,
  customer_id        uuid,
  customer_email     text,
  customer_name      text,
  quantity           integer,
  quantity_requested integer,
  amount_minor       integer,
  currency           text,
  idempotency_key    text
);

drop function public.get_reservation_by_token(text);
drop type public.public_reservation;

create type public.public_reservation as (
  reservation_id     uuid,
  state              public.reservation_state,
  effective_state    public.reservation_state,
  product_name       text,
  product_blurb      text,
  quantity           integer,
  quantity_requested integer,
  unit_amount_minor  integer,
  amount_minor       integer,
  currency           text,
  expires_at         timestamptz,
  server_now         timestamptz,
  client_secret      text,
  payment_status     public.payment_status,
  customer_name      text
);

-- ---------------------------------------------------------------------------
-- allocation
-- ---------------------------------------------------------------------------

-- FIFO, now quantity-aware.
--
-- Each turn takes up to the customer's requested quantity from the available pool. If
-- fewer are free, they are offered what there is: one reservation for a smaller quantity,
-- priced server-side at unit price times offered quantity. The queue is not reordered to
-- find someone whose request happens to fit -- that would let a later, smaller request
-- overtake an earlier, larger one, which is not FIFO.
--
-- Concurrency: the product row is locked FOR UPDATE for the whole call, so two allocators
-- cannot see the same AVAILABLE units. reservation_units_one_live_per_unit is the backstop
-- if that lock is ever removed.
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
  v_entry    public.waitlist_entries%rowtype;
  v_customer public.customers%rowtype;
  v_units    uuid[];
  v_qty      integer;
  v_token    text;
  v_res_id   uuid;
  v_idem     text;
  v_url      text;
  v_made     integer := 0;
begin
  -- ponytail: a single product-level lock is ample for one SKU. Shard per inventory_unit
  -- only if one product ever needs genuinely parallel allocation throughput.
  select * into v_product from public.products where id = p_product_id for update;
  if not found then
    raise exception 'unknown product %', p_product_id using errcode = 'P0002';
  end if;

  loop
    exit when p_limit is not null and v_made >= p_limit;

    -- Longest-waiting eligible customer. The NOT EXISTS is belt-and-braces: a customer
    -- with a live reservation is already OFFERED rather than WAITING. It stops a unique
    -- index violation from aborting the whole batch if that ever drifts.
    select * into v_entry
      from public.waitlist_entries w
     where w.product_id = p_product_id
       and w.state = 'WAITING'
       and (w.passed_round is null or w.passed_round <> v_product.allocation_round)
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

    -- Up to what they asked for; whatever is free if that is less. Oldest jackets first,
    -- deterministic so tests are reproducible.
    select pg_catalog.array_agg(u.id) into v_units
      from (
        select id
          from public.inventory_units
         where product_id = p_product_id
           and state = 'AVAILABLE'
         order by created_at, id
         limit v_entry.quantity_requested
         for update
      ) u;
    exit when v_units is null;

    v_qty := pg_catalog.array_length(v_units, 1);

    select * into v_customer from public.customers c where c.id = v_entry.customer_id;

    -- 32 bytes of CSPRNG, hex encoded: URL safe, 64 chars, ~256 bits.
    v_token := pg_catalog.encode(extensions.gen_random_bytes(32), 'hex');
    v_url   := p_purchase_base_url || '/r/' || v_token;

    insert into public.reservations (
      product_id, customer_id, waitlist_entry_id, token_hash, state,
      quantity, quantity_requested, unit_amount_minor, amount_minor, currency, ttl_seconds
    ) values (
      p_product_id, v_entry.customer_id, v_entry.id,
      extensions.digest(v_token, 'sha256'), 'CREATING',
      v_qty, v_entry.quantity_requested,
      v_product.price_minor, v_product.price_minor * v_qty,
      v_product.currency, v_product.reservation_ttl_seconds
    ) returning id into v_res_id;

    insert into public.reservation_units (reservation_id, inventory_unit_id)
    select v_res_id, unnest(v_units);

    update public.inventory_units set state = 'HELD' where id = any(v_units);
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
      case when v_qty < v_entry.quantity_requested
           then v_product.name || ': ' || v_qty::text || ' of your ' || v_entry.quantity_requested::text || ' are available'
           else v_product.name || ' is reserved for you' end,
      case when v_qty < v_entry.quantity_requested
           then 'You asked for ' || v_entry.quantity_requested::text || '. We can offer '
                || v_qty::text || ' right now, held in your name for '
                || (v_product.reservation_ttl_seconds / 60)::text
                || ' minutes. Take them, or pass and keep your place in the queue.'
           else v_qty::text || ' ' || v_product.name || ' held in your name for '
                || (v_product.reservation_ttl_seconds / 60)::text
                || ' minutes. Complete your purchase using your private link.' end,
      v_url
    );

    insert into public.audit_logs (actor, action, product_id, reservation_id, customer_id, detail)
    values (p_actor, 'reservation.allocated', p_product_id, v_res_id, v_entry.customer_id,
            pg_catalog.jsonb_build_object('waitlist_position', v_entry.position,
                                          'quantity', v_qty,
                                          'quantity_requested', v_entry.quantity_requested,
                                          'partial', v_qty < v_entry.quantity_requested,
                                          'ttl_seconds', v_product.reservation_ttl_seconds));

    return next (v_res_id, v_token, v_entry.customer_id, v_customer.email, v_customer.full_name,
                 v_qty, v_entry.quantity_requested, v_product.price_minor * v_qty,
                 v_product.currency, v_idem)::public.allocation_result;

    v_made := v_made + 1;
  end loop;
end;
$$;

-- Admin action: add N physical jackets, then immediately offer them down the queue.
create function public.restock_inventory(
  p_product_id uuid,
  p_quantity integer,
  p_purchase_base_url text default 'http://localhost:5173',
  p_actor text default 'admin',
  p_request_id text default null
) returns setof public.allocation_result
language plpgsql security definer set search_path = ''
as $$
declare
  v_existing integer;
  v_cap integer;
  i integer;
begin
  if p_quantity < 1 or p_quantity > 1000 then
    raise exception 'restock quantity % out of range', p_quantity using errcode = '22023';
  end if;

  -- The lock, the cap and the replay check are read together: every restock of this
  -- product serialises here, so neither the count nor the request-id lookup can be stale
  -- by the time the units are inserted.
  select p.max_units into v_cap from public.products p where p.id = p_product_id for update;
  if not found then
    raise exception 'unknown product %', p_product_id using errcode = 'P0002';
  end if;

  if p_request_id is not null and exists (
       select 1 from public.audit_logs a where a.request_id = p_request_id
     ) then
    raise exception 'restock request % already applied', p_request_id using errcode = 'QH002';
  end if;

  select pg_catalog.count(*)::integer into v_existing
    from public.inventory_units u where u.product_id = p_product_id;

  if v_existing + p_quantity > v_cap then
    raise exception 'restock refused: % units exist, cap is %', v_existing, v_cap
      using errcode = 'QH001';
  end if;

  for i in 1 .. p_quantity loop
    insert into public.inventory_units (product_id, serial)
    values (p_product_id, 'JKT-' || pg_catalog.lpad((v_existing + i)::text, 3, '0'));
  end loop;

  -- New stock is new stock: anyone who passed on a partial offer is eligible again.
  update public.products set allocation_round = allocation_round + 1 where id = p_product_id;

  insert into public.audit_logs (actor, action, product_id, detail, request_id)
  values (p_actor, 'inventory.restocked', p_product_id,
          pg_catalog.jsonb_build_object('quantity', p_quantity), p_request_id);

  return query
    select * from public.allocate_available_inventory(p_product_id, null, p_purchase_base_url, p_actor);
end;
$$;

-- ---------------------------------------------------------------------------
-- the functions that moved jackets one at a time
-- ---------------------------------------------------------------------------

create or replace function public.quarantine_reservation(p_reservation_id uuid, p_reason text)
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

  -- The jackets are deliberately NOT returned to the pool, and their reservation_units
  -- rows stay claimed so nothing else can take them.
  update public.inventory_units
     set state = 'QUARANTINED', quarantine_reason = p_reason
   where id in (select ru.inventory_unit_id from public.reservation_units ru
                 where ru.reservation_id = p_reservation_id and ru.state = 'HELD');

  update public.payment_operations
     set status = 'quarantined', last_error = p_reason
   where reservation_id = p_reservation_id and status = 'pending';

  insert into public.audit_logs (actor, action, product_id, reservation_id, customer_id, detail)
  values ('system:reconciler', 'ALERT.quarantined', v_res.product_id,
          p_reservation_id, v_res.customer_id,
          pg_catalog.jsonb_build_object('reason', p_reason, 'prior_state', v_res.state,
                                        'quantity', v_res.quantity));

  return 'quarantined';
end;
$$;

create or replace function public.activate_reservation(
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

  insert into public.audit_logs (actor, action, product_id, reservation_id, customer_id, detail)
  values ('system:allocator', 'reservation.activated', v_res.product_id,
          p_reservation_id, v_res.customer_id,
          pg_catalog.jsonb_build_object('payment_intent_id', p_payment_intent_id,
                                        'expires_at', v_res.expires_at,
                                        'quantity', v_res.quantity));

  return next ('activated', p_reservation_id, v_res.expires_at, now())::public.activation_result;
  return;
end;
$$;

create or replace function public.finalize_sale(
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

  -- The total, which is unit price times offered quantity and nothing a client supplied.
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
    -- webhook). The jackets have NOT been released yet -- inventory is only freed in
    -- finalize_cancellation -- so honouring the sale is both safe and correct.
    v_unexpected := true;
  elsif v_res.state <> 'CAPTURING' then
    -- EXPIRED / QUARANTINED / HELD / CREATING: the jackets may already belong to someone
    -- else. Never sell them twice; quarantine for human reconciliation.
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

  update public.reservation_units set state = 'SOLD'
   where reservation_id = p_reservation_id and state = 'HELD';
  update public.inventory_units set state = 'SOLD'
   where id in (select ru.inventory_unit_id from public.reservation_units ru
                 where ru.reservation_id = p_reservation_id and ru.state = 'SOLD');

  -- A partial offer accepted completes the original request: the customer leaves the
  -- queue with fewer jackets than they asked for rather than staying in line for the
  -- remainder. Documented in docs/ARCHITECTURE.md.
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
         'Payment received for ' || v_res.quantity::text ||
         case when v_res.quantity = 1 then ' jacket.' else ' jackets.' end ||
         ' Reserved for dispatch.'
    from public.customers c where c.id = v_res.customer_id
  on conflict do nothing;

  insert into public.audit_logs (actor, action, product_id, reservation_id, customer_id, detail)
  values ('system:payments', case when v_unexpected then 'ALERT.sale_after_expiry_claim' else 'sale.finalized' end,
          v_res.product_id, p_reservation_id, v_res.customer_id,
          pg_catalog.jsonb_build_object('payment_intent_id', p_payment_intent_id,
                                        'amount_minor', p_amount_captured_minor,
                                        'quantity', v_res.quantity,
                                        'event_id', p_event_id,
                                        'prior_state', v_res.state));

  return case when v_unexpected then 'sold_after_expiry_claim' else 'sold' end;
end;
$$;

create or replace function public.finalize_cancellation(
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

  update public.reservation_units
     set state = 'RELEASED', released_at = now()
   where reservation_id = p_reservation_id and state = 'HELD';
  update public.inventory_units set state = 'AVAILABLE'
   where id in (select ru.inventory_unit_id from public.reservation_units ru
                 where ru.reservation_id = p_reservation_id and ru.state = 'RELEASED');

  update public.waitlist_entries set state = 'MISSED' where id = v_res.waitlist_entry_id;

  -- Jackets are back in the pool from a lapsed hold, not from the passer's own decision,
  -- so anyone who passed becomes eligible again.
  update public.products set allocation_round = allocation_round + 1 where id = v_res.product_id;

  update public.payments
     set status = 'canceled', last_error = p_detail
   where reservation_id = p_reservation_id;

  update public.payment_operations
     set status = 'succeeded', completed_at = now()
   where reservation_id = p_reservation_id and kind = 'cancel';

  insert into public.notifications (customer_id, reservation_id, kind, to_address, subject, body)
  select v_res.customer_id, p_reservation_id, 'reservation_expired', c.email,
         'Your reservation has expired',
         'Your hold has ended and the items have been offered to the next person in line.'
    from public.customers c where c.id = v_res.customer_id
  on conflict do nothing;

  insert into public.audit_logs (actor, action, product_id, reservation_id, customer_id, detail)
  values ('system:expiry', 'reservation.expired', v_res.product_id,
          p_reservation_id, v_res.customer_id,
          pg_catalog.jsonb_build_object('detail', p_detail, 'quantity', v_res.quantity));

  return 'expired';
end;
$$;

-- claim_payment_capture's audit row named the column this migration drops. Everything
-- else about it -- the strict deadline, the stored idempotency key -- is unchanged.
create or replace function public.claim_payment_capture(p_reservation_id uuid)
returns setof public.capture_claim
language plpgsql security definer set search_path = ''
as $$
declare
  v_res  public.reservations%rowtype;
  v_pay  public.payments%rowtype;
  v_now  timestamptz := now();
  v_idem text;
begin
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
    select o.idempotency_key into v_idem from public.payment_operations o
     where o.reservation_id = p_reservation_id and o.kind = 'capture';
    return next ('already_claimed', p_reservation_id, v_pay.stripe_payment_intent_id,
            v_res.amount_minor, v_res.currency, v_idem,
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

  -- state = 'HELD'. Strict less-than: exactly at expires_at, expiration wins.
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

  insert into public.payment_operations as po (reservation_id, kind, idempotency_key, next_attempt_at)
  values (p_reservation_id, 'capture', 'capture:' || p_reservation_id::text,
          now() + pg_catalog.make_interval(secs => 60))
  on conflict (reservation_id, kind) do update
    set status = 'pending',
        next_attempt_at = now() + pg_catalog.make_interval(secs => 60),
        attempts = po.attempts + 1
  returning po.idempotency_key into v_idem;

  insert into public.audit_logs (actor, action, product_id, reservation_id, customer_id, detail)
  values ('system:payments', 'capture.claimed', v_res.product_id,
          p_reservation_id, v_res.customer_id,
          pg_catalog.jsonb_build_object('claimed_at', v_now, 'expires_at', v_res.expires_at,
                                        'quantity', v_res.quantity,
                                        'margin_ms', extract(epoch from (v_res.expires_at - v_now)) * 1000));

  return next ('claimed', p_reservation_id, v_pay.stripe_payment_intent_id, v_res.amount_minor,
          v_res.currency, v_idem, v_res.expires_at, v_now)::public.capture_claim;
  return;
end;
$$;

-- claim_reservation_expiry's audit row named the dropped column too.
create or replace function public.claim_reservation_expiry(p_reservation_id uuid)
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

  insert into public.audit_logs (actor, action, product_id, reservation_id, customer_id, detail)
  values ('system:expiry', 'expiry.claimed', v_res.product_id,
          p_reservation_id, v_res.customer_id,
          pg_catalog.jsonb_build_object('expires_at', v_res.expires_at, 'claimed_at', now(),
                                        'quantity', v_res.quantity));

  return next ('claimed', p_reservation_id, v_pay.stripe_payment_intent_id, v_idem)::public.expiry_claim;
  return;
end;$$;

-- ---------------------------------------------------------------------------
-- public read path
-- ---------------------------------------------------------------------------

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

  -- Apply the deadline on read, so a stalled expiry worker can never make a dead link
  -- look alive. Advisory only: claim_payment_capture re-decides under lock.
  v_eff := case
             when v_res.state = 'HELD' and v_now >= v_res.expires_at then 'EXPIRED'::public.reservation_state
             else v_res.state
           end;

  return next (
    v_res.id, v_res.state, v_eff, v_prod.name, v_prod.description,
    v_res.quantity, v_res.quantity_requested, v_res.unit_amount_minor,
    v_res.amount_minor, v_res.currency, v_res.expires_at, v_now,
    -- The client secret is withheld unless the reservation is genuinely payable now.
    case when v_eff = 'HELD' then v_pay.client_secret else null end,
    v_pay.status, v_cust.full_name
  )::public.public_reservation;
end;
$$;

-- Supabase's default privileges grant EXECUTE on a newly created function to anon and
-- authenticated, so every migration that adds one re-asserts the whole block.
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.server_now() to authenticated;
