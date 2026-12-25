import type { Client } from 'pg'
import Stripe from 'stripe'
import { armAllocations } from '../../supabase/functions/_shared/orchestration.ts'
import {
  InvalidSignatureError,
  handleStripeEvent,
  verifyStripeSignature,
  type StripeEventLike,
} from '../../supabase/functions/_shared/webhook.ts'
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

const WEBHOOK_SECRET = 'whsec_test_queuehold_local_only'

/** A real Stripe-Signature header over a real body. Nothing here is stubbed. */
function sign(body: string, secret = WEBHOOK_SECRET, timestamp?: number): string {
  return Stripe.webhooks.generateTestHeaderString({
    payload: body,
    secret,
    ...(timestamp === undefined ? {} : { timestamp }),
  })
}

let eventSeq = 0
function intentEvent(
  type: string,
  intentId: string,
  overrides: Record<string, unknown> = {},
): StripeEventLike {
  return {
    id: `evt_test_${++eventSeq}`,
    type,
    livemode: false,
    data: {
      object: {
        id: intentId,
        object: 'payment_intent',
        amount: PRICE_MINOR,
        amount_received: 0,
        currency: CURRENCY,
        status: 'requires_capture',
        ...overrides,
      },
    },
  }
}

describe('Stripe webhooks', () => {
  let client: Client
  let db: ReturnType<typeof createPgDb>
  let provider: FakePaymentProvider
  let live: Allocation[]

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
    const allocations = await db.call<Allocation>('restock_inventory', {
      p_product_id: PRODUCT_ID,
      p_quantity: 3,
      p_purchase_base_url: 'http://localhost:5173',
      p_actor: 'test',
    })
    await armAllocations(db, provider, allocations)
    live = allocations
  })

  describe('signature verification', () => {
    it('accepts a correctly signed payload', async () => {
      const body = JSON.stringify(intentEvent('payment_intent.succeeded', 'pi_x'))
      const event = await verifyStripeSignature(body, sign(body), WEBHOOK_SECRET)
      expect(event.type).toBe('payment_intent.succeeded')
    })

    it('rejects a forged signature', async () => {
      const body = JSON.stringify(intentEvent('payment_intent.succeeded', 'pi_x'))
      await expect(
        verifyStripeSignature(body, 't=1,v1=deadbeef', WEBHOOK_SECRET),
      ).rejects.toThrow(InvalidSignatureError)
    })

    it('rejects a signature made with a different secret', async () => {
      const body = JSON.stringify(intentEvent('payment_intent.succeeded', 'pi_x'))
      await expect(
        verifyStripeSignature(body, sign(body, 'whsec_someone_elses_secret'), WEBHOOK_SECRET),
      ).rejects.toThrow(InvalidSignatureError)
    })

    it('rejects a body modified after it was signed', async () => {
      const original = JSON.stringify(intentEvent('payment_intent.succeeded', 'pi_x'))
      const header = sign(original)
      const tampered = original.replace(`"amount":${PRICE_MINOR}`, '"amount":1')
      expect(tampered).not.toBe(original)
      await expect(verifyStripeSignature(tampered, header, WEBHOOK_SECRET)).rejects.toThrow(
        InvalidSignatureError,
      )
    })

    it('rejects a replayed signature outside the tolerance window', async () => {
      const body = JSON.stringify(intentEvent('payment_intent.succeeded', 'pi_x'))
      const longAgo = Math.floor(Date.now() / 1000) - 60 * 60
      await expect(verifyStripeSignature(body, sign(body, WEBHOOK_SECRET, longAgo), WEBHOOK_SECRET)).rejects.toThrow(
        InvalidSignatureError,
      )
    })

    it('rejects a missing signature header', async () => {
      await expect(verifyStripeSignature('{}', null, WEBHOOK_SECRET)).rejects.toThrow(InvalidSignatureError)
    })
  })

  describe('event handling', () => {
    it('refuses a live-mode event outright', async () => {
      const event = { ...intentEvent('payment_intent.succeeded', 'pi_x'), livemode: true }
      await expect(handleStripeEvent(db, provider, event)).rejects.toThrow(/live mode/)
      expect(await rows(client, 'select id from public.stripe_events')).toHaveLength(0)
    })

    it('ignores an event about a PaymentIntent it has never heard of', async () => {
      const event = intentEvent('payment_intent.succeeded', 'pi_from_another_account')
      const outcome = await handleStripeEvent(db, provider, event)
      expect(outcome).toEqual({ status: 'ignored', detail: 'unknown_payment_intent' })

      const stored = await one<{ status: string }>(
        client,
        'select status from public.stripe_events where id = $1',
        [event.id],
      )
      expect(stored.status).toBe('ignored')
      expect(await ledger(client)).toMatchObject({ sold: 0, captured: 0 })
    })

    it('captures on authorisation, which is the webhook backup path', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId)

      const outcome = await handleStripeEvent(
        db,
        provider,
        intentEvent('payment_intent.amount_capturable_updated', intentId),
      )
      expect(outcome.status).toBe('processed')
      expect(outcome.detail).toBe('capture:sold')
      expect(await ledger(client)).toMatchObject({ sold: 1, captured: PRICE_MINOR })
    })

    it('records an authorisation failure without touching the reservation', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)

      await handleStripeEvent(
        db,
        provider,
        intentEvent('payment_intent.payment_failed', intentId, {
          status: 'requires_payment_method',
          last_payment_error: { code: 'card_declined' },
        }),
      )

      expect(await reservationState(client, id)).toBe('HELD')
      const payment = await one<{ status: string; last_error: string }>(
        client,
        'select status, last_error from public.payments where reservation_id = $1',
        [id],
      )
      expect(payment.status).toBe('failed')
      expect(payment.last_error).toBe('card_declined')
      expect(await ledger(client)).toMatchObject({ sold: 0, captured: 0, available: 0 })
    })

    it('releases the jacket when a cancellation is confirmed for a closing reservation', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      await client.query('update public.reservations set expires_at = now() where id = $1', [id])
      await db.call('claim_reservation_expiry', { p_reservation_id: id })

      const outcome = await handleStripeEvent(
        db,
        provider,
        intentEvent('payment_intent.canceled', intentId, { status: 'canceled' }),
      )
      expect(outcome.detail).toBe('cancel:expired')
      expect(await reservationState(client, id)).toBe('EXPIRED')
      expect(await ledger(client)).toMatchObject({ available: 1 })
    })

    it('ignores an event type it does not act on', async () => {
      const intentId = await paymentIntentFor(client, live[0]!.reservation_id)
      const event = intentEvent('payment_intent.created', intentId)
      const outcome = await handleStripeEvent(db, provider, event)
      expect(outcome.status).toBe('ignored')
      const stored = await one<{ status: string }>(
        client,
        'select status from public.stripe_events where id = $1',
        [event.id],
      )
      expect(stored.status).toBe('ignored')
    })
  })

  describe('financial authority is our record, not the event', () => {
    it('quarantines an event claiming an amount we never authorised', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId)

      const outcome = await handleStripeEvent(
        db,
        provider,
        intentEvent('payment_intent.succeeded', intentId, { amount: 1, amount_received: 1 }),
      )
      expect(outcome).toEqual({ status: 'quarantined', detail: 'webhook_amount_mismatch' })
      expect(await reservationState(client, id)).toBe('QUARANTINED')
      expect(await ledger(client)).toMatchObject({ sold: 0, captured: 0 })
    })

    it('quarantines an event claiming a different currency', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)

      const outcome = await handleStripeEvent(
        db,
        provider,
        intentEvent('payment_intent.succeeded', intentId, { currency: 'gbp' }),
      )
      expect(outcome).toEqual({ status: 'quarantined', detail: 'webhook_currency_mismatch' })
      expect(await ledger(client)).toMatchObject({ sold: 0, captured: 0 })
    })
  })

  describe('amounts the event does not state', () => {
    it('quarantines a succeeded event with no amount_received rather than assuming the full price', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId)
      await db.call('claim_payment_capture', { p_reservation_id: id })

      // An event that says "succeeded" but never says how much. Substituting the expected
      // amount here would record a full sale for what might be a partial capture.
      const event = intentEvent('payment_intent.succeeded', intentId, { status: 'succeeded' })
      delete (event.data.object as { amount_received?: number }).amount_received

      const outcome = await handleStripeEvent(db, provider, event)
      expect(outcome).toEqual({ status: 'quarantined', detail: 'missing_amount_received' })
      expect(await reservationState(client, id)).toBe('QUARANTINED')
      expect(await ledger(client)).toMatchObject({ sold: 0, captured: 0 })
    })

    it('still records a sale when the event does state the amount', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId)
      await db.call('claim_payment_capture', { p_reservation_id: id })
      provider.setStatus(intentId, 'succeeded')

      const outcome = await handleStripeEvent(
        db,
        provider,
        intentEvent('payment_intent.succeeded', intentId, {
          status: 'succeeded',
          amount_received: PRICE_MINOR,
        }),
      )
      expect(outcome.detail).toBe('sale:sold')
      expect(await ledger(client)).toMatchObject({ sold: 1, captured: PRICE_MINOR })
    })
  })

  describe('event payloads must not carry payment credentials', () => {
    it('strips the PaymentIntent client secret before storing an event', async () => {
      const intentId = await paymentIntentFor(client, live[0]!.reservation_id)
      const event = intentEvent('payment_intent.created', intentId)
      ;(event.data.object as Record<string, unknown>).client_secret = `${intentId}_secret_leaked`

      await handleStripeEvent(db, provider, event)

      const stored = await one<{ payload: string }>(
        client,
        'select payload::text as payload from public.stripe_events where id = $1',
        [event.id],
      )
      expect(stored.payload).not.toContain('_secret_')
      // ...while leaving the rest of the event intact.
      expect(stored.payload).toContain(intentId)
    })
  })

  describe('idempotency', () => {
    it('treats a redelivered event id as a duplicate and does no work', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId)
      const event = intentEvent('payment_intent.amount_capturable_updated', intentId)

      expect((await handleStripeEvent(db, provider, event)).status).toBe('processed')
      const capturesAfterFirst = provider.countOf('captureIntent')

      for (let i = 0; i < 5; i += 1) {
        expect((await handleStripeEvent(db, provider, event)).status).toBe('duplicate')
      }
      expect(provider.countOf('captureIntent')).toBe(capturesAfterFirst)
      expect(await ledger(client)).toMatchObject({ sold: 1, captured: PRICE_MINOR })
    })

    it('survives twenty simultaneous deliveries of the same event', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId)
      const event = intentEvent('payment_intent.amount_capturable_updated', intentId)

      const clients = await Promise.all(Array.from({ length: 20 }, () => connect()))
      try {
        const outcomes = await Promise.all(
          clients.map((c) => handleStripeEvent(createPgDb(c), provider, event)),
        )
        // Some claim, some see a duplicate -- but the financial effect happens once.
        expect(outcomes.every((o) => o.status === 'processed' || o.status === 'duplicate')).toBe(true)
      } finally {
        await Promise.all(clients.map((c) => c.end()))
      }

      expect(provider.capturedTotal()).toBe(PRICE_MINOR)
      expect(await ledger(client)).toMatchObject({ sold: 1, captured: PRICE_MINOR, payments: 3 })
      const soldRows = await rows(client, `select id from public.reservations where state = 'SOLD'`)
      expect(soldRows).toHaveLength(1)
    })

    it('handles different events about the same PaymentIntent exactly once', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId)

      // Authorisation event captures; the resulting succeeded event then arrives.
      await handleStripeEvent(db, provider, intentEvent('payment_intent.amount_capturable_updated', intentId))
      const outcome = await handleStripeEvent(
        db,
        provider,
        intentEvent('payment_intent.succeeded', intentId, {
          status: 'succeeded',
          amount_received: PRICE_MINOR,
        }),
      )
      expect(outcome.detail).toBe('sale:already_sold')
      expect(provider.capturedTotal()).toBe(PRICE_MINOR)
      expect(await ledger(client)).toMatchObject({ sold: 1, captured: PRICE_MINOR })
    })

    it('handles those events arriving in the wrong order', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId)
      // Our own /pay call captured; now the webhooks arrive, succeeded first.
      await db.call('claim_payment_capture', { p_reservation_id: id })
      provider.setStatus(intentId, 'succeeded')
      provider.tamper(intentId, { amountReceivedMinor: PRICE_MINOR })

      const first = await handleStripeEvent(
        db,
        provider,
        intentEvent('payment_intent.succeeded', intentId, {
          status: 'succeeded',
          amount_received: PRICE_MINOR,
        }),
      )
      expect(first.detail).toBe('sale:sold')

      const late = await handleStripeEvent(
        db,
        provider,
        intentEvent('payment_intent.amount_capturable_updated', intentId),
      )
      expect(late.detail).toBe('capture:sold')
      expect(provider.capturedTotal()).toBe(PRICE_MINOR)
      expect(await ledger(client)).toMatchObject({ sold: 1, captured: PRICE_MINOR })
    })

    it('leaves a failed event claimable so Stripe can retry it', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId)
      provider.injectFault('captureIntent', { kind: 'definite', code: 'boom', times: 1 })

      const event = intentEvent('payment_intent.amount_capturable_updated', intentId)
      // A definite capture failure is handled, not thrown: the reservation goes back to HELD.
      await handleStripeEvent(db, provider, event)
      expect(await reservationState(client, id)).toBe('HELD')

      // Stripe redelivers. The event id is already processed, so no double effect...
      expect((await handleStripeEvent(db, provider, event)).status).toBe('duplicate')
      // ...and a fresh event for the same intent still works.
      provider.clearFaults()
      const retry = await handleStripeEvent(
        db,
        provider,
        intentEvent('payment_intent.amount_capturable_updated', intentId),
      )
      expect(retry.detail).toBe('capture:sold')
      expect(provider.capturedTotal()).toBe(PRICE_MINOR)
    })
  })
})
