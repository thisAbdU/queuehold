# AI-generated defects and development review

I maintained this defect log throughout the development and verification of the application.
It records the issues reproduced during implementation, automated testing and code review,
along with their corrections, supporting evidence and any remaining verification limitations.

I used Claude Code as a development assistant, while taking responsibility for reviewing the
implementation, investigating issues and evaluating the results against the project requirements.

**Attribution key**

- **AI self-review** — identified by Claude Code through review of AI-generated code.
- **AI-assisted testing** — surfaced by an automated test, the toolchain or an integration check.
- **Human review** — identified by me, Abdulfetah, through direct review of the code or application behavior.
- **Reviewer question** — raised as a question by the assessing team during the second-round
  technical review, then reproduced, diagnosed and corrected by me.

I identified four specific human-review findings:

| ID | Finding | Development phase |
|---|---|---|
| HR-1 | Reservation countdown affected by mid-session device clock changes | Phase 4 |
| HR-2 (REV-7) | Notification claim did not prevent duplicate delivery | Phase 7 |
| HR-3 (REV-8) | Rate-limit key grouped distinct clients behind the same proxy | Phase 7 |
| HR-4 | Restocking twice put six jackets in a system that promises three | Phase 9 |

The original REV-7 and REV-8 identifiers are retained alongside HR-2 and HR-3 for
traceability to the existing review and test records. Other findings retain their recorded
discovery method or review identifier.

Two further defects were found after the assessment was submitted, from questions put to me
during the second-round technical review. They are recorded under their own attribution
rather than as my own findings:

| ID | Finding | Prompted by |
|---|---|---|
| RQ-1 | A capture retried after a definite failure could never succeed | *"What does Stripe answer the second time, and does he get the jacket?"* |
| RQ-2 | Restock had no way to tell a retry from a second request | *"My internet drops before the answer comes back, and I press it again."* |

Phase 11 adds five more, from extending the application with multi-quantity reservations,
partial offers and partial refunds. AI-14 is the one worth reading: a partial refund that
could free a jacket another customer had already paid for. AI-18 was found by deploying —
a pass that worked perfectly and told the customer it had failed.

---

## Human review — initial finding

### HR-1 · The countdown could be moved by anyone who changed their system clock

**Severity:** medium (display integrity; no financial impact) · **Found by:** **Abdulfetah, human review** · **Commit:** `fix: anchor countdowns to a monotonic clock`

**My review question.** *"Does the countdown work properly without being dependent on the
machine?"*

**What the code claimed.** The hook carried a confident docstring: *"A browser clock that is
wrong, or deliberately altered, changes only what this displays."* AI-11 had already fixed a
frozen-countdown bug in the same file, so it had been read carefully once and signed off.

**What I found.** The issue was reproduced by driving a real browser and manipulating its clock:

| probe | before the fix |
|---|---|
| Clock wrong by +3 days **at page load** | `29:58` — correct |
| Clock jumped **+20 minutes mid-session** | `29:56` → **`9:56`** |
| Clock dragged **back one hour mid-session** | countdown gains an hour |
| Re-syncs with the server while `HELD`? | **never** |

**Why it was wrong.** The anchor defended against the wrong problem. It fixed the *starting
point* using the server's `now()` — so a device whose clock is simply wrong is handled — but
then measured elapsed time with `Date.now()`, which is wall-clock. A clock changed *after*
load moves the countdown one-for-one. And because a live page never re-fetched, nothing ever
corrected it.

**What could have happened with real payments.** No money could move: the capture gate is
`now() < expires_at` evaluated in PostgreSQL under a row lock, and a browser cannot reach it.
But a customer could watch a countdown reading `25:00` while their reservation had already
lapsed, click Pay, and be refused. Equally, dragging the clock backwards would show time
that did not exist. The display is the only promise the customer can see, and it was
breakable from the client.

**The correction.**
1. Elapsed time is measured with `performance.now()` — monotonic, unaffected by wall-clock
   changes.
2. A live reservation re-anchors from the server every 30 seconds, so residual drift —
   including a laptop that suspended and resumed — is corrected from the authoritative
   source instead of accumulating.
3. The displayed clock reaching zero is not treated as a verdict: the page asks the server
   once and renders whatever it is told.

**The tests proving the correction.** Three in `tests/e2e/checkout.spec.ts`:
*"ignores the device clock being wrong before the page even loads"*, *"ignores the device
clock being changed while the page is open"* (forward twenty minutes, then back an hour),
and *"asks the server for a verdict when the countdown reaches zero"*.

The second was **run against the pre-fix implementation to confirm it fails**, and it does,
by exactly the injected drift:

```
Expected: <= 1
Received:    20.016666666666666
```

A regression test that has never been seen to fail is a guess.

**What this says about the review process.** A comment asserting a property is not evidence
of that property. This file had been read, reasoned about, and already corrected once —
and the docstring made the wrong behaviour *less* likely to be questioned, not more. My
review question exposed an assumption that earlier AI-assisted checks had missed. Browser
testing with a modified device clock confirmed the issue.

---

## Phase 1 — database and allocation

### AI-1 · Recovery from a lost PaymentIntent response was structurally impossible

**Severity:** high · **Found by:** AI self-review · **Commit:** `feat: implement transactional FIFO inventory allocation`

**What was generated.** The `reservations` table carried this CHECK:

```sql
constraint reservation_live_needs_deadline
  check (state in ('CREATING') or expires_at is not null)
```

The reasoning behind it was sound — a reservation must never be live without a deadline —
and `CREATING` was correctly exempted, since the thirty-minute clock does not start until
the link is armed.

**Why it was wrong.** It forbade every *other* state from having a null `expires_at`,
including `QUARANTINED`. But `CREATING → QUARANTINED` is the exact landing state for the
scenario the brief calls out by name: Stripe creates the PaymentIntent, the response is lost
or the process dies, and we must not blindly create a replacement. A reservation in that
situation has no deadline, because it was never activated.

**How it was discovered.** While writing `finalize_cancellation` and tracing which states
`quarantine_reservation` could be reached from. No test existed yet; the constraint was
written in one pass and the recovery path in another, and the contradiction only surfaced
when the two were read together.

**What could have happened with real payments.** `quarantine_reservation` would have raised
a check violation and rolled back. The reservation would stay stuck in `CREATING` with its
jacket flagged `HELD` forever: inventory permanently leaked, no recovery path, and a
PaymentIntent possibly live at Stripe that nothing in the system knows how to resolve. With
three jackets, one such event removes a third of the stock from sale with no way to get it
back short of manual SQL.

**The correction.**

```sql
constraint reservation_live_needs_deadline
  check (state not in ('HELD', 'CAPTURING', 'CLOSING', 'SOLD', 'EXPIRED')
         or expires_at is not null)
```

Stated as what must *have* a deadline rather than what may skip one. `CREATING` and
`QUARANTINED` are both permitted to have none.

**The test proving the correction.**
`tests/db/lifecycle.test.ts` → *"can be quarantined straight out of CREATING, before any
deadline exists"*. It allocates without activating, quarantines, and asserts the jacket ends
`QUARANTINED` rather than being handed to the next person in the queue.

---

### AI-2 · `EXTRACT` schema-qualified as if it were an ordinary function

**Severity:** none (never ran) · **Found by:** AI-assisted testing (migration failed to apply)

CLAUDE.md requires every SECURITY DEFINER function to pin `search_path = ''` and
schema-qualify its calls. Applying that rule mechanically produced
`pg_catalog.extract(epoch from ...)`, which is a syntax error: `EXTRACT` is SQL grammar, not
a callable identifier. Corrected to bare `extract(...)`, which resolves to
`pg_catalog.date_part` regardless of `search_path` because `pg_catalog` is always implicitly
searched.

Recorded because it shows the failure mode of applying a security rule without understanding
its mechanism, not because it posed any risk — the migration simply refused to apply.

---

### AI-3 · `ON CONFLICT DO UPDATE` referenced the target table by schema-qualified name

**Severity:** none (never ran) · **Found by:** AI-assisted testing (migration failed to apply)

`set attempts = public.payment_operations.attempts + 1` — inside `ON CONFLICT DO UPDATE` the
existing row is addressed by table alias, not by a qualified name. Fixed by aliasing the
insert target (`insert into public.payment_operations as po ... set attempts = po.attempts + 1`).
Same root cause as AI-2: over-applying the qualification rule.

---

## Phase 2 — Stripe integration

### AI-4 · `LEAST` schema-qualified, breaking every ambiguous-outcome retry

**Severity:** high · **Found by:** AI-assisted testing (`tests/stripe/recovery.test.ts`) · **Commit:** `feat: integrate Stripe manual capture payments`

**What was generated.** `defer_payment_operation` — the function that backs off and retries
after an ambiguous Stripe result — computed its delay with:

```sql
next_attempt_at = now() + pg_catalog.make_interval(
  secs => pg_catalog.least(300, (2 ^ v_op.attempts)::integer * 5))
```

**Why it was wrong.** `LEAST` is SQL grammar, not a callable function, so
`pg_catalog.least` does not resolve. The function compiled (PL/pgSQL bodies are not
validated at creation) and failed only when executed. Exactly the same root cause as AI-2,
but this one reached a shipped function because no Phase 1 test exercised the retry path.

**How it was discovered.** The failure-recovery suite. Nine tests went red at once with
`function pg_catalog.least(integer, integer) does not exist`.

**What could have happened with real payments.** This is the handler for *every* ambiguous
Stripe outcome — a capture whose response was lost, a cancel that timed out. Hitting it
would raise inside the error path, so the webhook would return 500 forever, the reservation
would be stuck in `CAPTURING` or `CLOSING`, and the jacket would be neither sold nor
released. The failure mode is worst precisely when Stripe is already having a bad day:
the recovery mechanism would be broken by the same event it exists to recover from.

**The correction.** `least(300, ...)`, unqualified. The same audit was run across all
migrations for `greatest`, `coalesce`, `nullif`, `extract`, `substring`, `position`,
`overlay`, `trim` and `cast` — no other instances.

**The tests proving the correction.** The whole of `tests/stripe/recovery.test.ts`, in
particular *"quarantines once the bounded retries are exhausted"* and *"keeps the jacket
quarantined when the cancel never resolves"*, both of which drive the backoff to exhaustion.

---

### AI-5 · A Stripe parameter that was correct for years and no longer exists

**Severity:** high (caught before it ran) · **Found by:** AI-assisted testing (`tsc`) · **Commit:** `feat: integrate Stripe manual capture payments`

**What was generated.** The canonical card-only PaymentIntent:

```ts
await stripe.paymentIntents.create({
  amount, currency,
  capture_method: 'manual',
  payment_method_types: ['card'],
})
```

**Why it was wrong.** On Stripe API `v2608` (SDK v23), `payment_method_types` has been
**removed** from `PaymentIntentCreateParams` and replaced by
`allowed_payment_method_types`. This is a pure training-data artifact: the old name was
correct in essentially every Stripe example written before 2026, which is exactly what
makes it dangerous — it looks right to a reviewer too.

**How it was discovered.** `npm run typecheck`:
`TS2561: 'payment_method_types' does not exist in type 'PaymentIntentCreateParams'`.
Confirmed against the installed SDK's own type definitions and against the current
"Place a hold on a payment method" documentation, which uses
`allowed_payment_method_types` throughout.

**What could have happened with real payments.** Stripe rejects unknown parameters, so
*every* PaymentIntent creation would have failed with an invalid-request error. No private
link would ever arm. Not a money-loss bug, but a total outage of the product's only
function — and one that no amount of mocking would have revealed, because a mock accepts
whatever you hand it. The real SDK's types caught it.

**The correction.** `allowed_payment_method_types: ['card']`, with a comment recording the
rename so a future reader does not "fix" it back.

**The test proving the correction.** `npm run typecheck` is clean and runs in CI. The
parameter itself is only exercised against real Stripe in Phase 5; this is noted as
**not yet verified against the live test-mode API**.

---

### A design limitation found by self-review, not a defect

While writing `claim_stripe_event` it became clear that claiming an event and performing its
work cannot be one transaction, because the Stripe call sits between them. So the event-id
primary key prevents repeated *work*, not repeated *effects*, and twenty simultaneous
deliveries can all claim.

That is not a bug — the reservation state machine and the Stripe idempotency keys are what
actually guarantee one financial effect — but it would have been dishonest to present the
event table as the guarantee. It is documented as a limitation in `docs/ARCHITECTURE.md` and
tested directly: twenty concurrent deliveries across twenty connections produce exactly one
sale and one capture.

---

## Phase 3 — expiration and recovery worker

### AI-6 · Three-valued logic silently disabled the "this payment event was dropped" alert

**Severity:** medium · **Found by:** AI-assisted testing (`tests/stripe/worker.test.ts`) · **Commit:** `feat: implement expiration and payment reconciliation`

**What was generated.** `flag_abandoned_events` raises an operational alert for webhook
events that have exhausted their retries, and guards against re-flagging the same event:

```sql
where status in ('received', 'failed')
  and attempts >= p_max_attempts
  and last_error not like '%[abandoned after max attempts]%'
```

**Why it was wrong.** `last_error` is nullable, and `NULL NOT LIKE '…'` evaluates to NULL,
not TRUE. So any event that exhausted its retries *without ever recording an error
message* was excluded from the alert by the very clause meant to prevent duplicates. The
logic reads as "has not already been flagged" but actually means "has an error message and
has not already been flagged".

**How it was discovered.** The test *"flags an event that has exhausted its retries for
human attention"* inserted an event with `attempts = 12` and no `last_error`, and got zero
flagged.

**What could have happened with real payments.** `ALERT.event_abandoned` is the single
signal that a Stripe event has been given up on. A dropped `payment_intent.succeeded` means
a customer has been charged and the application does not know — the jacket is not marked
sold, the queue may reassign it, and nobody is told. The alert exists precisely for that,
and it would have fired for some events and not others depending on whether an error string
happened to have been written.

**The correction.** `coalesce(last_error, '') not like '%[abandoned after max attempts]%'`.

**The test proving the correction.** As above, plus the same test asserting the event is
**not** flagged a second time on the next pass — so the deduplication still works.

---

### AI-7 · The same mistake, a third time — and a permanent guard

**Severity:** none individually (caught before running) · **Found by:** AI-assisted testing (migration refused to apply)

`coalesce` was schema-qualified as `pg_catalog.coalesce(...)` in the fix for AI-6. That is
the third instance of the same class: **AI-2** (`extract`), **AI-4** (`least`), and now
`coalesce`. All three come from applying CLAUDE.md rule 21 — *"schema-qualify all names"* —
to constructs that are SQL *grammar* rather than callable functions.

Three occurrences is a pattern, not bad luck, so the fix is not another one-line correction.
`tests/db/invariants.test.ts` now contains a *migration hygiene* test that reads every
committed migration and fails on `pg_catalog.<keyword>(` for `least`, `greatest`, `coalesce`,
`nullif`, `extract`, `overlay`, `position`, `substring`, `trim` and `cast`.

This matters more than it looks: PL/pgSQL does not validate function bodies at creation, so
these mistakes compile and only fail when the code path actually runs. For AI-4 that path
was the recovery handler — the code that runs when something has *already* gone wrong.

**What this says about AI-generated code,** since that is what the assessment is about: the
model applied a correct security rule uniformly and without understanding its mechanism.
Rules get followed; the reason behind them does not survive. Every instance looked plausible
in review. Only execution, or a test that encodes the distinction, catches them.

---

### AI-8 · A cron job that ran every minute and failed every minute

**Severity:** high · **Found by:** AI-assisted testing (live cron run) · **Commit:** `feat: implement expiration and payment reconciliation`

**What was generated.** The migration installed pg_net with
`create extension if not exists pg_net with schema extensions;` and the scheduled job
called `extensions.http_post(...)`.

**Why it was wrong.** pg_net always creates its functions in its own `net` schema; the
`with schema` clause does not move them. So `extensions.http_post` does not exist.

**How it was discovered.** Only by letting the schedule actually fire. `cron.schedule`
returned a job id, `cron.job` showed the job `active = true`, and the Supabase dashboard
would have shown a healthy, scheduled worker. The failure was visible **only** in
`cron.job_run_details`:

```
jobid 1  failed  15:51:00  ERROR: function extensions.http_post(url => text, ...) does not exist
```

**What could have happened with real payments.** Nothing would ever expire automatically.
Lapsed reservations would sit in `HELD` forever, their jackets attached to customers who
never paid, and the queue behind them would never advance. The product's headline promise —
*"if one doesn't pay, it goes to the next person"* — would simply not happen, silently, with
every surface reporting that the scheduler was running fine. A unit test of the worker
function passes regardless; only invoking the real schedule catches it.

**The correction.** `create extension if not exists pg_net;` and `net.http_post(...)`, with
a comment recording why the `with schema` clause is misleading here.

**The evidence proving the correction.** `cron.job_run_details` shows the next run
`succeeded` at 15:52:00, the edge runtime log shows the worker served that request, and
`net._http_response` records `status_code 200`. All three are quoted in
`docs/TEST-RESULTS.md`.

---

### AI-9 · Two worker stages fighting over the same operation (found via a flaky test)

**Severity:** low · **Found by:** AI-assisted testing (intermittent failure) · **Commit:** `feat: implement expiration and payment reconciliation`

**What was generated.** `payment_operations.next_attempt_at` defaulted to `now()` when an
operation was created, which made a brand-new operation immediately eligible for the
worker's *recovery* stage.

**Why it was wrong.** With several workers running, worker A's **expiry** stage would claim
a reservation and create its `cancel` operation, while worker B's **recovery** stage picked
that same operation up in the same instant and called Stripe for it too. Not a correctness
bug — the shared idempotency key makes the second call a no-op — but a duplicated external
call on every single expiry under concurrency.

**How it was discovered.** The four-concurrent-worker test asserted exactly three
`cancelIntent` calls and intermittently saw more. The test passed on the following run, but accepting that result would have hidden the
underlying problem. The assertion was correct and the system was wrong.

**The correction.** `next_attempt_at` now means *"when a recovery worker may take this
over"*, and is set 60 seconds ahead at creation, so the caller that created an operation
owns it first. `defer_payment_operation` still shortens it on failure, which is exactly
when a different worker should be allowed in. The column carries a `comment on column`
stating that contract.

**The test proving the correction.** *"expires three lapsed reservations exactly once
between them"* and *"cannot oversell when workers and a buyer run simultaneously"*, run
**8 consecutive times with 8 clean results**.

---

## Phase 4 — frontend

### AI-10 · `npm run typecheck` was green because it was checking nothing

**Severity:** high (a verification defect) · **Found by:** AI self-review · **Commit:** `feat: build reservation dashboard and checkout`

**What was generated.** `tsconfig.json` was written in Phase 1, when the project had no
frontend, with:

```json
"include": ["tests", "supabase/functions/_shared", "*.config.ts"]
```

The entire `src/` tree was then added in Phase 4 and **never added to `include`**.

**Why it was wrong.** `npx tsc --noEmit` exited 0 and reported no errors — while not
reading a single line of the application. Three phases of test-results documentation cite
"typecheck clean" as evidence. For Phases 1–3 that claim was true; the moment `src/`
existed it silently became a claim about nothing.

**How it was discovered.** Noticing that `tsc` returned instantly and clean immediately
after writing several hundred lines of new React, which was implausible. Checking `include`
confirmed it.

**What could have happened.** No money bug — but this is the "misleading test coverage"
failure the brief asks to hunt for, and it is the kind that makes every *other* claim
suspect. A green check that inspects nothing is worse than no check, because it stops you
looking.

**The correction.** `include` now covers `src`, and `lib`/`jsx`/`types` were added so the
frontend is genuinely type-checked. `npm run build` runs `tsc --noEmit` before `vite build`,
so the bundle cannot be produced from code that does not type-check.

**The test proving the correction.** Re-running `tsc` after the fix surfaced real errors in
`src/` (later fixed), which is itself the proof it is now reading those files. CI runs
`npm run typecheck`.

---

### AI-11 · A countdown that would have been frozen at its starting value

**Severity:** medium · **Found by:** AI self-review (before it ran) · **Commit:** `feat: build reservation dashboard and checkout`

**What was generated.** The hook anchoring the countdown to database time:

```ts
const skew = new Date(serverNow).getTime() - Date.now()
return new Date(expiresAt).getTime() - (Date.now() + skew)
```

**Why it was wrong.** `skew` was recomputed on every render. Expanding it,
`Date.now() + (serverNow - Date.now())` is just `serverNow` — a constant. The countdown
would have re-rendered four times a second and displayed `30:00` forever, right up until
the reservation silently expired.

**How it was discovered.** Re-reading the file immediately after writing it. No test
existed; the rendered output would have looked perfectly plausible in a screenshot.

**What could have happened with real payments.** A customer watching a frozen `30:00` while
their reservation lapsed, then being told the jacket was gone. No money lost, but precisely
the kind of thing that generates "your site stole my jacket" support tickets.

**The correction.** The offset is captured **once**, in a ref, when `serverNow` arrives;
elapsed time is then measured locally from that anchor.

**The test proving the correction.** `tests/e2e/checkout.spec.ts` →
*"shows the jacket, the server-side price and a thirty minute countdown"* reads the
countdown, waits, reads it again, and asserts the value **changed**. Asserting only that
`29:xx` is displayed would have passed against the broken version.

---

### AI-12 · Seeded auth user that GoTrue could not read

**Severity:** low (local only) · **Found by:** AI-assisted testing (live login attempt)

The demo administrator was seeded into `auth.users` leaving the token columns NULL. GoTrue
scans those into Go strings, so every sign-in failed with
`Scan error on column index 3, name "confirmation_token": converting NULL to string is
unsupported` — surfaced to the browser as an opaque `500: Database error querying schema`.
Fixed by seeding `''` for `confirmation_token`, `recovery_token`, `email_change_token_new`,
`email_change`, `email_change_token_current`, `phone_change`, `phone_change_token` and
`reauthentication_token`.

Recorded because the symptom pointed nowhere near the cause: nothing in the error mentions
NULL handling, and the row looked correct in `psql`.

---

### A design fix that came out of writing tests

Panels were `<section>` elements with a visible heading but no accessible name, so they had
no `region` role and were invisible to `getByRole`. Rather than reach for brittle
CSS-path selectors, the components were fixed: `Panel` now sets `aria-label`, and the
metric tiles render as a `<dl>` with `data-metric` hooks. The tests got stable selectors
and screen-reader users got named landmarks — the test difficulty was pointing at a real
accessibility gap.

---

### Found while fixing HR-1 · The test harness deadlocked against the product's own Realtime feed

**Severity:** high (as a verification defect) · **Found by:** AI-assisted testing

Immediately after the HR-1 fix, 24 of 129 integration tests failed with `deadlock detected`.
The suite had been green minutes earlier and nothing in `tests/db` had changed. The
PostgreSQL log named both parties exactly:

```
Process 4075 waits for AccessExclusiveLock on relation 18508; blocked by process 3137.
Process 3137 waits for AccessShareLock     on relation 18668; blocked by process 4075.
  Process 4075: truncate public.audit_logs, public.notifications, … restart identity cascade
  Process 3137: select * from realtime.list_changes($1, $2, $3, $4)
```

The harness reset itself with `TRUNCATE`, which takes `ACCESS EXCLUSIVE` on eleven tables.
Supabase Realtime's change poller holds `ACCESS SHARE` on the same published tables and
acquires them in a different order. A straightforward lock-ordering cycle.

**Why it appeared only now.** Phase 4 was the first time anything *subscribed* to Realtime.
Before the dashboard existed, `list_changes` had nothing to poll for and the two never
contended. Adding a product feature destabilised the verification harness — and if this had
surfaced in CI instead of locally, the obvious reading would have been "flaky tests, add a
retry", which would have buried it.

**The correction.** The reset now uses `DELETE` in foreign-key order, which needs only
`ROW EXCLUSIVE` and cannot form a cycle with readers, and rewinds the identity sequences
with `setval` on the sequences themselves so no table lock is taken at all. The tables hold
tens of rows; the cost is irrelevant.

**Verified:** 129 integration tests × 3 consecutive runs, and 20 browser tests × 3
consecutive runs, with the dev server running and Realtime actively polling — the exact
condition that produced the deadlock.

---

### Found in the same pass · A debounce that a busy system can starve

**Severity:** medium · **Found by:** AI self-review, prompted by one intermittent failure

The dashboard coalesced Realtime notifications with a plain trailing debounce:

```ts
if (pending.current) clearTimeout(pending.current)
pending.current = setTimeout(() => void refresh(), 250)
```

Every event pushes the deadline out. Under a sustained stream of changes — which is exactly
what a busy restock-and-sell period looks like — the refresh is never reached and the
dashboard silently stops updating, while appearing connected. A single intermittent failure
of the Realtime browser test was the only hint.

**The correction.** The coalescing window is now capped: if the oldest pending notification
is more than a second old, the read happens immediately regardless of continuing events.
Bursts are still collapsed; starvation is not possible.

---

## Phase 5 — verification

### AI-13 · "Webhooks verified" would have been false

**Severity:** high (as a verification defect) · **Found by:** AI-assisted testing · **Commit:** `test: verify against real Stripe test mode`

**What happened.** Early in Phase 5, before the application's own secret key was available,
`stripe trigger payment_intent.succeeded` was used to prove the webhook endpoint. It worked:
a real Stripe event, a real Stripe signature, a 200 response, a row in `stripe_events`. That
result was written into `docs/TEST-RESULTS.md` as *"Real Stripe — webhook path VERIFIED"*.

It was true, and it was also misleading.

**Why.** Once the real secret key arrived and the application created its own
PaymentIntents, `stripe_events` stayed **empty**. The reason is visible in the object ids:
the intents were `pi_3Uqg5G0geezrkSdJ…` while the CLI was logged into
`acct_1TSjNC1CsaSHpF8D` and had been emitting `evt_3Uqfrc1CsaSHpF8D…`. *The Stripe CLI and
the secret key belonged to different Stripe accounts.* `stripe listen` was faithfully
forwarding a different account's events to our endpoint, and our endpoint was faithfully
ignoring them as unknown PaymentIntents — which is exactly correct behaviour, and exactly
why nothing looked wrong.

**How it was discovered.** Querying `stripe_events` after a successful real capture and
finding zero rows, then comparing account fragments in the object ids.

**What could have happened with real payments.** The webhook is the *backup* path: it is
what captures a payment when the customer's browser dies after authorising, and what
reconciles a capture whose response was lost. Deployed with a mismatched endpoint, every
one of those recoveries would silently never happen. Reservations would sit in `CAPTURING`
until the worker's bounded retries quarantined them, and customers who had authorised
successfully would be told their payment was being checked by hand.

Worse is what it does to the evidence: a webhook endpoint that correctly ignores a foreign
account's events looks *identical* to one that is working. Signature verification passes.
Responses are 200. Rows appear in `stripe_events`. Only the absence of rows for your **own**
payments gives it away, and nothing prompts you to look for an absence.

**The correction.** `stripe listen --api-key "$STRIPE_SECRET_KEY" …` pins the listener to
the account that owns the key. Documented in the README, and the signing secret is taken
from that listener.

**The evidence proving the correction.** After the fix, real events about our own intents
arrive and are handled:

```
evt_3UqgIo…1tDY  payment_intent.amount_capturable_updated  processed
evt_3UqgIo…1pCu  payment_intent.succeeded                  processed
evt_3UqgIo…0Q85  payment_intent.canceled                   processed
```

with the ledger unchanged at 1 sold / 18900 captured, because `/pay` had already captured.

**The lesson for this assessment.** The first "VERIFIED" claim was reached by running a real
command and reading a real success. It was still wrong, because the test proved the endpoint
could handle *an* event, not *its own* events. Verification has to assert on the thing you
actually care about, and "no rows appeared" is a result that has to be looked for
deliberately — nothing fails to tell you about it.

---

### A Playwright finding that was NOT an application defect

The real-Stripe journey failed for some time at the Pay button, and it would have been easy
to conclude the payment flow was broken. Driving the page manually showed the opposite:
`form.requestSubmit()` produced a real authorisation, a real capture and a `SOLD`
reservation.

The cause was that Stripe's Payment Element keeps growing as its Link and wallet blocks
load — the pay button ends up at y≈1010 on a 720px viewport — so the element shifted out
from under Playwright's click between the hit-test and the click itself. The fix was in the
test (scroll, let layout settle, click, then assert the button entered its busy state), not
in the application.

Recorded because the instinct when a payment test fails is to go looking for a payment bug,
and an hour could have been lost there. Driving the thing by hand first is cheaper than
reasoning about it.

---

## Phase 6 — independent review

Read as if by someone who did not write it, with claims tested rather than re-read. Six
findings, all reproduced before being fixed and all with a regression test that was shown
to fail against the original code. Commit: `fix: address independent review findings`.

### REV-1 · Rate limiting was free to bypass

**Severity: high** · `supabase/functions/_shared/http.ts`

```ts
const forwarded = req.headers.get('x-forwarded-for')
return forwarded?.split(',')[0]?.trim() || …
```

`X-Forwarded-For` is `client, proxy1, proxy2…` and every entry except the last is written
by the caller. Taking `[0]` means the attacker chooses their own rate-limit bucket.

**Reproduction.** Twelve requests from one machine, each with a different
`X-Forwarded-For`, produced **twelve buckets of one** — while the real gateway address sat
in its own bucket counting correctly, visible and unused:

```
checkout:10.0.0.1      1
checkout:10.0.0.2      1
…
checkout:192.168.32.1  2     ← the real one, appended by Kong
```

**Why it matters.** This is the only control on a public, unauthenticated endpoint. With it
bypassed, the purchase and checkout endpoints can be hammered at will — each request
costing a database round trip and, on `/pay`, potentially a Stripe call.

**Fix.** Read the **last** hop, the one our own gateway appends from the real socket
address, which a caller cannot forge.

**Verified after.** 140 requests with 140 forged headers → one bucket, 120 × `200`,
20 × `429`.

**Revisited in Phase 7.** That "one bucket" is both the proof the bypass closed and the
symptom of what REV-8 fixes: the last hop names a proxy, so behind an edge with more than
one hop every caller shares a single counter. See REV-8.

---

### REV-2 · Phase 5's own expiry evidence came from a racy script

**Severity: high (as a verification defect)** · `scripts/verify-stripe.mjs`

The real-Stripe reconciliation proved "expired authorisation → cancelled, no money taken".
It did so by authorising a card, **then** moving the deadline into the past, then running
the worker.

That ordering is a race the script loses whenever webhooks are actually flowing:
authorising fires a real `payment_intent.amount_capturable_updated`, and the webhook's
backup capture path correctly captures it immediately — before the script expires anything.

**Reproduction.** Re-running it after the review fixes produced:

```
worker              : {"claimed":0,"expired":0}  reallocated = 0
after cancellation  : stripe status = succeeded | amount_received = 18900
supabase            : reservation = SOLD
NO MONEY TAKEN      : NO **
```

The application behaved correctly throughout — it captured a valid authorisation on a
valid reservation, which is exactly what it should do. The *test* was wrong.

**Why it matters.** This is the finding I most want on the record. The original run passed,
and was reported as verified. It passed partly because webhooks were not being delivered at
the time (AI-13), and afterwards it passed or failed depending on timing. A green result
from a non-deterministic test is not evidence, and it had already been written into
`docs/TEST-RESULTS.md` as though it were.

**Fix.** Expire **first**, then authorise. That is deterministic, and it is the case
actually worth proving: a real £/$189 hold placed on a card after the deadline, which must
never become a charge.

**Verified after.** Three consecutive runs, all `YES`:

```
deadline            : moved into the past before any authorisation
authorised anyway   : stripe requires_capture | real hold on the card = 18900
after the webhook   : reservation = HELD   (capture refused)
worker              : {"claimed":1,"expired":1}  reallocated = 1
after cancellation  : stripe canceled | amount_received = 0 | captured = false
```

---

### REV-3 · A live payment credential copied into an audit table

**Severity: medium** · `claim_stripe_event`

Stripe's `payment_intent` event payloads include the intent's `client_secret`. The whole
payload was stored verbatim in `stripe_events.payload`, so every webhook wrote a bearer
credential for that PaymentIntent into a table that nothing reads it from, and that every
administrator can select.

**Reproduction.**
```sql
select payload::text ~ 'pi_[A-Za-z0-9]+_secret_' from public.stripe_events;
-- true
```

**Fix.** Strip it at the storage boundary — `p_payload #- '{data,object,client_secret}'`
inside the function — so every caller is covered rather than only the one we remembered to
change. Existing rows were scrubbed by the same migration.

**Test.** *"strips the PaymentIntent client secret before storing an event"*, which also
asserts the rest of the payload survives. Confirmed to fail against the previous function.

---

### REV-4 · A fallback that asserted the thing it was meant to verify

**Severity: medium** · `supabase/functions/_shared/webhook.ts`

```ts
p_amount_captured_minor: object.amount_received ?? resolved.amount_minor,
```

On `payment_intent.succeeded`, if the event did not state `amount_received`, the code
substituted **our expected price**. `finalize_sale` then compared that value against the
reservation, found it equal, and recorded a full sale — for a capture whose amount was
never actually confirmed.

**Why it matters.** Low probability, high consequence: the entire purpose of passing the
amount is so the database can refuse a mismatch. A default that fills in the expected
answer turns a verification into a formality.

**Fix.** A `succeeded` event without a numeric `amount_received` quarantines the
reservation and raises `ALERT.webhook_missing_amount`.

**Test.** Confirmed to fail against the old code —
`expected { status: 'processed' } to deeply equal { status: 'quarantined' }`.

---

### REV-5 · Privilege tests that could pass while checking nothing

**Severity: medium (test quality)** · `tests/db/invariants.test.ts`

The access-control tests asserted only an **absence**: `expect(leaks).toEqual([])`. A typo
in the query returns no rows and passes just as happily as a correctly locked-down
database. T-2 earlier in this project was exactly that failure, caught by luck.

Worse, there was no test at all for the case that matters most: *an authenticated user who
is not an administrator*. Anonymous access was proven denied; a signed-in non-admin was
never checked, and RLS being *enabled* says nothing about the policies being *right*.

**Fix.** Every absence assertion now has a positive control proving the query can see
something, and a new test impersonates a non-admin via `request.jwt.claims` and asserts
every table reads empty — with the administrator as the positive control, so the test
cannot pass by the impersonation silently failing.

---

### REV-6 · The private link disclosed more than the page uses

**Severity: low** · `get_reservation_by_token`

The token-addressed endpoint returned `customer_email`. The purchase page never reads it.

**Reproduction.** `GET /functions/v1/checkout?token=…` →
`"customer_email": "dmitri.adeyemi@queuehold.test"`.

**Why it matters.** A private link is a bearer credential. If one is forwarded, pasted into
a support ticket or logged by a proxy, everything it discloses goes with it. There is no
reason for that set to be larger than what the page renders.

**Fix.** Removed from the composite type and the function. The response now carries exactly
the twelve fields the page uses.

---

### Examined and found sound — recorded so the absence is deliberate

- **Lock ordering.** Every state transition takes `reservations` first; allocation alone
  starts at `products` and then descends product → unit → waitlist. No cycle exists between
  them. No deadlock was constructible.
- **Privilege escalation.** A signed-in non-administrator reads empty from every table
  (now a test). `anon` holds no table grants and no executable function.
- **Double capture via the webhook backup path.** `amount_capturable_updated` arriving
  after `/pay` has captured results in `already_sold`; verified against real Stripe with the
  ledger unchanged.
- **Misdirected PaymentIntents.** A webhook cannot be pointed at the wrong reservation:
  resolution goes through `payments.stripe_payment_intent_id`, never event metadata.
- **Overselling.** Three units, partial unique indexes for one live and one sold
  reservation each. No path was found that writes a fourth.

No finding was manufactured to lengthen this list.

---

## Phase 7 — second review pass

After the Phase 6 fixes, I performed a second review of the repository to look for
remaining concurrency and trust-boundary issues and to cross-check the implementation
against its documentation. During this human review, I identified two additional defects:
the notification claim and the rate-limit key. Both were reproduced before being fixed.
Neither directly affects the movement of money, but both matter to the reliability and
security of the system.

### HR-2 (REV-7) · Notification claim allowed duplicate delivery

**Severity: medium** · **Found by:** **Abdulfetah, human review** ·
**Verification:** Reproduced against the running database · `supabase/migrations/20261225130000_payments.sql`

**How I identified it.** While reviewing the notification delivery logic, I identified
that the claim operation updated a pending notification to the same status without
establishing a lease. I compared it with the recovery-task and webhook-event claim
mechanisms, then the issue was reproduced using two separate database connections.

```sql
return query
  update public.notifications n
     set status = 'pending'            -- ← they were already 'pending'
   where n.id in (
     select id from public.notifications
      where status = 'pending'
      order by created_at limit p_limit
      for update skip locked
   )
  returning n.*;
```

Every other hand-out in this system takes a **lease**: `claim_recovery_tasks` and
`claim_stuck_events` both push `next_attempt_at` sixty seconds into the future inside the
same `UPDATE`, and the worker migration's own header says so — *"Everything here is a
lease-and-claim"*. This one wrote a value that was already there. The only thing stopping a
second caller was the `FOR UPDATE SKIP LOCKED` row lock, and that lock is released the
instant the function's own transaction commits — which is long before the email it
authorises has been handed to anyone.

**Why it is reachable rather than theoretical.** There are genuinely two deliverers, and
they are not coordinated. `admin-restock` calls `deliverPendingNotifications` inline
immediately after arming the links, and `pg_cron` fires the worker — which calls the same
function — every sixty seconds. A restock that lands on the minute boundary has both
running at once.

**What it would cost.** The duplicated message is the one carrying `purchase_url` — the
plaintext private link, the bearer credential that the whole security model is built
around keeping to a single copy (`reservations` stores only its SHA-256; the notification
row is deliberately the only place the plaintext exists). Sending it twice doubles the
number of copies in transit and in mailboxes, and it is the kind of duplicate a customer
reads as "did I get two jackets?". No money moves — capture is still gated in the database
under a row lock — but "we only ever send your private link once" stops being true.

**Reproduction, before the fix.** Two separate `psql` connections, one after the other:

```
pending notifications                     : 6
claim 1 (connection A)                    : 6
claim 2 (connection B, immediately after) : 6      ← the same six rows, handed out twice
```

**The fix.** `supabase/migrations/20261226090000_notification_lease.sql` gives
`notifications` the same `next_attempt_at` lease the other two claim functions have, with
a partial index to match, and rewrites the claim to set it sixty seconds out. After:

```
claim 1 (connection A)                    : 1
claim 2 (connection B, immediately after) : 0
```

A deliverer that dies mid-send releases its work after the lease rather than holding it
forever, so the guarantee is at-least-once rather than at-most-once — which is the right
way round for a notification and the wrong way round for a charge, which is why captures
do not work like this.

**The regression test**, `tests/stripe/worker.test.ts` → *"leases a claimed notification so
a second deliverer cannot send it again"*, uses two real connections and was run against
the pre-fix function and seen to fail:

```
AssertionError: expected [ { id: … }, { id: … }, { id: … } ] to deeply equal []
```

**What this says about the review process.** Phase 6 read the money paths adversarially
and the notification path as plumbing. The bug was not subtle — it is a self-assignment
sitting under a comment block describing leases — and it survived because *"everything
here is a lease-and-claim"* was read as a description of the code rather than as a claim
to check against it. A file's own documentation is the last place a defect gets looked for.

---

### HR-3 (REV-8) · Rate-limit correction grouped distinct clients into one bucket

**Severity: low** · **Found by:** **Abdulfetah, human review** ·
`supabase/functions/_shared/http.ts`

**How I identified it.** While reviewing the Phase 6 rate-limit correction, I identified
that using the last forwarded hop could group distinct clients behind the same proxy
into a shared rate-limit bucket. I revisited the earlier verification evidence to
evaluate the distinction between a non-forgeable key and a genuinely per-client key.

REV-1 fixed a real bypass: `X-Forwarded-For` is `client, proxy1, proxy2…`, every leading
entry is written by the caller, so reading `[0]` lets an attacker mint a fresh rate-limit
bucket per request. The fix read the **last** hop instead, which a caller cannot forge.

Unforgeable, and correct as far as it goes. But the last hop is the address of the
*nearest proxy*, not of the client. Behind an edge that adds more than one hop, every
caller in the world resolves to the same string and shares one fixed-window counter of 120
requests a minute. The limiter stops being a per-client control and becomes a global
throttle that any single caller can exhaust on everyone else's behalf — a bypass traded
for a denial of service.

This is visible in Phase 6's own evidence, read a second time: *"140 requests, 140 forged
`X-Forwarded-For` values → **1 bucket**"*. That line was written as proof the bypass was
closed. It is also a demonstration that distinct callers collapse together, which is the
same observation wearing a different hat.

**The fix.** Prefer `cf-connecting-ip`, which the edge **overwrites** on ingress with the
real client address — so it is both unforgeable *and* per-client — and keep the last
forwarded hop as the fallback. `unknown` remains the local-development case, where there
is no edge and one bucket is the honest answer.

**Honest limits.** No deployed edge was available to observe here, so this rests on the
documented behaviour of `cf-connecting-ip` rather than on a measurement, and
`docs/TEST-RESULTS.md` lists it under *Not yet run* as such. What *is* now pinned down is
the property itself: `tests/unit/http.test.ts` asserts that a forged `X-Forwarded-For`
prefix cannot mint a new bucket (REV-1) and that two clients behind one proxy get
different buckets (REV-8). REV-1 was fixed in Phase 6 with no automated test behind it —
140 requests by hand, once. That gap is closed here too.

---

### Documentation that had drifted away from the code

Not defects in the product, but defects in the record, which for an assessment is nearly
the same thing — and two of them would have read as a contradiction to anyone checking the
documents against each other. Each was verified against the running database or the
committed migration rather than against memory.

| document | what it said | what the code does |
|---|---|---|
| `ARCHITECTURE.md` | "The frontend is not written. Real Stripe test-mode verification has not been run." | Both were done in Phases 4 and 5. The status header had simply never been updated. |
| `ARCHITECTURE.md` | "The only function an anonymous caller may execute is `get_reservation_by_token`." | `anon` can execute **nothing**. The Phase 1 grant was revoked in Phase 6 and `invariants.test.ts` asserts zero — so the architecture document was describing an opening that no longer exists. Confirmed with `has_function_privilege` across all 29 functions. |
| `ARCHITECTURE.md` | cron body quoted as `extensions.http_post(...)` | The committed migration uses `net.http_post`. The document was quoting, verbatim, the exact broken form that **AI-8 in this very file** records as a cron job that failed silently every minute. |
| `TEST-RESULTS.md` | "exactly two functions executable by `anon`" | Zero. |
| `README.md` | "129 integration tests", "17 browser tests" | 140 and 20 (+3 gated). |

The third is the one worth dwelling on. A reader who took the architecture document as
the specification and the AI review as the defect log would have found the specification
prescribing the defect. Documentation drifts in exactly this direction: the fix lands in
the migration and the test, and the prose that quoted the old code keeps quoting it.

---

### Examined again and found sound

- **The deadline predicates.** `now() < expires_at` for capture, `now() >= expires_at` for
  expiry, both under the same row lock. Re-derived from the SQL rather than the comments;
  still exclusive, still exhaustive, still expiration-wins at the boundary.
- **`release_capture_claim` dereferencing a null deadline.** It compares
  `now() < v_res.expires_at` on a `CAPTURING` row. Reachable only if a reservation could be
  `CAPTURING` with `expires_at is null`, which the `reservation_live_needs_deadline` check
  constraint forbids. Safe because of a constraint, not because of the function — which is
  the right place for it to be safe.
- **A webhook arriving before activation.** `resolve_payment_intent` would find no payment
  row and the event would be ignored rather than acted on — so an authorisation could in
  principle go uncaptured. Not reachable: the client secret is only released by
  `get_reservation_by_token` once the reservation is `HELD`, which requires the payments
  row to exist, so no card can be authorised before the row it would resolve to.
- **`close_settled_operations` closing live work.** It only touches operations whose
  reservation has already left the state that needed them.
- **The 24-hour idempotency window.** Still quarantine-rather-than-retry past the window;
  still only covered by simulated tests, and still recorded as such.

This second review added two human-identified findings (HR-2 and HR-3), with regression
coverage and the verification limitations recorded above. Together with HR-1, they
demonstrate the importance of direct developer review alongside AI-assisted implementation
and testing.

---

## Phase 9 — found by using the deployed application

### HR-4 · Restocking twice put six jackets in a system that promises three

**Severity:** medium (no overselling occurred; scenario fidelity and the legibility of the
invariant) · **Found by:** **Abdulfetah, human review** · **Commit:** `fix: cap inventory at
the product ceiling`

**What I did.** Clicked *Restock 3 jackets* twice on the deployed dashboard, and asked
whether six people holding links was correct.

**What the database held.**

```
units:        6  (1 SOLD, 5 HELD)
reservations: 6  (1 SOLD, 5 HELD)   — 6 distinct customers, 6 payments
waitlist:     1 PURCHASED, 5 OFFERED (positions 2–6), 44 WAITING
```

**Nothing was oversold.** Every per-unit invariant held: one live reservation per jacket, one
`payments` row per reservation, six distinct customers, and strict FIFO order down the queue.
Six jackets had arrived, so six people were offered one. The engine was right.

**It was still wrong.** The scenario is *three jackets came back* — a fixed quantity, not an
amount that grows per click. And a reader checking "never more than three" against a screen
showing six reservations reads it as the invariant breaking. A system whose central promise
is a limit should not depend on nobody pressing the button twice.

**The correction.** `products.max_units`, defaulting to 3, enforced inside
`restock_inventory` in the same transaction that inserts the units, under the product row
lock that function already takes. A second restock blocks on that lock, re-counts after the
first commits, and is refused with `QH001`, which the Edge Function returns as HTTP 409
`stock_cap_reached`. The dashboard disables the button at the ceiling and says why — a
courtesy, not the guarantee.

The ceiling is a column rather than a literal for the same reason the TTL is: receiving more
stock is a real thing a shop does, and hard-coding 3 would misrepresent why the limit exists.
Like the TTL it is server-side and admin-only; no request body can raise it.

**The tests proving the correction.** Two in `tests/db/allocation.test.ts`: a second restock
of three is refused and the product still holds exactly three jackets; and two simultaneous
restocks of three, on separate connections, produce **three jackets, not six** — one caller
wins, the other is refused with `QH001`. The second test is the one that matters, because
the count inside the function is only trustworthy while the row lock is held.

**What this says about the review process.** Every automated test restocked once, so no test
could have found this. It took a person using the application the way a stranger would —
which is also how the assessment will be read.

---

## Phase 10 — second-round technical review

Two questions from the assessing team, each describing a sequence rather than naming a bug.
Both turned out to be real. I have recorded them under their own attribution because I did
not find them; I reproduced, diagnosed and corrected them.

### RQ-1 · A capture retried after a definite failure could never succeed

**Severity:** high (a customer with a valid card and time remaining cannot buy) ·
**Found by:** **the assessing team's question**, reproduced and corrected by me ·
**Commit:** `fix: rotate the capture idempotency key after a definite failure`

**The question.** *"Someone's page asks your server to take the payment before his card is
approved. A minute later he pays properly, with 20 minutes left. What does Stripe answer the
second time, and does he get the jacket?"*

**What I traced.** The first call is handled correctly. `claim_payment_capture` checks state
and deadline — not whether the intent is capturable — so it claims, and Stripe rejects the
capture with `payment_intent_unexpected_state`. `rethrow()` in `stripe-provider.ts` classifies
a `StripeInvalidRequestError` as **definite**, and `release_capture_claim` hands the
reservation back to `HELD` precisely so the customer can try again. That is the design
working.

The second call is where it breaks. `claim_payment_capture` re-claims and the capture goes to
Stripe carrying `capture:<reservation_id>` — **the same key the failed attempt used.** Stripe
saves the status code and body of the first response for a key and replays it on reuse,
errors included. So the legitimate capture is answered with the earlier failure, and so is
every attempt after it, until the hold lapses and the jacket is offered to the next person in
line.

**Why it survived every test.** `tests/support/fake-provider.ts` recorded an idempotency key
only inside its success branch, so a rejected capture never stored one and the retry worked in
simulation. The harness modelled replay-on-success and not replay-on-error, and the existing
test *"leaves the reservation payable and never creates a second intent"* — which walks this
exact sequence — passed on a path the real API would have failed. Recorded separately as T-4.

**Why the key was wrong rather than the state machine.** A stable key is correct for the case
it was written for: an **ambiguous** result, where replaying the key is what stops a second
charge. It is wrong for a **definite** failure, after which the state machine deliberately
permits another attempt. The code already distinguished the two —
`defer_payment_operation` for ambiguous, `release_capture_claim` for definite — and the key
simply did not follow that distinction.

**The correction.** The stored `payment_operations.idempotency_key` is now the single source
of truth rather than a value recomputed at each call site:

1. `claim_payment_capture` reads the key back with `RETURNING` instead of deriving it, so a
   rotation survives into the next attempt. Its `already_claimed` branch reads the stored key
   too, rather than returning a recomputed one.
2. `release_capture_claim` rotates the key to `capture:<reservation_id>:<attempts+1>` **only**
   on the release-to-`HELD` path. `attempts` is monotonic, so successive rotations cannot
   collide. The out-of-time path does not rotate, because no further capture will happen.
3. Nothing changes on the ambiguous path. `defer_payment_operation` leaves the key alone and
   recovery replays it exactly as before — `claim_recovery_tasks` already returned the key
   from the row, so the rotation reaches every path that captures.

**What I rejected.** Refusing the early claim when `payments.status` is not `requires_capture`
looks like the tidier fix and is not safe: that column is only as fresh as the last webhook,
and the browser calls `pay` immediately after `confirmPayment`, usually before
`amount_capturable_updated` has arrived. Gating on it would refuse the primary success path.

**The test proving the correction.** The existing test in `tests/stripe/payments.test.ts`
becomes the regression test once the harness models Stripe properly, with one assertion added
to pin the mechanism rather than only the outcome. Both were **run against the pre-fix
function** on the live database to confirm they fail:

```
AssertionError: expected 'capture:c32b10d7-…' not to be 'capture:c32b10d7-…'
```

and, with that assertion removed so the behaviour itself is visible:

```
AssertionError: expected 'failed' to be 'sold'
```

The second is the customer: valid card, twenty minutes left, refused.

### RQ-2 · Restock had no way to tell a retry from a second request

**Severity:** medium (contained by the stock cap in this configuration; not in general) ·
**Found by:** **the assessing team's question**, reproduced and corrected by me ·
**Commit:** `fix: make restock recognise a retried request`

**The question.** *"I press Restock, my internet drops before the answer comes back, and I
press it again. There are 3 jackets in the box. How many can your app sell?"*

**The answer is three**, and it was worth working out why. The first transaction had already
committed — only its response was lost — so the second press meets three existing units
against `max_units = 3` and is refused with `QH001`. HR-4's ceiling absorbs it.

**But it absorbs it by coincidence.** The button sends 3 and the cap is 3, so a retry is
refused by the ceiling rather than recognised as a retry. Raise `max_units` to 6 because six
jackets are genuinely arriving, and the same double press inserts three more units for stock
that does not exist. The ceiling defends the quantity; nothing defended the *identity* of the
request.

**The correction.** `restock_inventory` takes an optional `p_request_id`, and refuses one it
has already applied with `QH002`, which the Edge Function returns as HTTP 409
`already_applied`. The check sits under the product row lock the function already takes — so
two simultaneous retries of the same press serialise, and the second re-reads after the first
commits — with a partial unique index on `audit_logs.request_id` as the backstop if that lock
is ever removed. Same shape as the stock cap directly above it.

It rides on the audit row restock already writes rather than a table of its own: that row
exists exactly once per applied restock, which is precisely the thing being deduplicated.

The identifier names the administrator's *intent*, not the HTTP attempt. The dashboard holds
it across a failed attempt and clears it once the server has answered, so pressing again after
a dropped connection is a retry of the same restock, while pressing again after a successful
one is a new restock — which the cap then judges on its own terms.

**The tests proving the correction.** Two in `tests/db/allocation.test.ts`, both with
`max_units` raised to 6 so that what refuses is the replay check and not the ceiling: a
sequential replay of the same request id is refused with `QH002` while a different id still
succeeds, and two simultaneous calls carrying the *same* id on separate connections produce
one restock and one `QH002`.

### Raised in the same review and not corrected

The third question — *"Resend is down for one minute, right when the first three links go
out"* — did not find a new defect, but it did find documentation that papers over a real
trade-off. `notify.ts` has one failure path: anything that is not a 2xx throws, and the catch
marks the notification `failed`, which `claim_pending_notifications` never selects again. The
README describes this as *"a message that the provider rejects is marked failed and not
retried at all"*, which is accurate for a rejection and misleading for an outage. A one-minute
Resend failure permanently drops those links; the holds then lapse on schedule and the jackets
go to the next three people.

No money or inventory invariant is involved, which is what that README sentence was defending,
but "does not touch inventory" is too strong: three jackets sit unsellable for the full thirty
minutes and three customers lose their turn. The correction is to retry on 5xx and transport
failures by leaving the row `pending` and backing off `next_attempt_at` — the lease column
added in Phase 7 is already there — and to reserve `failed` for a 4xx rejection. It is
recorded here rather than fixed because it needs its own regression test against a provider
stub that can distinguish the two, and I would rather it be listed accurately than fixed in a
hurry.

---

## Phase 11 — multi-quantity, partial offers and partial refunds

Four defects reproduced while extending the application. Three were caught by tests or by
the repository's own guards; the first was caught by reading the diff, and is the one that
mattered.

### AI-14 · A partial refund could free a jacket somebody else had already bought

**Severity:** high (overselling) · **Found by:** AI self-review of the diff, before the
feature was committed · **Commit:** `feat: multi-quantity reservations, partial offers and partial refunds`

**What was generated.** `finalize_refund` moved N units from `SOLD` to `REFUNDED`, then
freed the inventory rows behind them:

```sql
update public.inventory_units set state = 'AVAILABLE'
 where id in (
   select ru.inventory_unit_id from public.reservation_units ru
    where ru.reservation_id = v_res_id and ru.state = 'REFUNDED'
 )
   and state = 'SOLD';
```

**Why it was wrong.** The subquery names *every* `REFUNDED` row on the reservation, not the
ones this call just moved. A jacket refunded earlier has already gone back into the pool and
been offered to the next person in line. If that person **paid**, their reservation now owns
it and its `inventory_units` row is `SOLD` again — which is precisely what the `and state =
'SOLD'` guard was looking for. The second refund on the original order would then flip a
jacket somebody else had bought back to `AVAILABLE`, and the queue would be offered it a
third time.

The `and state = 'SOLD'` clause reads like a safety check. It is the opposite: it is the
condition that makes the bug fire, and only once the resold jacket has been paid for, which
is why the first version of the regression test did not catch it.

**What could have happened with real payments.** One physical jacket, two paying customers,
and no constraint violated anywhere — `reservation_units_one_live_per_unit` is satisfied
because the second reservation's row is legitimately `SOLD`; it is the *inventory* row that
is lying. The system would have reported three jackets with four owners.

**The correction.** Drive the inventory update from what the statement actually moved:

```sql
with moved as (
  update public.reservation_units
     set state = 'REFUNDED', released_at = now()
   where id in (select ru.id from public.reservation_units ru
                 where ru.reservation_id = v_res_id and ru.state = 'SOLD'
                 order by ru.created_at, ru.id limit v_ref.quantity for update)
  returning inventory_unit_id
)
update public.inventory_units u set state = 'AVAILABLE'
  from moved m where u.id = m.inventory_unit_id;
```

**The test proving the correction.** `tests/stripe/refunds.test.ts`, *"is not freed a second
time by a later refund on the same order"*: refund one of three, let the queue take it, let
the new customer **pay**, then refund a second jacket from the original order. Run against
the pre-fix function:

```
AssertionError: expected 'AVAILABLE' to be 'SOLD'
```

That is the resold jacket being taken back from the person who bought it.

**What this says about the review process.** My first version of this test resold the jacket
but did not complete the sale, so the unit was `HELD` rather than `SOLD`, the guard excluded
it, and the test passed against the broken function. A regression test that has never been
seen to fail is a guess — recorded again as T-5, because it is the second time in this
repository that an almost-right test hid a real defect.

### AI-15 · Dropping a column does not break the functions that use it, until it runs

**Severity:** high (expiry stopped working entirely) · **Found by:** AI-assisted testing

`reservations.inventory_unit_id` was replaced by the `reservation_units` join table. Six
functions referenced it; the migration updated four and missed `claim_reservation_expiry`
and `claim_payment_capture`, both only in an `audit_logs` insert.

PL/pgSQL does not validate function bodies at creation time, so **every migration applied
cleanly** and `supabase db reset` reported success. The failure appears when the function
is first called:

```
error: record "v_res" has no field "inventory_unit_id"
```

Eighteen tests failed at once, which is the only reason this was a ten-minute problem rather
than a production one. The audit of what still referenced the dropped column was done
afterwards, against the live catalogue rather than by reading:

```sql
select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public' and p.prosrc like '%inventory_unit_id%';
```

Worth keeping as a habit: a schema change in this codebase is not finished when the
migration applies, it is finished when that query returns only the functions you intended.

### AI-16 · A text CASE assigned straight into an enum column

**Severity:** medium (every externally-initiated odd-amount refund errored) · **Found by:**
AI-assisted testing

`record_external_refund` chose a status inline:

```sql
case when v_qty < 1 then 'needs_review' else 'pending' end
```

PostgreSQL types that as `text`, and `refunds.status` is `public.refund_status`, so the
insert raised `column "status" is of type public.refund_status but expression is of type
text`. It only fired on the external-refund path, which is the path a human reaches for
when something has already gone wrong. Fixed with an explicit cast; caught by the
not-a-whole-number-of-jackets test.

### AI-17 · The privilege regression recurred on new tables, and the test caught it again

**Severity:** medium (anon and authenticated held ALL on two new tables) · **Found by:**
AI-assisted testing

Supabase's default privileges grant `ALL` on a newly created table in `public` to `anon`
and `authenticated`, exactly as they do for functions. `reservation_units` and `refunds`
were created with a `create policy` and a `grant select`, and inherited everything else:

```
AssertionError: expected [ …(26) ] to deeply equal []
```

This is the same class of mistake as the one in Phase 10, in its table form rather than its
function form, and the same test found it before the commit. Both migrations now
`revoke all … from anon, authenticated` before granting what they intend. The lesson is not
about remembering — it is that the guard is worth more than the memory.

---

### AI-18 · A successful pass was reported to the customer as a quarantine

**Severity:** medium (no financial or inventory impact; the customer was told their action
had failed when it had succeeded) · **Found by:** **deployment verification against the
hosted project** · **Commit:** `fix: report a completed pass as declined, not quarantined`

**What happened.** The first live call to `decline` on the deployed stack returned:

```json
{"outcome": "quarantined", "detail": "declined", "state": "EXPIRED"}
```

The database had done everything correctly — reservation `EXPIRED` with `declined_at` set,
both claims `RELEASED`, both jackets `AVAILABLE`, the queue entry back to `WAITING` at
position 1 with `passed_round` set. Only the status handed back to the browser was wrong,
and the purchase page renders it as *"Could not pass on this offer (quarantined)."*

**Why it was wrong.** `finalize_cancellation` was extended to report `'declined'` for a pass
and `'expired'` for a lapsed hold. The shared cancel path still read:

```ts
status: result === 'expired' ? 'expired' : 'quarantined'
```

so the new return value fell through to the quarantine branch — at **two** call sites. The
SQL function and its TypeScript caller were changed in the same commit and the vocabulary
between them was not kept in step.

**Why no test caught it.** Every test of passing went through the SQL directly —
`claim_offer_decline` then `finalize_cancellation` — and asserted on database state, which
was correct throughout. Nothing asserted on what `declineOffer()` *returned*. The seam
between a correct database and a correct report to the customer was untested, and that seam
is the entire bug.

**The correction.** Both call sites treat `'expired'` and `'declined'` as the release
succeeding; only an unrecognised result is a quarantine. Two tests added at the orchestration
level: one asserting a pass reports `declined` *and* that the release really happened, and
one asserting a genuine cancel rejection still reports `quarantined` with the jackets
withheld — so the fix cannot have been made by weakening the quarantine path.

Run against the pre-fix code:

```
AssertionError: expected 'quarantined' to be 'declined'
```

Confirmed fixed on the deployed stack: `{"outcome": "declined", "detail": "declined"}`.

**What this says about the review process.** 170 passing tests, a clean build, and a feature
that reported failure to every customer who used it. Testing the database and testing the
contract the browser sees are different things; I had done the first thoroughly and the
second not at all. It took one real request against the deployed system to find it.

## Defects in the tests themselves

Worth recording separately: a test that passes for the wrong reason is more dangerous than
one that fails.

### T-1 · A test asserted on stock that the system had already allocated

`restock_inventory` adds jackets **and immediately offers them down the queue** — that is its
whole purpose. A test that called `restock(db, 1)` and then looked for an `AVAILABLE` unit
found none. The test was rewritten to insert a bare `inventory_units` row directly, which is
what it actually needed. Caught by the test failing.

### T-2 · `search_path` audit asserted the wrong stored format

`pg_proc.proconfig` stores `search_path=""` (quoted empty string), not `search_path=`. The
audit query matched nothing and reported all thirteen functions as unsafe. Had the comparison
been written the other way round — asserting a match rather than its absence — it would have
passed vacuously and the audit would have been worthless. Fixed to match the real format;
the test now genuinely fails if any function drops its `search_path` pin.

### T-3 · Three concurrent queries issued on one `pg.Client`

`Promise.all([waitlistAt(db, 1), waitlistAt(db, 2), waitlistAt(db, 3)])` on a single client.
`pg` serialises them internally and warns about deprecated behaviour, so the test passed —
but a single `Client` is not a concurrency primitive, and relying on that queueing in a suite
whose entire purpose is proving concurrency safety is exactly the wrong habit. Replaced with
one query. Caught by chasing a deprecation warning rather than ignoring it.

### T-4 · The payment harness modelled only half of Stripe's idempotency

`FakePaymentProvider.captureIntent` stored an idempotency key only when a capture succeeded.
Stripe stores the first response for a key and replays it on reuse **whether it succeeded or
failed**, so the harness was permissive in exactly the direction that hides a bug: a capture
rejected under some key could be retried under the same key and would quietly work.

That is what let RQ-1 live. The test walking that sequence — authorise late, retry with time
remaining — passed, and could only ever have passed, because the fake forgot the failure the
real API remembers. The fake now caches rejections per key and replays them, which makes the
defect reproducible and the fix verifiable.

A simulated provider is only evidence to the extent that it is wrong in the *safe* direction.
This one was wrong in the other one.

### T-5 · A regression test that could not fail

The first version of *"is not freed a second time by a later refund on the same order"*
resold the refunded jacket but never completed the new customer's payment. The unit stayed
`HELD`, the broken query's `and state = 'SOLD'` filter excluded it, and the test passed
against the unfixed function — reporting success on exactly the defect it was written to
catch.

Running it against the pre-fix code is what exposed it. That step is cheap and it is the
only thing that distinguishes a regression test from a hopeful assertion. Same lesson as
T-4, found a different way: T-4 was a harness too lenient to reproduce a defect, this was a
scenario that stopped one step short of it.

### T-6 · Tests that asserted on the whole database

Several of the new refund tests checked global counts — every row in `refunds`, every
`AVAILABLE` jacket — when what they meant was *this order's* refunds and *this order's*
jackets. A global assertion is coupled to every other test in the suite: it fails for
reasons unrelated to what it is checking, and it passes for reasons unrelated too.

Found while chasing an intermittent failure in exactly those assertions. The failure has
not reproduced since (recorded in `docs/TEST-RESULTS.md` rather than claimed as fixed), but
the coupling was real whether or not it was the cause, and the scoped versions say what they
actually mean.

### T-7 · Two copies of the table reset order

The Vitest helpers and the Playwright helpers each kept their own list of tables to clear
between tests. Adding `reservation_units` and `refunds` meant updating two places; one was
updated. Every Playwright spec then failed in `beforeEach`:

```
error: update or delete on table "reservations" violates foreign key constraint
       "reservation_units_reservation_id_fkey" on table "reservation_units"
```

Seventeen failures from one stale array. The foreign keys are `ON DELETE RESTRICT`, so the
duplication failed loudly rather than quietly deleting the wrong thing — but it still sat
undetected until the browser suite was run, which was two phases later.

`tests/db/helpers.ts` now exports `RESET_ORDER` and `RESET_SEQUENCES`, and the Playwright
support file imports them. The fix is not remembering to update both; it is that there is
no longer a second one.

### T-8 · A sign-in helper that raced the data it did not wait for

`signIn()` finished by waiting for a button labelled *"Restock 3 jackets"*. The stock cap
added in Phase 9 changes that label to *"Stocked"* once the dashboard knows the cap is
reached — so for any spec that restocked **before** signing in, the helper passed or failed
on whether the first read had landed yet. Two specs failed, three with identical setup
passed, in the same run.

The label was never a sign-in signal; it was a stock-level signal that happened to read
correctly before data arrived. It now waits for the Sign out button and for the Reservations
panel, which renders only once loading is done — one signal for "signed in" and one for
"the data is here", neither of which depends on how much stock exists.

Worth noting what let this sit: the stock-cap change shipped in Phase 9, and nothing ran the
browser suite between then and Phase 13. A test that is never executed is not a test, and
the environment problem that stopped it running was treated as an inconvenience rather than
as the thing hiding two real defects.
