-- A capture key that is right for a replay is wrong for a retry.
--
-- `capture:<reservation_id>` never changed. That is correct for the case it was designed
-- for -- an AMBIGUOUS result, where replaying the same key is what stops a second charge.
-- It is wrong for the other case the state machine deliberately supports.
--
-- release_capture_claim exists to hand a reservation back to HELD after a DEFINITE
-- failure so the customer can try again while time remains. But Stripe stores the status
-- code and body of the first response for a key and replays it on reuse, errors
-- included. So the second, legitimate capture presented the key that had already
-- answered with a failure, and got that failure back instead of a capture. Every
-- subsequent attempt replayed it too, until the hold lapsed and the jacket went to the
-- next person in line.
--
-- Reproducible shape: the browser asks for capture before Stripe.js has authorised the
-- card -- Stripe answers 400 `payment_intent_unexpected_state`, which rethrow() in
-- stripe-provider.ts classifies as definite -- and the customer then pays properly with
-- twenty minutes left and can never complete.
--
-- The fix is in the key, not the state machine, which already separates the two cases:
-- release_capture_claim (definite, retry allowed) rotates the key, defer_payment_operation
-- (ambiguous, replay required) leaves it alone. The stored key is now the single source
-- of truth -- claim_payment_capture reads it back rather than recomputing it, and
-- claim_recovery_tasks already returns it from the row -- so a rotation reaches every
-- path that captures.
--
-- Not fixed by refusing the early claim: payments.status is only as fresh as the last
-- webhook, and the browser calls `pay` immediately after confirmPayment, usually before
-- amount_capturable_updated has landed. Gating the claim on a stored status would refuse
-- the primary success path.

-- THE capture gate. Succeeds only while now() < expires_at, strictly.
-- At or after expires_at this returns 'expired' and expiration owns the jacket.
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
    -- The key in flight, not a recomputed one: a previous definite failure may have
    -- rotated it, and whoever is mid-capture is using the stored value.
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

  -- First claim seeds the key; a re-claim keeps whatever is stored, because a rotation
  -- after a definite failure must survive into the next attempt.
  insert into public.payment_operations as po (reservation_id, kind, idempotency_key, next_attempt_at)
  values (p_reservation_id, 'capture', 'capture:' || p_reservation_id::text,
          now() + pg_catalog.make_interval(secs => 60))
  on conflict (reservation_id, kind) do update
    set status = 'pending',
        next_attempt_at = now() + pg_catalog.make_interval(secs => 60),
        attempts = po.attempts + 1
  returning po.idempotency_key into v_idem;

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
create or replace function public.release_capture_claim(p_reservation_id uuid, p_reason text)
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
    -- Time remains, so there will be another attempt, and it is a NEW request to Stripe
    -- rather than a replay of this failed one. Reusing the key would answer it with this
    -- failure. attempts is monotonic -- claim_payment_capture increments it on every
    -- re-claim -- so successive rotations cannot collide.
    update public.payment_operations
       set idempotency_key = 'capture:' || p_reservation_id::text || ':' || (attempts + 1)::text
     where reservation_id = p_reservation_id and kind = 'capture';

    update public.reservations set state = 'HELD', failure_code = p_reason where id = p_reservation_id;
    insert into public.audit_logs (actor, action, reservation_id, customer_id, detail)
    values ('system:payments', 'capture.released_to_held', p_reservation_id, v_res.customer_id,
            pg_catalog.jsonb_build_object('reason', p_reason));
    return 'released_to_held';
  end if;

  -- Out of time while we were capturing. The PaymentIntent still needs cancelling, and
  -- there is no further capture attempt, so the key is left as it is.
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

-- Supabase's default privileges grant EXECUTE on a newly created function to anon and
-- authenticated, so every migration that adds one re-asserts the whole block.
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.server_now() to authenticated;
