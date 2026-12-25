import type { Client } from 'pg'
import {
  DEFAULT_TTL_SECONDS,
  PRODUCT_ID,
  type Allocation,
  allocate,
  connect,
  inventoryCounts,
  one,
  resetScenario,
  restock,
  rows,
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

describe('FIFO allocation', () => {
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

  it('starts with fifty people waiting and nothing in stock', async () => {
    const waiting = await one<{ n: string }>(
      db,
      `select count(*) as n from public.waitlist_entries where state = 'WAITING'`,
    )
    expect(Number(waiting.n)).toBe(50)
    expect(await inventoryCounts(db)).toEqual({})
  })

  it('gives three restocked jackets to the first three in line, and nobody else', async () => {
    const allocations = await restock(db, 3)
    expect(allocations).toHaveLength(3)

    const firstThree = await waitlistTop(db, 3)
    expect(allocations.map((a) => a.customer_id)).toEqual(firstThree.map((w) => w.customer_id))
    expect(firstThree.map((w) => w.state)).toEqual(['OFFERED', 'OFFERED', 'OFFERED'])

    const fourth = await waitlistAt(db, 4)
    expect(fourth.state).toBe('WAITING')

    const still = await one<{ n: string }>(
      db,
      `select count(*) as n from public.waitlist_entries where state = 'WAITING'`,
    )
    expect(Number(still.n)).toBe(47)
    expect(await inventoryCounts(db)).toEqual({ HELD: 3 })
  })

  it('snapshots the server-side price and the 30 minute window onto each reservation', async () => {
    const allocations = await restock(db, 3)
    for (const a of allocations) {
      expect(a.amount_minor).toBe(18900)
      expect(a.currency).toBe('usd')
    }
    const reservations = await rows<{ ttl_seconds: number; amount_minor: number; expires_at: string | null }>(
      db,
      'select ttl_seconds, amount_minor, expires_at from public.reservations',
    )
    expect(reservations.every((r) => r.ttl_seconds === DEFAULT_TTL_SECONDS)).toBe(true)
    // The clock has NOT started: the link is not armed until a PaymentIntent exists.
    expect(reservations.every((r) => r.expires_at === null)).toBe(true)
  })

  it('issues one unguessable token per reservation and records a durable notification', async () => {
    const allocations = await restock(db, 3)
    const tokens = new Set(allocations.map((a) => a.purchase_token))
    expect(tokens.size).toBe(3)
    for (const t of tokens) expect(t).toMatch(/^[0-9a-f]{64}$/)

    const notes = await rows<{ purchase_url: string; status: string; delivery: string; kind: string }>(
      db,
      `select purchase_url, status, delivery, kind from public.notifications order by created_at`,
    )
    expect(notes).toHaveLength(3)
    for (const n of notes) {
      expect(n.kind).toBe('reservation_offer')
      expect(n.status).toBe('pending')
      expect(n.delivery).toBe('simulated')
    }
    expect(new Set(notes.map((n) => n.purchase_url.split('/r/')[1]))).toEqual(tokens)
  })

  it('records a pending create_payment_intent operation before any Stripe call could happen', async () => {
    const allocations = await restock(db, 3)
    const ops = await rows<{ reservation_id: string; kind: string; status: string; idempotency_key: string }>(
      db,
      'select reservation_id, kind, status, idempotency_key from public.payment_operations',
    )
    expect(ops).toHaveLength(3)
    for (const op of ops) {
      expect(op.kind).toBe('create_payment_intent')
      expect(op.status).toBe('pending')
      expect(op.idempotency_key).toBe(`pi_create:${op.reservation_id}`)
    }
    expect(new Set(ops.map((o) => o.reservation_id))).toEqual(
      new Set(allocations.map((a) => a.reservation_id)),
    )
  })

  it('allocates nothing when there is no stock', async () => {
    expect(await allocate(db)).toHaveLength(0)
  })

  it('allocates nothing when the queue is empty', async () => {
    await db.query(`update public.waitlist_entries set state = 'MISSED'`)
    await addStock(db, 3)
    expect(await allocate(db)).toHaveLength(0)
    expect(await inventoryCounts(db)).toEqual({ AVAILABLE: 3 })
  })

  it('honours an explicit allocation limit', async () => {
    await addStock(db, 3)
    expect(await allocate(db, 1)).toHaveLength(1)
    expect(await inventoryCounts(db)).toEqual({ AVAILABLE: 2, HELD: 1 })
  })

  describe('under real concurrency', () => {
    it('cannot create a fourth reservation when fifty workers race for three jackets', async () => {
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
      expect(allocated).toHaveLength(3)

      // Every worker that won took a different jacket and served a different customer.
      expect(new Set(allocated.map((a) => a.inventory_unit_id)).size).toBe(3)
      expect(new Set(allocated.map((a) => a.customer_id)).size).toBe(3)
      expect(new Set(allocated.map((a) => a.purchase_token)).size).toBe(3)

      const live = await one<{ n: string }>(
        db,
        `select count(*) as n from public.reservations
          where state in ('CREATING','HELD','CAPTURING','CLOSING')`,
      )
      expect(Number(live.n)).toBe(3)
      expect(await inventoryCounts(db)).toEqual({ HELD: 3 })

      // And they are still the first three in line.
      const firstThree = await waitlistTop(db, 3)
      expect(new Set(allocated.map((a) => a.customer_id))).toEqual(
        new Set(firstThree.map((w) => w.customer_id)),
      )
    })

    it('serialises concurrent restocks without double-assigning a jacket', async () => {
      const results = await withClients(10, (clients) =>
        Promise.all(
          clients.map((c) =>
            c
              .query('select * from public.restock_inventory($1, $2)', [PRODUCT_ID, 1])
              .then((r) => r.rows as Allocation[]),
          ),
        ),
      )

      const allocated = results.flat()
      expect(allocated).toHaveLength(10)
      expect(new Set(allocated.map((a) => a.inventory_unit_id)).size).toBe(10)
      expect(new Set(allocated.map((a) => a.customer_id)).size).toBe(10)

      const serials = await rows<{ serial: string }>(
        db,
        'select serial from public.inventory_units order by serial',
      )
      expect(new Set(serials.map((s) => s.serial)).size).toBe(10)
    })

    it('a second allocator finds nothing once the first has committed', async () => {
      await addStock(db, 3)
      await withClients(2, async ([a, b]) => {
        await a!.query('begin')
        const mine = await a!.query('select * from public.allocate_available_inventory($1)', [PRODUCT_ID])
        expect(mine.rows).toHaveLength(3)

        // b blocks on the product row lock until a commits, then sees an empty pool.
        const blocked = b!.query('select * from public.allocate_available_inventory($1)', [PRODUCT_ID])
        await a!.query('commit')
        expect((await blocked).rows).toHaveLength(0)
      })
    })
  })
})
