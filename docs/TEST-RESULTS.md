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
| Vitest | 2.1.9 for Phases 1–3; upgraded to 5.1.2 with the Vite 8 / React 19 toolchain in Phase 4. Every output below is quoted from the run that produced it, so the banner version changes mid-document. |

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
| Access control | `invariants.test.ts` | `anon` holds zero table grants; RLS enabled on all 12 tables; `anon` can execute **no function at all** (the Phase 1 grant on `get_reservation_by_token` was removed in Phase 6 — nothing used it, the page always went through the `checkout` Edge Function); every SECURITY DEFINER function pins `search_path = ''`. |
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

## Phase 3 — expiration and recovery worker

```
$ npx tsc --noEmit
(no output, exit 0)

$ npm test

 Test Files  8 passed (8)
      Tests  129 passed (129)
   Duration  7.29s
```

**129 passed · 0 failed · 0 skipped.** (16 new in `tests/stripe/worker.test.ts`, plus the
migration-hygiene test in `invariants.test.ts`.)

### Worker tests — `tests/stripe/worker.test.ts` (16)

| scenario | assertion |
|---|---|
| Nothing due | no claims, no reallocation, no errors |
| A lapsed reservation | authorisation **voided not captured**, jacket released, position 4 offered and armed — 4 intents exist |
| Notifications | delivered and marked `simulated`, never conflated with `live` |
| **PAYS IN TIME** | confirmed 1 ms before the deadline → `SOLD`, 18900 captured; the worker then claims nothing |
| **PAYS TOO LATE** | confirmed 1 ms after → refused, hold **canceled**, 0 captured, jacket to position 4 |
| Lost PaymentIntent-creation response | worker arms it on the next pass, **3 intents not 4**, 3 payment rows |
| Lost capture response | worker records the sale, `captureIntent` called **once** |
| Lost cancel response | stays `CLOSING` with the jacket held; next pass completes and reallocates |
| Capture outcome unknown + deadline passed | `CAPTURING` is not expirable; jacket **not** reallocated |
| Stale operation | closed by `close_settled_operations` |
| Webhook event whose handler died | replayed → sale recorded, event marked `processed` |
| Already-processed event | not replayed, capture count unchanged |
| Event out of retries | `ALERT.event_abandoned` raised once, **not** re-raised next pass |
| **4 concurrent workers, 3 lapsed reservations** | exactly 3 cancellations, 3 reallocations, 0 duplicates, queue reads `MISSED MISSED MISSED OFFERED OFFERED OFFERED` |
| **4 workers sweeping while a buyer captures** | exactly 1 sale, 18900 captured once, 3 jackets accounted for (1 SOLD, 2 HELD), none lost |
| Stage isolation | a broken notification stage still releases inventory and reallocates |

**Stability.** The concurrency suite was run **8 consecutive times: 8 clean, 0 failures.**
It was flaky before the operation lead-time fix, and that flakiness was investigated rather
than retried away — see the Phase 3 notes in `docs/AI-REVIEW.md`.

### Scheduling verified end to end

Not a test file — a live run on 2026-12-25 proving the whole chain, because a cron job that
silently fails every minute looks identical to one that works.

```
$ psql -c "select vault.create_secret('http://kong:8000/functions/v1/worker', 'queuehold_worker_url')"
$ psql -c "select vault.create_secret('<secret>', 'queuehold_worker_secret')"

cron.job_run_details:
  jobid 1  failed     15:51:00   ERROR: function extensions.http_post(...) does not exist
  jobid 2  succeeded  15:52:00                                   ← after the schema fix

edge runtime log:
  15:52:00.025  serving the request with supabase/functions/worker
  15:52:02.825  {"fn":"worker","event":"worker.pass_complete","expired":0,"reallocated":0,"errors":0}

net._http_response:
  id 1   status_code 200
```

Endpoint authentication, verified by request:

```
POST /worker  no secret      → 401 {"error":"unauthorized"}
POST /worker  wrong secret   → 401 {"error":"unauthorized"}
POST /worker  correct secret → 200 {"expirations":{...},"recovery":{...},"errors":[]}
```

### Environment note

`supabase db reset` intermittently prints `Error status 502` during its container-restart
step on this machine. All five migrations apply (confirmed in
`supabase_migrations.schema_migrations`), every container reports healthy, and the suite
runs green. It is a local CLI artifact, not a project failure, and is recorded here so it
is not mistaken for one.

---

## Phase 4 — frontend

```
$ npx tsc --noEmit          # now actually covering src/ -- see AI-10
(no output, exit 0)

$ npm test
 Test Files  8 passed (8)
      Tests  129 passed (129)

$ npx playwright test
  17 passed
   3 skipped    ([real-stripe], gated on E2E_REAL_STRIPE)
```

### Browser tests — `tests/e2e/` (17 run, 3 gated)

Run against the real stack: Vite, the Supabase Edge Functions, and real PostgreSQL.

**`admin.spec.ts` (8)**

| scenario | assertion |
|---|---|
| Sign in | wrong password rejected with no dashboard access; right password admitted |
| Opening state | 0 jackets, 50 waiting, empty-state copy shown |
| Restock allocation | exactly 3 reservation rows, to queue positions 1–3; position 4 absent; waiting drops to 47 |
| Countdown | live reservation shows a ~30 minute window |
| Demonstration inbox | token **masked by default**, absent from the DOM until revealed; reveal, copy and open all work |
| Activity log | 1 `inventory.restocked`, 3 `reservation.allocated`, 3 `reservation.activated` |
| **Realtime** | a sale finalised server-side appears on an already-open dashboard **without a reload** |
| **Reassignment** | an expired-and-released jacket shows position 4 holding it, still 3 reserved |

**`checkout.spec.ts` (9)**

| scenario | assertion |
|---|---|
| Malformed link | rejected without a database lookup |
| Unknown 64-hex link | "This link is not valid" |
| Live reservation | product, server-side price, countdown — and the countdown **changes** between reads |
| **Lapsed, worker not running** | stored state is still `HELD`, page reports *ended*, **no payment form rendered** |
| Completed purchase | confirmation, amount, no payment form |
| Quarantined | plain-language explanation, "nothing further will be charged" |
| Still preparing | waits, offers no payment form |
| **No secrets in the browser** | no `sk_*`/`sb_secret_*`/`whsec_*`-shaped value and no `service_role` claim in any script served |
| Referrer | `no-referrer` policy present so a private link cannot leak |

**`payment.spec.ts` (3) — `[real-stripe]`, SKIPPED**

Restock → pay `4242…` → confirm exactly one capture; a declined `4000…0002` leaving the
reservation payable with no second intent; an expired link that cannot take money with a
valid card. These are **gated behind `E2E_REAL_STRIPE=1`** so they cannot pass by
accident. **They have not been run.**

### Production bundle inspection

```
$ npm run build
dist/assets/index-*.js   479.13 kB │ gzip: 137.54 kB

$ grep -oE "sk_test_[A-Za-z0-9_]+|sb_secret_[...]|service_role|whsec_[...]" dist/assets/*.js
(no matches)

$ grep -oE "sb_publishable_[A-Za-z0-9_-]+|pk_test_[A-Za-z0-9_]+" dist/assets/*.js
pk_test_…            ← publishable, expected
sb_publishable_…     ← publishable, expected
```

### RLS boundary, over real HTTP

```
admin JWT  GET /rest/v1/reservations        → 200 []
admin JWT  POST /rest/v1/rpc/server_now     → 200 "2026-12-25T16:06:41Z"
anon key   GET /rest/v1/reservations        → 42501 permission denied for table reservations
anon key   GET /rest/v1/notifications       → 42501 permission denied for table notifications
```

Anonymous callers are refused at the **grant** level, before RLS is even consulted.

---

## Phase 5 — verification

### Static checks

```
$ npm run lint       # ESLint + typescript-eslint
(clean)

$ npm run typecheck  # TypeScript strict, covering src/, tests/ and _shared/
(clean)

$ npm run build
dist/assets/index-*.js   479 kB │ gzip: 137 kB
```

### Full suites

```
$ npm test
 Test Files  8 passed (8)
      Tests  129 passed (129)

$ npx playwright test
  20 passed
   3 skipped   ([real-stripe])
```

### Real Stripe — webhook path **VERIFIED**

Executed 2026-12-26 against Stripe test mode, account `acct_1TSjNC1CsaSHpF8D`,
API version `2026-04-22.dahlia`, Stripe CLI 1.57.0. Events originated at Stripe and were
signed by Stripe — nothing here is simulated.

```
$ stripe listen --events payment_intent.amount_capturable_updated,payment_intent.succeeded,\
    payment_intent.payment_failed,payment_intent.canceled,payment_intent.created \
    --forward-to http://127.0.0.1:54321/functions/v1/stripe-webhook

$ stripe trigger payment_intent.succeeded
Trigger succeeded!

stripe listen:
  --> payment_intent.succeeded [evt_…]
  --> payment_intent.created   [evt_…]
  <-- [200] POST http://127.0.0.1:54321/functions/v1/stripe-webhook
  <-- [200] POST http://127.0.0.1:54321/functions/v1/stripe-webhook

edge runtime:
  {"fn":"stripe-webhook","event":"webhook.unknown_payment_intent","event_id":"evt_3Uqfrc…"}
  {"fn":"stripe-webhook","event":"webhook.handled","type":"payment_intent.succeeded","status":"ignored"}

public.stripe_events:
           type           | status  | attempts | livemode
  payment_intent.created  | ignored |        1 | f
  payment_intent.succeeded| ignored |        1 | f
```

What this proves, for real:

- **Signature verification works against genuine Stripe signatures** on the Deno runtime,
  using `constructEventAsync` with an explicit SubtleCrypto provider.
- An event naming a PaymentIntent we have never heard of is **ignored, not trusted** —
  the resolution goes through our own `payments` table, never event metadata.
- `livemode` is recorded as `false` and the CHECK constraint would have rejected anything else.
- The endpoint returns 200 only after the effect is committed.

Earlier, the same endpoint was shown to reject a forged signature, a signature made with a
different secret, a body modified after signing, and a replayed signature outside the
tolerance window.

### Real Stripe — payment path **VERIFIED**

Executed 2026-12-26 against Stripe test mode with the application's own secret key.
Reproduce with `node scripts/verify-stripe.mjs`.

**PaymentIntent creation**, verified by reading each intent back from Stripe:

```
pi_3Uqg5G…  status=requires_payment_method  capture=manual  amt=18900 usd
            live=false  methods=["card"]  meta.reservation=MATCHES
pi_3Uqg5H…  (same)
pi_3Uqg5I…  (same)
```

**Authorisation → manual capture → reconciliation:**

```
after authorisation : stripe status = requires_capture | amount_capturable = 18900
our /pay endpoint   : sold
after capture       : stripe status = succeeded | amount_received = 18900
stripe charge       : ch_3UqgIo0geezrkSdJ1mVwKcg6 | captured = true | amount_captured = 18900 usd
supabase            : reservation = SOLD | payment = succeeded | captured = 18900 | jacket = SOLD
RECONCILES          : YES
```

**Deadline passes, then the card is authorised → hold voided, no money taken:**

> Corrected during Phase 6. The original version of this check authorised *then* expired,
> which races the webhook's backup capture path and passed non-deterministically — see
> REV-2 in `docs/AI-REVIEW.md`. The ordering below is deterministic and proves the harder
> case: a real card hold placed **after** the deadline, which must never become a charge.
> Three consecutive runs, all passing.

```
deadline            : moved into the past before any authorisation
authorised anyway   : stripe status = requires_capture | real hold on the card = 18900
after the webhook   : reservation = HELD        (capture refused, not CAPTURING)
worker              : {"claimed":1,"expired":1,"quarantined":0}  reallocated = 1
after cancellation  : stripe status = canceled | amount_received = 0
stripe charge       : captured = false | amount_captured = 0
supabase            : reservation = EXPIRED | payment = canceled | jacket → position 4
NO MONEY TAKEN      : YES
```

The customer who lost the race had a real 18900 hold on their card. It was **voided, not
captured** — `amount_received = 0`, `captured = false` — which is the whole point of manual
capture.

**Real webhooks about our own PaymentIntents:**

```
evt_3UqgIo…1nsd  payment_intent.created                   ignored    livemode=f
evt_3UqgIo…1tDY  payment_intent.amount_capturable_updated processed  livemode=f
evt_3UqgIo…1pCu  payment_intent.succeeded                 processed  livemode=f
evt_3UqgIo…0Q85  payment_intent.canceled                  processed  livemode=f
```

`amount_capturable_updated` and `succeeded` both arrived **after** `/pay` had already
captured. Ledger afterwards: **1 sold, 18900 captured, 4 payments** — unchanged. The
backup path did not double-charge.

**Event resend (duplicate delivery), real Stripe:**

```
$ stripe events resend evt_3UqgIo0geezrkSdJ1pCuZVZd   (×3)

our endpoint:  …"status":"processed"     ← first delivery
               …"status":"duplicate"     ← resend 1
               …"status":"duplicate"     ← resend 2
               …"status":"duplicate"     ← resend 3
listener:      <-- [200] ×4

ledger before: 1 sold | 18900 captured
ledger after : 1 sold | 18900 captured
```

**The `[real-stripe]` Playwright journey — 3/3 passed:**

| spec | result |
|---|---|
| Restock → pay `4242…` → exactly one capture, dashboard updates live | passed |
| Declined `4000…0002` → reservation stays payable, **no second intent**, 0 captured | passed |
| Expired link + valid card → cannot take money, 0 captured, 0 sold | passed |

**Card-only restriction, verified by attacking it:**

```
intent payment_method_types: ["card"]
confirm with Klarna  -> REJECTED: The PaymentMethod provided (klarna) is not allowed
                        for this PaymentIntent.
intent status after  : requires_payment_method  (unchanged, still card-payable)
```

---

## Phase 6 — independent review

```
$ npm run lint       (clean)
$ npm run typecheck  (clean)
$ npm test
 Test Files  8 passed (8)
      Tests  133 passed (133)      ← 129 + 4 new regression tests
$ E2E_REAL_STRIPE=1 npx playwright test
  23 passed
$ node scripts/verify-stripe.mjs
  RECONCILES     : YES
  NO MONEY TAKEN : YES             ← ×3 consecutive runs
```

Six findings, all reproduced before being fixed. Each fix carries a regression test that
was **run against the original code and seen to fail**:

| | severity | caught by |
|---|---|---|
| REV-1 rate limiting bypassable via `X-Forwarded-For` | high | 12 forged headers → 12 buckets |
| REV-2 Phase 5's expiry evidence came from a racy script | high | re-running it; it failed |
| REV-3 `client_secret` stored in `stripe_events.payload` | medium | `payload ~ 'pi_.*_secret_'` |
| REV-4 missing `amount_received` assumed to be the full price | medium | new test, fails pre-fix |
| REV-5 privilege tests could pass while checking nothing | medium | reading them adversarially |
| REV-6 private link disclosed `customer_email` unnecessarily | low | diffing response vs page usage |

Verification of the fixes:

```
REV-1  140 requests, 140 forged X-Forwarded-For values
       → 1 bucket, 120 × 200, 20 × 429

REV-3  select payload::text ~ 'pi_[A-Za-z0-9]+_secret_' → stripped (payload otherwise intact)

REV-4  pre-fix: expected { status: 'processed' } to deeply equal { status: 'quarantined' }
       post-fix: passes

REV-6  GET /checkout → 12 fields, customer_email absent
```

Examined and found sound, recorded so the silence is deliberate: lock ordering (no cycle
constructible), privilege escalation (non-admin reads empty — now tested), double capture
via the webhook backup path, misdirected PaymentIntents, and overselling.

---

## Phase 7 — second review pass

A second adversarial pass over the whole repository, plus a re-run of every suite from a
clean `supabase db reset`. Two real defects, both reproduced before being fixed, and four
documentation statements that had drifted away from the committed code.

Run on 2026-12-26 with Node v22.23.2, Supabase CLI 2.54.11, Vitest 5.1.2,
Playwright 1.66.1, Stripe CLI 1.57.0, PostgreSQL 17.6.

### Migrations re-applied from scratch

```
$ supabase db reset
Applying migration 20261225120000_schema.sql...
Applying migration 20261225120100_functions.sql...
Applying migration 20261225120200_rls.sql...
Applying migration 20261225130000_payments.sql...
Applying migration 20261225140000_worker.sql...
Applying migration 20261225150000_app.sql...
Applying migration 20261225160000_review.sql...
Applying migration 20261226090000_notification_lease.sql...
Seeding data from supabase/seed.sql...
Finished supabase db reset on branch main.
```

Clean this time — the intermittent `Error status 502` noted in the Phase 3 environment
note did not occur.

### Static checks and the full suite

```
$ npm run lint       (clean)
$ npm run typecheck  (clean)

$ npm test

 RUN  v5.1.2 /home/abdu/Documents/queuehold

 ✓ tests/stripe/worker.test.ts    (17 tests) 890ms
 ✓ tests/stripe/webhook.test.ts   (22 tests) 793ms
 ✓ tests/db/lifecycle.test.ts     (21 tests) 666ms
 ✓ tests/db/deadline.test.ts      (15 tests) 649ms
 ✓ tests/db/allocation.test.ts    (11 tests) 572ms
 ✓ tests/db/invariants.test.ts    (21 tests) 509ms
 ✓ tests/stripe/recovery.test.ts  (13 tests) 436ms
 ✓ tests/stripe/payments.test.ts  (14 tests) 478ms
 ✓ tests/unit/http.test.ts         (6 tests)  39ms

 Test Files  9 passed (9)
      Tests  140 passed (140)
   Duration  6.31s
```

**140 passed · 0 failed · 0 skipped.** (133 before this pass, +1 notification-lease
regression test, +6 covering the rate-limit key.)

```
$ npm run build
dist/assets/index-DcYpwxmx.js   479.46 kB │ gzip: 137.71 kB

$ grep -rEo 'sk_test_[A-Za-z0-9]{16,}|sb_secret_[...]|whsec_[...]|service_role' dist/assets/*.js
(no matches)
```

### Browser suite, including the real-Stripe journey

```
$ npx playwright test
  20 passed
   3 skipped   ([real-stripe], gated on E2E_REAL_STRIPE)

$ E2E_REAL_STRIPE=1 npx playwright test
  23 passed
```

### Real Stripe reconciliation, re-run end to end

`stripe listen` pinned to the same account as the secret key
(`--api-key "$STRIPE_SECRET_KEY"`, the AI-13 lesson), forwarding to the local webhook
endpoint; then `node scripts/verify-stripe.mjs`:

```
1. PaymentIntent creation (real)
armed: armed, armed, armed

2. Authorisation -> manual capture -> reconciliation
after authorisation : stripe status = requires_capture | amount_capturable = 18900
our /pay endpoint   : sold already_sold
after capture       : stripe status = succeeded | amount_received = 18900
stripe charge       : id = ch_3UqoRH0geezrkSdJ1Ue4qzqt | captured = true | amount_captured = 18900 usd
supabase            : reservation = SOLD | payment = succeeded | captured = 18900 | jacket = SOLD
RECONCILES          : YES

3. Deadline passes, then the card is authorised -> hold voided, no money taken
deadline            : moved into the past before any authorisation
authorised anyway   : stripe status = requires_capture | real hold on the card = 18900
after the webhook   : reservation = HELD (capture must have been refused)
worker              : {"claimed":1,"expired":1,"sold":0,"pending":0,"quarantined":0} reallocated = 1
after cancellation  : stripe status = canceled | amount_received = 0
stripe charge       : captured = false | amount_captured = 0
supabase            : reservation = EXPIRED | payment = canceled | jacket = HELD
NO MONEY TAKEN      : YES
```

`our /pay endpoint : sold already_sold` is worth reading carefully: the real
`amount_capturable_updated` webhook reached us before the browser's own `/pay` call and
captured first. Both paths ran, one capture happened, and the second returned the
idempotent `already_sold`. That is the backup path doing exactly its job, observed against
real Stripe rather than argued for.

`jacket = HELD` in step 3 is also correct, and is the stronger result: the jacket was
released by `finalize_cancellation` and the worker immediately reallocated it to waitlist
position 4 in the same pass, so by the time the script reads the unit it is held by
somebody else's live reservation.

### The two defects this pass found

**REV-7 — `claim_pending_notifications` leased nothing.** Reproduced directly against the
running database, before the fix, on two separate connections:

```
pending notifications                    : 6
claim 1 (connection A)                   : 6
claim 2 (connection B, immediately after): 6     ← the same six, handed out twice
```

After the fix:

```
pending notifications                    : 1
claim 1 (connection A)                   : 1
claim 2 (connection B, immediately after): 0
```

The regression test was run against the pre-fix function and seen to fail:

```
 FAIL  tests/stripe/worker.test.ts > leases a claimed notification so a second
       deliverer cannot send it again
 AssertionError: expected [ { id: … }, { id: … }, { id: … } ] to deeply equal []
```

**REV-8 — the rate-limit key named a proxy, not a caller.** No reproduction against a live
edge was possible here, so this is argued from the header contract and pinned by unit
tests rather than claimed as an observed outage. `tests/unit/http.test.ts` asserts the
property REV-1 fixed (a forged `X-Forwarded-For` prefix cannot mint a new bucket) and the
property REV-8 adds (two clients behind one proxy get different buckets). Six tests, all
passing; the third fails against the pre-fix `callerKey`.

### Documentation corrected against the code

Each of these was checked against the running database or the committed migration, not
against memory:

| | claim as written | what is actually true |
|---|---|---|
| ARCHITECTURE | "the frontend is not written, real Stripe verification has not been run" | both done in Phases 4–5; the status header had never been updated |
| ARCHITECTURE | "the only function an anonymous caller may execute is `get_reservation_by_token`" | `anon` can execute **nothing** — verified with `has_function_privilege` over all 29 functions |
| ARCHITECTURE | cron body shown as `extensions.http_post` | the committed migration uses `net.http_post`; the doc was quoting the exact form AI-8 records as broken |
| TEST-RESULTS | "exactly two functions executable by `anon`" | zero, which is what `invariants.test.ts` now asserts |
| README | "129 integration tests", "17 browser tests" | 140 and 20 (+3 gated) |

---

## Phase 8 — deployment

Everything above this point ran against a local stack. This phase ran against the deployed
one, which is the only place some of it *can* run: a Stripe webhook delivered by Stripe to
a public URL, and `pg_cron` calling an Edge Function over the network.

| | |
|---|---|
| Date of execution | 2026-12-26 (UTC) |
| Frontend | Vercel — <https://queuehold.vercel.app> |
| Backend | Supabase project `lkqyfczdylnmhzeggvwl`, eu-central-1, PostgreSQL 17.12 |
| Stripe | test mode, webhook endpoint `we_1Ur20H0geezrkSdJu8crG3Qd` |

### Provisioning

```
$ supabase projects create queuehold --org-id <org> --region eu-central-1 --db-password <generated>
Created a new project at https://supabase.com/dashboard/project/lkqyfczdylnmhzeggvwl
{ "id": "lkqyfczdylnmhzeggvwl", "region": "eu-central-1", "status": "ACTIVE_HEALTHY" }

$ supabase db push --include-seed
Applying migration 20261225120000_schema.sql...
Applying migration 20261225120100_functions.sql...
Applying migration 20261225120200_rls.sql...
Applying migration 20261225130000_payments.sql...
Applying migration 20261225140000_worker.sql...
Applying migration 20261225150000_app.sql...
Applying migration 20261225160000_review.sql...
Applying migration 20261226090000_notification_lease.sql...
Seeding data from supabase/seed.sql...
Finished supabase db push.

$ supabase functions deploy
Deployed Functions on project lkqyfczdylnmhzeggvwl: admin-restock, checkout, pay, stripe-webhook, worker
```

All eight migrations applied to an empty hosted database in order, with no manual
intervention — the same files that build the local one.

### Secrets are server-side only

```
$ supabase secrets list
 NAME                      | DIGEST
 STRIPE_SECRET_KEY         | 33558af8…
 STRIPE_WEBHOOK_SECRET     | 1bfff25d…
 WORKER_SECRET             | (set)
 SUPABASE_SERVICE_ROLE_KEY | (injected by the runtime)
```

The deployed `WORKER_SECRET` is freshly generated, not the local one. The browser bundle
carries only `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` and a `pk_test_` key; the
bundle-secret scan in CI runs on every push.

### The deployed frontend boots

```
$ node -e "<playwright: load https://queuehold.vercel.app, collect pageerror>"
title: QueueHold
body text: QueueHold | Inventory reservations · administrator access | EMAIL | PASSWORD | Sign in | …
page errors: none
```

```
$ curl -s -o /dev/null -w "%{http_code}" https://queuehold.vercel.app/r/abc123
200
```

The `/r/:token` rewrite resolves, so a private purchase link opens on a static host.

### Authentication and the public endpoint

```
$ curl "$URL/auth/v1/token?grant_type=password" -d '{"email":"admin@queuehold.test",…}'
signed in: True

$ curl "$URL/functions/v1/checkout?token=nope"
{"error":"invalid_token"}            status=400
```

A bad token is refused by the function, not by a JWT gateway — the public purchase page
reaches the `SECURITY DEFINER` RPC exactly as designed.

### A reservation, created in production

```
$ curl -X POST "$URL/functions/v1/admin-restock" -d '{"product_id":"…0001","quantity":1}'
{ "restocked": 1, "allocated": 1,
  "armed": [{ "reservation_id": "a2a5fa84-…", "status": "armed" }],
  "notifications": { "simulated": 1, "sent": 0, "failed": 0 } }
```

```sql
reservation | HELD | 00:29:47.354061 remaining
payment     | requires_payment_method | pi_3Ur2El0geezrkSdJ1tF4KRlj | 18900 | usd
purchase_url| https://queuehold.vercel.app/r/8fe6c33f…
```

The deadline is **29:47 away in production**, which is the 1800-second default arriving
from the database rather than from any deployment setting.

```
$ curl https://api.stripe.com/v1/payment_intents/pi_3Ur2El0geezrkSdJ1tF4KRlj
{'id': 'pi_3Ur2El0geezrkSdJ1tF4KRlj', 'amount': 18900, 'currency': 'usd',
 'capture_method': 'manual', 'status': 'requires_payment_method', 'livemode': False}
```

Amount and currency match `products`; capture is manual; `livemode` is false.

### Real Stripe webhook, delivered by Stripe to a public endpoint — **VERIFIED**

Until this phase every webhook test went through `stripe listen`, a local forwarder. This
is Stripe calling the deployed function itself.

```
$ curl -X POST https://api.stripe.com/v1/payment_intents/pi_3Ur2El0geezrkSdJ1tF4KRlj/confirm \
    -d payment_method=pm_card_visa
{'id': 'pi_3Ur2El0geezrkSdJ1tF4KRlj', 'status': 'requires_capture',
 'amount': 18900, 'amount_capturable': 18900, 'capture_method': 'manual'}
```

```sql
-- seconds later, no further action taken
event       | payment_intent.succeeded                  | 2026-12-26 21:11:59+00
event       | payment_intent.amount_capturable_updated  | 2026-12-26 21:11:56+00
event       | payment_intent.created                    | 2026-12-26 21:10:48+00
reservation | SOLD
payment     | succeeded
```

Authorisation arrived, the signature verified against the raw body under Deno's WebCrypto,
the capture claim succeeded inside the deadline, and the reservation reached `SOLD` — the
whole money path, in production, driven by Stripe rather than by a test harness.

### The scheduled worker runs in production

```sql
$ select status, count(*), max(end_time) from cron.job_run_details group by status;
succeeded | 24 | 2026-12-26 21:20:00+00
failed    |  4 | 2026-12-26 20:56:00+00

$ select status_code, left(content,60), created from net._http_response order by created desc limit 3;
200 | {"expirations":{"claimed":0,"expired":0,"sold":0,"pending":0 | 21:20:00
200 | {"expirations":{"claimed":0,"expired":0,"sold":0,"pending":0 | 21:19:00
200 | {"expirations":{"claimed":0,"expired":0,"sold":0,"pending":0 | 21:18:00
```

`pg_cron` fires every minute and `pg_net` reaches the Edge Function. The four failures are
honest and sequential: they are the runs *before* the Vault secrets existed, when the job
had no URL to call. None after.

### Demonstration data restored

```
products=1 customers=50 waitlist=50 units=0 reservations=0 admin=1
```

The smoke test's rows were deleted and `supabase/seed.sql` replayed, so the deployed demo
opens on the intended scenario. Sign-in was re-verified afterwards.

### Continuous integration — first real execution

`.github/workflows/ci.yml` had never run on GitHub's runners. Its first execution
(`52010737470`) **failed**, for two environmental reasons and no code reason:

```
Start Supabase: inbucket in supabase/config.toml is no longer supported. Use local_smtp instead.
Run supabase/setup-cli@v1: Failed to resolve latest Supabase CLI release: rate limit exceeded
Stop Supabase: supabase: command not found (exit 127)
```

`version: latest` had moved to a CLI release that rejects a config key valid in the pinned
2.54.11 this repo is developed against, and resolving `latest` costs an unauthenticated
GitHub API call that rate-limited. Pinning the version fixed both; teardown now tolerates a
missing CLI so a failed setup reports one red step instead of two.

```
$ gh run view 52011231940 --json conclusion,jobs
success
success   Lint and types
success   Database, concurrency and payments
success   Browser
```

The full suite — 140 integration tests against a real PostgreSQL, 20 browser tests, lint,
types, and the bundle-secret scan — passes on a clean machine that is not mine.

## Phase 10 — second-round technical review

Two corrections (RQ-1, RQ-2 in `docs/AI-REVIEW.md`), each run against the pre-fix code first.

**Environment note.** `supabase start` could not pull `public.ecr.aws/supabase/postgrest:v17.2`
on this machine — the tag no longer resolves. The database tests need PostgreSQL and separate
connections, not PostgREST, so the stack was started with that service and the other
non-database containers excluded. Every migration applied, and the suites below ran against a
real local PostgreSQL 17 exactly as in earlier phases. Nothing here was run against a mock.

```
$ supabase start -x postgrest,storage-api,imgproxy,studio,edge-runtime,logflare,vector,supavisor,mailpit,pgbouncer
Applying migration 20261227030000_stock_cap.sql...
Applying migration 20261228100000_restock_request_id.sql...
Applying migration 20261228100100_capture_key_rotation.sql...
Seeding data from supabase/seed.sql...
Started supabase local development setup.
```

### The first run failed, and the failure was the project's own guard

```
$ npm run test:db

 FAIL  tests/db/invariants.test.ts > exposes only the RLS predicate to authenticated callers
AssertionError: expected [ 'is_admin', …(2) ] to deeply equal [ 'is_admin', 'server_now' ]

  [
    "is_admin",
+   "restock_inventory",
    "server_now",
  ]

 Test Files  1 failed | 3 passed (4)
      Tests  2 failed | 70 passed (72)
```

`restock_inventory` gained a parameter, so the migration dropped and recreated it — and
Supabase's default privileges grant `EXECUTE` on a newly created function in `public` to
`anon` and `authenticated`. Revoking from `public` alone does not undo that. This is exactly
why every migration in this repository re-asserts the whole privilege block rather than
granting piecemeal; the new migrations did not, and the privilege test caught it before the
commit. Both now re-assert it.

### After the correction

```
$ supabase db reset && npm run test:db

 Test Files  4 passed (4)
      Tests  72 passed (72)
   Duration  3.69s
```

```
$ npm run test:stripe

 Test Files  4 passed (4)
      Tests  66 passed (66)
   Duration  3.02s
```

### RQ-1 run against the pre-fix function

The rotation was removed from `release_capture_claim` on the live database, leaving everything
else in place, and the test that walks the sequence was run again.

```
$ npx vitest run tests/stripe/payments.test.ts -t 'never creates a second intent'

 FAIL  [simulated] payment flow > a card that fails >
       leaves the reservation payable and never creates a second intent
AssertionError: expected 'capture:c32b10d7-ac12-4229-affb-b1831…' not to be
                         'capture:c32b10d7-ac12-4229-affb-b1831…'
```

With that assertion temporarily removed so the behaviour itself is visible rather than the
mechanism:

```
AssertionError: expected 'failed' to be 'sold'

Expected: "sold"
Received: "failed"
```

That is the customer in the reviewer's question: valid card, twenty minutes remaining,
refused. The database was reset afterwards to restore the shipped function.

### Full verification from a clean database

```
$ supabase db reset
Finished supabase db reset on branch main.

$ npm run verify

> eslint .
> tsc --noEmit
> vitest run

 Test Files  9 passed (9)
      Tests  144 passed (144)
   Duration  5.39s
```

**144 passed · 0 failed · 0 skipped.** Lint and strict type checking clean.

### An intermittent failure I saw and could not reproduce

During this phase the full suite failed three times in a row, always in
`tests/stripe/refunds.test.ts`, with assertions of the shape *expected 1, got 2* on counts
of `refunds` rows and `AVAILABLE` jackets. It has not reproduced since: **20 consecutive
full-suite runs and 6 runs of that file alone, all 170/170**, including a deliberate attempt
to reproduce the shell conditions of the failing window.

I have not found the cause, so I am recording it rather than calling the suite clean.

What I did find is a real defect in those tests. Several asserted on **global** counts —
`select id from public.refunds`, `count(*) ... where state = 'AVAILABLE'` — which are facts
about the whole database, not about the order under test. An assertion like that is coupled
to every other test in the suite and will fail for reasons that have nothing to do with what
it is checking. They are now scoped to the reservation under test, which is both correct and
self-contained. Whether that was the cause I cannot say; the failures had already stopped
before the change.

The things it is *not*. `vitest.config.ts` sets `fileParallelism: false`, so files do not
overlap, and `resetScenario` does delete `refunds` and `reservation_units`.

It recurred once more in Phase 13, four failures, same file, same shape. The obvious
suspect — the `pg_cron` worker firing a real pass mid-test — was investigated and **ruled
out**: the Vault secrets are not set on this machine, so every scheduled run fails before
reaching the worker (`cron.job_run_details` reports `failed`, `net._http_response` is
empty), and sampling `pg_stat_activity` through a complete run showed nothing writing to the
database except the tests' own connections and Realtime's read-only poller.

The scheduled job is now unscheduled before any suite runs
(`tests/support/global-setup.ts`), because a background worker racing the tests is a real
hazard the moment anyone follows README step 5 and configures the local Vault secrets. That
is a guard worth having on its own terms. It is **not** a fix for this, and is not presented
as one — the cause is still unknown.

### Not run in this phase

- **Playwright.** The browser suite needs PostgREST and the Edge Functions runtime, both
  excluded above because the PostgREST image would not pull. No browser test was executed in
  this phase and none is claimed.
- **Real Stripe.** `scripts/verify-stripe.mjs` was not re-run. RQ-1's correction rests on
  Stripe's documented idempotency semantics — that the stored response for a key is replayed
  whether it succeeded or failed — and on the harness now modelling that. It has **not** been
  re-confirmed against the live test-mode API since the change.
- **The Resend failure path.** Diagnosed and recorded in `docs/AI-REVIEW.md` under Phase 10,
  not corrected and not tested.

## Phase 11 — multi-quantity, partial offers and partial refunds

**Environment note, unchanged from Phase 10.** `public.ecr.aws/supabase/postgrest:v17.2`
still does not resolve on this machine, so the stack runs without PostgREST and the other
non-database containers. Every migration applies and the suites below run against a real
local PostgreSQL 17 over separate connections. The consequences for what could *not* be run
are listed at the end of this section rather than glossed over.

### Database and orchestration suites

```
$ supabase db reset
Applying migration 20261228110000_multi_quantity.sql...
Applying migration 20261228110100_partial_offers.sql...
Applying migration 20261228110200_refunds.sql...
Applying migration 20261228110300_join_waitlist.sql...
Finished supabase db reset on branch main.

$ npm run verify

> eslint .
> tsc --noEmit
> vitest run

 Test Files  11 passed (11)
      Tests  170 passed (170)
   Duration  6.91s
```

**170 passed · 0 failed · 0 skipped.** Lint and strict type checking clean. 144 of these
are the pre-existing suite, unchanged in intent: the assertions that moved did so because
the per-jacket claim moved to `reservation_units`, not because anything was relaxed.

```
$ npm run build
✓ 79 modules transformed.
dist/assets/index-DQ-lvSAk.js   489.01 kB │ gzip: 140.39 kB
✓ built in 285ms
```

### What the new tests prove

| area | file | evidence |
|---|---|---|
| Multi-quantity allocation | `quantity.test.ts` | One customer asking for three gets three jackets on one reservation, one PaymentIntent, priced `unit x 3` server-side. |
| Partial offers | `quantity.test.ts` | Two free against a request for three produces one reservation for two at `unit x 2`. |
| FIFO is not bent to fit | `quantity.test.ts` | Position 1 wants three, position 2 wants one, two jackets exist → position 1 gets the partial offer and position 2 stays `WAITING`. |
| **Concurrent multi-quantity allocation** | `quantity.test.ts` | **50 separate connections**, everyone wanting two, three jackets → every jacket claimed exactly once, three claimed in total, no customer served twice, nothing left available. |
| Passing holds inventory | `quantity.test.ts` | A pass moves the reservation to `CLOSING` and leaves both jackets `HELD`. Pressing Pass is not a reason to resell a jacket whose authorisation might still capture. |
| FIFO preserved after passing | `quantity.test.ts` | The queue entry returns to `WAITING` at the same `id` and the same position, and the jackets really are back in the pool. |
| Round exclusion | `quantity.test.ts` | The released jackets go to the next people in line, never back to the passer; one restock later the passer is at the head of the queue again with a full offer of three. |
| Full offers cannot be passed | `quantity.test.ts` | `claim_offer_decline` returns `not_partial` and the reservation stays `HELD`. |
| Pass versus the deadline | `quantity.test.ts` | At `expires_at` the pass is refused with `not_due` — the same strict boundary as capture, read the other way. |
| **Pass vs capture vs expiry** | `quantity.test.ts` | Three connections racing one reservation → exactly one claim; the jackets stay attached whichever won. |
| Twenty simultaneous passes | `quantity.test.ts` | One `claimed`, nineteen `already_claimed`, one cancel operation row. |
| Partial refund | `refunds.test.ts` | One of three refunded at the price paid for it; two stay `SOLD`, one jacket returns to `AVAILABLE`, the order stays `SOLD`. |
| Excessive refunds | `refunds.test.ts` | Four of three is refused `exceeds_quantity`; after refunding all three, a further one is refused again. |
| **Concurrent refunds** | `refunds.test.ts` | Three connections refunding the last jacket at once → exactly one `claimed`, two refused. |
| Pending refunds | `refunds.test.ts` | A refund Stripe reports as pending releases nothing. |
| Failed refunds | `refunds.test.ts` | A definite Stripe rejection releases nothing, and frees the money so a retry can succeed. |
| Ambiguous refunds | `refunds.test.ts` | A refund that succeeds at Stripe with the response lost leaves the jackets held; the worker replays the same key and Stripe returns the same refund — **one refund object, one jacket released**. |
| Reallocation exactly once | `refunds.test.ts` | A refunded jacket is offered to the next person; a second sweep finds nothing, and exactly one live claim exists on it. |
| External refunds | `refunds.test.ts` | A dashboard-issued `refund.created` releases one jacket and is recorded with `source = 'stripe'`. |
| **Twenty duplicate refund webhooks** | `refunds.test.ts` | Twenty deliveries of one event id, then twenty *different* events about the same refund → one `REFUNDED` unit, two still `SOLD`, one `refunds` row, one jacket available. |
| Out-of-order refund webhooks | `refunds.test.ts` | A late `pending` arriving after `succeeded` neither undoes the release nor releases again. |
| Adoption | `refunds.test.ts` | A refund this application claimed but never learned the id of is adopted by the webhook rather than recorded twice — one row, not two. |
| Non-whole-jacket refunds | `refunds.test.ts` | 1.5 jackets releases nothing, is stored `needs_review` with a reason, and raises `ALERT.refund_needs_reconciliation`. |
| **Resold jacket** | `refunds.test.ts` | A jacket refunded, reallocated and paid for by someone else is not taken back by a later refund on the original order. Run against the pre-fix function to confirm it fails (AI-14). |

### AI-14 run against the pre-fix function

```
$ npx vitest run tests/stripe/refunds.test.ts -t 'resold'

 FAIL  [simulated] a refunded jacket that has been resold >
       is not freed a second time by a later refund on the same order
AssertionError: expected 'AVAILABLE' to be 'SOLD'
```

That is a jacket being taken back from the customer who bought it. After the correction the
same test passes and the suite is 170/170.

### Real Stripe test mode — refund mechanics

`scripts/verify-refund.mjs` talks to Stripe only, so it runs without the Edge Functions
stack. Everything below is a live test-mode API call, not a simulation.

```
$ node scripts/verify-refund.mjs

A three-jacket order, authorised and captured
PASS  livemode is false: false
PASS  status after authorisation: "requires_capture"
PASS  captured total: 56700

Refunding one jacket takes exactly the unit price
PASS  refund amount: 18900
PASS  refund status: "succeeded"

Replaying the same idempotency key returns the SAME refund, not a second one
PASS  replayed refund id: "re_3Urb0y0geezrkSdJ0hJuZACy"
PASS  amount refunded after replay: 18900

A second refund is a distinct refund under its own key
PASS  second refund is distinct: true
PASS  amount refunded after two: 37800

Stripe refuses to refund more than remains — the same bound the database enforces
PASS  over-refund refused: true
      Stripe said: StripeInvalidRequestError

Reconciliation
payment_intent      pi_3Urb0y0geezrkSdJ0vd29sdB
captured            56700
refunded            37800
net to the merchant 18900
PASS  net equals one jacket: 18900

All refund checks passed against Stripe test mode.
```

Two of these matter beyond arithmetic. The idempotency replay returning the *same* refund
id is what makes the ambiguous-outcome retry safe rather than a second refund. And
`StripeInvalidRequestError` on an over-refund is classified **definite** by
`rethrow()` in `stripe-provider.ts`, so it reaches `finalize_refund` as `failed` and
releases nothing — Stripe's bound and the database's bound fail the same way.

### An intermittent failure I saw and could not reproduce

During this phase the full suite failed three times in a row, always in
`tests/stripe/refunds.test.ts`, with assertions of the shape *expected 1, got 2* on counts
of `refunds` rows and `AVAILABLE` jackets. It has not reproduced since: **20 consecutive
full-suite runs and 6 runs of that file alone, all 170/170**, including a deliberate attempt
to reproduce the shell conditions of the failing window.

I have not found the cause, so I am recording it rather than calling the suite clean.

What I did find is a real defect in those tests. Several asserted on **global** counts —
`select id from public.refunds`, `count(*) ... where state = 'AVAILABLE'` — which are facts
about the whole database, not about the order under test. An assertion like that is coupled
to every other test in the suite and will fail for reasons that have nothing to do with what
it is checking. They are now scoped to the reservation under test, which is both correct and
self-contained. Whether that was the cause I cannot say; the failures had already stopped
before the change.

The things it is *not*. `vitest.config.ts` sets `fileParallelism: false`, so files do not
overlap, and `resetScenario` does delete `refunds` and `reservation_units`.

It recurred once more in Phase 13, four failures, same file, same shape. The obvious
suspect — the `pg_cron` worker firing a real pass mid-test — was investigated and **ruled
out**: the Vault secrets are not set on this machine, so every scheduled run fails before
reaching the worker (`cron.job_run_details` reports `failed`, `net._http_response` is
empty), and sampling `pg_stat_activity` through a complete run showed nothing writing to the
database except the tests' own connections and Realtime's read-only poller.

The scheduled job is now unscheduled before any suite runs
(`tests/support/global-setup.ts`), because a background worker racing the tests is a real
hazard the moment anyone follows README step 5 and configures the local Vault secrets. That
is a guard worth having on its own terms. It is **not** a fix for this, and is not presented
as one — the cause is still unknown.

### Not run in this phase

- **Playwright.** The browser suite needs PostgREST and the Edge Functions runtime, both
  unavailable here. The existing 20 specs were not executed, and **no new browser tests were
  written** for the quantity selector, the accept/pass controls or the refund button. Those
  surfaces are covered by typecheck, lint and build only.
- **`scripts/verify-stripe.mjs`.** The full webhook loop needs the functions running; it was
  not re-run.
- **A refund webhook delivered by Stripe itself.** The refund webhook path is proven against
  the fake provider and real local PostgreSQL, and the refund *API* mechanics are proven
  against real Stripe, but no `refund.created` event has been delivered by Stripe to the
  deployed endpoint and observed end to end.
- **The deployment.** Nothing in this phase has been applied to the hosted project; the four
  migrations and three new Edge Functions exist only locally.

## Phase 12 — deployment of Phase 11 to the hosted project

All seven pending migrations and all eight Edge Functions are live on
`lkqyfczdylnmhzeggvwl` (Supabase, Frankfurt).

### The backfill was exercised on populated data first

Locally, migrations only ever run against an empty database, so the statement that moves
existing reservations into `reservation_units` had never processed a row. Before pushing to
a database with live data, it was run against a deliberately populated one:

```
$ supabase db reset --version 20261227030000      # the pre-feature schema
$ # ...restock, arm, then drive one reservation to SOLD, one to EXPIRED, one to QUARANTINED
$ supabase migration up

SOLD        -> unit SOLD     | released_at null | inventory SOLD
EXPIRED     -> unit RELEASED | released_at set  | inventory AVAILABLE
QUARANTINED -> unit HELD     | released_at null | inventory QUARANTINED
orphans (reservations with no claim): 0
live claims per jacket (must all be 1): 1
```

`QUARANTINED` keeping its unit claimed is the case that matters: an unknown outcome must not
release inventory, and the backfill preserves that. Two probes against the migrated rows:

```
refund claim on a pre-migration sale: claimed
allocation after migration: 1 offered
```

The hosted database turned out to hold no reservations or stock at push time, so the backfill
had nothing to do there — but it was the right thing to check before a column drop on live
data, and it is the evidence that the path works.

```
$ supabase db push
Applying migration 20261227030000_stock_cap.sql...
Applying migration 20261228100000_restock_request_id.sql...
Applying migration 20261228100100_capture_key_rotation.sql...
Applying migration 20261228110000_multi_quantity.sql...
Applying migration 20261228110100_partial_offers.sql...
Applying migration 20261228110200_refunds.sql...
Applying migration 20261228110300_join_waitlist.sql...
Finished supabase db push.

$ supabase functions deploy
Deployed Functions on project lkqyfczdylnmhzeggvwl: admin-refund, admin-restock,
checkout, decline, join, pay, stripe-webhook, worker
```

### Authorisation boundaries on the deployed endpoints

```
GET  /join                                   200  {"products":[{"id":"…","name":"Classic Jacket",…}]}
POST /decline        token "nope"            400  {"error":"invalid_token"}
POST /admin-refund   no Authorization        401  {"error":"unauthorized"}
POST /admin-refund   anon key as the bearer  401  {"error":"unauthorized"}
```

The last line is the one worth keeping: `verify_jwt` is off on these functions, and the
publishable key — which every browser has — still does not get past `admin-refund`.

### The whole feature, live, against real Stripe

```
join as the person at position 1, asking for 3   {"outcome":"updated","position":1,"quantity":3}
restock 2 against a request for 3                 1 reservation armed

reservation: HELD  quantity 2 of 3  unit 18900  total 37800
claims:      {'HELD': 2}
Stripe:      {"amount":37800,"capture_method":"manual","livemode":false,
              "status":"requires_payment_method"}
```

A partial offer on the deployed stack: two jackets held against a request for three, one
PaymentIntent for exactly two jackets' worth, manual capture, test mode.

```
customer passes                     {"outcome":"declined","detail":"declined"}
reservation                         EXPIRED, declined_at set
claims                              {'RELEASED': 2}
inventory                           {'AVAILABLE': 2}
queue head                          position 1, WAITING, passed_round 1
```

The `pg_cron` worker then offered those two jackets to positions 2 and 3 on its own, without
being asked — round exclusion holding against a real scheduler rather than a test harness.
Restocking the third jacket bumped the round and the passer was offered stock again.

```
authorise with pm_card_visa         intent status: requires_capture
POST /pay                           {"outcome":"sold","state":"SOLD"}
POST /admin-refund  quantity 1      {"outcome":"released","detail":"released"}
POST /admin-refund  again           {"outcome":"refused","detail":"exceeds_quantity"}

our record    {"quantity":1,"amount_minor":18900,"status":"succeeded","source":"admin",
               "released":true,"stripe_refund_id":"re_3UrbRF0geezrkSdJ0lJmKuY2"}
Stripe's      {"id":"re_3UrbRF0geezrkSdJ0lJmKuY2","amount":18900,"status":"succeeded"}
```

### The refund webhook, delivered by Stripe

The hosted webhook endpoint had to be subscribed to the refund events first — without them a
dashboard refund would never have reached the application. `refund.created`,
`refund.updated` and `refund.failed` were added to
`we_1Ur20H0geezrkSdJu8crG3Qd`; `charge.refunded` was deliberately not, for the reason given
in `docs/ARCHITECTURE.md`.

Stripe then delivered **two** events for one refund, and both were processed:

```
stripe_events   refund.created   processed
                refund.updated   processed
refunds         1 row            re_3UrbRF0geezrkSdJ0lJmKuY2
claims          REFUNDED: 1
```

Two deliveries, one refund row, one released jacket. This is the item listed as *not run* in
Phase 11 — a refund event delivered by Stripe itself rather than constructed in a test — and
it is now run.

Final state, reconciled:

```
inventory  {'HELD': 2, 'AVAILABLE': 1}        3 units, the cap respected
claims     {'HELD': 2, 'RELEASED': 3, 'REFUNDED': 1}
audit      refund.released, refund.claimed, sale.finalized, capture.claimed,
           offer.passed, offer.declined, reservation.allocated, …
```

### What deployment found

One defect, recorded as AI-18: the first live `decline` returned `"outcome":"quarantined"`
while the database had done everything correctly. `finalize_cancellation` reports `'declined'`
for a pass and two call sites still mapped anything but `'expired'` to a quarantine. Every
existing test of passing drove the SQL directly and asserted on database state, so the seam
between a correct database and a correct report to the browser was untested.

Fixed, covered by two orchestration-level tests (one of which asserts a genuine quarantine is
still reported as one, so the fix cannot have come from weakening that path), redeployed, and
re-confirmed live.

### Not done in this phase

- **The browser bundle was not redeployed.** The hosted database and Edge Functions now carry
  the new features; the Vercel frontend still serves the previous build, so `/join`, the
  accept/pass controls and the refund button are not yet on the public demo.
- **Playwright still has not run**, here or against the deployment.

## Phase 13 — the browser suite, finally run

Phase 11 and 12 both recorded Playwright as *not run*, because
`public.ecr.aws/supabase/postgrest:v17.2` would not pull on this machine. The tag does not
exist upstream; `v13.0.7` was already in the local image cache and was tagged as `v17.2` so
the CLI stops trying to fetch it. That is a local workaround to a broken upstream tag, not a
change to the project, and it is recorded here because it is the only reason these numbers
exist.

With the full stack up — PostgREST, the Edge Functions, Vite and a real PostgreSQL — the
suite ran for the first time since the multi-quantity work.

### It was broken, in two ways I had introduced

```
17 failed
  error: update or delete on table "reservations" violates foreign key constraint
         "reservation_units_reservation_id_fkey" on table "reservation_units"
    at tests/e2e/support.ts:45
```

The Playwright suite kept **its own copy** of the table reset order. `tests/db/helpers.ts`
was updated for `reservation_units` and `refunds`; `tests/e2e/support.ts` was not, so every
spec failed in `beforeEach`. Recorded as T-7. Both now import one exported list.

With that fixed, two more:

```
✘ counts down each live reservation from thirty minutes
    → the spec took the LAST cell of the row as "Time left";
      the Refund column now sits after it

✘ hides purchase links behind a reveal / records every allocation in the activity log
    → signIn() waited for a button labelled "Restock 3 jackets", which becomes
      "Stocked" once data loads and the stock cap is reached
```

The second is the more interesting one, recorded as T-8: sign-in passed or failed on
whether the first read had landed yet. It was a race introduced by the stock-cap button in
Phase 9, and nothing had run the browser suite since.

### Results

```
$ npx playwright test
  4 skipped
  28 passed (1.1m)

$ E2E_REAL_STRIPE=1 npx playwright test tests/e2e/payment.spec.ts
  3 passed (28.9s)

$ E2E_REAL_STRIPE=1 npx playwright test tests/e2e/quantity.spec.ts -g "passing releases"
  1 passed (4.1s)
```

### New browser coverage for the new surfaces

`tests/e2e/quantity.spec.ts`, nine specs, closing the gap Phase 11 recorded as unfinished.

| area | evidence |
|---|---|
| Quantity selector | 1, 2 and 3 offered; the total re-prices from $189.00 to $567.00 as it changes |
| Joining | A new person lands at position 51 with the quantity they chose, confirmed in the database |
| Validation | A crafted request for 9 is refused `400 invalid_quantity` — the selector is a convenience, the database is the rule |
| Partial offer | The page says *"We can only offer 2 of 3"*, prices two jackets at $378.00, and shows both Accept and Pass |
| Accepting | Reveals the payment form and moves **nothing**: the reservation is still `HELD` with `declined_at` null |
| Full offer | No Pass control at all |
| Passing *(gated)* | Through the real `admin-restock` path with real PaymentIntents: reservation `EXPIRED`, two jackets `AVAILABLE`, the queue head back to `WAITING` with `passed_round` set |
| Dashboard | Offered against requested, with the partial-offer marker |
| Refund action | Absent while nothing is paid for; present once an order is sold, picked up over Realtime without a reload |

Passing is gated on `E2E_REAL_STRIPE` because it cancels an authorisation. With a synthetic
PaymentIntent Stripe rejects the cancel and the reservation is quarantined — correct
behaviour, and the reason a fake intent cannot stand in here.

### Two honest notes on the suite itself

**A security spec was failing without asserting anything.** *"never ships a secret key or a
service role key to the browser"* timed out in `page.goto` waiting for `load`, which waits
on Stripe.js. It fails closed, so nothing was hidden, but the check never executed. It now
navigates on `domcontentloaded` and keeps the `networkidle` wait that actually matters for
collecting scripts. No key was ever found in the bundle.

**The three real-Stripe journey specs retry twice.** They are the only specs whose result
depends on a third-party iframe finishing a network load, and in a long full run that load
intermittently passed a minute. Every observed failure was *"Stripe card input frame never
appeared"* — never a wrong amount, a second PaymentIntent, or a changed reservation state.
The retry is scoped to that describe block and to that cause; no other spec retries.

### Still not done

- **The browser bundle has not been redeployed to Vercel.** The hosted database and Edge
  Functions carry the new features; the public demo still serves the previous build.

## Not yet run

Still **not** claimed to pass anywhere:

- **A real thirty-minute reservation elapsing in wall-clock time.** Every expiry test moves
  `expires_at` directly. The arithmetic is asserted (`expires_at − activated_at` is exactly
  1800s, verified against the database), and expiry has been exercised against real Stripe
  — but no reservation has been left to run down for half an hour.
- **Real email delivery via Resend.** The adapter is written and the `live` branch is
  unexercised; only `simulated` delivery has run.
- **Stripe's 24-hour idempotency-key expiry.** The quarantine-rather-than-retry path for
  operations older than the retention window is covered by simulated tests only; waiting a
  real 24 hours was not done.
- **Load or soak testing.** Concurrency is proven correct, not fast. No throughput figure
  is claimed.
- **Rate limiting behind a real edge.** `callerKey` is unit tested against constructed
  headers (`tests/unit/http.test.ts`), and REV-1's bypass was reproduced by hand against
  the local function. What has *not* been observed is the header set a deployed Supabase
  edge actually presents, so the preference for `cf-connecting-ip` over the last
  `X-Forwarded-For` hop (REV-8) rests on the documented behaviour of that header, not on a
  measurement taken here. A deployed edge now exists, but no request has been made to it
  for the purpose of reading back the headers it presents.
- **A deployed reservation reassigned to the next person in the queue.** Production has
  demonstrated a reservation *sold*; the expiry-and-reassign half has been proven locally
  and against real Stripe, but not yet on the deployment, because it costs a real thirty
  minutes there.

## Observed, not a defect, worth knowing

**Stripe's Payment Element offers Bank and Klarna tabs** even though the PaymentIntent is
created with `allowed_payment_method_types: ['card']`. Confirmed harmless by attacking it:
Stripe rejects a non-card confirmation outright (`The PaymentMethod provided (klarna) is
not allowed for this PaymentIntent`) and the intent stays `requires_payment_method`, still
payable by card. So the money path is enforced server-side; the extra tabs are UI noise
that would show a customer an error if selected. Recorded as a known limitation rather
than worked around.

**The Stripe CLI and the secret key can belong to different accounts.** They did here, and
`stripe listen` silently forwarded a different account's events — see AI-13 in
`docs/AI-REVIEW.md`. `stripe listen --api-key "$STRIPE_SECRET_KEY"` pins them together.
