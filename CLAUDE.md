# CLAUDE.md — QueueHold engineering rules

Non-negotiable. If a change violates one of these, the change is wrong.

## Money

1. **Authorization is not a sale.** A `requires_capture` PaymentIntent is a hold, nothing more.
   Only a committed `payments` row with `status='succeeded'` means the jacket is sold.
2. **The browser never decides anything financial.** No client call marks a reservation paid,
   expired, or captured. Clients may only *request* that the server re-evaluate state.
3. **Server-side price.** Amount and currency come from `products`, never from a request body.
   Every webhook and capture path re-verifies amount + currency + reservation ownership.
4. **Metadata is a hint, never authority.** Resolve `payment_intent.id` against our own
   `payments` table. If it is unknown, the event is rejected, not trusted.
5. **Never create a second PaymentIntent for a reservation.** Recovery searches Stripe for the
   existing one (stable idempotency key / `search`), it does not blindly re-create.
6. **Refunds are not an overselling control.** If we would have to refund, the design is broken.
7. **Test mode only.** Startup refuses any key not matching `sk_test_` / `pk_test_`, and every
   webhook event must have `livemode === false`.

## Concurrency

8. **Invariants live in Postgres**, as constraints and partial unique indexes — not as
   TypeScript `if` statements. A TS check is a UX nicety on top of a DB guarantee.
9. **Every state transition is a single `SECURITY DEFINER` SQL function**, atomic, taking
   `FOR UPDATE` row locks in a fixed order (product → inventory_unit → reservation → waitlist)
   to avoid deadlocks.
10. **No Stripe HTTP call inside an open transaction.** Pattern is always:
    `claim (tx) → call Stripe (no tx) → finalize (tx)`. Each claim is recorded in
    `payment_operations` before the external call so a crash is recoverable.
11. **Authoritative time is `now()` in the database.** Never `Date.now()`, never a client
    timestamp, never a webhook's `created` field for deadline decisions.
12. **Deadline rule:** a capture claim succeeds iff `now() < reservations.expires_at`.
    At or after `expires_at`, capture is refused and expiration wins. Exactly-at is expiration.
13. **Inventory is released only after the payment outcome is known.** A timer reaching zero is
    not sufficient. Ambiguous Stripe results leave the unit `QUARANTINED`.

## Webhooks

14. Verify the signature against the **raw body** (`await req.text()`), with
    `constructEventAsync` + `Stripe.createSubtleCryptoProvider()` (Deno's WebCrypto is async).
15. Insert the event id into `stripe_events` **first**; a duplicate insert returns 200 and does
    no work. Return 2xx only after effects are committed or durably queued for retry.
16. Handle *different events about the same PaymentIntent*, not just repeat deliveries of one id.
17. Unknown/irrelevant events: record and 200. Invalid signature: 400, no record.

## Security

18. RLS deny-by-default on every table. Anonymous clients get **zero** direct table access;
    the public purchase page reads through a `SECURITY DEFINER` RPC keyed by the reservation token.
19. `service_role` keys, Stripe secret keys, and webhook secrets exist only in Edge Function env.
    Never in the Vite bundle, never in a migration, never in git.
20. Purchase tokens are 32 bytes of CSPRNG, stored hashed where practical, never logged, never
    in a dashboard reachable without auth, and pages carry `referrer-policy: no-referrer`.
21. Every `SECURITY DEFINER` function sets `search_path = ''` and schema-qualifies all names.
    `REVOKE EXECUTE ... FROM public` on all privileged functions; grant explicitly.
22. Logs never contain card data, full tokens, secrets, or synthetic customer emails beyond a
    masked form.

## Process

23. All schema changes are committed SQL migrations. No manual dashboard edits.
24. Concurrency claims require tests against a **real local Postgres with separate connections**.
    A mocked-DB test proves nothing about races and may not be cited as evidence.
25. `docs/TEST-RESULTS.md` records only commands that were actually executed. Unrun = "not run".
26. `docs/AI-REVIEW.md` records only real, reproduced defects, with honest attribution of who
    found them. No invented bugs.
27. Default reservation TTL is 30 minutes. A shortened TTL is config-only, server-side, and
    tests must still assert the 30-minute default.
