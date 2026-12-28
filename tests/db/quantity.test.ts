import type { Client } from 'pg'
import {
  PRICE_MINOR,
  PRODUCT_ID,
  type Allocation,
  allocate,
  connect,
  one,
  reservationState,
  resetScenario,
  restock,
  rows,
  setRequestedQuantity,
  unitsOf,
  waitlistAt,
  waitlistTop,
  withClients,
} from './helpers'

/** Adds physical stock WITHOUT allocating it, so allocators can be raced against it. */
async function addStock(db: Client, n: number): Promise<void> {
  await db.query(
    `insert into public.inventory_units (product_id, serial)
     select $1, 'JKT-' || lpad(i::text, 3, '0') from generate_series(1, $2) i`,
    [PRODUCT_ID, n],
  )
}

/** Arms a reservation without Stripe, exactly as tests/db/helpers.activate does. */
async function arm(db: Client, allocations: Allocation[]): Promise<void> {
  for (const [i, a] of allocations.entries()) {
    await db.query('select * from public.activate_reservation($1, $2, $3)', [
      a.reservation_id,
      `pi_qty_${a.reservation_id.slice(0, 8)}_${i}`,
      `pi_qty_${a.reservation_id.slice(0, 8)}_${i}_secret_x`,
    ])
  }
}

describe('multi-quantity reservations', () => {
  let db: Client

  beforeAll(async () => {
    db = await connect()
  })
  afterAll(async () => {
    await db.end()
  })
  beforeEach(async () => {
    await resetScenario(db)
  })

  it('gives one customer every jacket they asked for, priced server-side', async () => {
    await setRequestedQuantity(db, 3, 1)
    await addStock(db, 3)

    const allocated = await allocate(db)
    expect(allocated).toHaveLength(1)
    expect(allocated[0]!.quantity).toBe(3)
    expect(allocated[0]!.quantity_requested).toBe(3)
    // Unit price times offered quantity. Nothing a request body can influence.
    expect(allocated[0]!.amount_minor).toBe(PRICE_MINOR * 3)

    const units = await unitsOf(db, allocated[0]!.reservation_id)
    expect(units).toHaveLength(3)
    expect(new Set(units.map((u) => u.inventory_unit_id)).size).toBe(3)

    const second = await waitlistAt(db, 2)
    expect(second.state).toBe('WAITING')
  })

  it('offers what is available when it is less than the request', async () => {
    await setRequestedQuantity(db, 3, 1)
    await addStock(db, 2)

    const [offer] = await allocate(db)
    expect(offer!.quantity).toBe(2)
    expect(offer!.quantity_requested).toBe(3)
    expect(offer!.amount_minor).toBe(PRICE_MINOR * 2)
  })

  it('does not reorder the queue to find a request that fits', async () => {
    // Position 1 wants three, position 2 wants one, two jackets exist. FIFO means the
    // partial offer goes to position 1, NOT a full offer to position 2.
    await setRequestedQuantity(db, 1)
    await setRequestedQuantity(db, 3, 1)
    await addStock(db, 2)

    const allocated = await allocate(db)
    expect(allocated).toHaveLength(1)

    const top = await waitlistTop(db, 2)
    expect(top[0]!.state).toBe('OFFERED')
    expect(top[1]!.state).toBe('WAITING')
    expect(allocated[0]!.customer_id).toBe(top[0]!.customer_id)
    expect(allocated[0]!.quantity).toBe(2)
  })

  it('never hands the same jacket to two reservations under fifty concurrent allocators', async () => {
    // Everyone wants two. Three jackets means at most one full offer and one partial.
    await setRequestedQuantity(db, 2)
    await addStock(db, 3)

    const results = await withClients(50, (clients) =>
      Promise.all(
        clients.map((c) =>
          c
            .query('select * from public.allocate_available_inventory($1)', [PRODUCT_ID])
            .then((r) => r.rows as Allocation[]),
        ),
      ),
    )

    const allocated = results.flat()
    const claimed = await rows<{ inventory_unit_id: string }>(
      db,
      'select inventory_unit_id from public.reservation_units',
    )
    // Every jacket claimed exactly once, and no more than three claimed in total.
    expect(claimed).toHaveLength(3)
    expect(new Set(claimed.map((u) => u.inventory_unit_id)).size).toBe(3)
    expect(allocated.reduce((n, a) => n + a.quantity, 0)).toBe(3)
    expect(new Set(allocated.map((a) => a.customer_id)).size).toBe(allocated.length)

    const available = await one<{ n: string }>(
      db,
      `select count(*) as n from public.inventory_units where state = 'AVAILABLE'`,
    )
    expect(Number(available.n)).toBe(0)
  })
})

describe('passing on a partial offer', () => {
  let db: Client

  beforeAll(async () => {
    db = await connect()
  })
  afterAll(async () => {
    await db.end()
  })
  beforeEach(async () => {
    await resetScenario(db)
    await setRequestedQuantity(db, 3, 1)
  })

  /** A partial offer, armed and payable. */
  async function partialOffer(stock = 2): Promise<Allocation> {
    await addStock(db, stock)
    const [offer] = await allocate(db)
    await arm(db, [offer!])
    return offer!
  }

  it('refuses to let a full offer be passed', async () => {
    await setRequestedQuantity(db, 2, 1)
    const offer = await partialOffer(2)
    expect(offer.quantity).toBe(2)
    expect(offer.quantity_requested).toBe(2)

    const [claim] = await rows<{ outcome: string }>(
      db,
      'select * from public.claim_offer_decline($1)',
      [offer.reservation_id],
    )
    expect(claim!.outcome).toBe('not_partial')
    expect(await reservationState(db, offer.reservation_id)).toBe('HELD')
  })

  it('holds the jackets until the authorisation is confirmed dead', async () => {
    const offer = await partialOffer()
    const [claim] = await rows<{ outcome: string }>(
      db,
      'select * from public.claim_offer_decline($1)',
      [offer.reservation_id],
    )
    expect(claim!.outcome).toBe('claimed')

    // CLOSING, not released. Pressing Pass is not a reason to resell a jacket whose
    // authorisation might still capture.
    expect(await reservationState(db, offer.reservation_id)).toBe('CLOSING')
    const stillHeld = await one<{ n: string }>(
      db,
      `select count(*) as n from public.inventory_units where state = 'HELD'`,
    )
    expect(Number(stillHeld.n)).toBe(2)
  })

  it('returns the customer to their original place in the queue', async () => {
    const offer = await partialOffer()
    const before = await waitlistAt(db, 1)

    await db.query('select * from public.claim_offer_decline($1)', [offer.reservation_id])
    await db.query('select public.finalize_cancellation($1)', [offer.reservation_id])

    const after = await waitlistAt(db, 1)
    expect(after.id).toBe(before.id)
    expect(after.state).toBe('WAITING')
    expect(after.customer_id).toBe(offer.customer_id)

    // And the jackets really are back.
    const available = await one<{ n: string }>(
      db,
      `select count(*) as n from public.inventory_units where state = 'AVAILABLE'`,
    )
    expect(Number(available.n)).toBe(2)
  })

  it('does not offer the passed jackets straight back to the passer', async () => {
    const offer = await partialOffer()
    await db.query('select * from public.claim_offer_decline($1)', [offer.reservation_id])
    await db.query('select public.finalize_cancellation($1)', [offer.reservation_id])

    // The two released jackets go to the next people in line, one each -- never back to
    // the customer who just declined them.
    const next = await allocate(db)
    expect(next).toHaveLength(2)
    expect(next.map((a) => a.customer_id)).not.toContain(offer.customer_id)
    expect(next.every((a) => a.quantity === 1)).toBe(true)
  })

  it('makes the passer eligible again once more stock arrives', async () => {
    const offer = await partialOffer()
    await db.query('select * from public.claim_offer_decline($1)', [offer.reservation_id])
    await db.query('select public.finalize_cancellation($1)', [offer.reservation_id])

    // New stock is a new round, which is what makes the passer eligible again. They are
    // still at the head of the queue and still asking for three; the two they released
    // plus the one just arrived make exactly three.
    await restock(db, 1)
    const holder = await one<{ customer_id: string; quantity: number }>(
      db,
      `select customer_id, quantity from public.reservations
        where customer_id = $1 and state <> 'EXPIRED'`,
      [offer.customer_id],
    )
    expect(holder.customer_id).toBe(offer.customer_id)
    expect(holder.quantity).toBe(3)
  })

  it('cannot be passed once the deadline has gone', async () => {
    const offer = await partialOffer()
    await db.query(`update public.reservations set expires_at = now() where id = $1`, [
      offer.reservation_id,
    ])

    const [claim] = await rows<{ outcome: string }>(
      db,
      'select * from public.claim_offer_decline($1)',
      [offer.reservation_id],
    )
    // Exactly at the deadline, expiry owns the reservation. Same boundary as capture.
    expect(claim!.outcome).toBe('not_due')
  })

  it('lets exactly one of pass, capture and expiry win, whichever order they arrive', async () => {
    const offer = await partialOffer()

    const outcomes = await withClients(3, (clients) =>
      Promise.all([
        clients[0]!
          .query('select outcome from public.claim_offer_decline($1)', [offer.reservation_id])
          .then((r) => `decline:${r.rows[0].outcome}`),
        clients[1]!
          .query('select outcome from public.claim_payment_capture($1)', [offer.reservation_id])
          .then((r) => `capture:${r.rows[0].outcome}`),
        clients[2]!
          .query('select outcome from public.claim_reservation_expiry($1)', [offer.reservation_id])
          .then((r) => `expiry:${r.rows[0].outcome}`),
      ]),
    )

    // Exactly one claim; the other two are refused on the state they now find.
    const claimed = outcomes.filter((o) => o.endsWith(':claimed'))
    expect(claimed).toHaveLength(1)

    const state = await reservationState(db, offer.reservation_id)
    expect(['CLOSING', 'CAPTURING']).toContain(state)

    // Whatever won, the jackets are still attached to this reservation.
    const units = await unitsOf(db, offer.reservation_id)
    expect(units.filter((u) => u.state === 'HELD')).toHaveLength(2)
  })

  it('serialises twenty simultaneous passes into one claim', async () => {
    const offer = await partialOffer()

    const outcomes = await withClients(20, (clients) =>
      Promise.all(
        clients.map((c) =>
          c
            .query('select outcome from public.claim_offer_decline($1)', [offer.reservation_id])
            .then((r) => r.rows[0].outcome as string),
        ),
      ),
    )

    expect(outcomes.filter((o) => o === 'claimed')).toHaveLength(1)
    expect(outcomes.filter((o) => o === 'already_claimed')).toHaveLength(19)

    const ops = await rows(
      db,
      `select id from public.payment_operations where reservation_id = $1 and kind = 'cancel'`,
      [offer.reservation_id],
    )
    expect(ops).toHaveLength(1)
  })
})
