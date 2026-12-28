import type { Client } from 'pg'
import Stripe from 'stripe'
import {
  armAllocations,
  captureReservation,
  declineOffer,
  reallocate,
  refundReservation,
  settleRefund,
} from '../../supabase/functions/_shared/orchestration.ts'
import { handleStripeEvent, type StripeEventLike } from '../../supabase/functions/_shared/webhook.ts'
import type { Allocation } from '../../supabase/functions/_shared/types.ts'
import {
  CURRENCY,
  PRICE_MINOR,
  PRODUCT_ID,
  connect,
  one,
  paymentIntentFor,
  reservationState,
  resetScenario,
  rows,
  setRequestedQuantity,
  unitsOf,
  withClients,
} from '../db/helpers'
import { FakePaymentProvider } from '../support/fake-provider'
import { createPgDb } from '../support/pg-db'

void Stripe

let eventSeq = 0
function refundEvent(
  type: string,
  refundId: string,
  intentId: string,
  amount: number,
  status = 'succeeded',
): StripeEventLike {
  return {
    id: `evt_refund_${++eventSeq}`,
    type,
    livemode: false,
    data: {
      object: {
        id: refundId,
        object: 'refund',
        amount,
        currency: CURRENCY,
        status,
        payment_intent: intentId,
      },
    },
  }
}

/**
 * [simulated] Refunds through the shipped orchestration, against real local PostgreSQL
 * and a provider that behaves like Stripe. Not evidence that the live Stripe refund API
 * works -- that is recorded separately in docs/TEST-RESULTS.md.
 */
describe('[simulated] partial refunds', () => {
  let client: Client
  let db: ReturnType<typeof createPgDb>
  let provider: FakePaymentProvider

  /** One customer who asked for three, bought three, and now holds three jackets. */
  async function soldThree(): Promise<Allocation> {
    await setRequestedQuantity(client, 3, 1)
    await client.query(
      `insert into public.inventory_units (product_id, serial)
       select $1, 'JKT-' || lpad(i::text, 3, '0') from generate_series(1, 3) i`,
      [PRODUCT_ID],
    )
    const [allocation] = await db.call<Allocation>('allocate_available_inventory', {
      p_product_id: PRODUCT_ID,
      p_limit: null,
      p_purchase_base_url: 'http://localhost:5173',
      p_actor: 'test',
    })
    await armAllocations(db, provider, [allocation!])
    provider.authorize(await paymentIntentFor(client, allocation!.reservation_id))
    expect((await captureReservation(db, provider, allocation!.reservation_id)).status).toBe('sold')
    return allocation!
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

  it('refunds one jacket of three at the price that was paid for it', async () => {
    const order = await soldThree()
    expect(order.amount_minor).toBe(PRICE_MINOR * 3)

    const outcome = await refundReservation(db, provider, order.reservation_id, 1)
    expect(outcome.status).toBe('released')
    expect(provider.refundedTotal()).toBe(PRICE_MINOR)

    const units = await unitsOf(client, order.reservation_id)
    expect(units.filter((u) => u.state === 'SOLD')).toHaveLength(2)
    expect(units.filter((u) => u.state === 'REFUNDED')).toHaveLength(1)

    // The jacket is genuinely back on the shelf, and the order is still a sale.
    const available = await one<{ n: string }>(
      client,
      `select count(*) as n from public.inventory_units u
        where u.state = 'AVAILABLE'
          and u.id in (select inventory_unit_id from public.reservation_units
                        where reservation_id = $1)`,
      [order.reservation_id],
    )
    expect(Number(available.n)).toBe(1)
    expect(await reservationState(client, order.reservation_id)).toBe('SOLD')
  })

  it('refuses to refund more jackets than were bought', async () => {
    const order = await soldThree()
    expect((await refundReservation(db, provider, order.reservation_id, 4)).detail).toBe(
      'exceeds_quantity',
    )

    await refundReservation(db, provider, order.reservation_id, 3)
    // Everything is refunded; a fourth jacket does not exist and neither does the money.
    expect((await refundReservation(db, provider, order.reservation_id, 1)).detail).toBe(
      'exceeds_quantity',
    )
    expect(provider.refundedTotal()).toBe(PRICE_MINOR * 3)
  })

  it('lets exactly one of three simultaneous refunds of the last jacket through', async () => {
    const order = await soldThree()
    await refundReservation(db, provider, order.reservation_id, 2)

    // Three administrators, one jacket left. The claim serialises on the reservation row.
    const outcomes = await withClients(3, (clients) =>
      Promise.all(
        clients.map((c) =>
          c
            .query('select outcome from public.claim_refund($1, $2)', [order.reservation_id, 1])
            .then((r) => r.rows[0].outcome as string),
        ),
      ),
    )
    expect(outcomes.filter((o) => o === 'claimed')).toHaveLength(1)
    expect(outcomes.filter((o) => o === 'exceeds_quantity' || o === 'exceeds_refundable')).toHaveLength(2)
  })

  it('releases nothing while the refund is pending at Stripe', async () => {
    const order = await soldThree()
    provider.setRefundStatus('pending')

    const outcome = await refundReservation(db, provider, order.reservation_id, 1)
    expect(outcome.status).toBe('pending')

    const units = await unitsOf(client, order.reservation_id)
    expect(units.filter((u) => u.state === 'SOLD')).toHaveLength(3)
    expect(units.filter((u) => u.state === 'REFUNDED')).toHaveLength(0)
  })

  it('releases nothing when Stripe refuses the refund', async () => {
    const order = await soldThree()
    provider.injectFault('refundIntent', { kind: 'definite', code: 'charge_already_refunded' })

    const outcome = await refundReservation(db, provider, order.reservation_id, 1)
    expect(outcome.status).toBe('failed')

    const units = await unitsOf(client, order.reservation_id)
    expect(units.filter((u) => u.state === 'SOLD')).toHaveLength(3)

    // A failed refund frees the money again: the jacket can be refunded on a retry.
    provider.clearFaults()
    expect((await refundReservation(db, provider, order.reservation_id, 1)).status).toBe('released')
  })

  it('holds the jacket when the refund outcome is unknown, and never double-refunds', async () => {
    const order = await soldThree()
    // The refund DOES happen at Stripe and the response is lost. The dangerous one.
    provider.injectFault('refundIntent', { kind: 'lost', code: 'timeout', times: 1 })

    const outcome = await refundReservation(db, provider, order.reservation_id, 1)
    expect(outcome.status).toBe('pending_reconciliation')
    expect((await unitsOf(client, order.reservation_id)).filter((u) => u.state === 'SOLD')).toHaveLength(3)

    // The worker replays under the same key. Stripe returns the refund it already made.
    await client.query(`update public.refunds set next_attempt_at = now()`)
    const [task] = await db.call<{ refund_id: string; reservation_id: string }>('claim_pending_refunds', {
      p_limit: 10,
    })
    expect(task).toBeTruthy()
    const retried = await settleRefund(
      db,
      provider,
      {
        refundId: task!.refund_id,
        paymentIntentId: await paymentIntentFor(client, order.reservation_id),
        idempotencyKey: `refund:${order.reservation_id}:1`,
        amountMinor: PRICE_MINOR,
      },
      order.reservation_id,
    )
    expect(retried.status).toBe('released')
    // One refund at Stripe, not two.
    expect(provider.refunds.size).toBe(1)
    expect(provider.refundedTotal()).toBe(PRICE_MINOR)
  })

  it('offers a refunded jacket to the next person in line exactly once', async () => {
    const order = await soldThree()
    await refundReservation(db, provider, order.reservation_id, 1)

    const armed = await reallocate(db, provider, PRODUCT_ID, 'http://localhost:5173')
    expect(armed).toHaveLength(1)

    // A second sweep finds nothing: the jacket is already claimed by the new reservation.
    expect(await reallocate(db, provider, PRODUCT_ID, 'http://localhost:5173')).toHaveLength(0)

    const claims = await rows<{ n: string }>(
      client,
      `select count(*) as n from public.reservation_units ru
        where ru.state in ('HELD','SOLD')
          and ru.inventory_unit_id in (
            select inventory_unit_id from public.reservation_units
             where reservation_id = $1 and state = 'REFUNDED')`,
      [order.reservation_id],
    )
    expect(Number(claims[0]!.n)).toBe(1)
  })
})

describe('[simulated] refunds arriving as webhooks', () => {
  let client: Client
  let db: ReturnType<typeof createPgDb>
  let provider: FakePaymentProvider
  let order: Allocation
  let intentId: string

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

    await setRequestedQuantity(client, 3, 1)
    await client.query(
      `insert into public.inventory_units (product_id, serial)
       select $1, 'JKT-' || lpad(i::text, 3, '0') from generate_series(1, 3) i`,
      [PRODUCT_ID],
    )
    const [allocation] = await db.call<Allocation>('allocate_available_inventory', {
      p_product_id: PRODUCT_ID,
      p_limit: null,
      p_purchase_base_url: 'http://localhost:5173',
      p_actor: 'test',
    })
    order = allocation!
    await armAllocations(db, provider, [order])
    intentId = await paymentIntentFor(client, order.reservation_id)
    provider.authorize(intentId)
    await captureReservation(db, provider, order.reservation_id)
  })

  it('records a refund issued in the Stripe dashboard and releases the jacket', async () => {
    const outcome = await handleStripeEvent(
      db, provider, refundEvent('refund.created', 're_external_1', intentId, PRICE_MINOR),
    )
    expect(outcome.status).toBe('processed')

    const units = await unitsOf(client, order.reservation_id)
    expect(units.filter((u) => u.state === 'REFUNDED')).toHaveLength(1)

    const refund = await one<{ source: string; released: boolean; quantity: number }>(
      client,
      'select source, released, quantity from public.refunds where stripe_refund_id = $1',
      ['re_external_1'],
    )
    expect(refund).toMatchObject({ source: 'stripe', released: true, quantity: 1 })
  })

  it('releases one jacket for twenty duplicate deliveries of the same refund', async () => {
    const event = refundEvent('refund.created', 're_dup', intentId, PRICE_MINOR)

    // Same event id twenty times: stopped by the stripe_events primary key.
    for (let i = 0; i < 20; i += 1) {
      await handleStripeEvent(db, provider, event)
    }
    // And twenty DIFFERENT events about the SAME refund: stopped by refunds.released and
    // by the SOLD -> REFUNDED transition, which is what actually guarantees one effect.
    for (let i = 0; i < 20; i += 1) {
      await handleStripeEvent(
        db, provider, refundEvent('refund.updated', 're_dup', intentId, PRICE_MINOR),
      )
    }

    const units = await unitsOf(client, order.reservation_id)
    expect(units.filter((u) => u.state === 'REFUNDED')).toHaveLength(1)
    expect(units.filter((u) => u.state === 'SOLD')).toHaveLength(2)

    const refunds = await rows(client, 'select id from public.refunds where reservation_id = $1', [
      order.reservation_id,
    ])
    expect(refunds).toHaveLength(1)

    const available = await one<{ n: string }>(
      client,
      `select count(*) as n from public.inventory_units u
        where u.state = 'AVAILABLE'
          and u.id in (select inventory_unit_id from public.reservation_units
                        where reservation_id = $1)`,
      [order.reservation_id],
    )
    expect(Number(available.n)).toBe(1)
  })

  it('survives a pending refund arriving after the succeeded one', async () => {
    await handleStripeEvent(
      db, provider, refundEvent('refund.created', 're_ooo', intentId, PRICE_MINOR, 'succeeded'),
    )
    // Out of order: an earlier 'pending' state turning up late must not undo the release
    // and must not release again.
    await handleStripeEvent(
      db, provider, refundEvent('refund.updated', 're_ooo', intentId, PRICE_MINOR, 'pending'),
    )

    const units = await unitsOf(client, order.reservation_id)
    expect(units.filter((u) => u.state === 'REFUNDED')).toHaveLength(1)
    const refund = await one<{ status: string; released: boolean }>(
      client,
      'select status, released from public.refunds where stripe_refund_id = $1',
      ['re_ooo'],
    )
    expect(refund).toMatchObject({ status: 'succeeded', released: true })
  })

  it('releases nothing for a pending external refund', async () => {
    await handleStripeEvent(
      db, provider, refundEvent('refund.created', 're_pending', intentId, PRICE_MINOR, 'pending'),
    )
    expect((await unitsOf(client, order.reservation_id)).filter((u) => u.state === 'REFUNDED')).toHaveLength(0)

    // ...and releases exactly one when it later succeeds.
    await handleStripeEvent(
      db, provider, refundEvent('refund.updated', 're_pending', intentId, PRICE_MINOR, 'succeeded'),
    )
    expect((await unitsOf(client, order.reservation_id)).filter((u) => u.state === 'REFUNDED')).toHaveLength(1)
  })

  it('flags a refund that is not a whole number of jackets and releases nothing', async () => {
    const outcome = await handleStripeEvent(
      db, provider, refundEvent('refund.created', 're_odd', intentId, Math.round(PRICE_MINOR * 1.5)),
    )
    expect(outcome.status).toBe('quarantined')
    expect(outcome.detail).toBe('refund_needs_reconciliation')

    expect((await unitsOf(client, order.reservation_id)).filter((u) => u.state === 'REFUNDED')).toHaveLength(0)

    const refund = await one<{ status: string; released: boolean; needs_review_reason: string }>(
      client,
      'select status, released, needs_review_reason from public.refunds where stripe_refund_id = $1',
      ['re_odd'],
    )
    expect(refund.status).toBe('needs_review')
    expect(refund.released).toBe(false)
    expect(refund.needs_review_reason).toMatch(/not a multiple/)

    const alert = await rows(
      client,
      `select id from public.audit_logs where action = 'ALERT.refund_needs_reconciliation'`,
    )
    expect(alert).toHaveLength(1)
  })

  it('adopts a refund this application issued but never learned the id of', async () => {
    // tx 1 committed, the Stripe response was lost, and the webhook arrives first.
    const [claim] = await db.call<{ refund_id: string }>('claim_refund', {
      p_reservation_id: order.reservation_id,
      p_quantity: 1,
      p_actor: 'test',
    })

    await handleStripeEvent(
      db, provider, refundEvent('refund.created', 're_adopted', intentId, PRICE_MINOR),
    )

    // One refund row, not two: the webhook adopted ours rather than recording a second.
    const refunds = await rows<{ id: string; stripe_refund_id: string; released: boolean }>(
      client,
      'select id, stripe_refund_id, released from public.refunds where reservation_id = $1',
      [order.reservation_id],
    )
    expect(refunds).toHaveLength(1)
    expect(refunds[0]!.id).toBe(claim!.refund_id)
    expect(refunds[0]!.stripe_refund_id).toBe('re_adopted')
    expect(refunds[0]!.released).toBe(true)
  })
})

describe('[simulated] a refunded jacket that has been resold', () => {
  let client: Client
  let db: ReturnType<typeof createPgDb>
  let provider: FakePaymentProvider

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

  it('is not freed a second time by a later refund on the same order', async () => {
    await setRequestedQuantity(client, 3, 1)
    await client.query(
      `insert into public.inventory_units (product_id, serial)
       select $1, 'JKT-' || lpad(i::text, 3, '0') from generate_series(1, 3) i`,
      [PRODUCT_ID],
    )
    const [order] = await db.call<Allocation>('allocate_available_inventory', {
      p_product_id: PRODUCT_ID,
      p_limit: null,
      p_purchase_base_url: 'http://localhost:5173',
      p_actor: 'test',
    })
    await armAllocations(db, provider, [order!])
    provider.authorize(await paymentIntentFor(client, order!.reservation_id))
    await captureReservation(db, provider, order!.reservation_id)

    // Refund one, and let the queue take it.
    await refundReservation(db, provider, order!.reservation_id, 1)
    const [resold] = await reallocate(db, provider, PRODUCT_ID, 'http://localhost:5173')
    expect(resold).toBeTruthy()
    const resoldUnit = (await unitsOf(client, resold!.reservationId))[0]!

    // And the new customer pays, so that jacket is SOLD under THEIR reservation.
    provider.authorize(await paymentIntentFor(client, resold!.reservationId))
    expect((await captureReservation(db, provider, resold!.reservationId)).status).toBe('sold')

    // Now refund a second jacket from the ORIGINAL order. The first jacket belongs to
    // somebody else now and must not be touched.
    await refundReservation(db, provider, order!.reservation_id, 1)

    const stillSold = await one<{ state: string }>(
      client,
      'select state from public.inventory_units where id = $1',
      [resoldUnit.inventory_unit_id],
    )
    expect(stillSold.state).toBe('SOLD')

    const units = await unitsOf(client, order!.reservation_id)
    expect(units.filter((u) => u.state === 'REFUNDED')).toHaveLength(2)
    expect(units.filter((u) => u.state === 'SOLD')).toHaveLength(1)

    // Three jackets, each accounted for exactly once.
    const claims = await rows<{ n: string }>(
      client,
      `select count(*) as n from public.reservation_units ru
        where ru.state in ('HELD','SOLD')
          and ru.inventory_unit_id in (select inventory_unit_id from public.reservation_units
                                        where reservation_id = $1)`,
      [order!.reservation_id],
    )
    expect(Number(claims[0]!.n)).toBe(2)
    const free = await one<{ n: string }>(
      client,
      `select count(*) as n from public.inventory_units u
        where u.state = 'AVAILABLE'
          and u.id in (select inventory_unit_id from public.reservation_units
                        where reservation_id = $1)`,
      [order!.reservation_id],
    )
    expect(Number(free.n)).toBe(1)
  })
})

describe('[simulated] passing on a partial offer, through the orchestration', () => {
  let client: Client
  let db: ReturnType<typeof createPgDb>
  let provider: FakePaymentProvider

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

  it('reports the pass as declined, not as a quarantine', async () => {
    // Regression: finalize_cancellation reports 'declined' for a pass, and the shared
    // cancel path mapped anything but 'expired' to 'quarantined'. The database did the
    // right thing and the customer was told their pass had failed. Found in production.
    await setRequestedQuantity(client, 3, 1)
    await client.query(
      `insert into public.inventory_units (product_id, serial)
       select $1, 'JKT-' || lpad(i::text, 3, '0') from generate_series(1, 2) i`,
      [PRODUCT_ID],
    )
    const [offer] = await db.call<Allocation>('allocate_available_inventory', {
      p_product_id: PRODUCT_ID,
      p_limit: null,
      p_purchase_base_url: 'http://localhost:5173',
      p_actor: 'test',
    })
    await armAllocations(db, provider, [offer!])
    expect(offer!.quantity).toBe(2)

    const outcome = await declineOffer(db, provider, offer!.reservation_id)
    expect(outcome.status).toBe('declined')
    expect(outcome.detail).toBe('declined')

    // And the release really happened.
    expect(await reservationState(client, offer!.reservation_id)).toBe('EXPIRED')
    const units = await unitsOf(client, offer!.reservation_id)
    expect(units.every((u) => u.state === 'RELEASED')).toBe(true)
    const entry = await one<{ state: string; passed_round: number }>(
      client,
      'select state, passed_round from public.waitlist_entries order by position limit 1',
    )
    expect(entry.state).toBe('WAITING')
    expect(entry.passed_round).not.toBeNull()
  })

  it('still reports a genuine quarantine as one', async () => {
    await setRequestedQuantity(client, 3, 1)
    await client.query(
      `insert into public.inventory_units (product_id, serial)
       select $1, 'JKT-' || lpad(i::text, 3, '0') from generate_series(1, 2) i`,
      [PRODUCT_ID],
    )
    const [offer] = await db.call<Allocation>('allocate_available_inventory', {
      p_product_id: PRODUCT_ID,
      p_limit: null,
      p_purchase_base_url: 'http://localhost:5173',
      p_actor: 'test',
    })
    await armAllocations(db, provider, [offer!])

    // Stripe rejects the cancel and reports the intent in a state we cannot act on.
    provider.injectFault('cancelIntent', { kind: 'definite', code: 'cancel_rejected' })
    const outcome = await declineOffer(db, provider, offer!.reservation_id)
    expect(outcome.status).toBe('quarantined')

    // The jackets are withheld, not released.
    const units = await unitsOf(client, offer!.reservation_id)
    expect(units.every((u) => u.state === 'HELD')).toBe(true)
  })
})
