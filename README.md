# QueueHold

Three jackets come back into stock. Fifty people are waiting, each for one, two or three.
The front of the queue gets private links, held for thirty minutes. If someone doesn't pay,
their jackets go to the next people in line.

If fewer are free than you asked for, you're offered what there is — take them, or pass and
keep your place. A paid order can be refunded one jacket at a time, and that jacket goes
back to the queue.

Never sell more jackets than exist. Never charge anyone twice — not when someone pays the
second their time runs out, not when Stripe sends the same message twenty times, and not
when a refund is delivered twenty times over.

![Administrator dashboard](docs/screenshots/dashboard.png)

| Private purchase link | Confirmed | Expired |
|---|---|---|
| ![Live reservation](docs/screenshots/purchase-live.png) | ![Confirmed](docs/screenshots/purchase-confirmed.png) | ![Expired](docs/screenshots/purchase-expired.png) |

## Live demo

<https://queuehold.vercel.app>

| | |
|---|---|
| Administrator | `admin@queuehold.test` |
| Password | `b6G3NsZN3PBGfKuPZo3z2JqT` |
| Test card | `4242 4242 4242 4242`, any future expiry, any CVC |

Stripe **test mode** — no card is ever charged, and the application refuses a key that is
not `sk_test_` / `pk_test_`. PostgreSQL and Edge Functions on Supabase in Frankfurt, the
browser bundle on Vercel, the expiry worker on `pg_cron` every minute.

1. Sign in and **restock 3 jackets**. The first three of fifty customers get reservations;
   the queue drops to 47.
2. Open the **demonstration inbox**, reveal a private link, open it in another tab.
3. Pay with the test card. The dashboard updates live, without a reload.
4. Press **Refund 1** on that order. The jacket goes back in the pool and straight to the
   next person in line.

To see a **partial offer**: open `/join`, enter the name and email of someone already near
the front of the queue (the dashboard's waiting list shows them), and ask for **3**. That
updates what they are waiting for. Restock fewer jackets than they asked for and their link
offers what there is, with **Accept** and **Pass** on it.

Two honest caveats. The database is shared, so whatever a previous visitor did is what you
will find — restocking gives you a clean run whenever you want one. And watching a
reservation lapse takes the real thirty minutes here: the walkthrough that shortens a
deadline by hand is a SQL statement, so it needs the local stack below.

## How it keeps its promises

**It cannot sell a fourth jacket.** There are three `inventory_units` rows. A reservation
claims jackets through `reservation_units`, one row each, and a partial unique index allows
at most one claim per jacket that is still `HELD` or `SOLD`. A fourth sale has nowhere to
live, however many jackets each order covers. Fifty concurrent allocators on fifty separate
PostgreSQL connections, all asking for two, claim exactly three jackets between them — and
they would even with every TypeScript guard deleted.

**Asking for more than exists gets you what exists.** Two free against a request for three
is a partial offer: one reservation for two, priced server-side at unit price × two. The
queue is never reordered to find a request that happens to fit — that would let a later,
smaller request overtake an earlier, larger one.

**Passing keeps your place.** `position` is a database identity that is never rewritten, so
passing restores the entry to `WAITING` without touching it. A pass is the expiry path with
a different claim in front of it, so the jackets are released only once Stripe confirms the
authorisation is dead — and the passer is excluded from the round their own pass created, so
what they just declined isn't offered straight back.

**A refunded jacket is released once, and only once Stripe says so.** `refunds.released` is
set in the same transaction that moves the units, under the reservation row lock; the
per-unit `SOLD → REFUNDED` transition is bounded and only touches rows still sold; and the
inventory update is driven by what that statement moved, not by every refunded row on the
order. Twenty duplicate webhook deliveries release one jacket. A pending or failed refund
releases nothing.

**And there cannot be a fourth jacket to begin with.** `products.max_units` is the ceiling,
checked inside `restock_inventory` under the product row lock, so two administrators
restocking at the same instant still produce three jackets rather than six. The button that
disables itself once the stock is in is a courtesy; the refusal is in the database.

**A restock whose answer was lost is not a second restock.** The transaction commits
server-side even when the response never arrives, so the browser sends an identifier it keeps
across retries and `restock_inventory` refuses one it has already applied — checked under the
same product lock, with a unique index as the backstop. The ceiling bounds the quantity; this
bounds the identity of the request.

**It cannot charge anyone twice.** `payments.reservation_id` is a plain unique key, so a
reservation can never acquire a second PaymentIntent. Every Stripe call carries a stored
idempotency key, so replaying an *ambiguous* outcome returns the same object rather than
making a new one. A *definite* failure is the opposite case — the reservation goes back to
`HELD` so the customer can try again, and the key is rotated, because Stripe replays a stored
error for a reused key just as faithfully as a stored success.

**The deadline has one rule.** A capture claim succeeds if and only if
`now() < reservations.expires_at`, evaluated in the database under a row lock.
Expiry succeeds if and only if `now() >= expires_at`. The predicates are mutually exclusive
and both serialise on the same lock, so **exactly at the deadline, expiration wins**.

**Authorisation is not a sale.** PaymentIntents use `capture_method: 'manual'`. A customer
who loses the race may briefly see a pending hold; it is voided and never becomes a charge.
Refunds are not used as an overselling control.

**The countdown cannot be gamed from the browser.** It starts from the server's `now()`,
measures elapsed time with a monotonic clock so changing the device clock mid-session does
nothing, re-anchors from the server every 30 seconds, and asks the server for a verdict when
it reaches zero. It is still only a display — the database decides, under lock, every time.

**Nothing is released while an outcome is unknown.** A timer reaching zero moves a
reservation to `CLOSING`, not to released. The jacket goes back in the pool only once Stripe
confirms the authorisation is dead. Ambiguous results quarantine it for a human.

Full detail: **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.

## Stack

React 19 · Vite · TypeScript (strict) · Tailwind CSS 4 · Supabase PostgreSQL · Supabase Edge
Functions (Deno) · Supabase Auth · Supabase Realtime · Stripe PaymentIntents with manual
capture · Stripe Payment Element · Vitest · Playwright · GitHub Actions.

## Running it

### Prerequisites

Node 22+, Docker, the [Supabase CLI](https://supabase.com/docs/guides/cli), and the
[Stripe CLI](https://docs.stripe.com/cli). A Stripe account in **test mode**.

### 1. Database and Edge Functions

```bash
npm install
supabase start          # prints your local API URL and keys
supabase db reset       # applies all migrations and seeds the scenario
```

`supabase db reset` leaves you with one product, fifty waiting customers, zero stock, and a
demonstration administrator (`admin@queuehold.test` / `queuehold-local-demo` — local seed
data, see `supabase/seed.sql`).

### 2. Stripe test credentials

Get your **test mode** keys from
[the Stripe dashboard](https://dashboard.stripe.com/test/apikeys). The application refuses
anything that is not `sk_test_` / `pk_test_`, and every webhook event must have
`livemode: false`.

```bash
cp .env.example supabase/functions/.env   # server side — never committed
cp .env.example .env.local                # browser side — never committed
```

Fill in:

| file | variable | value |
|---|---|---|
| `supabase/functions/.env` | `STRIPE_SECRET_KEY` | your `sk_test_…` |
| `supabase/functions/.env` | `STRIPE_WEBHOOK_SECRET` | the `whsec_…` printed by `stripe listen` (step 3) |
| `supabase/functions/.env` | `WORKER_SECRET` | `openssl rand -hex 32` |
| `.env.local` | `VITE_SUPABASE_ANON_KEY` | the publishable key from `supabase start` |
| `.env.local` | `VITE_STRIPE_PUBLISHABLE_KEY` | your `pk_test_…` |

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are injected by the Edge Functions runtime —
do not set them yourself, the CLI rejects env names starting with `SUPABASE_`.

### 3. Webhook forwarding

```bash
stripe listen --api-key "$STRIPE_SECRET_KEY" \
  --events payment_intent.amount_capturable_updated,payment_intent.succeeded,payment_intent.payment_failed,payment_intent.canceled,payment_intent.created \
  --forward-to http://127.0.0.1:54321/functions/v1/stripe-webhook
```

`--events` is required by Stripe CLI 1.57+; without it the command exits with
*"must specify events to forward"*. Copy the `whsec_…` it prints into
`supabase/functions/.env`, then start the functions.

`--api-key` is not optional in practice. The CLI's own logged-in account and the key in
`supabase/functions/.env` can be different accounts, in which case `stripe listen`
cheerfully forwards a *different* account's events and nothing you do ever arrives. Pinning
them together is the only way to know what you are looking at — see AI-13 in
[docs/AI-REVIEW.md](docs/AI-REVIEW.md).

### 4. Run

```bash
npm run functions   # terminal 1 — Edge Functions
npm run dev         # terminal 2 — http://localhost:5173
```

### 5. Scheduled worker (optional locally)

The expiry worker is scheduled by `pg_cron` every minute. Its URL and secret come from
Supabase Vault, so no secret is committed:

```sql
select vault.create_secret('http://kong:8000/functions/v1/worker', 'queuehold_worker_url');
select vault.create_secret('<your WORKER_SECRET>',                 'queuehold_worker_secret');
```

Or invoke it by hand:

```bash
curl -X POST http://127.0.0.1:54321/functions/v1/worker -H "x-worker-secret: <your WORKER_SECRET>"
```

## Demonstration (local stack)

1. Sign in at <http://localhost:5173> as `admin@queuehold.test`.
2. **Restock 3 jackets.** Watch the first three of fifty customers receive reservations and
   the queue drop to 47 waiting.
3. Open the **demonstration inbox**, reveal a private link, and open it in another tab.
4. Pay with Stripe's test card `4242 4242 4242 4242`, any future expiry, any CVC. The
   dashboard updates live — no reload.
5. To watch a reassignment, shorten one reservation and run the worker:
   ```sql
   update public.reservations set expires_at = now() where state = 'HELD';
   ```
   ```bash
   curl -X POST http://127.0.0.1:54321/functions/v1/worker -H "x-worker-secret: <secret>"
   ```
   The authorisation is voided, the jacket returns to the pool, and position 4 gets it.

The 30-minute default is never shortened in application code. `products.reservation_ttl_seconds`
is server-side and admin-only, and the tests assert the 1800-second default.

## Tests

```bash
npm run verify         # lint + typecheck + integration tests
npm run lint           # ESLint
npm run typecheck      # TypeScript, strict
npm test               # 170 integration tests against real local PostgreSQL
npm run test:db        # database and concurrency only
npm run test:stripe    # payments, webhooks, recovery, worker
npx playwright test    # 28 browser tests (+4 gated on real Stripe)
```

Concurrency tests use **separate PostgreSQL connections**, not a mocked database. Deadline
boundaries are exact rather than timed: the deadline is set relative to `now()` inside the
same transaction as the claim.

The browser specs that need a real authorisation are gated so they cannot pass by
accident — the three-step purchase journey, and passing on a partial offer, which has to
cancel an authorisation Stripe actually knows about:

```bash
E2E_REAL_STRIPE=1 npx playwright test
```

And a full reconciliation of Stripe's own records against Supabase — a capture that must
take exactly the right amount, and an expired authorisation that must take nothing:

```bash
node scripts/verify-stripe.mjs
```

The refund mechanics are verified against Stripe directly, which needs only a test key:

```bash
node scripts/verify-refund.mjs
```

Evidence, with what was and was not run: **[docs/TEST-RESULTS.md](docs/TEST-RESULTS.md)**.

## Known limitations

- **Not production-ready, and tests passing does not make it so.** See below.
- **The refund action is behind "Show settled".** A paid order is a settled reservation,
  and settled rows are hidden by default, so refunding means ticking that box first. The
  panel's header says how many settled orders there are, but the action is not on the
  default view — a discoverability cost, not a correctness one.
- **The real-Stripe browser specs retry twice.** They are the only specs whose result
  depends on a third-party iframe finishing a network load, and under a long full run that
  load intermittently exceeds a minute. The retry is scoped to those three specs and to
  that cause; every observed failure was the card inputs never mounting, never a wrong
  amount, a second intent or a changed reservation state.
- **Accepting a partial offer is paying.** There is no separate accept transition, so a
  partial offer left unpaid simply expires like any other. The brief's rule that accepting
  completes the original request is implemented as: a completed payment marks the queue
  entry `PURCHASED`, with the smaller quantity, and the customer does not stay in line for
  the remainder.
- **A full offer cannot be passed**, only taken or left to expire. Declining a full offer
  would be a way to hold the head of the queue indefinitely.
- **An external refund that is not a whole number of jackets releases nothing** and is
  flagged `needs_review` for a human. Guessing a partial jacket is worse than waiting.
- **`charge.refunded` is recorded and ignored.** It reports a running total rather than one
  refund, so it cannot be made idempotent per refund; the `refund.*` events carry the id
  everything keys on.
- **Refund adoption has a narrow edge.** A dashboard refund for exactly the amount of one
  this application has claimed but not yet confirmed is adopted as that refund rather than
  recorded separately. Documented in `docs/ARCHITECTURE.md`; the alternative turns a common
  recoverable case into a permanent double record.
- A delayed webhook that arrives after `expires_at` **loses**, even if the customer
  authorised in time. This is deliberate — trusting `event.created` would let a slow webhook
  charge for a jacket already given away — but it is a real trade-off against the customer.
- The `stripe_events` primary key prevents repeated *work*, not repeated *effects*. One
  financial effect is guaranteed by the reservation state machine and the Stripe idempotency
  keys, not by the event table. Tested directly with 20 concurrent deliveries.
- Stripe retains idempotency keys for 24 hours. Operations older than that are quarantined
  for a human rather than retried.
- `paymentIntents.search` lags writes by up to a minute, so a null result never means "safe
  to create a replacement".
- Quarantined reservations need manual resolution. There is no admin UI for that yet — the
  `ALERT.*` rows in `audit_logs` are the signal.
- Rate limiting is a fixed-window counter in PostgreSQL, keyed on the edge-assigned caller
  address (`cf-connecting-ip`, falling back to the last `x-forwarded-for` hop — never a
  forgeable leading one). Fine for this assessment, not a substitute for an edge WAF.
- Notification delivery is leased, not transactional. A deliverer that dies between handing
  a message to the provider and recording the outcome will retry after the 60-second lease,
  so the guarantee is at-least-once. A delivery the provider does not accept is marked
  `failed` and **never retried** — and `notify.ts` cannot presently tell a rejected address
  from an outage, so a minute of provider downtime drops those links permanently. No money
  or inventory invariant is involved, but the holds then lapse on schedule and three
  customers lose their turn, so this is a real cost rather than a cosmetic one. Recorded in
  [docs/AI-REVIEW.md](docs/AI-REVIEW.md) under Phase 10.
- Email delivery is simulated unless `RESEND_API_KEY` is set. The dashboard always says which.
- Stripe's Payment Element shows Bank and Klarna tabs even though the PaymentIntent is
  card-only. Stripe **rejects** a non-card confirmation server-side (verified), so this is
  UI noise rather than a money risk — but a customer who picked one would see an error.
- No reservation has been left to lapse over a real thirty minutes; expiry tests move
  `expires_at` directly. The arithmetic is asserted, the wall-clock wait is not.

## Documentation

| | |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | schema, state machine, transaction boundaries, the deadline policy |
| [docs/AI-REVIEW.md](docs/AI-REVIEW.md) | every real AI-generated defect, how it was found, what it would have cost |
| [docs/TEST-RESULTS.md](docs/TEST-RESULTS.md) | what was executed, with output — and what was not |
| [docs/TIME-LOG.md](docs/TIME-LOG.md) | time by phase |
| [CLAUDE.md](CLAUDE.md) | the engineering rules this codebase is held to |
