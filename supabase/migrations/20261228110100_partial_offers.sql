-- Passing on a partial offer.
--
-- A pass is an expiry the customer asked for early, so it reuses that machinery exactly
-- rather than inventing a second release path: claim under the row lock, cancel the
-- PaymentIntent with the existing `cancel:<reservation_id>` key, and release the jackets
-- only once Stripe confirms. Everything that makes expiry safe -- CLOSING holding the
-- inventory, ambiguity quarantining instead of releasing, the capture/expiry tie-break --
-- applies to a pass unchanged, because it is the same code.
--
-- Two differences at finalisation, both driven by `declined_at`:
--
--   1. The queue entry goes back to WAITING rather than MISSED. `position` is an identity
--      column that is never rewritten, so the original place in line is preserved by
--      doing nothing to it.
--   2. allocation_round is NOT bumped. A pass is the one way inventory becomes available
--      that must not make the passer eligible again -- otherwise the jackets they just
--      declined are offered straight back to them. Restock, expiry and refund all bump it,
--      so any other arrival of stock does make them eligible.
--
-- Decisions taken where the brief leaves room, both the simplest fair reading:
--
--   * **Accepting is paying.** There is no separate accept claim. A partial offer is a
--     live reservation like any other; completing payment accepts it and, per the brief,
--     completes the original request -- the customer leaves the queue with the smaller
--     quantity rather than staying in line for the remainder. The Accept button in the
--     browser reveals the payment form; it is not a state transition, so there is nothing
--     for it to race against.
--   * **Only a partial offer can be passed.** Declining a full offer would be a way to
--     sit at the head of the queue indefinitely, and the brief only describes passing in
--     the partial case. A full offer is taken or left to expire.

alter table public.reservations
  add column declined_at timestamptz;

comment on column public.reservations.declined_at is
  'Set when the customer passed on a partial offer. Distinguishes a declined CLOSING from '
  'an expired one at finalisation: the queue entry returns to WAITING with its original '
  'position, and the product round is not bumped.';

-- THE pass gate. Mirrors claim_reservation_expiry, with the opposite deadline predicate:
-- you may only pass while the offer is still live. At or after expires_at the reservation
-- belongs to expiry and this refuses, so the two can never both act.
create function public.claim_offer_decline(p_reservation_id uuid)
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

  -- Capture claimed, sold, quarantined, or not yet armed: not the customer's to decline.
  if v_res.state <> 'HELD' then
    return next ('not_expirable', p_reservation_id, null, null)::public.expiry_claim;
    return;
  end if;

  -- Only a partial offer can be passed.
  if v_res.quantity >= v_res.quantity_requested then
    return next ('not_partial', p_reservation_id, null, null)::public.expiry_claim;
    return;
  end if;

  -- Past the deadline, expiry owns this reservation. Same strict boundary as capture,
  -- read the other way round.
  if now() >= v_res.expires_at then
    return next ('not_due', p_reservation_id, null, null)::public.expiry_claim;
    return;
  end if;

  select * into v_pay from public.payments p where p.reservation_id = p_reservation_id;
  if not found then
    return next ('not_expirable', p_reservation_id, null, null)::public.expiry_claim;
    return;
  end if;

  update public.reservations
     set state = 'CLOSING', declined_at = now()
   where id = p_reservation_id;

  insert into public.payment_operations as po (reservation_id, kind, idempotency_key, next_attempt_at)
  values (p_reservation_id, 'cancel', v_idem, now() + pg_catalog.make_interval(secs => 60))
  on conflict (reservation_id, kind) do update
    set status = 'pending',
        next_attempt_at = now() + pg_catalog.make_interval(secs => 60),
        attempts = po.attempts + 1;

  insert into public.audit_logs (actor, action, product_id, reservation_id, customer_id, detail)
  values ('customer', 'offer.declined', v_res.product_id, p_reservation_id, v_res.customer_id,
          pg_catalog.jsonb_build_object('quantity', v_res.quantity,
                                        'quantity_requested', v_res.quantity_requested));

  return next ('claimed', p_reservation_id, v_pay.stripe_payment_intent_id, v_idem)::public.expiry_claim;
end;
$$;

-- finalize_cancellation now serves both endings. The release of inventory, the Stripe
-- confirmation requirement and the ambiguity-quarantines rule are untouched.
create or replace function public.finalize_cancellation(
  p_reservation_id uuid,
  p_result text default 'canceled',
  p_detail text default null
) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_res      public.reservations%rowtype;
  v_declined boolean;
  v_round    integer;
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
    -- Inventory stays locked. A timer reaching zero -- or a customer pressing Pass -- is
    -- not a reason to resell a jacket whose authorisation might still capture.
    return public.quarantine_reservation(p_reservation_id,
             coalesce(p_detail, 'stripe_cancel_ambiguous'));
  end if;

  v_declined := v_res.declined_at is not null;

  update public.reservations
     set state = 'EXPIRED', finalized_at = now()
   where id = p_reservation_id;

  update public.reservation_units
     set state = 'RELEASED', released_at = now()
   where reservation_id = p_reservation_id and state = 'HELD';
  update public.inventory_units set state = 'AVAILABLE'
   where id in (select ru.inventory_unit_id from public.reservation_units ru
                 where ru.reservation_id = p_reservation_id and ru.state = 'RELEASED');

  if v_declined then
    -- Back in line, in the place they never left: `position` is an identity column and is
    -- not rewritten. passed_round excludes them from the round their own pass created,
    -- so the jackets they declined are not offered straight back.
    select p.allocation_round into v_round from public.products p where p.id = v_res.product_id;
    update public.waitlist_entries
       set state = 'WAITING', passed_round = v_round
     where id = v_res.waitlist_entry_id;
  else
    update public.waitlist_entries set state = 'MISSED' where id = v_res.waitlist_entry_id;
    -- A lapsed hold is stock arriving from somewhere other than a passer's own decision.
    update public.products set allocation_round = allocation_round + 1 where id = v_res.product_id;
  end if;

  update public.payments
     set status = 'canceled', last_error = p_detail
   where reservation_id = p_reservation_id;

  update public.payment_operations
     set status = 'succeeded', completed_at = now()
   where reservation_id = p_reservation_id and kind = 'cancel';

  insert into public.notifications (customer_id, reservation_id, kind, to_address, subject, body)
  select v_res.customer_id, p_reservation_id,
         case when v_declined then 'offer_declined' else 'reservation_expired' end,
         c.email,
         case when v_declined then 'You passed on this offer'
              else 'Your reservation has expired' end,
         case when v_declined
              then 'You kept your place in the queue. We will be in touch when we can offer '
                   || v_res.quantity_requested::text || '.'
              else 'Your hold has ended and the items have been offered to the next person in line.' end
    from public.customers c where c.id = v_res.customer_id
  on conflict do nothing;

  insert into public.audit_logs (actor, action, product_id, reservation_id, customer_id, detail)
  values (case when v_declined then 'customer' else 'system:expiry' end,
          case when v_declined then 'offer.passed' else 'reservation.expired' end,
          v_res.product_id, p_reservation_id, v_res.customer_id,
          pg_catalog.jsonb_build_object('detail', p_detail, 'quantity', v_res.quantity));

  return case when v_declined then 'declined' else 'expired' end;
end;
$$;

revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.server_now() to authenticated;
