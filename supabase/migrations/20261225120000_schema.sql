-- QueueHold core schema.
--
-- Design note: the business invariants in CLAUDE.md are enforced here, as constraints
-- and partial unique indexes. Application code cannot oversell even if every TypeScript
-- guard is deleted.

create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------------------
-- enums
-- ---------------------------------------------------------------------------

create type public.reservation_state as enum (
  'CREATING',    -- inventory held, PaymentIntent not yet persisted
  'HELD',        -- link live, countdown running
  'CAPTURING',   -- capture claimed, Stripe capture in flight
  'SOLD',        -- terminal: money captured and recorded
  'CLOSING',     -- expiry claimed, Stripe cancel in flight
  'EXPIRED',     -- terminal: hold released, unit returned to the pool
  'QUARANTINED'  -- outcome unknown; unit deliberately NOT released
);

create type public.inventory_state as enum ('AVAILABLE', 'HELD', 'SOLD', 'QUARANTINED');

create type public.waitlist_state as enum ('WAITING', 'OFFERED', 'PURCHASED', 'MISSED');

create type public.payment_status as enum (
  'requires_payment_method',
  'requires_capture',
  'succeeded',
  'failed',
  'canceled'
);

create type public.operation_kind as enum ('create_payment_intent', 'capture', 'cancel');

create type public.operation_status as enum ('pending', 'succeeded', 'failed', 'quarantined');

create type public.notification_status as enum ('pending', 'simulated', 'sent', 'failed');

create type public.stripe_event_status as enum ('received', 'processed', 'ignored', 'failed');

-- ---------------------------------------------------------------------------
-- shared trigger
-- ---------------------------------------------------------------------------

create function public.touch_updated_at() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- products
-- ---------------------------------------------------------------------------

create table public.products (
  id                      uuid primary key default gen_random_uuid(),
  sku                     text not null unique,
  name                    text not null,
  description             text not null default '',
  -- Integer minor units. Never a float, never client-supplied.
  price_minor             integer not null check (price_minor > 0),
  currency                text not null check (currency = lower(currency) and length(currency) = 3),
  -- Default 30 minutes. Shortened only for local demos, admin-gated, never by a client.
  reservation_ttl_seconds integer not null default 1800
                            check (reservation_ttl_seconds between 10 and 86400),
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now()
);

create trigger products_touch before update on public.products
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- customers (synthetic for this assessment)
-- ---------------------------------------------------------------------------

create table public.customers (
  id         uuid primary key default gen_random_uuid(),
  email      text not null,
  full_name  text not null,
  created_at timestamptz not null default now()
);

create unique index customers_email_key on public.customers (lower(email));

-- ---------------------------------------------------------------------------
-- inventory_units — one row per physical jacket, not a mutable counter
-- ---------------------------------------------------------------------------

create table public.inventory_units (
  id                uuid primary key default gen_random_uuid(),
  product_id        uuid not null references public.products (id) on delete restrict,
  serial            text not null,
  state             public.inventory_state not null default 'AVAILABLE',
  quarantine_reason text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (product_id, serial),
  constraint inventory_quarantine_has_reason
    check (state <> 'QUARANTINED' or quarantine_reason is not null)
);

create index inventory_units_available_idx
  on public.inventory_units (product_id, created_at)
  where state = 'AVAILABLE';

create trigger inventory_units_touch before update on public.inventory_units
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- waitlist_entries — FIFO order comes from a database-generated identity
-- ---------------------------------------------------------------------------

create table public.waitlist_entries (
  id          uuid primary key default gen_random_uuid(),
  product_id  uuid not null references public.products (id) on delete cascade,
  customer_id uuid not null references public.customers (id) on delete cascade,
  -- Monotonic, database-assigned. This is the FIFO authority; joined_at is display only.
  position    bigint generated always as identity,
  state       public.waitlist_state not null default 'WAITING',
  joined_at   timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (product_id, customer_id),
  unique (position)
);

create index waitlist_fifo_idx
  on public.waitlist_entries (product_id, position)
  where state = 'WAITING';

create trigger waitlist_entries_touch before update on public.waitlist_entries
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- reservations
-- ---------------------------------------------------------------------------

create table public.reservations (
  id                uuid primary key default gen_random_uuid(),
  product_id        uuid not null references public.products (id) on delete restrict,
  inventory_unit_id uuid not null references public.inventory_units (id) on delete restrict,
  customer_id       uuid not null references public.customers (id) on delete restrict,
  waitlist_entry_id uuid not null references public.waitlist_entries (id) on delete restrict,
  -- Only the SHA-256 of the purchase token is stored. The plaintext exists solely in the
  -- notification record that "delivers" it, so a leak of this table yields no usable links.
  token_hash        bytea not null unique,
  state             public.reservation_state not null default 'CREATING',
  -- Price snapshot, so a later product price change cannot alter an in-flight reservation.
  amount_minor      integer not null check (amount_minor > 0),
  currency          text not null check (currency = lower(currency) and length(currency) = 3),
  ttl_seconds       integer not null check (ttl_seconds > 0),
  created_at        timestamptz not null default now(),
  activated_at      timestamptz,
  expires_at        timestamptz,
  finalized_at      timestamptz,
  failure_code      text,
  quarantine_reason text,
  updated_at        timestamptz not null default now(),

  -- The countdown only exists once the link is armed, and both ends move together.
  constraint reservation_activation_pairs
    check ((activated_at is null) = (expires_at is null)),
  -- A reservation can never be live, sold or expired without a deadline. CREATING has no
  -- deadline yet (the clock starts when the link is armed) and QUARANTINED may be reached
  -- from CREATING when PaymentIntent creation returns an ambiguous result.
  constraint reservation_live_needs_deadline
    check (state not in ('HELD', 'CAPTURING', 'CLOSING', 'SOLD', 'EXPIRED')
           or expires_at is not null),
  constraint reservation_quarantine_has_reason
    check (state <> 'QUARANTINED' or quarantine_reason is not null),
  constraint reservation_terminal_is_finalized
    check (state not in ('SOLD', 'EXPIRED') or finalized_at is not null)
);

-- INVARIANT: a jacket can carry at most one live allocation.
create unique index reservations_one_active_per_unit
  on public.reservations (inventory_unit_id)
  where state in ('CREATING', 'HELD', 'CAPTURING', 'CLOSING', 'QUARANTINED');

-- INVARIANT: a jacket can be sold exactly once.
create unique index reservations_one_sale_per_unit
  on public.reservations (inventory_unit_id)
  where state = 'SOLD';

-- INVARIANT: a customer holds at most one live reservation for a product.
create unique index reservations_one_active_per_customer
  on public.reservations (product_id, customer_id)
  where state in ('CREATING', 'HELD', 'CAPTURING', 'CLOSING', 'QUARANTINED');

-- INVARIANT: a customer buys this product at most once.
create unique index reservations_one_purchase_per_customer
  on public.reservations (product_id, customer_id)
  where state = 'SOLD';

-- Expiration sweep.
create index reservations_due_idx
  on public.reservations (expires_at)
  where state = 'HELD';

create trigger reservations_touch before update on public.reservations
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- payments — exactly one PaymentIntent per reservation, for all time
-- ---------------------------------------------------------------------------

create table public.payments (
  id                       uuid primary key default gen_random_uuid(),
  -- INVARIANT: one reservation can never acquire a second PaymentIntent, and therefore
  -- can never produce two charges. Strictly stronger than "one succeeded payment each".
  reservation_id           uuid not null unique references public.reservations (id) on delete restrict,
  stripe_payment_intent_id text not null unique,
  -- Bearer secret for the browser; scoped to this one PaymentIntent. Never leaves an
  -- authenticated/tokened read path.
  client_secret            text,
  status                   public.payment_status not null,
  amount_minor             integer not null check (amount_minor > 0),
  amount_captured_minor    integer not null default 0 check (amount_captured_minor >= 0),
  currency                 text not null check (currency = lower(currency) and length(currency) = 3),
  -- INVARIANT: this application cannot record a live-mode payment.
  livemode                 boolean not null default false check (livemode = false),
  last_event_id            text,
  last_error               text,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  constraint payment_captured_within_authorized
    check (amount_captured_minor <= amount_minor),
  constraint payment_succeeded_is_fully_captured
    check (status <> 'succeeded' or amount_captured_minor = amount_minor)
);

create trigger payments_touch before update on public.payments
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- stripe_events — replay protection by primary key
-- ---------------------------------------------------------------------------

create table public.stripe_events (
  id                text primary key,              -- evt_...
  type              text not null,
  payment_intent_id text,
  livemode          boolean not null check (livemode = false),
  status            public.stripe_event_status not null default 'received',
  attempts          integer not null default 0,
  last_error        text,
  payload           jsonb not null,
  received_at       timestamptz not null default now(),
  processed_at      timestamptz
);

create index stripe_events_pi_idx on public.stripe_events (payment_intent_id);
create index stripe_events_unprocessed_idx
  on public.stripe_events (received_at)
  where status in ('received', 'failed');

-- ---------------------------------------------------------------------------
-- payment_operations — durable intent-to-call-Stripe, written before every call
-- ---------------------------------------------------------------------------

create table public.payment_operations (
  id              uuid primary key default gen_random_uuid(),
  reservation_id  uuid not null references public.reservations (id) on delete restrict,
  kind            public.operation_kind not null,
  status          public.operation_status not null default 'pending',
  -- Stable across retries: this is what makes a replayed Stripe call a no-op.
  idempotency_key text not null unique,
  attempts        integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_error      text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  completed_at    timestamptz,
  -- At most one create / capture / cancel per reservation, ever.
  unique (reservation_id, kind)
);

create index payment_operations_pending_idx
  on public.payment_operations (next_attempt_at)
  where status = 'pending';

create trigger payment_operations_touch before update on public.payment_operations
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- notifications — durable record; holds the only copy of the plaintext link
-- ---------------------------------------------------------------------------

create table public.notifications (
  id                  uuid primary key default gen_random_uuid(),
  customer_id         uuid not null references public.customers (id) on delete cascade,
  reservation_id      uuid references public.reservations (id) on delete set null,
  kind                text not null,
  to_address          text not null,
  subject             text not null,
  body                text not null,
  purchase_url        text,
  -- 'simulated' = recorded only. 'live' = handed to a real provider. Never conflated.
  delivery            text not null default 'simulated' check (delivery in ('simulated', 'live')),
  status              public.notification_status not null default 'pending',
  provider_message_id text,
  last_error          text,
  created_at          timestamptz not null default now(),
  sent_at             timestamptz
);

-- One notification of each kind per reservation: re-running allocation cannot double-send.
create unique index notifications_once_per_reservation_kind
  on public.notifications (reservation_id, kind)
  where reservation_id is not null;

-- ---------------------------------------------------------------------------
-- audit_logs
-- ---------------------------------------------------------------------------

create table public.audit_logs (
  id                bigint generated always as identity primary key,
  at                timestamptz not null default now(),
  actor             text not null,
  action            text not null,
  product_id        uuid,
  inventory_unit_id uuid,
  reservation_id    uuid,
  customer_id       uuid,
  detail            jsonb not null default '{}'::jsonb
);

create index audit_logs_at_idx on public.audit_logs (at desc, id desc);
create index audit_logs_reservation_idx on public.audit_logs (reservation_id);

-- ---------------------------------------------------------------------------
-- rate_limits — fixed-window counters for public endpoints
-- ---------------------------------------------------------------------------

create table public.rate_limits (
  bucket       text primary key,
  window_start timestamptz not null,
  count        integer not null default 0
);

-- ---------------------------------------------------------------------------
-- admin_users — gate for every administrative read
-- ---------------------------------------------------------------------------

create table public.admin_users (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- composite return types for the RPC layer
-- ---------------------------------------------------------------------------

create type public.allocation_result as (
  reservation_id    uuid,
  purchase_token    text,
  customer_id       uuid,
  customer_email    text,
  customer_name     text,
  inventory_unit_id uuid,
  amount_minor      integer,
  currency          text,
  idempotency_key   text
);

create type public.capture_claim as (
  outcome           text,
  reservation_id    uuid,
  payment_intent_id text,
  amount_minor      integer,
  currency          text,
  idempotency_key   text,
  expires_at        timestamptz,
  server_now        timestamptz
);

create type public.expiry_claim as (
  outcome           text,
  reservation_id    uuid,
  payment_intent_id text,
  idempotency_key   text
);

create type public.public_reservation as (
  reservation_id    uuid,
  state             public.reservation_state,
  effective_state   public.reservation_state,
  product_name      text,
  product_blurb     text,
  amount_minor      integer,
  currency          text,
  expires_at        timestamptz,
  server_now        timestamptz,
  client_secret     text,
  payment_status    public.payment_status,
  customer_name     text,
  customer_email    text
);

create type public.activation_result as (
  outcome        text,
  reservation_id uuid,
  expires_at     timestamptz,
  server_now     timestamptz
);
