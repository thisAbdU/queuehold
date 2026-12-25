import type { Client } from 'pg'
import { armAllocations, captureReservation, expireReservation } from '../../supabase/functions/_shared/orchestration.ts'
import type { Allocation, Db } from '../../supabase/functions/_shared/types.ts'
import {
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

/** A Db that fails a named RPC a bounded number of times, to stand in for a lost tx 2. */
function flaky(inner: Db, fn: string, times: number): Db {
  let remaining = times
  const guard = (name: string) => {
    if (name === fn && remaining > 0) {
      remaining -= 1
      throw new Error(`simulated database failure in ${name}`)
    }
  }
  return {
    call: (name, args) => {
      guard(name)
      return inner.call(name, args)
    },
    scalar: (name, args) => {
      guard(name)
      return inner.scalar(name, args)
    },
  }
}

/**
 * [simulated] Interrupted external operations.
 *
 * Every test here asserts final database AND provider state, not return codes: the
 * question is always "how much money moved, and how many jackets are spoken for".
 */
describe('[simulated] failure recovery', () => {
  let client: Client
  let db: Db
  let provider: FakePaymentProvider
  let live: Allocation[]

  async function allocate(quantity = 3): Promise<Allocation[]> {
    return db.call<Allocation>('restock_inventory', {
      p_product_id: PRODUCT_ID,
      p_quantity: quantity,
      p_purchase_base_url: 'http://localhost:5173',
      p_actor: 'test',
    })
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
  })

  describe('a PaymentIntent is created but the response is lost', () => {
    it('adopts the existing intent instead of creating a second one', async () => {
      provider.injectFault('createIntent', { kind: 'lost', times: 1 })
      live = await allocate(3)
      const armed = await armAllocations(db, provider, live)

      // Three reservations, three intents. The lost one was found, not replaced.
      expect(provider.intents.size).toBe(3)
      expect(provider.countOf('findIntentByReservation')).toBe(1)
      expect(armed.map((a) => a.status)).toEqual(['armed', 'armed', 'armed'])
      expect(await reservationState(client, live[0]!.reservation_id)).toBe('HELD')
    })

    it('leaves the reservation recoverable rather than guessing, when the lookup also fails', async () => {
      provider.injectFault('createIntent', { kind: 'lost', times: 1 })
      provider.injectFault('findIntentByReservation', { kind: 'ambiguous', times: 1 })
      live = await allocate(3)
      const armed = await armAllocations(db, provider, live)

      expect(armed[0]!.status).toBe('deferred')
      expect(await reservationState(client, live[0]!.reservation_id)).toBe('CREATING')
      // No deadline, no client secret, nothing payable -- and the jacket is still held.
      expect(await rows(client, 'select id from public.payments')).toHaveLength(2)
      expect(await ledger(client)).toMatchObject({ available: 0, sold: 0 })

      const op = await one<{ status: string; attempts: number }>(
        client,
        `select status, attempts from public.payment_operations
          where reservation_id = $1 and kind = 'create_payment_intent'`,
        [live[0]!.reservation_id],
      )
      expect(op.status).toBe('pending')
      expect(op.attempts).toBe(1)
    })

    it('replaying the stable idempotency key returns the same intent, never a new one', async () => {
      provider.injectFault('createIntent', { kind: 'lost', times: 1 })
      provider.injectFault('findIntentByReservation', { kind: 'ambiguous', times: 1 })
      live = await allocate(3)
      await armAllocations(db, provider, live)
      expect(provider.intents.size).toBe(3)

      // Recovery replays the same allocation, with the same idempotency key.
      provider.clearFaults()
      const recovered = await armAllocations(db, provider, [live[0]!])
      expect(recovered[0]!.status).toBe('armed')
      expect(provider.intents.size).toBe(3) // still three: no duplicate charge is possible
      expect(await reservationState(client, live[0]!.reservation_id)).toBe('HELD')

      const payments = await rows(client, 'select id from public.payments where reservation_id = $1', [
        live[0]!.reservation_id,
      ])
      expect(payments).toHaveLength(1)
    })

    it('quarantines rather than adopting a second intent if one somehow exists', async () => {
      live = await allocate(1)
      await armAllocations(db, provider, live)
      // Something created a different intent for this reservation.
      const outcome = await db.call<{ outcome: string }>('activate_reservation', {
        p_reservation_id: live[0]!.reservation_id,
        p_payment_intent_id: 'pi_a_rogue_duplicate',
      })
      expect(outcome[0]!.outcome).toBe('payment_intent_mismatch')
      const payments = await rows(client, 'select id from public.payments')
      expect(payments).toHaveLength(1)
    })
  })

  describe('money is captured but the application never records it', () => {
    it('reconciles the existing capture instead of capturing again', async () => {
      live = await allocate(3)
      await armAllocations(db, provider, live)
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId)

      // The capture succeeds at the provider and the response is lost.
      provider.injectFault('captureIntent', { kind: 'lost', times: 1 })
      const interrupted = await captureReservation(db, provider, id)
      expect(interrupted.status).toBe('pending_reconciliation')

      // The money has moved but we have not recorded a sale, and the jacket is still ours.
      expect(provider.capturedTotal()).toBe(PRICE_MINOR)
      expect(await reservationState(client, id)).toBe('CAPTURING')
      expect(await ledger(client)).toMatchObject({ sold: 0, captured: 0, available: 0 })

      // Reconciliation.
      provider.clearFaults()
      const recovered = await captureReservation(db, provider, id)
      expect(recovered.status).toBe('sold')
      expect(provider.capturedTotal()).toBe(PRICE_MINOR) // captured once, not twice
      expect(provider.countOf('captureIntent')).toBe(1)
      expect(await ledger(client)).toMatchObject({ sold: 1, captured: PRICE_MINOR })
    })

    it('recovers when the capture succeeded but the finalising transaction failed', async () => {
      live = await allocate(3)
      await armAllocations(db, provider, live)
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId)

      await expect(
        captureReservation(flaky(db, 'finalize_sale', 1), provider, id),
      ).rejects.toThrow(/simulated database failure/)

      expect(provider.capturedTotal()).toBe(PRICE_MINOR)
      expect(await reservationState(client, id)).toBe('CAPTURING')
      expect(await ledger(client)).toMatchObject({ sold: 0, captured: 0 })

      const recovered = await captureReservation(db, provider, id)
      expect(recovered.status).toBe('sold')
      expect(provider.countOf('captureIntent')).toBe(1)
      expect(await ledger(client)).toMatchObject({ sold: 1, captured: PRICE_MINOR })
    })

    it('never releases the jacket while a capture outcome is unknown', async () => {
      live = await allocate(3)
      await armAllocations(db, provider, live)
      const id = live[0]!.reservation_id
      provider.authorize(await paymentIntentFor(client, id))

      provider.injectFault('captureIntent', { kind: 'ambiguous' })
      await captureReservation(db, provider, id)
      await client.query('update public.reservations set expires_at = now() where id = $1', [id])

      // The deadline has passed, but the reservation is CAPTURING and must stay put.
      expect((await expireReservation(db, provider, id)).status).toBe('not_expirable')
      expect(await ledger(client)).toMatchObject({ available: 0, sold: 0 })
      const more = await db.call<Allocation>('allocate_available_inventory', { p_product_id: PRODUCT_ID })
      expect(more).toHaveLength(0)
    })

    it('quarantines once the bounded retries are exhausted', async () => {
      live = await allocate(3)
      await armAllocations(db, provider, live)
      const id = live[0]!.reservation_id
      provider.authorize(await paymentIntentFor(client, id))
      provider.injectFault('captureIntent', { kind: 'ambiguous' })

      let last = await captureReservation(db, provider, id)
      for (let i = 0; i < 10 && last.status === 'pending_reconciliation'; i += 1) {
        last = await captureReservation(db, provider, id)
      }
      expect(last.status).toBe('quarantined')
      expect(await reservationState(client, id)).toBe('QUARANTINED')
      // Still not released. A human decides.
      expect(await ledger(client)).toMatchObject({ available: 0, quarantined: 1, sold: 0 })

      const alerts = await rows<{ action: string }>(
        client,
        `select action from public.audit_logs where reservation_id = $1 and action like 'ALERT.%'`,
        [id],
      )
      expect(alerts.map((a) => a.action)).toContain('ALERT.operation_exhausted')
    })
  })

  describe('a cancellation whose outcome is unclear', () => {
    it('retries and completes when the cancel actually went through', async () => {
      live = await allocate(3)
      await armAllocations(db, provider, live)
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId)
      await client.query('update public.reservations set expires_at = now() where id = $1', [id])

      provider.injectFault('cancelIntent', { kind: 'lost', times: 1 })
      expect((await expireReservation(db, provider, id)).status).toBe('pending_reconciliation')
      expect(await reservationState(client, id)).toBe('CLOSING')
      expect(await ledger(client)).toMatchObject({ available: 0 }) // jacket NOT released

      provider.clearFaults()
      expect((await expireReservation(db, provider, id)).status).toBe('expired')
      expect(provider.statusOf(intentId)).toBe('canceled')
      expect(await ledger(client)).toMatchObject({ available: 1, sold: 0, captured: 0 })
    })

    it('keeps the jacket quarantined when the cancel never resolves', async () => {
      live = await allocate(3)
      await armAllocations(db, provider, live)
      const id = live[0]!.reservation_id
      provider.authorize(await paymentIntentFor(client, id))
      await client.query('update public.reservations set expires_at = now() where id = $1', [id])
      provider.injectFault('cancelIntent', { kind: 'ambiguous' })

      let last = await expireReservation(db, provider, id)
      for (let i = 0; i < 10 && last.status === 'pending_reconciliation'; i += 1) {
        last = await expireReservation(db, provider, id)
      }
      expect(last.status).toBe('quarantined')
      expect(await ledger(client)).toMatchObject({ available: 0, quarantined: 1 })
      const more = await db.call<Allocation>('allocate_available_inventory', { p_product_id: PRODUCT_ID })
      expect(more).toHaveLength(0)
    })

    it('honours the sale when the cancel is refused because the capture already won', async () => {
      live = await allocate(3)
      await armAllocations(db, provider, live)
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId)
      await client.query('update public.reservations set expires_at = now() where id = $1', [id])

      // Expiry claims it, but the money is already captured at the provider.
      provider.setStatus(intentId, 'succeeded')
      provider.tamper(intentId, { amountReceivedMinor: PRICE_MINOR })

      const outcome = await expireReservation(db, provider, id)
      expect(outcome.status).toBe('sold')
      expect(await reservationState(client, id)).toBe('SOLD')
      expect(await ledger(client)).toMatchObject({ sold: 1, captured: PRICE_MINOR, available: 0 })
    })
  })

  describe('a temporary provider outage', () => {
    it('succeeds on the retry without duplicating anything', async () => {
      live = await allocate(3)
      await armAllocations(db, provider, live)
      const id = live[0]!.reservation_id
      provider.authorize(await paymentIntentFor(client, id))

      provider.injectFault('captureIntent', { kind: 'ambiguous', code: 'api_connection_error', times: 1 })
      expect((await captureReservation(db, provider, id)).status).toBe('pending_reconciliation')

      const recovered = await captureReservation(db, provider, id)
      expect(recovered.status).toBe('sold')
      expect(provider.capturedTotal()).toBe(PRICE_MINOR)
      expect(await ledger(client)).toMatchObject({ sold: 1, captured: PRICE_MINOR, payments: 3 })
    })
  })

  describe('invariants hold across every recovery path', () => {
    it('never captures more than three jackets regardless of what fails', async () => {
      live = await allocate(3)
      await armAllocations(db, provider, live)

      for (const [index, allocation] of live.entries()) {
        const intentId = await paymentIntentFor(client, allocation.reservation_id)
        provider.authorize(intentId)
        if (index === 0) provider.injectFault('captureIntent', { kind: 'lost', times: 1 })
        if (index === 1) provider.injectFault('captureIntent', { kind: 'ambiguous', times: 1 })
        await captureReservation(db, provider, allocation.reservation_id)
        provider.clearFaults()
        await captureReservation(db, provider, allocation.reservation_id)
      }

      const final = await ledger(client)
      expect(final.sold).toBe(3)
      expect(final.captured).toBe(3 * PRICE_MINOR)
      expect(provider.capturedTotal()).toBe(3 * PRICE_MINOR)
      expect(final.payments).toBe(3)
      expect(provider.intents.size).toBe(3)
    })
  })
})
