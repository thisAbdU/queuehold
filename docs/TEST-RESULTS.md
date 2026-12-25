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

## Not yet run

These are not implemented yet, and are therefore **not** claimed to pass anywhere:

- Real Stripe test-mode verification (PaymentIntent creation, authorisation, manual capture,
  cancellation of an expired authorisation, final charge amounts) — Phase 2 / Phase 5.
- Signed webhook delivery, duplicate and out-of-order event handling — Phase 2.
- Scheduled expiry worker execution — Phase 3.
- Simulated-provider failure injection (lost response, crash mid-capture, Stripe timeout) — Phase 2.
- Playwright browser tests — Phase 4.
- Lint and CI — Phase 5.
