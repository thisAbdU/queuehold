-- Partial refunds: give back one jacket of several, and put it back on the shelf.
--
-- Same three-step shape as every other external call -- claim in a transaction, call
-- Stripe with none open, finalise in a transaction -- and the same rule about ambiguity:
-- a refund whose outcome is unknown releases nothing. Inventory moves only on a Stripe
-- `succeeded`.
--
-- Refunds get their own table rather than a `refund` kind on payment_operations, because
-- the cardinality is different: payment_operations is unique on (reservation_id, kind) --
-- at most one create, capture or cancel per reservation, for all time -- and a reservation
-- can be partially refunded more than once. Each refund therefore carries its own
-- idempotency key, its own attempt counter and its own lease, mirroring the shapes in
-- payment_operations and claim_recovery_tasks exactly.
--
-- `released` is the thing that makes "never release the same inventory twice" true. It is
-- set in the same transaction that moves the units, under the reservation row lock, so
-- twenty duplicate webhook deliveries move inventory once and nineteen return
-- already_released. The per-unit SOLD -> REFUNDED transition is a second, independent
-- guard: only rows still SOLD are moved, so even a lost `released` flag cannot double-free.
--
-- Lock order is reservation then refund, everywhere, so the admin path and the webhook
-- path cannot deadlock against each other.
--
-- Decisions taken where the brief leaves room:
--
--   * A refund is priced at `reservations.unit_amount_minor` -- the per-jacket price
--     snapshotted when the reservation was created, not today's product price.
--   * An external refund whose amount is not a whole number of jackets releases NOTHING
--     and is flagged `needs_review`. Guessing a partial jacket is worse than waiting for
--     a human.
--   * An external refund for more jackets than remain sold releases what remains and is
--     flagged. It can never release more units than the reservation still holds.

create type public.refund_status as enum (
  'pending',       -- claimed, Stripe not yet confirmed. Releases nothing.
  'succeeded',     -- Stripe confirmed. Inventory released exactly once.
  'failed',        -- Stripe refused. Releases nothing.
  'canceled',      -- refund canceled at Stripe. Releases nothing.
  'needs_review'   -- recorded, but not expressible as whole jackets. Releases nothing.
);

create table public.refunds (
  id                  uuid primary key default gen_random_uuid(),
  reservation_id      uuid not null references public.reservations (id) on delete restrict,
  -- Null until Stripe answers. Unique when present: one row per real Stripe refund, which
  -- is what makes duplicate and out-of-order deliveries idempotent.
  stripe_refund_id    text unique,
  idempotency_key     text not null unique,
  quantity            integer not null check (quantity >= 0),
  amount_minor        integer not null check (amount_minor > 0),
  currency            text not null check (currency = lower(currency) and length(currency) = 3),
  status              public.refund_status not null default 'pending',
  source              text not null check (source in ('admin', 'stripe')),
  released            boolean not null default false,
  attempts            integer not null default 0,
  next_attempt_at     timestamptz not null default now(),
  last_error          text,
  needs_review_reason text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  completed_at        timestamptz,
  -- INVARIANT: inventory can only have been released by a refund Stripe confirmed.
  constraint refund_release_requires_success
    check (not released or status = 'succeeded'),
  constraint refund_review_has_reason
    check (status <> 'needs_review' or needs_review_reason is not null)
);

create index refunds_by_reservation on public.refunds (reservation_id);
create index refunds_claimable_idx on public.refunds (next_attempt_at) where status = 'pending';

create trigger refunds_touch before update on public.refunds
  for each row execute function public.touch_updated_at();

alter table public.refunds enable row level security;
alter table public.refunds force row level security;
create policy admin_read on public.refunds
  for select to authenticated using (public.is_admin());
-- Supabase grants ALL on a new table in `public` to anon and authenticated by default,
-- exactly as it does for functions. Strip it before granting what we actually intend.
revoke all on public.refunds from anon, authenticated;
grant select on public.refunds to authenticated;
alter publication supabase_realtime add table public.refunds;

create type public.refund_claim as (
  outcome           text,
  refund_id         uuid,
  reservation_id    uuid,
  payment_intent_id text,
  idempotency_key   text,
  amount_minor      integer,
  currency          text,
  quantity          integer
);

-- ---------------------------------------------------------------------------
-- tx 1 — claim
-- ---------------------------------------------------------------------------

-- Everything that bounds a refund is decided here, under the reservation row lock, so two
-- administrators refunding the same jacket at the same instant serialise and the second
-- is refused rather than both succeeding.
create function public.claim_refund(
  p_reservation_id uuid,
  p_quantity integer default 1,
  p_actor text default 'admin'
) returns setof public.refund_claim
language plpgsql security definer set search_path = ''
as $$
declare
  v_res        public.reservations%rowtype;
  v_pay        public.payments%rowtype;
  v_sold       integer;
  v_committed  integer;
  v_refundable integer;
  v_amount     integer;
  v_seq        integer;
  v_id         uuid;
  v_idem       text;
begin
  if p_quantity is null or p_quantity < 1 then
    raise exception 'refund quantity % out of range', p_quantity using errcode = '22023';
  end if;

  select * into v_res from public.reservations r where r.id = p_reservation_id for update;
  if not found then
    return next ('not_found', null, p_reservation_id, null, null, null, null, null)::public.refund_claim;
    return;
  end if;

  if v_res.state <> 'SOLD' then
    return next ('not_sold', null, p_reservation_id, null, null, null, null, null)::public.refund_claim;
    return;
  end if;

  select * into v_pay from public.payments p where p.reservation_id = p_reservation_id;
  if not found or v_pay.status <> 'succeeded' then
    return next ('not_captured', null, p_reservation_id, null, null, null, null, null)::public.refund_claim;
    return;
  end if;

  -- Jackets this reservation still owns.
  select pg_catalog.count(*)::integer into v_sold
    from public.reservation_units ru
   where ru.reservation_id = p_reservation_id and ru.state = 'SOLD';

  if p_quantity > v_sold then
    return next ('exceeds_quantity', null, p_reservation_id, null, null, null, null, v_sold)::public.refund_claim;
    return;
  end if;

  -- Money already committed to a refund, whether or not Stripe has confirmed it yet. A
  -- pending refund counts: it may still succeed, and two pending refunds for the same
  -- money is exactly the double-refund this prevents.
  select coalesce(pg_catalog.sum(f.amount_minor), 0)::integer into v_committed
    from public.refunds f
   where f.reservation_id = p_reservation_id and f.status in ('pending', 'succeeded');

  v_refundable := v_pay.amount_captured_minor - v_committed;
  v_amount := v_res.unit_amount_minor * p_quantity;

  if v_amount > v_refundable then
    return next ('exceeds_refundable', null, p_reservation_id, null, null,
                 v_refundable, v_res.currency, v_sold)::public.refund_claim;
    return;
  end if;

  select pg_catalog.count(*)::integer + 1 into v_seq
    from public.refunds f where f.reservation_id = p_reservation_id;
  v_idem := 'refund:' || p_reservation_id::text || ':' || v_seq::text;

  insert into public.refunds (
    reservation_id, idempotency_key, quantity, amount_minor, currency, source, next_attempt_at
  ) values (
    p_reservation_id, v_idem, p_quantity, v_amount, v_res.currency, 'admin',
    now() + pg_catalog.make_interval(secs => 60)
  ) returning id into v_id;

  insert into public.audit_logs (actor, action, product_id, reservation_id, customer_id, detail)
  values (p_actor, 'refund.claimed', v_res.product_id, p_reservation_id, v_res.customer_id,
          pg_catalog.jsonb_build_object('refund_id', v_id, 'quantity', p_quantity,
                                        'amount_minor', v_amount));

  return next ('claimed', v_id, p_reservation_id, v_pay.stripe_payment_intent_id,
               v_idem, v_amount, v_res.currency, p_quantity)::public.refund_claim;
end;
$$;

-- ---------------------------------------------------------------------------
-- tx 2 — finalise
-- ---------------------------------------------------------------------------

-- Releases inventory if and only if Stripe says succeeded and this refund has not already
-- released. Idempotent by construction, which is what twenty duplicate deliveries need.
create function public.finalize_refund(
  p_refund_id uuid,
  p_status text,
  p_stripe_refund_id text default null,
  p_event_id text default null
) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_ref   public.refunds%rowtype;
  v_res   public.reservations%rowtype;
  v_res_id uuid;
  v_moved integer;
begin
  if p_status not in ('succeeded', 'pending', 'failed', 'canceled') then
    raise exception 'invalid refund status %', p_status using errcode = '22023';
  end if;

  select f.reservation_id into v_res_id from public.refunds f where f.id = p_refund_id;
  if not found then return 'not_found'; end if;

  -- Reservation first, then refund: the same order the admin path and the webhook path
  -- both take, so they block rather than deadlock.
  select * into v_res from public.reservations r where r.id = v_res_id for update;
  select * into v_ref from public.refunds f where f.id = p_refund_id for update;

  if v_ref.released then
    -- Already done. A redelivered or out-of-order event changes nothing.
    return 'already_released';
  end if;

  if v_ref.status = 'needs_review' then
    return 'needs_review';
  end if;

  if p_status <> 'succeeded' then
    update public.refunds
       set status = p_status::public.refund_status,
           last_error = case when p_status = 'failed' then coalesce(v_ref.last_error, 'refund_failed') end,
           stripe_refund_id = coalesce(p_stripe_refund_id, stripe_refund_id),
           completed_at = case when p_status in ('failed', 'canceled') then now() end
     where id = p_refund_id;
    -- Nothing is released. A pending or failed refund is not a reason to resell a jacket.
    return p_status;
  end if;

  if v_ref.quantity < 1 then
    return 'needs_review';
  end if;

  -- Bounded, and only rows still SOLD. A second attempt finds nothing to move even if the
  -- released flag were somehow lost.
  --
  -- The inventory update is driven by what THIS statement moved, not by every REFUNDED row
  -- on the reservation. An earlier refund's jacket has already gone back to the pool and
  -- may by now be HELD or SOLD by somebody else's reservation; re-freeing it from here
  -- would hand out a jacket that is no longer ours to give.
  with moved as (
    update public.reservation_units
       set state = 'REFUNDED', released_at = now()
     where id in (
       select ru.id from public.reservation_units ru
        where ru.reservation_id = v_res_id and ru.state = 'SOLD'
        order by ru.created_at, ru.id
        limit v_ref.quantity
        for update
     )
    returning inventory_unit_id
  )
  update public.inventory_units u
     set state = 'AVAILABLE'
    from moved m
   where u.id = m.inventory_unit_id;
  get diagnostics v_moved = row_count;

  update public.refunds
     set status = 'succeeded',
         released = true,
         quantity = v_moved,
         stripe_refund_id = coalesce(p_stripe_refund_id, stripe_refund_id),
         completed_at = now(),
         last_error = null,
         needs_review_reason = case when v_moved < v_ref.quantity
                                    then 'released ' || v_moved::text || ' of ' || v_ref.quantity::text
                                    else needs_review_reason end
   where id = p_refund_id;

  -- Jackets are back in the pool, so anyone who passed on a partial offer is eligible.
  update public.products set allocation_round = allocation_round + 1 where id = v_res.product_id;

  insert into public.notifications (customer_id, reservation_id, kind, to_address, subject, body)
  select v_res.customer_id, v_res_id, 'refund_' || p_refund_id::text, c.email,
         'A refund is on its way',
         'We have refunded ' || v_moved::text ||
         case when v_moved = 1 then ' jacket' else ' jackets' end || ' from your order.'
    from public.customers c where c.id = v_res.customer_id
  on conflict do nothing;

  insert into public.audit_logs (actor, action, product_id, reservation_id, customer_id, detail)
  values ('system:refunds', 'refund.released', v_res.product_id, v_res_id, v_res.customer_id,
          pg_catalog.jsonb_build_object('refund_id', p_refund_id, 'quantity', v_moved,
                                        'amount_minor', v_ref.amount_minor,
                                        'stripe_refund_id', coalesce(p_stripe_refund_id, v_ref.stripe_refund_id),
                                        'event_id', p_event_id));

  return 'released';
end;
$$;

-- Ambiguous Stripe result: back off and retry under the SAME key. Never release.
create function public.defer_refund(
  p_refund_id uuid,
  p_error text,
  p_max_attempts integer default 6
) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_ref public.refunds%rowtype;
begin
  select * into v_ref from public.refunds f where f.id = p_refund_id for update;
  if not found then return 'not_found'; end if;
  if v_ref.released then return 'already_released'; end if;

  if v_ref.attempts + 1 >= p_max_attempts then
    update public.refunds
       set attempts = v_ref.attempts + 1,
           status = 'needs_review',
           needs_review_reason = 'refund outcome unknown after ' || (v_ref.attempts + 1)::text || ' attempts',
           last_error = p_error
     where id = p_refund_id;
    insert into public.audit_logs (actor, action, reservation_id, detail)
    values ('system:refunds', 'ALERT.refund_unresolved', v_ref.reservation_id,
            pg_catalog.jsonb_build_object('refund_id', p_refund_id, 'error', p_error));
    return 'exhausted';
  end if;

  update public.refunds
     set attempts = v_ref.attempts + 1,
         last_error = p_error,
         next_attempt_at = now() + pg_catalog.make_interval(
           secs => least(300, (2 ^ v_ref.attempts)::integer * 5))
   where id = p_refund_id;
  return 'retry';
end;
$$;

-- ---------------------------------------------------------------------------
-- refunds issued outside this application
-- ---------------------------------------------------------------------------

-- A refund created in the Stripe dashboard arrives as a webhook with no row of ours
-- behind it. Record it, and release inventory only when it is both confirmed and a whole
-- number of jackets.
create function public.record_external_refund(
  p_payment_intent_id text,
  p_stripe_refund_id text,
  p_amount_minor integer,
  p_status text,
  p_event_id text default null
) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_res_id uuid;
  v_res    public.reservations%rowtype;
  v_ref    public.refunds%rowtype;
  v_sold   integer;
  v_qty    integer;
  v_id     uuid;
  v_review text;
begin
  select p.reservation_id into v_res_id
    from public.payments p where p.stripe_payment_intent_id = p_payment_intent_id;
  if not found then return 'unknown_payment_intent'; end if;

  select * into v_res from public.reservations r where r.id = v_res_id for update;

  -- Already known? Then this is a redelivery or a later status for the same refund.
  select * into v_ref from public.refunds f where f.stripe_refund_id = p_stripe_refund_id for update;
  if found then
    return public.finalize_refund(v_ref.id, p_status, p_stripe_refund_id, p_event_id);
  end if;

  -- A refund we issued ourselves, whose id we are learning for the first time.
  select * into v_ref from public.refunds f
   where f.reservation_id = v_res_id
     and f.stripe_refund_id is null
     and f.status = 'pending'
     and f.amount_minor = p_amount_minor
   order by f.created_at
   limit 1
   for update;
  if found then
    return public.finalize_refund(v_ref.id, p_status, p_stripe_refund_id, p_event_id);
  end if;

  select pg_catalog.count(*)::integer into v_sold
    from public.reservation_units ru
   where ru.reservation_id = v_res_id and ru.state = 'SOLD';

  if p_amount_minor % v_res.unit_amount_minor <> 0 then
    -- Not a whole number of jackets. Record it, release nothing, raise it for a human.
    v_qty := 0;
    v_review := 'amount ' || p_amount_minor::text || ' is not a multiple of unit price '
                || v_res.unit_amount_minor::text;
  else
    v_qty := p_amount_minor / v_res.unit_amount_minor;
    if v_qty > v_sold then
      v_review := 'refund covers ' || v_qty::text || ' jackets, reservation still holds ' || v_sold::text;
      v_qty := v_sold;
    end if;
  end if;

  insert into public.refunds (
    reservation_id, stripe_refund_id, idempotency_key, quantity, amount_minor, currency,
    source, status, needs_review_reason
  ) values (
    v_res_id, p_stripe_refund_id, 'external:' || p_stripe_refund_id,
    v_qty, p_amount_minor, v_res.currency, 'stripe',
    (case when v_qty < 1 then 'needs_review' else 'pending' end)::public.refund_status,
    v_review
  ) returning id into v_id;

  insert into public.audit_logs (actor, action, product_id, reservation_id, customer_id, detail)
  values ('stripe:external',
          case when v_review is null then 'refund.external_recorded'
               else 'ALERT.refund_needs_reconciliation' end,
          v_res.product_id, v_res_id, v_res.customer_id,
          pg_catalog.jsonb_build_object('refund_id', v_id, 'stripe_refund_id', p_stripe_refund_id,
                                        'amount_minor', p_amount_minor, 'quantity', v_qty,
                                        'reason', v_review, 'event_id', p_event_id));

  if v_qty < 1 then
    return 'needs_review';
  end if;
  return public.finalize_refund(v_id, p_status, p_stripe_refund_id, p_event_id);
end;
$$;

-- ---------------------------------------------------------------------------
-- worker lease — same shape as claim_recovery_tasks
-- ---------------------------------------------------------------------------

create function public.claim_pending_refunds(p_limit integer default 25)
returns setof public.refund_claim
language plpgsql security definer set search_path = ''
as $$
begin
  return query
    with leased as (
      update public.refunds f
         set next_attempt_at = now() + pg_catalog.make_interval(secs => 60)
       where f.id in (
         select id from public.refunds
          where status = 'pending' and next_attempt_at <= now()
          order by next_attempt_at
          limit p_limit
          for update skip locked
       )
      returning f.id, f.reservation_id, f.idempotency_key, f.amount_minor, f.currency, f.quantity
    )
    select 'claimed'::text, l.id, l.reservation_id, p.stripe_payment_intent_id,
           l.idempotency_key, l.amount_minor, l.currency, l.quantity
      from leased l
      join public.payments p on p.reservation_id = l.reservation_id;
end;
$$;

revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.server_now() to authenticated;
