-- Phase 3: the scheduled expiration and recovery worker's database surface.
--
-- Everything here is a lease-and-claim: a worker takes a bounded lease on a unit of work
-- so a second worker does not pick it up immediately, and the authoritative atomic claim
-- still happens inside the state-transition functions. Two workers racing is therefore
-- safe but wasteful, which is the right way round.

comment on column public.payment_operations.next_attempt_at is
  'When a recovery worker may take this operation over. Set 60s ahead at creation so the '
  'caller that created it owns it first; shortened by defer_payment_operation on failure.';

-- A retry clock for webhook events, mirroring payment_operations.next_attempt_at.
alter table public.stripe_events
  add column next_attempt_at timestamptz not null default now();

drop index public.stripe_events_unprocessed_idx;
create index stripe_events_unprocessed_idx
  on public.stripe_events (next_attempt_at)
  where status in ('received', 'failed');

create type public.recovery_task as (
  reservation_id    uuid,
  kind              public.operation_kind,
  reservation_state public.reservation_state,
  customer_id       uuid,
  payment_intent_id text,
  idempotency_key   text,
  amount_minor      integer,
  currency          text,
  attempts          integer
);

-- ---------------------------------------------------------------------------
-- interrupted external operations
-- ---------------------------------------------------------------------------

-- Hands out operations whose Stripe call never completed: a PaymentIntent that was never
-- persisted, a capture whose outcome is unknown, a cancellation that never confirmed.
--
-- Taking the lease is the claim. `for update ... skip locked` inside the subquery means a
-- second worker running at the same instant sees a different set, and the 60 second lease
-- means a worker that dies does not block the work forever.
create function public.claim_recovery_tasks(p_limit integer default 25)
returns setof public.recovery_task
language plpgsql security definer set search_path = ''
as $$
begin
  return query
    with leased as (
      update public.payment_operations o
         set next_attempt_at = now() + pg_catalog.make_interval(secs => 60)
       where o.id in (
         select id from public.payment_operations
          where status = 'pending' and next_attempt_at <= now()
          order by next_attempt_at
          limit p_limit
          for update skip locked
       )
      returning o.reservation_id, o.kind, o.idempotency_key, o.attempts
    )
    select l.reservation_id,
           l.kind,
           r.state,
           r.customer_id,
           p.stripe_payment_intent_id,
           l.idempotency_key,
           r.amount_minor,
           r.currency,
           l.attempts
      from leased l
      join public.reservations r on r.id = l.reservation_id
      left join public.payments p on p.reservation_id = l.reservation_id
     -- A quarantined reservation is a human's problem, not a retry candidate.
     where r.state <> 'QUARANTINED';
end;
$$;

-- ---------------------------------------------------------------------------
-- webhook events that were claimed but never finished
-- ---------------------------------------------------------------------------

-- An event left in 'received' means a handler claimed it and died, and Stripe already got
-- its 2xx or will stop retrying eventually. Without this the event is lost silently.
create function public.claim_stuck_events(
  p_limit integer default 25,
  p_min_age_seconds integer default 120,
  p_max_attempts integer default 8
) returns setof public.stripe_events
language plpgsql security definer set search_path = ''
as $$
begin
  return query
    update public.stripe_events e
       set next_attempt_at = now() + pg_catalog.make_interval(secs => 60)
     where e.id in (
       select id from public.stripe_events
        where status in ('received', 'failed')
          and next_attempt_at <= now()
          and received_at <= now() - pg_catalog.make_interval(secs => p_min_age_seconds)
          and attempts < p_max_attempts
        order by next_attempt_at
        limit p_limit
        for update skip locked
     )
    returning e.*;
end;
$$;

-- Events that have exhausted their retries need a person, not another attempt.
create function public.flag_abandoned_events(p_max_attempts integer default 8)
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_count integer;
begin
  with abandoned as (
    update public.stripe_events
       set status = 'failed',
           last_error = coalesce(last_error, '') || ' [abandoned after max attempts]'
     where status in ('received', 'failed')
       and attempts >= p_max_attempts
       -- coalesce matters: `null not like ...` is null, so an event that failed without
       -- an error message would silently never be flagged.
       and coalesce(last_error, '') not like '%[abandoned after max attempts]%'
    returning id, payment_intent_id
  )
  insert into public.audit_logs (actor, action, detail)
  select 'system:reconciler', 'ALERT.event_abandoned',
         pg_catalog.jsonb_build_object('event_id', a.id, 'payment_intent_id', a.payment_intent_id)
    from abandoned a;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- ---------------------------------------------------------------------------
-- reallocation targets
-- ---------------------------------------------------------------------------

create function public.products_with_available_inventory()
returns setof uuid
language sql stable security definer set search_path = ''
as $$
  select distinct u.product_id
    from public.inventory_units u
   where u.state = 'AVAILABLE'
     and exists (
       select 1 from public.waitlist_entries w
        where w.product_id = u.product_id and w.state = 'WAITING'
     );
$$;

-- ---------------------------------------------------------------------------
-- housekeeping
-- ---------------------------------------------------------------------------

-- An operation can outlive the state that needed it -- for example a capture op left
-- pending by a path that finalised through a different route. Without this they are
-- re-leased every minute forever, which buries real work in noise.
create function public.close_settled_operations() returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_count integer;
begin
  update public.payment_operations o
     set status = 'succeeded', completed_at = now(), last_error = 'closed by reconciler'
    from public.reservations r
   where r.id = o.reservation_id
     and o.status = 'pending'
     and (
          (o.kind = 'create_payment_intent' and r.state <> 'CREATING')
       or (o.kind = 'capture'               and r.state <> 'CAPTURING')
       or (o.kind = 'cancel'                and r.state <> 'CLOSING')
     );
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- ---------------------------------------------------------------------------
-- scheduling
-- ---------------------------------------------------------------------------

create extension if not exists pg_cron with schema pg_catalog;
-- pg_net always installs its functions into its own `net` schema regardless of the
-- `with schema` clause, so the cron body below calls net.http_post, not extensions.*.
create extension if not exists pg_net;

-- The worker URL and its shared secret live in Supabase Vault, never in this migration.
-- Populate them once per environment (see README), then the schedule below picks them up.
--
--   select vault.create_secret('http://.../functions/v1/worker', 'queuehold_worker_url');
--   select vault.create_secret('<random>',                       'queuehold_worker_secret');
do $$
begin
  perform cron.unschedule('queuehold-worker');
exception when others then
  null;  -- not scheduled yet
end;
$$;

select cron.schedule(
  'queuehold-worker',
  '* * * * *',
  $cron$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'queuehold_worker_url'),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-worker-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'queuehold_worker_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 20000
  );
  $cron$
);

-- ---------------------------------------------------------------------------
-- grants
-- ---------------------------------------------------------------------------

revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
grant execute on function public.is_admin() to authenticated;
