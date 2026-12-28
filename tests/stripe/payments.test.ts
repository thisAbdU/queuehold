import type { Client } from 'pg'
import { armAllocations, captureReservation, expireReservation } from '../../supabase/functions/_shared/orchestration.ts'
import type { Allocation } from '../../supabase/functions/_shared/types.ts'
import {
  CURRENCY,
  PRICE_MINOR,
  PRODUCT_ID,
  connect,
  ledger,
  one,
  paymentIntentFor,
  reservationState,
  resetScenario,
  rows,
} from '../db/helpers'
import { FakePaymentProvider } from '../support/fake-provider'
import { createPgDb } from '../support/pg-db'

/**
 * [simulated] These exercise the shipped orchestration code against a provider that
 * behaves like Stripe but can be made to fail on demand. They are NOT evidence that the
 * real Stripe integration works — that evidence is produced separately in Phase 5.
 */
describe('[simulated] payment flow', () => {
  let client: Client
  let db: ReturnType<typeof createPgDb>
  let provider: FakePaymentProvider
  let live: Allocation[]

  async function restockAndArm(quantity = 3): Promise<Allocation[]> {
    const allocations = await db.call<Allocation>('restock_inventory', {
      p_product_id: PRODUCT_ID,
      p_quantity: quantity,
      p_purchase_base_url: 'http://localhost:5173',
      p_actor: 'test',
    })
    await armAllocations(db, provider, allocations)
    return allocations
  }

  beforeAll(async () => {
    client = await connect()
  })
  afterAll(async () => {
    await client.end()
  })
  beforeEach(async () => {
    await resetScenario(client)
    db = createPgDb(client)
    provider = new FakePaymentProvider()
    live = await restockAndArm(3)
  })

  describe('arming the private links', () => {
    it('creates exactly one PaymentIntent per reservation, with manual capture', async () => {
      expect(provider.countOf('createIntent')).toBe(3)
      expect(provider.intents.size).toBe(3)

      for (const allocation of live) {
        expect(await reservationState(client, allocation.reservation_id)).toBe('HELD')
        const payment = await one<{ stripe_payment_intent_id: string; status: string; amount_minor: number }>(
          client,
          'select stripe_payment_intent_id, status, amount_minor from public.payments where reservation_id = $1',
          [allocation.reservation_id],
        )
        expect(payment.amount_minor).toBe(PRICE_MINOR)
        expect(payment.status).toBe('requires_payment_method')
        expect(provider.intents.get(payment.stripe_payment_intent_id)?.metadata.reservation_id).toBe(
          allocation.reservation_id,
        )
      }
    })

    it('starts the thirty minute clock only once the link is payable', async () => {
      const reservation = await one<{ ttl_seconds: number; window_seconds: string }>(
        client,
        `select ttl_seconds, extract(epoch from (expires_at - activated_at))::text as window_seconds
           from public.reservations where id = $1`,
        [live[0]!.reservation_id],
      )
      expect(reservation.ttl_seconds).toBe(1800)
      expect(Number(reservation.window_seconds)).toBe(1800)
    })

    it('uses a stable idempotency key, so replaying allocation reuses the same intent', async () => {
      await armAllocations(db, provider, live)
      expect(provider.countOf('createIntent')).toBe(6) // called again...
      expect(provider.intents.size).toBe(3) // ...but no new intent exists
      const payments = await rows(client, 'select id from public.payments')
      expect(payments).toHaveLength(3)
    })
  })

  describe('a successful purchase', () => {
    it('authorises, captures and records the sale', async () => {
      const intentId = await paymentIntentFor(client, live[0]!.reservation_id)
      provider.authorize(intentId)

      const outcome = await captureReservation(db, provider, live[0]!.reservation_id)
      expect(outcome.status).toBe('sold')
      expect(provider.statusOf(intentId)).toBe('succeeded')

      expect(await ledger(client)).toMatchObject({ sold: 1, captured: PRICE_MINOR, payments: 3 })
    })

    it('ignores repeated confirmation requests from the same browser', async () => {
      const intentId = await paymentIntentFor(client, live[0]!.reservation_id)
      provider.authorize(intentId)

      const outcomes = []
      for (let i = 0; i < 5; i += 1) {
        outcomes.push((await captureReservation(db, provider, live[0]!.reservation_id)).status)
      }
      expect(outcomes).toEqual(['sold', 'sold', 'sold', 'sold', 'sold'])
      expect(provider.capturedTotal()).toBe(PRICE_MINOR)
      expect(await ledger(client)).toMatchObject({ sold: 1, captured: PRICE_MINOR })
    })

    it('survives two checkout tabs confirming at the same moment', async () => {
      const intentId = await paymentIntentFor(client, live[0]!.reservation_id)
      provider.authorize(intentId)

      const second = await connect()
      try {
        const results = await Promise.all([
          captureReservation(db, provider, live[0]!.reservation_id),
          captureReservation(createPgDb(second), provider, live[0]!.reservation_id),
        ])
        expect(results.map((r) => r.status)).toEqual(['sold', 'sold'])
      } finally {
        await second.end()
      }

      expect(provider.capturedTotal()).toBe(PRICE_MINOR)
      expect(await ledger(client)).toMatchObject({ sold: 1, captured: PRICE_MINOR, payments: 3 })
    })
  })

  describe('a card that fails', () => {
    it('leaves the reservation payable and never creates a second intent', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      // Authorisation never happened: the intent is still awaiting a payment method.
      const outcome = await captureReservation(db, provider, id)
      expect(outcome.status).toBe('failed')
      expect(await reservationState(client, id)).toBe('HELD')

      // The next attempt must reach Stripe under a NEW key. Stripe replays the stored
      // response for a repeated key, errors included, so reusing the failed attempt's key
      // would answer every retry with that failure until the hold lapsed.
      const op = await one<{ idempotency_key: string }>(
        client,
        `select idempotency_key from public.payment_operations
          where reservation_id = $1 and kind = 'capture'`,
        [id],
      )
      expect(op.idempotency_key).not.toBe(`capture:${id}`)

      // The customer retries with a good card on the SAME intent.
      provider.authorize(intentId)
      expect((await captureReservation(db, provider, id)).status).toBe('sold')

      const payments = await rows(client, 'select id from public.payments where reservation_id = $1', [id])
      expect(payments).toHaveLength(1)
      expect(provider.intents.size).toBe(3)
      expect(provider.capturedTotal()).toBe(PRICE_MINOR)
    })
  })

  describe('amounts and ownership are re-verified at capture', () => {
    it('quarantines when the provider reports a different captured amount', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId)
      // The provider reports success for an amount we never authorised.
      provider.tamper(intentId, { amountReceivedMinor: 100 })
      provider.setStatus(intentId, 'succeeded')

      const outcome = await captureReservation(db, provider, id)
      expect(outcome.status).toBe('quarantined')
      expect(outcome.detail).toBe('amount_mismatch')
      expect(await reservationState(client, id)).toBe('QUARANTINED')
      expect(await ledger(client)).toMatchObject({ sold: 0, captured: 0, quarantined: 1 })
    })

    it('quarantines when the provider reports a different currency', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId)
      provider.tamper(intentId, { currency: 'eur' })

      const outcome = await captureReservation(db, provider, id)
      expect(outcome.status).toBe('quarantined')
      expect(outcome.detail).toBe('currency_mismatch')
      expect(await ledger(client)).toMatchObject({ sold: 0, captured: 0 })
    })

    it('refuses to attach a PaymentIntent that belongs to another reservation', async () => {
      const theirs = await paymentIntentFor(client, live[1]!.reservation_id)
      const result = await db.scalar<string>('finalize_sale', {
        p_reservation_id: live[0]!.reservation_id,
        p_payment_intent_id: theirs,
        p_amount_captured_minor: PRICE_MINOR,
        p_currency: CURRENCY,
        p_event_id: null,
      })
      expect(result).toBe('payment_intent_mismatch')
      expect(await ledger(client)).toMatchObject({ sold: 0, captured: 0 })
    })
  })

  describe('capture versus expiry, through the real orchestration', () => {
    it('refuses to capture once the deadline has passed and voids the authorisation', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId) // the hold exists on the customer's card

      await client.query('update public.reservations set expires_at = now() where id = $1', [id])
      expect((await captureReservation(db, provider, id)).status).toBe('expired')

      // The hold is released rather than captured, and the jacket goes back in the pool.
      expect((await expireReservation(db, provider, id)).status).toBe('expired')
      expect(provider.statusOf(intentId)).toBe('canceled')
      expect(provider.capturedTotal()).toBe(0)
      expect(await ledger(client)).toMatchObject({ sold: 0, captured: 0, available: 1 })
    })

    it('does not cancel an authorisation that already captured', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId)
      expect((await captureReservation(db, provider, id)).status).toBe('sold')

      // An expiry worker arrives late for a reservation that is already SOLD.
      expect((await expireReservation(db, provider, id)).status).toBe('not_expirable')
      expect(provider.countOf('cancelIntent')).toBe(0)
      expect(provider.statusOf(intentId)).toBe('succeeded')
      expect(await ledger(client)).toMatchObject({ sold: 1, captured: PRICE_MINOR })
    })

    it('honours a capture that completes while expiry is closing the reservation', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId)

      // Expiry claims the reservation...
      await client.query('update public.reservations set expires_at = now() where id = $1', [id])
      await db.call('claim_reservation_expiry', { p_reservation_id: id })
      // ...but the capture had already gone through at Stripe.
      provider.setStatus(intentId, 'succeeded')
      provider.tamper(intentId, { amountReceivedMinor: PRICE_MINOR })

      const outcome = await expireReservation(db, provider, id)
      expect(outcome.status).toBe('sold')
      expect(await reservationState(client, id)).toBe('SOLD')
      expect(await ledger(client)).toMatchObject({ sold: 1, captured: PRICE_MINOR, available: 0 })

      const alerts = await rows<{ action: string }>(
        client,
        `select action from public.audit_logs where reservation_id = $1 and action like 'ALERT.%'`,
        [id],
      )
      expect(alerts.map((a) => a.action)).toContain('ALERT.sale_after_expiry_claim')
    })
  })

  describe('the whole scenario', () => {
    it('sells three jackets to fifty people and no more', async () => {
      for (const allocation of live) {
        const intentId = await paymentIntentFor(client, allocation.reservation_id)
        provider.authorize(intentId)
        expect((await captureReservation(db, provider, allocation.reservation_id)).status).toBe('sold')
      }

      expect(await ledger(client)).toMatchObject({
        sold: 3,
        captured: 3 * PRICE_MINOR,
        live: 0,
        available: 0,
        payments: 3,
      })
      expect(provider.capturedTotal()).toBe(3 * PRICE_MINOR)

      // A fourth person cannot be served: there is nothing to serve them with.
      const more = await db.call<Allocation>('allocate_available_inventory', { p_product_id: PRODUCT_ID })
      expect(more).toHaveLength(0)
    })
  })
})
