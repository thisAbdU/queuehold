-- Phase 2: webhook idempotency, payment status reconciliation, notification delivery.

create type public.payment_resolution as (
  reservation_id    uuid,
  reservation_state public.reservation_state,
  customer_id       uuid,
  amount_minor      integer,
  currency          text,
  expires_at        timestamptz,
  payment_status    public.payment_status,
  server_now        timestamptz
);

-- ---------------------------------------------------------------------------
-- Stripe event intake
-- ---------------------------------------------------------------------------

-- Records an event and says whether this caller should do the work.
--
-- 'duplicate' is returned ONLY once the event's effects are already committed
-- (status processed/ignored). An event that was received but never finished is handed
-- back out as 'claimed', so a crashed handler does not silently swallow a webhook.
--
-- Note the deliberate limit: this prevents repeated *work*, not repeated *effects*.
-- Twenty simultaneous deliveries can all claim, because the claim commits before the
-- Stripe call. Repeated effects are prevented one level down, by the reservation state
-- machine and the Stripe idempotency keys, which is where the real guarantee belongs.
create function public.claim_stripe_event(
  p_event_id text,
  p_type text,
  p_payment_intent_id text,
  p_livemode boolean,
  p_payload jsonb
) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_status public.stripe_event_status;
begin
  if p_livemode then
    raise exception 'live mode events are refused by this application' using errcode = '42501';
  end if;

  insert into public.stripe_events (id, type, payment_intent_id, livemode, payload, status, attempts)
  values (p_event_id, p_type, p_payment_intent_id, false, p_payload, 'received', 1)
  on conflict (id) do nothing;

  if found then
    return 'claimed';
  end if;

  select status into v_status from public.stripe_events where id = p_event_id for update;
  if v_status in ('processed', 'ignored') then
    return 'duplicate';
  end if;

  update public.stripe_events
     set status = 'received', attempts = attempts + 1
   where id = p_event_id;
  return 'claimed';
end;
$$;

create function public.mark_stripe_event(
  p_event_id text,
  p_status public.stripe_event_status,
  p_error text default null
) returns text
language plpgsql security definer set search_path = ''
as $$
begin
  update public.stripe_events
     set status = p_status,
         last_error = p_error,
         processed_at = case when p_status in ('processed', 'ignored') then now() else processed_at end
   where id = p_event_id;
  return case when found then 'marked' else 'not_found' end;
end;
$$;

-- ---------------------------------------------------------------------------
-- resolving a Stripe object back to our own records
-- ---------------------------------------------------------------------------

-- A webhook names a PaymentIntent. This is the ONLY way that name becomes a reservation:
-- by matching our own payments row. Event metadata is never consulted. An unknown
-- PaymentIntent returns nothing and the event is ignored rather than trusted.
create function public.resolve_payment_intent(p_payment_intent_id text)
returns setof public.payment_resolution
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_pay public.payments%rowtype;
  v_res public.reservations%rowtype;
begin
  select * into v_pay from public.payments p where p.stripe_payment_intent_id = p_payment_intent_id;
  if not found then
    return;
  end if;
  select * into v_res from public.reservations r where r.id = v_pay.reservation_id;

  return next (
    v_res.id, v_res.state, v_res.customer_id, v_res.amount_minor, v_res.currency,
    v_res.expires_at, v_pay.status, now()
  )::public.payment_resolution;
end;
$$;

-- Non-financial status movement (authorised, failed, canceled-at-Stripe). Never touches
-- inventory and never moves a succeeded payment: that one is terminal.
create function public.record_payment_status(
  p_reservation_id uuid,
  p_payment_intent_id text,
  p_status public.payment_status,
  p_event_id text default null,
  p_error text default null
) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_pay public.payments%rowtype;
begin
  select * into v_pay from public.payments p where p.reservation_id = p_reservation_id for update;
  if not found then return 'not_found'; end if;
  if v_pay.stripe_payment_intent_id is distinct from p_payment_intent_id then
    return 'payment_intent_mismatch';
  end if;
  if v_pay.status = 'succeeded' then
    return 'already_succeeded';
  end if;

  update public.payments
     set status = p_status,
         last_event_id = coalesce(p_event_id, last_event_id),
         last_error = p_error
   where reservation_id = p_reservation_id;

  insert into public.audit_logs (actor, action, reservation_id, detail)
  values ('stripe:webhook', 'payment.status_recorded', p_reservation_id,
          pg_catalog.jsonb_build_object('status', p_status, 'event_id', p_event_id, 'error', p_error));

  return 'recorded';
end;
$$;

-- ---------------------------------------------------------------------------
-- durable notification delivery
-- ---------------------------------------------------------------------------

create function public.claim_pending_notifications(p_limit integer default 50)
returns setof public.notifications
language plpgsql security definer set search_path = ''
as $$
begin
  return query
    update public.notifications n
       set status = 'pending'
     where n.id in (
       select id from public.notifications
        where status = 'pending'
        order by created_at
        limit p_limit
        for update skip locked
     )
    returning n.*;
end;
$$;

create function public.record_notification_delivery(
  p_notification_id uuid,
  p_status public.notification_status,
  p_delivery text,
  p_provider_message_id text default null,
  p_error text default null
) returns text
language plpgsql security definer set search_path = ''
as $$
begin
  update public.notifications
     set status = p_status,
         delivery = p_delivery,
         provider_message_id = p_provider_message_id,
         last_error = p_error,
         sent_at = case when p_status in ('sent', 'simulated') then now() else sent_at end
   where id = p_notification_id;
  return case when found then 'recorded' else 'not_found' end;
end;
$$;

-- ---------------------------------------------------------------------------
-- bounded retry for in-flight external operations
-- ---------------------------------------------------------------------------

-- An ambiguous Stripe result must not release inventory and must not retry forever.
-- Backs the operation off exponentially and reports 'exhausted' once the caller should
-- stop retrying and quarantine instead.
create function public.defer_payment_operation(
  p_reservation_id uuid,
  p_kind public.operation_kind,
  p_error text,
  p_max_attempts integer default 6
) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_op public.payment_operations%rowtype;
begin
  select * into v_op from public.payment_operations o
   where o.reservation_id = p_reservation_id and o.kind = p_kind
   for update;
  if not found then return 'not_found'; end if;

  if v_op.attempts + 1 >= p_max_attempts then
    update public.payment_operations
       set attempts = v_op.attempts + 1, status = 'failed', last_error = p_error
     where id = v_op.id;
    insert into public.audit_logs (actor, action, reservation_id, detail)
    values ('system:reconciler', 'ALERT.operation_exhausted', p_reservation_id,
            pg_catalog.jsonb_build_object('kind', p_kind, 'attempts', v_op.attempts + 1, 'error', p_error));
    return 'exhausted';
  end if;

  update public.payment_operations
     set attempts = v_op.attempts + 1,
         last_error = p_error,
         -- 5s, 10s, 20s, 40s, 80s, capped at 5 minutes.
         next_attempt_at = now() + pg_catalog.make_interval(
           secs => least(300, (2 ^ v_op.attempts)::integer * 5))
   where id = v_op.id;
  return 'retry';
end;
$$;

-- ---------------------------------------------------------------------------
-- grants (each migration that adds functions must re-assert these)
-- ---------------------------------------------------------------------------

-- Is this auth user an administrator? Called by Edge Functions under the service role,
-- after Supabase Auth has verified the caller's JWT.
create function public.is_admin_user(p_user_id uuid) returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (select 1 from public.admin_users a where a.user_id = p_user_id);
$$;

-- anon ends up with ZERO privileges: no table grants and no executable functions. The
-- public purchase page reaches the database only through a rate-limited Edge Function
-- running as service_role. is_admin stays executable by authenticated because the RLS
-- policies evaluate it as the calling role.
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
grant execute on function public.is_admin() to authenticated;
