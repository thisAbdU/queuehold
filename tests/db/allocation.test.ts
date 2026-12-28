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
      const claimed = await rows<{ inventory_unit_id: string }>(
        db,
        `select inventory_unit_id from public.reservation_units`,
      )
      expect(new Set(claimed.map((u) => u.inventory_unit_id)).size).toBe(3)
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
      // Ten restocks need headroom for ten jackets. The ceiling is product configuration,
      // server-side, exactly like the TTL -- raising it here is not weakening the test,
      // it is the scenario saying ten jackets arrived instead of three.
      await db.query('update public.products set max_units = 10 where id = $1', [PRODUCT_ID])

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
      const claimed = await rows<{ inventory_unit_id: string }>(
        db,
        `select inventory_unit_id from public.reservation_units`,
      )
      expect(new Set(claimed.map((u) => u.inventory_unit_id)).size).toBe(10)
      expect(new Set(allocated.map((a) => a.customer_id)).size).toBe(10)

      const serials = await rows<{ serial: string }>(
        db,
        'select serial from public.inventory_units order by serial',
      )
      expect(new Set(serials.map((s) => s.serial)).size).toBe(10)
    })

    it('refuses a restock that would take the product past its ceiling', async () => {
      const first = await restock(db, 3)
      expect(first).toHaveLength(3)

      // The scenario is three jackets. A second click is not three more jackets.
      await expect(restock(db, 3)).rejects.toMatchObject({ code: 'QH001' })

      expect(await inventoryCounts(db)).toEqual({ HELD: 3 })
      const live = await one<{ n: string }>(
        db,
        `select count(*) as n from public.reservations
          where state in ('CREATING','HELD','CAPTURING','CLOSING')`,
      )
      expect(Number(live.n)).toBe(3)
    })

    it('two simultaneous restocks of three produce three jackets, not six', async () => {
      // The count inside restock_inventory is only trustworthy because the function holds
      // the product row lock while it reads. Separate connections, so the loser genuinely
      // blocks and re-reads rather than sharing a transaction with the winner.
      const outcomes = await withClients(2, (clients) =>
        Promise.allSettled(
          clients.map((c) =>
            c.query('select * from public.restock_inventory($1, $2)', [PRODUCT_ID, 3]),
          ),
        ),
      )

      expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1)
      const rejected = outcomes.filter((o) => o.status === 'rejected')
      expect(rejected).toHaveLength(1)
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'QH001' })

      const units = await one<{ n: string }>(
        db,
        'select count(*) as n from public.inventory_units where product_id = $1',
        [PRODUCT_ID],
      )
      expect(Number(units.n)).toBe(3)
    })

    it('refuses a restock request that has already been applied', async () => {
      // Room for two restocks, so what refuses below is the replay check and not the cap.
      await db.query('update public.products set max_units = 6 where id = $1', [PRODUCT_ID])

      const first = await rows<Allocation>(
        db,
        'select * from public.restock_inventory(p_product_id => $1, p_quantity => $2, p_request_id => $3)',
        [PRODUCT_ID, 3, 'press-1'],
      )
      expect(first).toHaveLength(3)

      // The administrator's connection dropped before the answer came back. The work had
      // already committed, so pressing again must not be a second restock.
      await expect(
        db.query(
          'select * from public.restock_inventory(p_product_id => $1, p_quantity => $2, p_request_id => $3)',
          [PRODUCT_ID, 3, 'press-1'],
        ),
      ).rejects.toMatchObject({ code: 'QH002' })

      // A genuinely new restock still goes through.
      const second = await rows<Allocation>(
        db,
        'select * from public.restock_inventory(p_product_id => $1, p_quantity => $2, p_request_id => $3)',
        [PRODUCT_ID, 3, 'press-2'],
      )
      expect(second).toHaveLength(3)

      const units = await one<{ n: string }>(
        db,
        'select count(*) as n from public.inventory_units where product_id = $1',
        [PRODUCT_ID],
      )
      expect(Number(units.n)).toBe(6)
    })

    it('applies one restock when the same request arrives twice at once', async () => {
      await db.query('update public.products set max_units = 6 where id = $1', [PRODUCT_ID])

      // Separate connections, so the loser really blocks on the product lock and re-reads
      // after the winner commits rather than sharing its snapshot.
      const outcomes = await withClients(2, (clients) =>
        Promise.allSettled(
          clients.map((c) =>
            c.query(
              'select * from public.restock_inventory(p_product_id => $1, p_quantity => $2, p_request_id => $3)',
              [PRODUCT_ID, 3, 'double-press'],
            ),
          ),
        ),
      )

      expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1)
      const rejected = outcomes.filter((o) => o.status === 'rejected')
      expect(rejected).toHaveLength(1)
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'QH002' })

      const units = await one<{ n: string }>(
        db,
        'select count(*) as n from public.inventory_units where product_id = $1',
        [PRODUCT_ID],
      )
      expect(Number(units.n)).toBe(3)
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
