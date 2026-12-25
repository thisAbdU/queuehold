# AI-generated defects

Every entry here is a defect that was actually written, actually reproduced, and actually
fixed. Nothing is invented to pad the list, and the "found by" column is literal.

**Attribution key**
- **AI self-review** — found by Claude reading or reasoning about its own output before a
  test existed.
- **AI-assisted testing** — found because a test or the toolchain failed.
- **Human review** — found by Abdulfetah reading the code or running the application.

As of Phase 1 the human review checkpoint has not happened yet, so no entry is attributed
to human review. That will change.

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
