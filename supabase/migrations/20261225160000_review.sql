-- Phase 6: fixes from the independent review.

-- ---------------------------------------------------------------------------
-- A Stripe event payload carries the PaymentIntent's client_secret, which is a
-- bearer credential for that intent. Nothing in this application reads it from here, and
-- an audit table is the wrong place for a live payment credential. Strip it at the
-- storage boundary so every caller is covered, not just the one we remembered.
-- ---------------------------------------------------------------------------

create or replace function public.claim_stripe_event(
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
  v_payload jsonb;
begin
  if p_livemode then
    raise exception 'live mode events are refused by this application' using errcode = '42501';
  end if;

  v_payload := p_payload #- '{data,object,client_secret}';

  insert into public.stripe_events (id, type, payment_intent_id, livemode, payload, status, attempts)
  values (p_event_id, p_type, p_payment_intent_id, false, v_payload, 'received', 1)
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

-- Remove any secrets already captured by the previous version.
update public.stripe_events
   set payload = payload #- '{data,object,client_secret}'
 where payload #> '{data,object,client_secret}' is not null;

-- ---------------------------------------------------------------------------
-- rate_limits accumulates one row per caller forever. Bounded cleanup, called by the
-- worker, so a long-running deployment does not grow a table nothing ever reads.
-- ---------------------------------------------------------------------------

create function public.prune_rate_limits(p_older_than_seconds integer default 3600)
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_count integer;
begin
  delete from public.rate_limits
   where window_start < now() - pg_catalog.make_interval(secs => p_older_than_seconds);
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.server_now() to authenticated;

-- ---------------------------------------------------------------------------
-- The token-addressed public endpoint returned customer_email, which the purchase page
-- never reads. A private link is a bearer credential: if one is shared, logged by a
-- proxy, or pasted into a support ticket, everything it discloses goes with it. Return
-- only what the page actually renders.
-- ---------------------------------------------------------------------------

drop function public.get_reservation_by_token(text);
drop type public.public_reservation;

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
  customer_name     text
);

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
    v_res.amount_minor, v_res.currency, v_res.expires_at, v_now,
    -- The client secret is withheld unless the reservation is genuinely payable now.
    case when v_eff = 'HELD' then v_pay.client_secret else null end,
    v_pay.status, v_cust.full_name
  )::public.public_reservation;
end;
$$;

revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.server_now() to authenticated;
