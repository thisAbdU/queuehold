# QueueHold architecture

> Status: complete and executed — database and allocation, Stripe integration, webhooks,
> the expiration and recovery worker, the browser application, and verification against
> Stripe test mode with real signed webhooks and a real card hold. Nothing here describes
> behaviour that has not been executed; what has *not* been run is listed explicitly under
> *Not yet run* in [TEST-RESULTS.md](TEST-RESULTS.md).

## The problem

Three jackets come back into stock. People are waiting, each for one, two or three. The
front of the queue gets private links, held for thirty minutes. If someone does not pay,
their jackets go to the next people in line. Never sell more than exist, and never charge
anyone twice.

When fewer jackets are free than a customer asked for, they are offered what there is --
a **partial offer** -- which they may take or pass on. A paid order can later be **partially
refunded**, one jacket at a time, and the refunded jacket goes back into the same FIFO
pool it came from.

## Why manual capture

With Stripe Payment Element the customer's card is authorised **client-side**, before our
server gets a vote. `stripe.confirmPayment()` moves the PaymentIntent to `requires_capture`
on its own. The sequence therefore cannot be "check eligibility, then authorise". It is:

```
authorise (hold placed)  →  server atomically claims capture  →  capture OR cancel
```

`capture_method: 'manual'` is what makes that safe. A customer who loses the deadline race
may briefly see a *pending authorisation* on their card; `PaymentIntent.cancel` voids it and
it never becomes a charge. With automatic capture the money would already have moved and we
would be refunding to avoid overselling — which is not an overselling control.

## Database design

Twelve tables:

| table | role |
|---|---|
| `products` | price in integer minor units, currency, the reservation TTL (default 1800s), `max_units`, and `allocation_round` |
| `customers` | the people in the queue; email and name, nothing payment-related |
| `inventory_units` | **one row per physical jacket**, not a counter |
| `waitlist_entries` | FIFO order from a database-generated `position` identity, plus `quantity_requested` and `passed_round` |
| `reservations` | the state machine; holds only the SHA-256 of the purchase token, plus `quantity`, `quantity_requested` and `unit_amount_minor` |
| `reservation_units` | **the claim**: one row per jacket per reservation, with its own state |
| `refunds` | one row per Stripe refund, with its own idempotency key and lease |
| `payments` | exactly one PaymentIntent per reservation, enforced by a plain unique key |
| `stripe_events` | event id is the primary key, so a replay is a constraint violation |
| `payment_operations` | durable "I am about to call Stripe" record, written before the call |
| `notifications` | durable delivery record; the only place the plaintext link exists |
| `audit_logs` | append-only activity feed; `ALERT.*` actions need a human |
| `rate_limits` | fixed-window counters for public endpoints |
| `admin_users` | which `auth.users` rows are administrators; the lookup behind `is_admin()` |

### The invariants, as constraints

Overselling is arithmetically impossible rather than conditionally avoided:

```sql
-- THE invariant. A jacket is claimed by at most one reservation that still wants it.
-- RELEASED and REFUNDED rows fall out of the index, which is exactly how an expired hold
-- and a refunded jacket become allocatable again.
create unique index reservation_units_one_live_per_unit
  on public.reservation_units (inventory_unit_id)
  where state in ('HELD', 'SOLD');

-- A refund can never have released inventory without Stripe confirming it.
alter table public.refunds add constraint refund_release_requires_success
  check (not released or status = 'succeeded');

-- The order total is derived from the per-jacket snapshot, never independently supplied.
alter table public.reservations add constraint reservation_amount_is_unit_times_quantity
  check (amount_minor = unit_amount_minor * quantity);
alter table public.reservations add constraint reservation_offer_within_request
  check (quantity <= quantity_requested);

-- one live reservation, and one purchase, per customer per product
create unique index reservations_one_active_per_customer on public.reservations (product_id, customer_id)
  where state in ('CREATING','HELD','CAPTURING','CLOSING','QUARANTINED');
create unique index reservations_one_purchase_per_customer on public.reservations (product_id, customer_id)
  where state = 'SOLD';

-- one reservation can never acquire a second PaymentIntent, so it can never double-charge
alter table public.payments add constraint payments_reservation_id_key unique (reservation_id);
alter table public.payments add constraint payments_stripe_payment_intent_id_key
  unique (stripe_payment_intent_id);

-- this application cannot record live-mode money at all
alter table public.payments      add check (livemode = false);
alter table public.stripe_events add check (livemode = false);
```

Three `inventory_units` rows exist. Each can be claimed by at most one reservation that
still holds or owns it, so a fourth sale has nowhere to live however many jackets each
reservation covers. `tests/db/invariants.test.ts` proves each of these by writing directly
to the tables as a superuser, bypassing every line of application code.

### Why the claim moved to its own table

`reservations.inventory_unit_id` was a single FK carrying two partial unique indexes. One
reservation now holds N jackets, so the claim became a row per jacket with its own state --
`HELD`, `SOLD`, `RELEASED`, `REFUNDED` -- and one partial unique index over it is still the
entirety of "never oversell".

Per-unit state is also what makes a partial refund expressible: refunding one jacket of
three moves one row, and the remaining two stay sold. Every historical reservation was
backfilled as a single-unit row with quantity 1, so older records read identically through
the new shape. A `QUARANTINED` reservation keeps its units `HELD` -- still claimed,
deliberately, because an unknown outcome never releases inventory.

## Multi-quantity and partial offers

A waiting customer records `quantity_requested` (1-3, validated in the browser, in
`join_waitlist`, and by a CHECK constraint under both). When their turn comes, allocation
takes up to that many available jackets and prices the reservation at
`unit_amount_minor x quantity`, server-side, from the product row.

If fewer are free than asked for, the reservation is created for what there is. That is the
only thing that makes an offer partial: `quantity < quantity_requested`.

**FIFO is not bent to make a request fit.** The queue is not searched for someone whose
smaller request happens to match the stock on hand, because that would let a later, smaller
request overtake an earlier, larger one. The person at the front gets the partial offer.

### Taking it, or passing

| | |
|---|---|
| **Accept** | Paying. There is no separate accept transition, so there is nothing for it to race against. Per the brief, a completed payment completes the original request: the customer leaves the queue with the smaller quantity rather than staying in line for the remainder. The Accept button reveals the payment form and does nothing else. |
| **Pass** | A real server action, and deliberately the expiry path with a different claim in front of it. `claim_offer_decline` takes the same reservation row lock, moves to `CLOSING`, and the jackets are released only once Stripe confirms the authorisation is dead. |

Because a pass *is* an expiry underneath, everything that makes expiry safe applies to it
without being re-implemented: `CLOSING` holds the inventory, an ambiguous cancellation
quarantines rather than releases, and capture / expiry / pass all contend for one row lock
so exactly one of them can win.

Two things differ at finalisation, both driven by `reservations.declined_at`:

1. The queue entry returns to `WAITING` rather than `MISSED`. `position` is an identity
   column that is never rewritten, so the original place in line is preserved by not
   touching it.
2. `products.allocation_round` is **not** bumped. Every other way inventory becomes
   available -- restock, expiry, refund -- increments it, and allocation skips any entry
   whose `passed_round` equals the current round. So the jackets a customer just declined
   are not offered straight back to them, and any *other* arrival of stock makes them
   eligible again.

A **full** offer cannot be passed, only taken or left to expire. Declining a full offer
would be a way to hold the head of the queue indefinitely, and the brief describes passing
only in the partial case.

## Partial refunds

Same three-step shape as every other external call, and the same rule about ambiguity.

| flow | tx 1 — claim | no transaction — Stripe | tx 2 — finalise |
|---|---|---|---|
| refund | `claim_refund` bounds the quantity and the amount under the reservation row lock, and writes a `refunds` row with its own key | `POST /v1/refunds`, key `refund:<reservation_id>:<n>` | `finalize_refund` moves N units `SOLD → REFUNDED`, frees them, bumps the round |

Refunds get their own table rather than a `refund` kind on `payment_operations`, because
the cardinality differs: `payment_operations` is unique on `(reservation_id, kind)` — at
most one create, capture or cancel per reservation for all time — and a reservation can be
partially refunded more than once. Each refund therefore carries its own idempotency key,
attempt counter and lease, mirroring `claim_recovery_tasks` exactly.

**What makes "never release the same inventory twice" true**, in order:

1. `refunds.released` is set in the same transaction that moves the units, under the
   reservation row lock. Twenty duplicate deliveries move inventory once.
2. The per-unit `SOLD → REFUNDED` transition is bounded and only touches rows still `SOLD`,
   so a second attempt finds nothing to move even if the flag were lost.
3. The inventory update is driven by **what this statement moved**, not by every `REFUNDED`
   row on the reservation. An earlier refund's jacket has already gone back to the pool and
   may belong to someone else by now. (This was a real bug during development — AI-14.)
4. `refund_release_requires_success` makes a released refund that Stripe did not confirm
   unrepresentable.

A pending or failed refund releases nothing. An ambiguous one leaves the refund `pending`
and is replayed by the worker under the same key, so a refund that did go through comes
back as the same object rather than a second one.

### Refunds issued outside this application

A refund created in the Stripe dashboard arrives as a `refund.created` / `refund.updated`
webhook with no row of ours behind it. `record_external_refund` is the single entry point:
it recognises a refund already known by its Stripe id, adopts one we issued but had not yet
learned the id of, and otherwise records a genuinely external one.

- Not a whole number of jackets → recorded, **nothing released**, status `needs_review`,
  `ALERT.refund_needs_reconciliation` raised. Guessing a partial jacket is worse than
  waiting for a human.
- More jackets than the reservation still holds → releases what remains and flags the
  difference. It can never release more units than the reservation still owns.

`charge.refunded` is deliberately **not** acted on: it reports a running total rather than
one refund, so it cannot be made idempotent per refund. The `refund.*` events carry the
refund id everything keys on.

**The known edge in adoption.** A refund we issued is matched by reservation, amount and
`stripe_refund_id is null`. If a human issues a refund for exactly the same amount in the
dashboard during the window where our own refund is claimed but unconfirmed, the webhook
adopts our row instead of recording theirs, and one jacket is released rather than two
refunds being recorded. Adoption is still the right default — without it, a refund whose
response was lost would be recorded twice — and the window is the gap between tx 1 and
tx 2. It is recorded here rather than guarded against, because the alternative (never
adopting) turns a common recoverable case into a permanent double record.

## Reservation state machine

```mermaid
stateDiagram-v2
    [*] --> CREATING: allocate (jacket held, PaymentIntent not yet persisted)
    CREATING --> HELD: activate — PaymentIntent persisted, 30 min clock starts
    CREATING --> QUARANTINED: PaymentIntent creation ambiguous

    HELD --> CAPTURING: claim_payment_capture, only while now() < expires_at
    HELD --> CLOSING: claim_reservation_expiry, only at or after expires_at
    HELD --> CLOSING: claim_offer_decline — customer passed, partial offers only

    CAPTURING --> SOLD: Stripe confirmed capture
    CAPTURING --> HELD: capture failed, time remains — customer may retry
    CAPTURING --> CLOSING: capture failed, out of time
    CAPTURING --> QUARANTINED: capture outcome unknown

    CLOSING --> EXPIRED: Stripe confirmed cancel → jackets released, next in line offered
    SOLD --> SOLD: finalize_refund — N units REFUNDED, back in the pool
    CLOSING --> SOLD: capture won anyway; jacket never left us, so honour it + ALERT
    CLOSING --> QUARANTINED: cancel timed out or ambiguous → jacket withheld

    SOLD --> [*]
    EXPIRED --> [*]
```

`CREATING`, `CAPTURING` and `CLOSING` are *external call in flight* states. Each has a
matching `payment_operations` row written **before** the Stripe call, so a crash mid-call is
recoverable rather than ambiguous.

Inventory moves `AVAILABLE → HELD → SOLD`, or `HELD → AVAILABLE` on a confirmed expiry, or
`HELD → QUARANTINED` when an outcome is unknown.

## Transaction boundaries

**No Stripe HTTP call ever happens inside an open transaction.** Every flow is three steps:

| flow | tx 1 — claim | no transaction — Stripe | tx 2 — finalise |
|---|---|---|---|
| allocate | lock product, take units + queue heads, create `CREATING` reservations, write `create_payment_intent` ops and notifications | `POST /v1/payment_intents`, idempotency key `pi_create:<reservation_id>` | `activate_reservation`: persist intent, state `HELD`, `expires_at = now() + ttl` |
| capture | `claim_payment_capture` → `CAPTURING`, write `capture` op | `POST /v1/payment_intents/:id/capture`, under the key stored on that op | `finalize_sale` → `SOLD`, unit `SOLD`, queue entry `PURCHASED` |
| expire | `claim_reservation_expiry` → `CLOSING`, write `cancel` op | `POST /v1/payment_intents/:id/cancel`, key `cancel:<reservation_id>` | `finalize_cancellation` → `EXPIRED`, unit `AVAILABLE`, then allocate again |

`expires_at` is set in **tx 2**, not tx 1. The thirty minutes start when the link first
becomes payable, not when the row was created.

## Concurrency strategy

- **Allocation** serialises on `SELECT ... FROM products WHERE id = $1 FOR UPDATE`. Two
  allocators cannot see the same `AVAILABLE` unit. The partial unique indexes are the
  backstop if that lock is ever removed.
  *ponytail: one lock per product is ample for a single SKU; shard per unit only if a single
  product ever needs genuinely parallel allocation throughput.*
- **Restock** takes the same product lock *before* counting existing units, so the count it
  checks `max_units` against cannot go stale between the read and the insert. Two
  simultaneous restocks of three produce three jackets: the second blocks, re-counts, and is
  refused with `QH001`, which the Edge Function returns as HTTP 409. The optional
  `p_request_id` is checked under that same lock and refused with `QH002` if already applied,
  so a restock whose *response* was lost is recognised as a retry rather than repeated; a
  partial unique index on `audit_logs.request_id` is the backstop.
- **Capture and expiry** contend for the same `reservations` row lock. Whichever transaction
  wins leaves the row out of `HELD`, so the loser's predicate can no longer be true. There is
  no window between the two checks.
- **The expiry sweep** uses `FOR UPDATE SKIP LOCKED`, so N workers partition the due set
  instead of queueing behind each other.
- **Lock order is fixed** — product → inventory_unit → reservation → waitlist_entry — in
  every function, so concurrent callers block rather than deadlock.

## The exact-deadline policy

One rule, in SQL, on authoritative database time:

- `claim_payment_capture` succeeds **iff** `state = 'HELD' AND now() < expires_at`.
- `claim_reservation_expiry` succeeds **iff** `state = 'HELD' AND now() >= expires_at`.

The predicates are mutually exclusive and exhaustive, and both serialise on the same row
lock. **Exactly at `expires_at`, expiration wins** — capture needs strictly less-than.

`now()` is the transaction timestamp, so it is constant within a transaction. That is what
makes the boundary testable without sleeps: the test sets `expires_at = now() + '1 millisecond'`
*in the same transaction* as the claim, and the comparison is exact rather than approximate.

Once capture is claimed, `claim_reservation_expiry` returns `not_expirable` on the state
check alone — the jacket cannot be reassigned until the payment outcome is resolved. Once
expiry is claimed, `claim_payment_capture` returns `expired` and the old PaymentIntent is
never captured.

### The delayed-webhook trade-off

The clock we judge by is **when the capture claim reaches our database**, not when Stripe
says the card was authorised. A webhook delayed past `expires_at` loses, even though the
customer authorised in time.

This is deliberate. The alternative — trusting `event.created` — lets a slow webhook
reassign-then-charge a jacket that has already been given to someone else. We prefer "an
in-time customer occasionally loses their hold, and their authorisation is voided" over
"we oversell". The customer's own browser calls the finalise endpoint immediately after
`confirmPayment` resolves, so the webhook is the backup path, not the primary one.

## Recovery and reconciliation

Every external call is preceded by a committed `payment_operations` row carrying its
idempotency key. A crash between tx 1 and tx 2 leaves that row `pending`, and the recovery
worker resolves it by *querying Stripe for the existing object* — never by creating a new one.

The key is **stable across a replay and rotated across a retry**, and the difference is the
whole point. An *ambiguous* outcome must be replayed under the same key, which is what makes
a capture that may already have happened a no-op at Stripe rather than a second charge. A
*definite* failure is the opposite: the reservation returns to `HELD` so the customer can try
again, and that attempt is a new request. Stripe stores the first response for a key and
replays it on reuse — **errors included** — so reusing the key there would answer the retry
with the earlier failure and keep doing so until the hold lapsed. `release_capture_claim`
rotates the key on exactly that path and nowhere else; `defer_payment_operation`, which
handles the ambiguous case, leaves it alone. The stored value on the row is the single source
of truth, so a rotation reaches every path that captures.

Stripe retains v1 idempotency keys for **24 hours**, which comfortably covers a 30-minute
reservation. An operation older than that window is **quarantined** for human review rather
than retried, because a replay outside the retention window is a new request to Stripe.

Ambiguity never releases inventory:

- cancel times out → `QUARANTINED`, jacket withheld, `ALERT.quarantined` logged
- capture succeeds while `CLOSING` → the jacket had not been released yet, so the sale is
  honoured and `ALERT.sale_after_expiry_claim` is logged
- capture succeeds while `EXPIRED` → the jacket may already belong to someone else; the
  reservation is quarantined and `ALERT.unexpected_capture` is logged for a human. Refunds
  are a human decision, never an automatic overselling control.

## Security model

- RLS is enabled on every table and `anon` holds **zero** table grants and **zero**
  executable functions. An anonymous visitor cannot reach PostgREST at all; the public
  purchase page talks only to the rate-limited `checkout` Edge Function, which runs as
  `service_role` and resolves the token through `get_reservation_by_token` on its behalf.
  (Earlier phases granted `anon` execute on that one function. Nothing used it — the page
  always went through the Edge Function — so the grant was removed rather than left as an
  unused opening. `tests/db/invariants.test.ts` asserts the count is zero.)
- Administrators get `SELECT` only, gated on `public.is_admin()`. Every write goes through
  `service_role` in an Edge Function.
- All privileged functions are `SECURITY DEFINER` with `search_path = ''` and fully
  schema-qualified names. `EXECUTE` is revoked from `PUBLIC` and granted explicitly.
- Purchase tokens are 32 bytes of CSPRNG, hex encoded. `reservations` stores only the
  SHA-256; the plaintext link exists solely in the admin-only `notifications` row.
- `livemode = false` is a CHECK constraint on both `payments` and `stripe_events`: this
  application physically cannot record live money.

## Edge Functions

| function | auth | role |
|---|---|---|
| `checkout` | none (token in query) | resolve a private link into reservation state, rate limited |
| `pay` | none (token in body) | the browser's post-authorisation call; asks the database whether capture may proceed |
| `stripe-webhook` | Stripe signature | verified event intake |
| `admin-restock` | Supabase Auth + `admin_users` | add jackets and offer them down the queue |
| `admin-refund` | Supabase Auth + `admin_users` | refund whole jackets; the quantity is bounded by the database, not by this endpoint |
| `decline` | none (token in body) | the customer passes on a partial offer |
| `join` | none | join the waiting list asking for 1-3; `GET` returns the public product facts the page renders |

`verify_jwt` is **off** for all four. The platform's JWT check only proves that *a* key was
presented, and the publishable anon key is one — it is not an authorisation control.
Authorisation is done inside each function: the purchase token for `checkout` and `pay`, the
Stripe signature for the webhook, and an explicit `admin_users` lookup for `admin-restock`.
Verified locally: an anon-key bearer token is rejected by `admin-restock` with 401.

## One source of truth for two runtimes

`supabase/functions/_shared/` contains no Deno or Node globals. The same modules are imported
by the Edge Functions (Deno, via `deno.json`'s import map) and by the Vitest suite (Node, via
`package.json`). The only thing that differs is the `Db` implementation:

- production — `supabase-js` `.rpc(fn, {p_foo: ...})` under the service role
- tests — `pg` with PostgreSQL named-argument notation, `public.fn(p_foo => $1)`

The call sites are byte-identical, so the orchestration under test is the orchestration that
ships. The `PaymentProvider` interface is swapped the same way: Stripe in production, a
fault-injecting fake in the `[simulated]` suites.

## Webhook idempotency, and the limit of it

Five levels, in order of authority:

1. `stripe_events.id` primary key — a redelivered event id does no work.
2. `payments.stripe_payment_intent_id` unique — one PaymentIntent exists once.
3. `payments.reservation_id` unique — a reservation can never acquire a second intent.
4. Atomic reservation transitions — `claim_payment_capture` succeeds for exactly one caller.
5. Stripe idempotency keys — a replayed capture is a no-op at Stripe too.

**The honest limit:** level 1 prevents repeated *work*, not repeated *effects*. The event
claim commits before the Stripe call, so twenty simultaneous deliveries can all claim. What
actually guarantees one financial effect is levels 2–5. This is tested directly: twenty
concurrent deliveries of one event across twenty connections produce exactly one sale and
one capture.

An event claimed but never finished (a crashed handler) is deliberately left claimable
rather than marked done, so it is picked up again rather than silently swallowed.

## Stripe retry windows

- **Idempotency keys are retained for 24 hours** (API v1). A 30-minute reservation sits well
  inside that, so replaying `pi_create:<id>`, `capture:<id>` or `cancel:<id>` is safe for the
  whole life of a reservation. An operation older than the window is quarantined for human
  review rather than retried, because a replay outside retention is a *new* request.
- **`paymentIntents.search` lags writes by up to a minute.** A null result does not prove no
  intent exists, so recovery treats it as "unknown" and replays the idempotency key instead.
- Ambiguous outcomes retry with exponential backoff (5s, 10s, 20s, 40s, 80s, capped at 5
  minutes, 6 attempts) and then quarantine. Inventory is never released along that path.

## API version note

This was built against Stripe SDK v23 / API `v2608`. `payment_method_types` has been removed
from `PaymentIntent.create` and replaced by **`allowed_payment_method_types`**. See AI-5 in
`docs/AI-REVIEW.md`.

## The expiration and recovery worker

One Edge Function, `worker`, invoked every minute by `pg_cron` through `pg_net`, and
manually during demonstrations. Six stages, each isolated so a failure in one does not
abandon the rest of the pass — the stage that releases inventory still runs even if
notification delivery is broken.

| stage | what it does |
|---|---|
| expirations | `claim_due_expirations` (FOR UPDATE SKIP LOCKED) → cancel each authorisation → release only on confirmation |
| recovery | `claim_recovery_tasks` → replay interrupted creations, captures and cancellations under the keys stored on their operation rows |
| refunds | `claim_pending_refunds` → replay refunds whose Stripe outcome was never confirmed, under the same key, releasing nothing until Stripe says succeeded |
| events | `claim_stuck_events` → re-handle webhook events whose handler died mid-flight |
| reallocation | offer confirmed-released jackets to the next people in line and arm their links |
| housekeeping | `close_settled_operations` closes operations their reservation has outgrown |
| notifications | deliver pending records, simulated or live |

### Safe under concurrent workers

Two mechanisms, deliberately layered:

1. **Leases.** `claim_recovery_tasks`, `claim_stuck_events` and
   `claim_pending_notifications` select `FOR UPDATE SKIP LOCKED` inside an `UPDATE` that
   pushes `next_attempt_at` 60 seconds out. A second worker running in the same instant
   sees a different set, and a worker that dies does not block its work forever.
   The lease, not the row lock, is what makes this safe: the lock is gone the moment the
   claiming function's own transaction commits, which is long before the external call it
   authorises has finished.
2. **Atomic claims.** Every transition still goes through `claim_payment_capture` /
   `claim_reservation_expiry`, which take the reservation row lock. Two workers racing is
   wasteful, never wrong.

Verified with four concurrent workers over three lapsed reservations: three cancellations,
three reallocations, zero duplicates — and again with four workers sweeping while a buyer
captures, which ends at exactly one sale and three accounted-for jackets.

### Scheduling

The schedule lives in a committed migration; its URL and secret do not. Both are read from
Supabase Vault by name, so nothing secret is in git:

```sql
select cron.schedule('queuehold-worker', '* * * * *', $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'queuehold_worker_url'),
    headers := jsonb_build_object('Content-Type','application/json',
      'x-worker-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'queuehold_worker_secret')),
    body := '{}'::jsonb, timeout_milliseconds := 20000);
$$);
```

`net.http_post`, not `extensions.http_post`: pg_net installs into its own `net` schema
whatever the `with schema` clause says. The wrong one fails silently every minute — see
AI-8 in [AI-REVIEW.md](AI-REVIEW.md).

Populate once per environment:

```sql
select vault.create_secret('https://<project>.supabase.co/functions/v1/worker', 'queuehold_worker_url');
select vault.create_secret('<openssl rand -hex 32>',                             'queuehold_worker_secret');
```

The endpoint authenticates on `x-worker-secret` with a length-checked, non-short-circuiting
comparison. There is no user in a cron invocation, and the anon key is not an authorisation
control.

### The scheduler is not load-bearing for safety

A stalled or disabled worker cannot cause an expired reservation to take money. The capture
gate is `now() < expires_at` evaluated in the database under a row lock, independent of any
scheduler. The worker's job is to *release* inventory and reconcile, not to enforce the
deadline.

Enforcement additionally happens on the request path: `get_reservation_by_token` reports
`effective_state = 'EXPIRED'` on read when the deadline has passed regardless of stored
state, and `pay` closes a lapsed reservation inline when it finds one.

