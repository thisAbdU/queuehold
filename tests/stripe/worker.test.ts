import type { Client } from 'pg'
import { armAllocations, captureReservation } from '../../supabase/functions/_shared/orchestration.ts'
import { handleStripeEvent, type StripeEventLike } from '../../supabase/functions/_shared/webhook.ts'
import { runWorker } from '../../supabase/functions/_shared/worker.ts'
import type { Allocation, Db } from '../../supabase/functions/_shared/types.ts'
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
  waitlistTop,
} from '../db/helpers'
import { FakePaymentProvider } from '../support/fake-provider'
import { createPgDb } from '../support/pg-db'

const CONFIG = { purchaseBaseUrl: 'http://localhost:5173', eventMinAgeSeconds: 0 }

/** Leases are 60 seconds; tests that need a second pass immediately must release them. */
async function releaseLeases(client: Client): Promise<void> {
  await client.query('update public.payment_operations set next_attempt_at = now()')
  await client.query('update public.stripe_events set next_attempt_at = now()')
}

describe('[simulated] expiration and recovery worker', () => {
  let client: Client
  let db: Db
  let provider: FakePaymentProvider
  let live: Allocation[]

  async function restockAndArm(quantity = 3): Promise<Allocation[]> {
    const allocations = await db.call<Allocation>('restock_inventory', {
      p_product_id: PRODUCT_ID,
      p_quantity: quantity,
      p_purchase_base_url: CONFIG.purchaseBaseUrl,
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

  describe('an ordinary pass', () => {
    it('does nothing when nothing is due', async () => {
      const summary = await runWorker(db, provider, CONFIG)
      expect(summary.errors).toEqual([])
      expect(summary.expirations).toMatchObject({ claimed: 0, expired: 0 })
      expect(summary.reallocated).toBe(0)
      expect(await ledger(client)).toMatchObject({ live: 3, available: 0, sold: 0 })
    })

    it('expires a lapsed reservation and offers the jacket to the next person', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId) // a hold exists on their card
      await client.query('update public.reservations set expires_at = now() where id = $1', [id])

      const summary = await runWorker(db, provider, CONFIG)

      expect(summary.expirations).toMatchObject({ claimed: 1, expired: 1 })
      expect(summary.reallocated).toBe(1)
      expect(summary.errors).toEqual([])

      // The authorisation is voided, not captured.
      expect(provider.statusOf(intentId)).toBe('canceled')
      expect(provider.capturedTotal()).toBe(0)

      expect(await reservationState(client, id)).toBe('EXPIRED')
      expect(await ledger(client)).toMatchObject({ live: 3, available: 0, sold: 0 })

      // Position 4 now holds a live reservation with its own armed PaymentIntent.
      const fourth = (await waitlistTop(client, 4))[3]!
      expect(fourth.state).toBe('OFFERED')
      const theirs = await one<{ id: string; state: string }>(
        client,
        'select id, state from public.reservations where customer_id = $1',
        [fourth.customer_id],
      )
      expect(theirs.state).toBe('HELD')
      expect(provider.intents.size).toBe(4)
    })

    it('delivers the notifications it created, marked as simulated', async () => {
      const id = live[0]!.reservation_id
      await client.query('update public.reservations set expires_at = now() where id = $1', [id])
      const summary = await runWorker(db, provider, CONFIG)

      expect(summary.notifications.sent).toBe(0)
      expect(summary.notifications.simulated).toBeGreaterThan(0)
      const delivery = await rows<{ delivery: string; status: string }>(
        client,
        `select delivery, status from public.notifications where status <> 'pending'`,
      )
      expect(delivery.every((d) => d.delivery === 'simulated')).toBe(true)
    })

    it('leases a claimed notification so a second deliverer cannot send it again', async () => {
      // Two deliverers genuinely exist: the cron worker every minute, and admin-restock
      // inline after arming. A notification carries the plaintext purchase link, so
      // handing the same row to both would email a bearer credential twice.
      // Separate connections, because a claim that only holds inside one transaction
      // proves nothing -- the lock is gone the moment the function returns.
      const second = await connect()
      try {
        const first = await rows<{ id: string }>(
          client,
          'select id from public.claim_pending_notifications(50)',
        )
        expect(first.length).toBeGreaterThan(0)

        const behind = await rows<{ id: string }>(
          second,
          'select id from public.claim_pending_notifications(50)',
        )
        expect(behind).toEqual([])
      } finally {
        await second.end()
      }
    })
  })

  describe('the race, demonstrated end to end', () => {
    it('PAYS IN TIME: the sale stands and the worker never touches it', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId)

      // Authorised and confirmed one millisecond before the deadline.
      await client.query('begin')
      await client.query(`update public.reservations set expires_at = now() + interval '1 millisecond' where id = $1`, [id])
      const claim = await client.query('select * from public.claim_payment_capture($1)', [id])
      await client.query('commit')
      expect(claim.rows[0].outcome).toBe('claimed')

      expect((await captureReservation(db, provider, id)).status).toBe('sold')

      const summary = await runWorker(db, provider, CONFIG)
      expect(summary.expirations.claimed).toBe(0)
      expect(summary.reallocated).toBe(0)

      expect(await reservationState(client, id)).toBe('SOLD')
      expect(provider.statusOf(intentId)).toBe('succeeded')
      expect(await ledger(client)).toMatchObject({ sold: 1, captured: PRICE_MINOR, available: 0 })
    })

    it('PAYS TOO LATE: the hold is voided and the jacket moves down the queue', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId) // the hold is on their card

      // Confirmed one millisecond after the deadline.
      await client.query('begin')
      await client.query(`update public.reservations set expires_at = now() - interval '1 millisecond' where id = $1`, [id])
      const claim = await client.query('select * from public.claim_payment_capture($1)', [id])
      await client.query('commit')
      expect(claim.rows[0].outcome).toBe('expired')

      const summary = await runWorker(db, provider, CONFIG)
      expect(summary.expirations).toMatchObject({ claimed: 1, expired: 1 })
      expect(summary.reallocated).toBe(1)

      // No money moved. The temporary hold is released.
      expect(provider.capturedTotal()).toBe(0)
      expect(provider.statusOf(intentId)).toBe('canceled')
      expect(await reservationState(client, id)).toBe('EXPIRED')

      const fourth = (await waitlistTop(client, 4))[3]!
      expect(fourth.state).toBe('OFFERED')
      expect(await ledger(client)).toMatchObject({ sold: 0, captured: 0, live: 3 })
    })
  })

  describe('recovering interrupted operations', () => {
    it('arms a reservation whose PaymentIntent creation response was lost', async () => {
      await resetScenario(client)
      provider = new FakePaymentProvider()
      provider.injectFault('createIntent', { kind: 'lost', times: 1 })
      provider.injectFault('findIntentByReservation', { kind: 'ambiguous', times: 1 })
      const allocations = await restockAndArm(3)
      const stranded = allocations[0]!.reservation_id
      expect(await reservationState(client, stranded)).toBe('CREATING')

      provider.clearFaults()
      await releaseLeases(client) // stand in for the next scheduled pass, after the backoff
      const summary = await runWorker(db, provider, CONFIG)

      expect(summary.recovery.armed).toBe(1)
      expect(await reservationState(client, stranded)).toBe('HELD')
      // Replaying the idempotency key reused the intent that already existed.
      expect(provider.intents.size).toBe(3)
      const payments = await rows(client, 'select id from public.payments')
      expect(payments).toHaveLength(3)
    })

    it('records a sale whose capture succeeded but was never confirmed', async () => {
      const id = live[0]!.reservation_id
      provider.authorize(await paymentIntentFor(client, id))
      provider.injectFault('captureIntent', { kind: 'lost', times: 1 })
      expect((await captureReservation(db, provider, id)).status).toBe('pending_reconciliation')
      expect(await reservationState(client, id)).toBe('CAPTURING')
      expect(await ledger(client)).toMatchObject({ sold: 0, captured: 0 })

      provider.clearFaults()
      await releaseLeases(client)
      const summary = await runWorker(db, provider, CONFIG)

      expect(summary.recovery.captured).toBe(1)
      expect(await reservationState(client, id)).toBe('SOLD')
      expect(provider.countOf('captureIntent')).toBe(1) // captured once, not twice
      expect(await ledger(client)).toMatchObject({ sold: 1, captured: PRICE_MINOR })
    })

    it('completes a cancellation whose response was lost, then reallocates', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId)
      await client.query('update public.reservations set expires_at = now() where id = $1', [id])
      provider.injectFault('cancelIntent', { kind: 'lost', times: 1 })

      const first = await runWorker(db, provider, CONFIG)
      expect(first.expirations.pending).toBe(1)
      expect(await reservationState(client, id)).toBe('CLOSING')
      expect(await ledger(client)).toMatchObject({ available: 0 }) // jacket still held

      provider.clearFaults()
      await releaseLeases(client)
      const second = await runWorker(db, provider, CONFIG)

      expect(second.recovery.cancelled).toBe(1)
      expect(second.reallocated).toBe(1)
      expect(await reservationState(client, id)).toBe('EXPIRED')
      expect(provider.statusOf(intentId)).toBe('canceled')
    })

    it('never releases a jacket whose capture outcome is still unknown', async () => {
      const id = live[0]!.reservation_id
      provider.authorize(await paymentIntentFor(client, id))
      provider.injectFault('captureIntent', { kind: 'ambiguous' })
      await captureReservation(db, provider, id)
      await client.query('update public.reservations set expires_at = now() where id = $1', [id])

      await releaseLeases(client)
      const summary = await runWorker(db, provider, CONFIG)

      expect(summary.expirations.claimed).toBe(0) // CAPTURING is not expirable
      expect(summary.reallocated).toBe(0)
      expect(await reservationState(client, id)).toBe('CAPTURING')
      expect(await ledger(client)).toMatchObject({ available: 0, sold: 0 })
    })

    it('closes operations that no longer match their reservation', async () => {
      const id = live[0]!.reservation_id
      // A capture operation left behind by a path that finalised another way.
      await client.query(
        `insert into public.payment_operations (reservation_id, kind, idempotency_key)
         values ($1::uuid, 'capture', $2)`,
        [id, `capture:${id}`],
      )
      const summary = await runWorker(db, provider, CONFIG)
      expect(summary.operationsClosed).toBeGreaterThanOrEqual(1)
      const op = await one<{ status: string }>(
        client,
        `select status from public.payment_operations where reservation_id = $1 and kind = 'capture'`,
        [id],
      )
      expect(op.status).toBe('succeeded')
    })
  })

  describe('webhook events left unfinished', () => {
    it('replays an event whose handler died before completing it', async () => {
      const id = live[0]!.reservation_id
      const intentId = await paymentIntentFor(client, id)
      provider.authorize(intentId)

      // A handler claimed this event and never finished.
      const event: StripeEventLike = {
        id: 'evt_stranded_1',
        type: 'payment_intent.amount_capturable_updated',
        livemode: false,
        data: {
          object: { id: intentId, object: 'payment_intent', amount: PRICE_MINOR, currency: CURRENCY },
        },
      }
      await client.query(
        `insert into public.stripe_events (id, type, payment_intent_id, livemode, payload, status, attempts)
         values ($1, $2, $3, false, $4::jsonb, 'received', 1)`,
        [event.id, event.type, intentId, JSON.stringify(event)],
      )

      const summary = await runWorker(db, provider, CONFIG)
      expect(summary.events.replayed).toBe(1)
      expect(await reservationState(client, id)).toBe('SOLD')
      expect(await ledger(client)).toMatchObject({ sold: 1, captured: PRICE_MINOR })

      const stored = await one<{ status: string }>(
        client,
        'select status from public.stripe_events where id = $1',
        [event.id],
      )
      expect(stored.status).toBe('processed')
    })

    it('leaves a processed event alone', async () => {
      const intentId = await paymentIntentFor(client, live[0]!.reservation_id)
      provider.authorize(intentId)
      await handleStripeEvent(db, provider, {
        id: 'evt_done_1',
        type: 'payment_intent.amount_capturable_updated',
        livemode: false,
        data: { object: { id: intentId, object: 'payment_intent', amount: PRICE_MINOR, currency: CURRENCY } },
      })
      const capturesBefore = provider.countOf('captureIntent')

      await releaseLeases(client)
      const summary = await runWorker(db, provider, CONFIG)
      expect(summary.events.replayed).toBe(0)
      expect(provider.countOf('captureIntent')).toBe(capturesBefore)
    })

    it('flags an event that has exhausted its retries for human attention', async () => {
      await client.query(
        `insert into public.stripe_events (id, type, payment_intent_id, livemode, payload, status, attempts)
         values ('evt_hopeless', 'payment_intent.succeeded', 'pi_unknown', false, '{}'::jsonb, 'failed', 12)`,
      )
      const summary = await runWorker(db, provider, CONFIG)
      expect(summary.events.abandoned).toBe(1)
      const alert = await rows<{ action: string }>(
        client,
        `select action from public.audit_logs where action = 'ALERT.event_abandoned'`,
      )
      expect(alert).toHaveLength(1)

      // And it is not flagged twice on the next pass.
      const again = await runWorker(db, provider, CONFIG)
      expect(again.events.abandoned).toBe(0)
    })
  })

  describe('several workers running at once', () => {
    it('expires three lapsed reservations exactly once between them', async () => {
      await client.query('update public.reservations set expires_at = now()')
      for (const allocation of live) provider.authorize(await paymentIntentFor(client, allocation.reservation_id))

      const clients = await Promise.all(Array.from({ length: 4 }, () => connect()))
      try {
        const summaries = await Promise.all(
          clients.map((c) => runWorker(createPgDb(c), provider, CONFIG)),
        )
        const claimed = summaries.reduce((n, s) => n + s.expirations.claimed, 0)
        const reallocated = summaries.reduce((n, s) => n + s.reallocated, 0)
        expect(claimed).toBe(3)
        expect(reallocated).toBe(3)
        expect(summaries.flatMap((s) => s.errors)).toEqual([])
      } finally {
        await Promise.all(clients.map((c) => c.end()))
      }

      // Three cancellations, three new reservations, nothing sold, nothing double-booked.
      expect(provider.countOf('cancelIntent')).toBe(3)
      expect(provider.capturedTotal()).toBe(0)
      expect(await ledger(client)).toMatchObject({ sold: 0, captured: 0, live: 3, available: 0 })

      const expired = await rows(client, `select id from public.reservations where state = 'EXPIRED'`)
      expect(expired).toHaveLength(3)
      const offered = await waitlistTop(client, 6)
      expect(offered.map((w) => w.state)).toEqual(['MISSED', 'MISSED', 'MISSED', 'OFFERED', 'OFFERED', 'OFFERED'])
    })

    it('cannot oversell when workers and a buyer run simultaneously', async () => {
      // Two lapse, one pays. Four workers sweep while the payment is in flight.
      const payer = live[2]!.reservation_id
      provider.authorize(await paymentIntentFor(client, payer))
      await client.query(
        'update public.reservations set expires_at = now() where id = any($1::uuid[])',
        [[live[0]!.reservation_id, live[1]!.reservation_id]],
      )

      const clients = await Promise.all(Array.from({ length: 4 }, () => connect()))
      const buyer = await connect()
      try {
        await Promise.all([
          ...clients.map((c) => runWorker(createPgDb(c), provider, CONFIG)),
          captureReservation(createPgDb(buyer), provider, payer),
        ])
      } finally {
        await Promise.all([...clients, buyer].map((c) => c.end()))
      }

      const final = await ledger(client)
      expect(final.sold).toBe(1)
      expect(final.captured).toBe(PRICE_MINOR)
      expect(provider.capturedTotal()).toBe(PRICE_MINOR)
      // Three jackets exist: one sold, two re-offered. None available, none lost.
      expect(final.available).toBe(0)
      expect(final.live).toBe(2)
      const units = await rows<{ state: string }>(client, 'select state from public.inventory_units')
      expect(units).toHaveLength(3)
      expect(units.filter((u) => u.state === 'SOLD')).toHaveLength(1)
      expect(units.filter((u) => u.state === 'HELD')).toHaveLength(2)
    })
  })

  describe('stage isolation', () => {
    it('still releases inventory when a later stage fails', async () => {
      const id = live[0]!.reservation_id
      provider.authorize(await paymentIntentFor(client, id))
      await client.query('update public.reservations set expires_at = now() where id = $1', [id])

      // Break the notification stage only.
      const brokenNotifications: Db = {
        call: (fn, args) =>
          fn === 'claim_pending_notifications'
            ? Promise.reject(new Error('notifications are down'))
            : db.call(fn, args),
        scalar: (fn, args) => db.scalar(fn, args),
      }

      const summary = await runWorker(brokenNotifications, provider, CONFIG)
      expect(summary.errors).toHaveLength(1)
      expect(summary.errors[0]).toContain('notifications')
      // The money-critical work still happened.
      expect(summary.expirations.expired).toBe(1)
      expect(summary.reallocated).toBe(1)
      expect(await reservationState(client, id)).toBe('EXPIRED')
    })
  })
})
