# Test execution evidence

Only commands that were actually executed appear here, with their real output. Anything not
run is listed under *Not yet run* and is never described as passing.

## Environment

| | |
|---|---|
| Date of execution | 2026-12-25 |
| OS | Linux 7.0.0-44-generic (x86_64) |
| Node | v22.23.2 |
| npm | 10.9.8 |
| Supabase CLI | 2.54.11 |
| Database | PostgreSQL 17.6, local Supabase stack via Docker 29.8.1 |
| Vitest | 2.1.9 |

Tests run against a **real local PostgreSQL instance** over **separate client connections**.
No database is mocked anywhere in this suite.

---

## Phase 1 — database and allocation

### Type checking

```
$ npx tsc --noEmit
(no output, exit 0)
```

### Database integration suite

```
$ npm run test:db

 RUN  v2.1.9 /home/abdu/Documents/queuehold

 ✓ tests/db/lifecycle.test.ts  (21 tests) 1035ms
 ✓ tests/db/invariants.test.ts (18 tests)  660ms
 ✓ tests/db/deadline.test.ts   (15 tests)  916ms
 ✓ tests/db/allocation.test.ts (11 tests)  730ms

 Test Files  4 passed (4)
      Tests  65 passed (65)
   Duration  3.95s
```

**65 passed · 0 failed · 0 skipped.**

### What the suite actually proves

| area | file | evidence |
|---|---|---|
| Constraint-level invariants | `invariants.test.ts` | 18 tests writing **directly to tables as superuser**, bypassing all application code. Second allocation of a jacket, second sale of a jacket, second live reservation per customer, second PaymentIntent per reservation, duplicate intent id across reservations, live-mode payment, live-mode event, duplicate event id, held-without-deadline, over-capture, partial-capture-marked-succeeded, non-positive price, mis-cased currency. |
| Token handling | `invariants.test.ts` | Reservation stores only the SHA-256; the plaintext appears nowhere in the row. Tokens are 64 hex chars. |
| Access control | `invariants.test.ts` | `anon` holds zero table grants; RLS enabled on all 12 tables; exactly two functions executable by `anon`; all 13 SECURITY DEFINER functions pin `search_path = ''`. |
| FIFO correctness | `allocation.test.ts` | 50 waiting, 3 restocked → positions 1–3 get them, position 4 stays `WAITING`, 47 still waiting. |
| **50-way allocation race** | `allocation.test.ts` | **50 separate PostgreSQL connections** calling `allocate_available_inventory` simultaneously against 3 jackets → exactly 3 reservations, 3 distinct units, 3 distinct customers, and they are still the first three in line. |
| Concurrent restock | `allocation.test.ts` | 10 concurrent `restock_inventory` calls → 10 units, 10 distinct customers, no serial collision. |
| **Exact deadline** | `deadline.test.ts` | Capture 1 ms before → `claimed`. Exactly at → `expired`. 1 ms after → `expired`. Mirrored for expiry. A further test asserts the two predicates can never both succeed at the same instant. Boundaries are exact, not timed: the deadline is set relative to `now()` **inside the same transaction** as the claim, so no sleeps are involved. |
| Capture vs expiry race | `deadline.test.ts` | Two open transactions contending for one row lock, in both orders. Capture-first → expiry returns `not_expirable` and the jacket stays `HELD`. Expiry-first → capture returns `expired`. |
| Duplicate capture claims | `deadline.test.ts` | 20 simultaneous connections → exactly 1 `claimed`, 19 `already_claimed`, 1 capture operation row. |
| Multi-worker expiry | `deadline.test.ts` | 5 concurrent workers over 3 due reservations → each claimed exactly once, 3 cancel operations. A second worker **skips** locked rows rather than blocking. A `SOLD` reservation is never swept. |
| Sale finalisation | `lifecycle.test.ts` | Sale recorded atomically across reservation, payment, jacket and queue entry. Repeated confirmation → `already_sold`, one payment row, one sale. Wrong amount and wrong currency → quarantine, not sale. PaymentIntent belonging to another reservation → rejected with no state change. |
| Expiry and reassignment | `lifecycle.test.ts` | A timer reaching zero does **not** release the jacket — `CLOSING` holds it until cancellation is confirmed. Once confirmed, the jacket goes to waitlist position 4. An ambiguous cancellation quarantines the jacket and it is **not** reallocated. |
| Capture-after-expiry-claim | `lifecycle.test.ts` | Succeeds while `CLOSING` → sale honoured (the jacket had not been released) + `ALERT.sale_after_expiry_claim`, and the pending cancel is stood down. Succeeds while `EXPIRED` → quarantine + `ALERT.unexpected_capture`. |
| Retry without double charge | `lifecycle.test.ts` | Capture failure with time remaining returns the reservation to `HELD`; the retry reuses the same PaymentIntent and there is still exactly one payment row. |
| Activation safety | `lifecycle.test.ts` | A different PaymentIntent is refused (`payment_intent_mismatch`). Replaying the same one does **not** restart the 30-minute clock. Live mode raises. |
| Fourth sale | `lifecycle.test.ts` | Three jackets, three sales → nothing left to allocate, captured total is exactly 3 × 18900, 47 still waiting. |
| Public token lookup | `lifecycle.test.ts` | Live reservation returns its client secret; a reservation past its deadline reports `EXPIRED` **on read** even with no worker running, and the secret is withheld. Unknown and malformed tokens return nothing. |

---

## Phase 2 — Stripe integration

### Full suite

```
$ npx tsc --noEmit
(no output, exit 0)

$ npm test

 RUN  v2.1.9 /home/abdu/Documents/queuehold

 ✓ tests/db/lifecycle.test.ts     (21 tests)  936ms
 ✓ tests/stripe/recovery.test.ts  (13 tests)  691ms
 ✓ tests/stripe/webhook.test.ts   (19 tests) 1019ms
 ✓ tests/db/invariants.test.ts    (19 tests)  765ms
 ✓ tests/stripe/payments.test.ts  (14 tests)  815ms
 ✓ tests/db/deadline.test.ts      (15 tests)  983ms
 ✓ tests/db/allocation.test.ts    (11 tests)  836ms

 Test Files  7 passed (7)
      Tests  112 passed (112)
   Duration  7.17s
```

**112 passed · 0 failed · 0 skipped.** (65 from Phase 1, 46 new, +1 Phase 1 test split.)

### Classification of the new tests

| label | meaning |
|---|---|
| **[real-stripe]** | executed against Stripe's test-mode API. **None yet — Phase 5.** |
| **[simulated]** | executed against a fault-injecting provider that mimics Stripe, including idempotency-key replay. `payments.test.ts`, `recovery.test.ts`. |
| **[real-crypto]** | signature tests using Stripe's own `generateTestHeaderString` / `constructEventAsync`. Not mocked — real HMAC over real bodies. `webhook.test.ts`. |

Every one runs the **shipped** orchestration code against **real local PostgreSQL**. Only
the HTTP transport to Stripe is substituted.

### Payment tests — `tests/stripe/payments.test.ts` (14)

| scenario | assertion |
|---|---|
| One PaymentIntent per reservation, manual capture | 3 intents for 3 reservations, metadata links back, price is the server's |
| The 30-minute clock | `expires_at − activated_at` is exactly 1800s |
| Replayed allocation | `createIntent` called 6 times, **3 intents exist** — the idempotency key holds |
| Successful authorise + capture | 1 sold, 18900 captured |
| Repeated confirmations (×5) | 5 × `sold`, captured total still 18900 |
| **Two checkout tabs confirming simultaneously** | both report `sold`, exactly one capture, one payment row |
| Failed card, then retry | reservation stays `HELD`, retry uses the **same** intent, 1 payment row, 18900 captured once |
| Provider reports a different captured amount | quarantined, **0 sold, 0 captured** |
| Provider reports a different currency | quarantined, 0 sold |
| PaymentIntent belonging to another reservation | `payment_intent_mismatch`, nothing moves |
| Capture after the deadline | refused, then the hold is **voided** — captured total 0, jacket returned to the pool |
| Expiry arriving after a sale | `not_expirable`, `cancelIntent` never called |
| Capture completing during `CLOSING` | sale honoured, `ALERT.sale_after_expiry_claim` |
| Whole scenario | 3 sold, 3 × 18900 captured, nothing left to allocate |

### Webhook tests — `tests/stripe/webhook.test.ts` (19)

Signature handling, with real HMAC:

- correctly signed payload accepted
- forged signature rejected
- signature made with a **different secret** rejected
- body **modified after signing** rejected
- signature **outside the tolerance window** rejected
- missing header rejected

Event handling:

- live-mode event refused, and **nothing is stored**
- unknown PaymentIntent ignored, not trusted
- `amount_capturable_updated` captures (the backup path) → 1 sold
- `payment_failed` leaves the reservation `HELD` and the jacket held
- `canceled` while `CLOSING` releases the jacket
- unhandled event types recorded as `ignored`

Financial authority:

- event claiming a different **amount** → quarantined, 0 sold, 0 captured
- event claiming a different **currency** → quarantined, 0 sold

Idempotency:

- redelivered event id → `duplicate`, capture count unchanged
- **20 simultaneous deliveries across 20 connections** → exactly 1 sale, 18900 captured once
- `amount_capturable_updated` then `succeeded` → one sale
- the same two events **out of order** → one sale
- a failed event leaves a fresh event for the same intent able to succeed

### Failure recovery tests — `tests/stripe/recovery.test.ts` (13)

The fake provider's `lost` fault is the important one: the call **takes effect** and the
response is then thrown away. Each test asserts money moved and inventory position, not
return codes.

| injected failure | asserted outcome |
|---|---|
| PaymentIntent created, response lost | existing intent adopted — **3 intents, not 4** |
| ...and the lookup fails too | reservation stays `CREATING`, operation `pending`, jacket **not** released |
| Recovery replays the idempotency key | same intent returned, still 3, 1 payment row |
| A rogue second intent offered for a reservation | `payment_intent_mismatch`, not adopted |
| **Capture succeeds, response lost** | money moved but 0 sold; reconciliation records the sale with **1 capture total** |
| **Capture succeeds, finalising transaction fails** | same: recovered, `captureIntent` called once |
| Capture outcome unknown + deadline passes | expiry returns `not_expirable`; jacket **not** reallocated |
| Capture ambiguity exhausts its retries | `QUARANTINED`, jacket withheld, `ALERT.operation_exhausted` |
| Cancel succeeds, response lost | stays `CLOSING` (jacket held), retry completes, jacket released |
| Cancel never resolves | quarantined, jacket **not** reallocated |
| Cancel refused because the capture already won | sale honoured, 1 sold, 18900 captured |
| Temporary provider outage | retry succeeds, 1 capture, 1 sale |
| **Mixed failures across all three jackets** | 3 sold, exactly 3 × 18900 captured, 3 intents, 3 payment rows |

### Edge Functions executed under the real Deno runtime

Not a test file — a manual probe, run on 2026-12-25 against
`supabase functions serve` (supabase-edge-runtime 1.69.15, Deno 2.1.4). Recorded because it
is the only evidence so far that the functions *load and run* under Deno, that the
`deno.json` import map resolves `npm:stripe` and `npm:@supabase/supabase-js`, and that
signature verification works on Deno's async WebCrypto.

```
GET  /checkout?token=<valid>      → 200, reservation JSON, no client_secret while CREATING
GET  /checkout?token=nope         → 400 {"error":"invalid_token"}
GET  /checkout?token=aaaa…(64)    → 404 {"error":"not_found"}
     response headers             → referrer-policy: no-referrer
                                    cache-control: no-store, private

POST /stripe-webhook  forged sig  → 400 {"error":"invalid_signature"}
POST /stripe-webhook  no sig      → 400 {"error":"invalid_signature"}
POST /stripe-webhook  valid sig   → 200 {"received":true,"status":"ignored",
                                         "detail":"unknown_payment_intent"}
POST /stripe-webhook  redelivered → 200 {"received":true,"status":"duplicate"}
     stripe_events row            → status=ignored, attempts=1  (not re-processed)

POST /admin-restock   no auth     → 401 {"error":"unauthorized"}
POST /admin-restock   anon key    → 401 {"error":"unauthorized"}   ← a valid JWT is not authorisation
POST /pay             bad token   → 400 {"error":"invalid_token"}
```

---

## Not yet run

**Not claimed to pass anywhere:**

- **Real Stripe test-mode verification.** No call has been made to `api.stripe.com`. Nothing
  in this repository has yet proven that a real PaymentIntent is created, authorised,
  captured or cancelled. The Stripe CLI is not installed on this machine. Phase 5.
- **Stripe-forwarded webhooks** (`stripe listen`). The signature path is verified with real
  HMAC and the endpoint is verified under Deno, but no event has arrived from Stripe itself.
- Scheduled expiry worker execution — Phase 3, not written.
- Playwright browser tests — Phase 4, not written.
- Lint and GitHub Actions CI — Phase 5, not written.
- Real email delivery via Resend — the adapter exists; only the simulated branch has run.
