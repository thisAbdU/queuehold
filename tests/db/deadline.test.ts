import type { Client } from 'pg'
import {
  type Allocation,
  connect,
  one,
  reservationState,
  resetScenario,
  restockAndActivate,
  rows,
  withClients,
} from './helpers'

interface CaptureClaim {
  outcome: string
  reservation_id: string
  payment_intent_id: string | null
  idempotency_key: string | null
  expires_at: string | null
  server_now: string
}
interface ExpiryClaim {
  outcome: string
  reservation_id: string
  payment_intent_id: string | null
}

/**
 * Positions the deadline relative to the database's own clock *inside the same
 * transaction* as the claim. now() is the transaction timestamp and is therefore
 * byte-identical in both statements, so "1ms before", "exactly at" and "1ms after"
 * are exact, not approximate. No sleeps, no flakiness.
 */
async function captureWithDeadlineOffset(c: Client, id: string, offset: string): Promise<CaptureClaim> {
  await c.query('begin')
  await c.query(`update public.reservations set expires_at = now() + $2::interval where id = $1`, [id, offset])
  const claim = await c.query('select * from public.claim_payment_capture($1)', [id])
  await c.query('commit')
  return claim.rows[0] as CaptureClaim
}

async function expiryWithDeadlineOffset(c: Client, id: string, offset: string): Promise<ExpiryClaim> {
  await c.query('begin')
  await c.query(`update public.reservations set expires_at = now() + $2::interval where id = $1`, [id, offset])
  const claim = await c.query('select * from public.claim_reservation_expiry($1)', [id])
  await c.query('commit')
  return claim.rows[0] as ExpiryClaim
}

describe('the exact-deadline race', () => {
  let db: Client
  let live: Allocation[]

  beforeAll(async () => {
    db = await connect()
  })
  afterAll(async () => {
    await db.end()
  })
  beforeEach(async () => {
    await resetScenario(db)
    live = await restockAndActivate(db, 3)
  })

  describe('the capture predicate is now() < expires_at, strictly', () => {
    it('allows capture one millisecond before the deadline', async () => {
      const claim = await captureWithDeadlineOffset(db, live[0]!.reservation_id, '1 millisecond')
      expect(claim.outcome).toBe('claimed')
      expect(await reservationState(db, live[0]!.reservation_id)).toBe('CAPTURING')
    })

    it('refuses capture exactly at the deadline — expiration wins the tie', async () => {
      const claim = await captureWithDeadlineOffset(db, live[0]!.reservation_id, '0')
      expect(claim.outcome).toBe('expired')
      expect(await reservationState(db, live[0]!.reservation_id)).toBe('HELD')
    })

    it('refuses capture one millisecond after the deadline', async () => {
      const claim = await captureWithDeadlineOffset(db, live[0]!.reservation_id, '-1 millisecond')
      expect(claim.outcome).toBe('expired')
      expect(await reservationState(db, live[0]!.reservation_id)).toBe('HELD')
    })

    it('refuses a capture claim that arrives long after the deadline, however early the card was authorised', async () => {
      // This is the delayed-webhook case. We judge by when the claim reaches the database,
      // never by when Stripe says the authorisation happened.
      const claim = await captureWithDeadlineOffset(db, live[0]!.reservation_id, '-45 minutes')
      expect(claim.outcome).toBe('expired')
    })
  })

  describe('the expiry predicate is its exact mirror, now() >= expires_at', () => {
    it('refuses expiry one millisecond before the deadline', async () => {
      const claim = await expiryWithDeadlineOffset(db, live[0]!.reservation_id, '1 millisecond')
      expect(claim.outcome).toBe('not_due')
      expect(await reservationState(db, live[0]!.reservation_id)).toBe('HELD')
    })

    it('allows expiry exactly at the deadline', async () => {
      const claim = await expiryWithDeadlineOffset(db, live[0]!.reservation_id, '0')
      expect(claim.outcome).toBe('claimed')
      expect(await reservationState(db, live[0]!.reservation_id)).toBe('CLOSING')
    })

    it('allows expiry one millisecond after the deadline', async () => {
      const claim = await expiryWithDeadlineOffset(db, live[0]!.reservation_id, '-1 millisecond')
      expect(claim.outcome).toBe('claimed')
    })

    it('never leaves both claims possible at the same instant', async () => {
      // The two predicates partition the timeline. Proven on the same row, same clock.
      const id = live[0]!.reservation_id
      for (const offset of ['1 millisecond', '0', '-1 millisecond']) {
        await db.query(`update public.reservations set state = 'HELD' where id = $1`, [id])
        const capture = await captureWithDeadlineOffset(db, id, offset)
        await db.query(`update public.reservations set state = 'HELD' where id = $1`, [id])
        const expiry = await expiryWithDeadlineOffset(db, id, offset)
        expect([capture.outcome === 'claimed', expiry.outcome === 'claimed']).toContain(true)
        expect(capture.outcome === 'claimed' && expiry.outcome === 'claimed').toBe(false)
      }
    })
  })

  describe('with two transactions contending for the same reservation', () => {
    it('capture claimed first blocks expiration from reassigning the jacket', async () => {
      const id = live[0]!.reservation_id
      await withClients(2, async ([a, b]) => {
        await a!.query('begin')
        await a!.query(`update public.reservations set expires_at = now() + interval '1 second' where id = $1`, [id])
        const captured = (await a!.query('select * from public.claim_payment_capture($1)', [id]))
          .rows[0] as CaptureClaim
        expect(captured.outcome).toBe('claimed')

        // The expiry worker arrives mid-capture and blocks on the row lock.
        await b!.query('begin')
        const blocked = b!.query('select * from public.claim_reservation_expiry($1)', [id])
        await a!.query('commit')

        const expiry = (await blocked).rows[0] as ExpiryClaim
        await b!.query('commit')

        // Inventory is NOT reassigned while the payment outcome is unknown.
        expect(expiry.outcome).toBe('not_expirable')
      })
      expect(await reservationState(db, id)).toBe('CAPTURING')
      const unit = await one<{ state: string }>(
        db,
        `select u.state from public.inventory_units u
          join public.reservation_units ru on ru.inventory_unit_id = u.id
         where ru.reservation_id = $1`,
        [id],
      )
      expect(unit.state).toBe('HELD')
    })

    it('expiry claimed first blocks a late capture of the old PaymentIntent', async () => {
      const id = live[0]!.reservation_id
      await withClients(2, async ([a, b]) => {
        await a!.query('begin')
        await a!.query('update public.reservations set expires_at = now() where id = $1', [id])
        const expiry = (await a!.query('select * from public.claim_reservation_expiry($1)', [id]))
          .rows[0] as ExpiryClaim
        expect(expiry.outcome).toBe('claimed')

        await b!.query('begin')
        const blocked = b!.query('select * from public.claim_payment_capture($1)', [id])
        await a!.query('commit')

        const capture = (await blocked).rows[0] as CaptureClaim
        await b!.query('commit')

        expect(capture.outcome).toBe('expired')
      })
      expect(await reservationState(db, id)).toBe('CLOSING')
    })

    it('two simultaneous capture claims produce exactly one capture', async () => {
      const id = live[0]!.reservation_id
      await withClients(2, async ([a, b]) => {
        await a!.query('begin')
        const first = (await a!.query('select * from public.claim_payment_capture($1)', [id]))
          .rows[0] as CaptureClaim
        await b!.query('begin')
        const blocked = b!.query('select * from public.claim_payment_capture($1)', [id])
        await a!.query('commit')
        const second = (await blocked).rows[0] as CaptureClaim
        await b!.query('commit')

        expect(first.outcome).toBe('claimed')
        expect(second.outcome).toBe('already_claimed')
        // Both learn the same PaymentIntent and the same idempotency key, so a duplicated
        // capture call is a no-op at Stripe as well as here.
        expect(second.payment_intent_id).toBe(first.payment_intent_id)
        expect(second.idempotency_key).toBe(first.idempotency_key)
      })
    })

    it('twenty simultaneous capture claims still produce exactly one', async () => {
      const id = live[0]!.reservation_id
      const outcomes = await withClients(20, (clients) =>
        Promise.all(
          clients.map((c) =>
            c
              .query('select * from public.claim_payment_capture($1)', [id])
              .then((r) => (r.rows[0] as CaptureClaim).outcome),
          ),
        ),
      )
      expect(outcomes.filter((o) => o === 'claimed')).toHaveLength(1)
      expect(outcomes.filter((o) => o === 'already_claimed')).toHaveLength(19)

      const ops = await rows(db, `select id from public.payment_operations where reservation_id = $1 and kind = 'capture'`, [id])
      expect(ops).toHaveLength(1)
    })
  })

  describe('with several expiration workers running at once', () => {
    beforeEach(async () => {
      await db.query(`update public.reservations set expires_at = now() - interval '1 minute'`)
    })

    it('hands each expired reservation to exactly one worker', async () => {
      const claims = await withClients(5, (clients) =>
        Promise.all(
          clients.map((c) =>
            c
              .query('select * from public.claim_due_expirations($1)', [50])
              .then((r) => r.rows as ExpiryClaim[]),
          ),
        ),
      )

      const claimed = claims.flat().filter((c) => c.outcome === 'claimed')
      expect(claimed).toHaveLength(3)
      expect(new Set(claimed.map((c) => c.reservation_id)).size).toBe(3)

      const closing = await one<{ n: string }>(
        db,
        `select count(*) as n from public.reservations where state = 'CLOSING'`,
      )
      expect(Number(closing.n)).toBe(3)

      // One cancel operation per reservation, never two.
      const ops = await rows(db, `select reservation_id from public.payment_operations where kind = 'cancel'`)
      expect(ops).toHaveLength(3)
    })

    it('a second worker skips rows the first has locked rather than waiting on them', async () => {
      await withClients(2, async ([a, b]) => {
        await a!.query('begin')
        const mine = await a!.query('select * from public.claim_due_expirations($1)', [50])
        expect(mine.rows).toHaveLength(3)

        // SKIP LOCKED: this returns immediately with nothing, it does not block.
        const theirs = await b!.query('select * from public.claim_due_expirations($1)', [50])
        expect(theirs.rows).toHaveLength(0)

        await a!.query('commit')
      })
    })

    it('leaves a sold reservation alone no matter how many workers sweep', async () => {
      const id = live[0]!.reservation_id
      await db.query(`update public.reservations set state = 'SOLD', finalized_at = now() where id = $1`, [id])
      const claims = await withClients(3, (clients) =>
        Promise.all(
          clients.map((c) =>
            c.query('select * from public.claim_due_expirations($1)', [50]).then((r) => r.rows as ExpiryClaim[]),
          ),
        ),
      )
      expect(claims.flat().map((c) => c.reservation_id)).not.toContain(id)
      expect(await reservationState(db, id)).toBe('SOLD')
    })
  })
})
