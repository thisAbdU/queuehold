import type { Client } from 'pg'
import {
  CURRENCY,
  PRICE_MINOR,
  type Allocation,
  allocate,
  connect,
  inventoryCounts,
  one,
  reservationState,
  resetScenario,
  restock,
  restockAndActivate,
  rows,
  waitlistTop,
} from './helpers'

async function captureClaim(db: Client, id: string) {
  return one<{ outcome: string; payment_intent_id: string | null; idempotency_key: string | null }>(
    db,
    'select * from public.claim_payment_capture($1)',
    [id],
  )
}

async function finalizeSale(
  db: Client,
  id: string,
  pi: string,
  amount = PRICE_MINOR,
  currency = CURRENCY,
  eventId: string | null = null,
): Promise<string> {
  const r = await one<{ r: string }>(db, 'select public.finalize_sale($1,$2,$3,$4,$5) as r', [
    id,
    pi,
    amount,
    currency,
    eventId,
  ])
  return r.r
}

async function sell(db: Client, a: Allocation): Promise<string> {
  const claim = await captureClaim(db, a.reservation_id)
  expect(claim.outcome).toBe('claimed')
  return finalizeSale(db, a.reservation_id, claim.payment_intent_id!)
}

async function expireAndRelease(db: Client, id: string): Promise<void> {
  await db.query('update public.reservations set expires_at = now() where id = $1', [id])
  const claim = await one<{ outcome: string }>(db, 'select * from public.claim_reservation_expiry($1)', [id])
  expect(claim.outcome).toBe('claimed')
  const r = await one<{ r: string }>(db, 'select public.finalize_cancellation($1) as r', [id])
  expect(r.r).toBe('expired')
}

describe('reservation lifecycle', () => {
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

  describe('finalising a sale', () => {
    it('records the sale, the jacket and the queue position together', async () => {
      expect(await sell(db, live[0]!)).toBe('sold')

      const res = await one<{ state: string; finalized_at: string }>(
        db,
        'select state, finalized_at from public.reservations where id = $1',
        [live[0]!.reservation_id],
      )
      expect(res.state).toBe('SOLD')
      expect(res.finalized_at).not.toBeNull()

      const pay = await one<{ status: string; amount_captured_minor: number }>(
        db,
        'select status, amount_captured_minor from public.payments where reservation_id = $1',
        [live[0]!.reservation_id],
      )
      expect(pay.status).toBe('succeeded')
      expect(pay.amount_captured_minor).toBe(PRICE_MINOR)

      expect(await inventoryCounts(db)).toEqual({ SOLD: 1, HELD: 2 })

      const entry = await one<{ state: string }>(
        db,
        'select w.state from public.waitlist_entries w join public.reservations r on r.waitlist_entry_id = w.id where r.id = $1',
        [live[0]!.reservation_id],
      )
      expect(entry.state).toBe('PURCHASED')
    })

    it('is idempotent: repeated confirmations never charge or sell twice', async () => {
      const claim = await captureClaim(db, live[0]!.reservation_id)
      const pi = claim.payment_intent_id!

      const outcomes = [
        await finalizeSale(db, live[0]!.reservation_id, pi, PRICE_MINOR, CURRENCY, 'evt_1'),
        await finalizeSale(db, live[0]!.reservation_id, pi, PRICE_MINOR, CURRENCY, 'evt_1'),
        await finalizeSale(db, live[0]!.reservation_id, pi, PRICE_MINOR, CURRENCY, 'evt_2'),
      ]
      expect(outcomes).toEqual(['sold', 'already_sold', 'already_sold'])

      const payments = await rows(db, 'select id from public.payments where reservation_id = $1', [
        live[0]!.reservation_id,
      ])
      expect(payments).toHaveLength(1)
      const sold = await one<{ n: string }>(db, `select count(*) as n from public.reservations where state = 'SOLD'`)
      expect(Number(sold.n)).toBe(1)
    })

    it('quarantines rather than sells when the captured amount is wrong', async () => {
      const claim = await captureClaim(db, live[0]!.reservation_id)
      expect(await finalizeSale(db, live[0]!.reservation_id, claim.payment_intent_id!, 100)).toBe('amount_mismatch')

      expect(await reservationState(db, live[0]!.reservation_id)).toBe('QUARANTINED')
      // The jacket is withheld, not resold.
      expect(await inventoryCounts(db)).toEqual({ QUARANTINED: 1, HELD: 2 })
      expect(await allocate(db)).toHaveLength(0)
    })

    it('quarantines rather than sells when the currency is wrong', async () => {
      const claim = await captureClaim(db, live[0]!.reservation_id)
      expect(
        await finalizeSale(db, live[0]!.reservation_id, claim.payment_intent_id!, PRICE_MINOR, 'eur'),
      ).toBe('currency_mismatch')
      expect(await reservationState(db, live[0]!.reservation_id)).toBe('QUARANTINED')
    })

    it("refuses a PaymentIntent belonging to a different reservation", async () => {
      const mine = await captureClaim(db, live[0]!.reservation_id)
      const theirs = await one<{ stripe_payment_intent_id: string }>(
        db,
        'select stripe_payment_intent_id from public.payments where reservation_id = $1',
        [live[1]!.reservation_id],
      )
      expect(await finalizeSale(db, live[0]!.reservation_id, theirs.stripe_payment_intent_id)).toBe(
        'payment_intent_mismatch',
      )
      // Nothing moved.
      expect(await reservationState(db, live[0]!.reservation_id)).toBe('CAPTURING')
      expect(await reservationState(db, live[1]!.reservation_id)).toBe('HELD')
      expect(mine.payment_intent_id).not.toBe(theirs.stripe_payment_intent_id)
    })
  })

  describe('a capture that succeeds after expiry was claimed', () => {
    it('honours the sale, because the jacket had not been released yet, and raises an alert', async () => {
      const id = live[0]!.reservation_id
      const pi = await one<{ stripe_payment_intent_id: string }>(
        db,
        'select stripe_payment_intent_id from public.payments where reservation_id = $1',
        [id],
      )
      await db.query('update public.reservations set expires_at = now() where id = $1', [id])
      await db.query('select * from public.claim_reservation_expiry($1)', [id])
      expect(await reservationState(db, id)).toBe('CLOSING')

      expect(await finalizeSale(db, id, pi.stripe_payment_intent_id)).toBe('sold_after_expiry_claim')
      expect(await reservationState(db, id)).toBe('SOLD')
      expect(await inventoryCounts(db)).toEqual({ SOLD: 1, HELD: 2 })

      const alerts = await rows<{ action: string }>(
        db,
        `select action from public.audit_logs where reservation_id = $1 and action like 'ALERT.%'`,
        [id],
      )
      expect(alerts.map((a) => a.action)).toContain('ALERT.sale_after_expiry_claim')

      // The pending cancel is stood down so no worker voids a paid authorisation.
      const cancelOp = await one<{ status: string }>(
        db,
        `select status from public.payment_operations where reservation_id = $1 and kind = 'cancel'`,
        [id],
      )
      expect(cancelOp.status).toBe('failed')
    })

    it('quarantines instead when the jacket has already gone back in the pool', async () => {
      const id = live[0]!.reservation_id
      const pi = await one<{ stripe_payment_intent_id: string }>(
        db,
        'select stripe_payment_intent_id from public.payments where reservation_id = $1',
        [id],
      )
      await expireAndRelease(db, id)
      expect(await reservationState(db, id)).toBe('EXPIRED')

      expect(await finalizeSale(db, id, pi.stripe_payment_intent_id)).toBe('unexpected_success')
      const alerts = await rows<{ action: string }>(
        db,
        `select action from public.audit_logs where reservation_id = $1 and action like 'ALERT.%'`,
        [id],
      )
      expect(alerts.map((a) => a.action)).toContain('ALERT.unexpected_capture')
      // A terminal EXPIRED reservation is not dragged back; the alert is the recovery path.
      expect(await reservationState(db, id)).toBe('EXPIRED')
    })
  })

  describe('expiry and reassignment', () => {
    it('does not release the jacket merely because the timer reached zero', async () => {
      const id = live[0]!.reservation_id
      await db.query('update public.reservations set expires_at = now() where id = $1', [id])
      await db.query('select * from public.claim_due_expirations($1)', [50])

      // CLOSING: the PaymentIntent has not been confirmed dead yet.
      expect(await reservationState(db, id)).toBe('CLOSING')
      expect(await inventoryCounts(db)).toEqual({ HELD: 3 })
      expect(await allocate(db)).toHaveLength(0)
    })

    it('passes the jacket to the next person in line once cancellation is confirmed', async () => {
      const id = live[0]!.reservation_id
      await expireAndRelease(db, id)

      expect(await inventoryCounts(db)).toEqual({ AVAILABLE: 1, HELD: 2 })
      const missed = await one<{ state: string }>(
        db,
        'select w.state from public.waitlist_entries w join public.reservations r on r.waitlist_entry_id = w.id where r.id = $1',
        [id],
      )
      expect(missed.state).toBe('MISSED')

      const fourth = (await waitlistTop(db, 4))[3]!
      const next = await allocate(db)
      expect(next).toHaveLength(1)
      expect(next[0]!.customer_id).toBe(fourth.customer_id)
      expect(await inventoryCounts(db)).toEqual({ HELD: 3 })
    })

    it('keeps the jacket quarantined when Stripe cancellation is ambiguous', async () => {
      const id = live[0]!.reservation_id
      await db.query('update public.reservations set expires_at = now() where id = $1', [id])
      await db.query('select * from public.claim_reservation_expiry($1)', [id])

      const r = await one<{ r: string }>(db, `select public.finalize_cancellation($1, 'ambiguous', $2) as r`, [
        id,
        'stripe_timeout',
      ])
      expect(r.r).toBe('quarantined')
      expect(await reservationState(db, id)).toBe('QUARANTINED')
      expect(await inventoryCounts(db)).toEqual({ QUARANTINED: 1, HELD: 2 })

      // Nobody else can be given a jacket whose authorisation might still capture.
      expect(await allocate(db)).toHaveLength(0)
      const alerts = await rows<{ action: string }>(
        db,
        `select action from public.audit_logs where reservation_id = $1 and action like 'ALERT.%'`,
        [id],
      )
      expect(alerts).toHaveLength(1)
    })

    it('is idempotent when two workers finalise the same cancellation', async () => {
      const id = live[0]!.reservation_id
      await expireAndRelease(db, id)
      const again = await one<{ r: string }>(db, 'select public.finalize_cancellation($1) as r', [id])
      expect(again.r).toBe('already_expired')
      expect(await inventoryCounts(db)).toEqual({ AVAILABLE: 1, HELD: 2 })
    })
  })

  describe('a capture attempt that fails at Stripe', () => {
    it('hands the reservation back so the customer can retry while time remains', async () => {
      const id = live[0]!.reservation_id
      await captureClaim(db, id)
      const r = await one<{ r: string }>(db, `select public.release_capture_claim($1, 'card_declined') as r`, [id])
      expect(r.r).toBe('released_to_held')
      expect(await reservationState(db, id)).toBe('HELD')

      // Retrying uses the same PaymentIntent: no second charge can exist.
      const retry = await captureClaim(db, id)
      expect(retry.outcome).toBe('claimed')
      const payments = await rows(db, 'select id from public.payments where reservation_id = $1', [id])
      expect(payments).toHaveLength(1)
    })

    it('moves to closing when the failure lands after the deadline', async () => {
      const id = live[0]!.reservation_id
      await captureClaim(db, id)
      await db.query(`update public.reservations set expires_at = now() - interval '1 second' where id = $1`, [id])
      const r = await one<{ r: string }>(db, `select public.release_capture_claim($1, 'api_error') as r`, [id])
      expect(r.r).toBe('released_to_closing')
      expect(await reservationState(db, id)).toBe('CLOSING')
      const op = await one<{ status: string }>(
        db,
        `select status from public.payment_operations where reservation_id = $1 and kind = 'cancel'`,
        [id],
      )
      expect(op.status).toBe('pending')
    })
  })

  describe('activation', () => {
    it('refuses to adopt a second PaymentIntent for the same reservation', async () => {
      const id = live[0]!.reservation_id
      const r = await one<{ outcome: string }>(
        db,
        'select * from public.activate_reservation($1, $2)',
        [id, 'pi_a_different_one'],
      )
      expect(r.outcome).toBe('payment_intent_mismatch')
      const payments = await rows(db, 'select id from public.payments where reservation_id = $1', [id])
      expect(payments).toHaveLength(1)
    })

    it('is idempotent when the same PaymentIntent is replayed', async () => {
      const id = live[0]!.reservation_id
      const pi = await one<{ stripe_payment_intent_id: string }>(
        db,
        'select stripe_payment_intent_id from public.payments where reservation_id = $1',
        [id],
      )
      const before = await one<{ expires_at: string }>(
        db,
        'select expires_at from public.reservations where id = $1',
        [id],
      )
      const r = await one<{ outcome: string; expires_at: string }>(
        db,
        'select * from public.activate_reservation($1, $2)',
        [id, pi.stripe_payment_intent_id],
      )
      expect(r.outcome).toBe('already_active')
      // Replaying activation must never restart the 30 minute clock.
      expect(r.expires_at).toEqual(before.expires_at)
    })

    it('refuses live mode outright', async () => {
      await expect(
        db.query('select * from public.activate_reservation($1, $2, null, $3, true)', [
          live[0]!.reservation_id,
          'pi_live',
          'requires_payment_method',
        ]),
      ).rejects.toThrow(/live mode payments are refused/)
    })
  })

  describe('an ambiguous PaymentIntent creation', () => {
    it('can be quarantined straight out of CREATING, before any deadline exists', async () => {
      // Regression: the reservation CHECK constraint originally demanded a deadline for
      // every state except CREATING, which made this recovery transition impossible.
      // A lost PaymentIntent-creation response would have had no safe landing state.
      await resetScenario(db)
      const [fresh] = await restock(db, 1)
      expect(await reservationState(db, fresh!.reservation_id)).toBe('CREATING')

      const r = await one<{ r: string }>(db, 'select public.quarantine_reservation($1, $2) as r', [
        fresh!.reservation_id,
        'payment_intent_creation_ambiguous',
      ])
      expect(r.r).toBe('quarantined')
      expect(await reservationState(db, fresh!.reservation_id)).toBe('QUARANTINED')
      expect(await inventoryCounts(db)).toEqual({ QUARANTINED: 1 })
      expect(await allocate(db)).toHaveLength(0)
    })
  })

  describe('the fourth sale', () => {
    it('cannot happen: three jackets, three sales, nothing left to allocate', async () => {
      for (const a of live) expect(await sell(db, a)).toBe('sold')

      expect(await inventoryCounts(db)).toEqual({ SOLD: 3 })
      expect(await allocate(db)).toHaveLength(0)

      const totals = await one<{ sold: string; captured: string }>(
        db,
        `select (select count(*) from public.reservations where state = 'SOLD') as sold,
                (select coalesce(sum(amount_captured_minor), 0) from public.payments where status = 'succeeded') as captured`,
      )
      expect(Number(totals.sold)).toBe(3)
      expect(Number(totals.captured)).toBe(3 * PRICE_MINOR)

      // 47 people are still waiting and none of them has a reservation.
      const waiting = await one<{ n: string }>(
        db,
        `select count(*) as n from public.waitlist_entries where state = 'WAITING'`,
      )
      expect(Number(waiting.n)).toBe(47)
    })
  })

  describe('the public token lookup', () => {
    it('returns the payable reservation and its client secret while it is live', async () => {
      const view = await one<Record<string, unknown>>(
        db,
        'select * from public.get_reservation_by_token($1)',
        [live[0]!.purchase_token],
      )
      expect(view.reservation_id).toBe(live[0]!.reservation_id)
      expect(view.state).toBe('HELD')
      expect(view.effective_state).toBe('HELD')
      expect(view.amount_minor).toBe(PRICE_MINOR)
      expect(view.product_name).toBe('Classic Jacket')
      expect(view.client_secret).toBeTruthy()
    })

    it('reports expiry on read even when no worker has run yet, and withholds the secret', async () => {
      await db.query(`update public.reservations set expires_at = now() - interval '1 second' where id = $1`, [
        live[0]!.reservation_id,
      ])
      const view = await one<Record<string, unknown>>(
        db,
        'select * from public.get_reservation_by_token($1)',
        [live[0]!.purchase_token],
      )
      expect(view.state).toBe('HELD')
      expect(view.effective_state).toBe('EXPIRED')
      expect(view.client_secret).toBeNull()
    })

    it('returns nothing for an unknown or malformed token', async () => {
      for (const bad of ['a'.repeat(64), 'not-a-token', '', 'ZZ' + 'a'.repeat(62)]) {
        const view = await one<Record<string, unknown>>(
          db,
          'select * from public.get_reservation_by_token($1)',
          [bad],
        )
        expect(view.reservation_id).toBeNull()
      }
    })
  })
})
