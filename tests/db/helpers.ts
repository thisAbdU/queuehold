import { readFileSync } from 'node:fs'
import { Client } from 'pg'

export const DATABASE_URL =
  process.env.SUPABASE_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'

export const PRODUCT_ID = '00000000-0000-4000-8000-000000000001'
export const PRICE_MINOR = 18900
export const CURRENCY = 'usd'
/** The contractual default. Tests assert this, never a shortened demo value. */
export const DEFAULT_TTL_SECONDS = 1800

const SEED_SQL = readFileSync('supabase/seed.sql', 'utf8')

/**
 * Children first, so the ON DELETE RESTRICT foreign keys are satisfied without CASCADE.
 *
 * Exported because the Playwright suite resets the same database. It used to keep its own
 * copy of this list, which went stale the moment a table was added -- every e2e spec failed
 * on `reservation_units_reservation_id_fkey`.
 */
export const RESET_ORDER = [
  'audit_logs',
  'notifications',
  'payment_operations',
  'stripe_events',
  'refunds',
  'payments',
  'reservation_units',
  'reservations',
  'waitlist_entries',
  'inventory_units',
  'customers',
  'products',
  'rate_limits',
]

/** Identity sequences, rewound on the sequence itself so no table lock is taken. */
export const RESET_SEQUENCES: [string, string][] = [
  ['public.waitlist_entries', 'position'],
  ['public.audit_logs', 'id'],
]

/** A dedicated connection. Concurrency tests need real, separate backends. */
export async function connect(): Promise<Client> {
  const client = new Client({ connectionString: DATABASE_URL })
  await client.connect()
  return client
}

export async function withClients<T>(n: number, fn: (clients: Client[]) => Promise<T>): Promise<T> {
  const clients = await Promise.all(Array.from({ length: n }, () => connect()))
  try {
    return await fn(clients)
  } finally {
    await Promise.all(clients.map((c) => c.end()))
  }
}

/**
 * Reset to the committed seed.
 *
 * DELETE rather than TRUNCATE, deliberately. TRUNCATE takes ACCESS EXCLUSIVE on every
 * table at once; Supabase Realtime's `realtime.list_changes` poller holds ACCESS SHARE on
 * the same published tables and acquires them in a different order, so the two deadlock
 * against each other. DELETE needs only ROW EXCLUSIVE, which cannot form a cycle with
 * readers. The tables hold tens of rows, so the cost is irrelevant.
 *
 * Children first, so the ON DELETE RESTRICT foreign keys are satisfied without CASCADE.
 */
export async function resetScenario(db: Client): Promise<void> {
  for (const table of RESET_ORDER) {
    await db.query(`delete from public.${table}`)
  }
  for (const [table, column] of RESET_SEQUENCES) {
    await db.query(`select setval(pg_get_serial_sequence($1, $2), 1, false)`, [table, column])
  }
  await db.query(SEED_SQL)
}

export async function rows<T = Record<string, unknown>>(
  db: Client,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const result = await db.query(sql, params)
  return result.rows as T[]
}

export async function one<T = Record<string, unknown>>(
  db: Client,
  sql: string,
  params: unknown[] = [],
): Promise<T> {
  const result = await rows<T>(db, sql, params)
  if (result.length !== 1) throw new Error(`expected exactly 1 row, got ${result.length}: ${sql}`)
  return result[0] as T
}

export interface Allocation {
  reservation_id: string
  purchase_token: string
  customer_id: string
  customer_email: string
  customer_name: string
  quantity: number
  quantity_requested: number
  amount_minor: number
  currency: string
  idempotency_key: string
}

/** The jackets a reservation holds, in allocation order. */
export async function unitsOf(db: Client, reservationId: string): Promise<{ inventory_unit_id: string; state: string }[]> {
  return rows(
    db,
    `select inventory_unit_id, state from public.reservation_units
      where reservation_id = $1 order by created_at, id`,
    [reservationId],
  )
}

/** Set what every waiting customer asks for, so partial offers can be staged. */
export async function setRequestedQuantity(db: Client, quantity: number, limit?: number): Promise<void> {
  if (limit === undefined) {
    await db.query('update public.waitlist_entries set quantity_requested = $1', [quantity])
    return
  }
  await db.query(
    `update public.waitlist_entries set quantity_requested = $1
      where id in (select id from public.waitlist_entries order by position limit $2)`,
    [quantity, limit],
  )
}

export async function restock(db: Client, quantity: number): Promise<Allocation[]> {
  return rows<Allocation>(db, 'select * from public.restock_inventory($1, $2)', [
    PRODUCT_ID,
    quantity,
  ])
}

export async function allocate(db: Client, limit: number | null = null): Promise<Allocation[]> {
  return rows<Allocation>(db, 'select * from public.allocate_available_inventory($1, $2)', [
    PRODUCT_ID,
    limit,
  ])
}

/**
 * Stands in for the Edge Function that creates a Stripe PaymentIntent and arms the link.
 * Phase 1 has no Stripe; the identifiers are synthetic but the state transition is real.
 */
export async function activate(db: Client, allocations: Allocation[]): Promise<void> {
  for (const [i, a] of allocations.entries()) {
    await db.query('select * from public.activate_reservation($1, $2, $3)', [
      a.reservation_id,
      `pi_test_${a.reservation_id.slice(0, 8)}_${i}`,
      `pi_test_${a.reservation_id.slice(0, 8)}_${i}_secret_x`,
    ])
  }
}

/** Restock, allocate and arm in one step. Returns the live reservations in FIFO order. */
export async function restockAndActivate(db: Client, quantity: number): Promise<Allocation[]> {
  const allocations = await restock(db, quantity)
  await activate(db, allocations)
  return allocations
}

export async function reservationState(db: Client, id: string): Promise<string> {
  const row = await one<{ state: string }>(db, 'select state from public.reservations where id = $1', [id])
  return row.state
}

export async function inventoryCounts(db: Client): Promise<Record<string, number>> {
  const result = await rows<{ state: string; n: string }>(
    db,
    'select state, count(*) as n from public.inventory_units group by state',
  )
  return Object.fromEntries(result.map((r) => [r.state, Number(r.n)]))
}

export async function waitlistAt(db: Client, position: number): Promise<{ id: string; customer_id: string; state: string }> {
  return one(db, 'select id, customer_id, state from public.waitlist_entries order by position offset $1 limit 1', [
    position - 1,
  ])
}

/** The first `n` waitlist entries in FIFO order. One query: a pg Client is not concurrent. */
export async function waitlistTop(
  db: Client,
  n: number,
): Promise<{ id: string; customer_id: string; state: string }[]> {
  return rows(db, 'select id, customer_id, state from public.waitlist_entries order by position limit $1', [n])
}

/** The PaymentIntent id we persisted for a reservation. */
export async function paymentIntentFor(db: Client, reservationId: string): Promise<string> {
  const row = await one<{ stripe_payment_intent_id: string }>(
    db,
    'select stripe_payment_intent_id from public.payments where reservation_id = $1',
    [reservationId],
  )
  return row.stripe_payment_intent_id
}

/** Totals that must always reconcile, whatever happened along the way. */
export async function ledger(db: Client): Promise<{
  sold: number
  captured: number
  live: number
  available: number
  quarantined: number
  payments: number
}> {
  const row = await one<Record<string, string>>(
    db,
    `select (select count(*) from public.reservations where state = 'SOLD') as sold,
            (select coalesce(sum(amount_captured_minor), 0) from public.payments where status = 'succeeded') as captured,
            (select count(*) from public.reservations where state in ('CREATING','HELD','CAPTURING','CLOSING')) as live,
            (select count(*) from public.inventory_units where state = 'AVAILABLE') as available,
            (select count(*) from public.inventory_units where state = 'QUARANTINED') as quarantined,
            (select count(*) from public.payments) as payments`,
  )
  return {
    sold: Number(row.sold),
    captured: Number(row.captured),
    live: Number(row.live),
    available: Number(row.available),
    quarantined: Number(row.quarantined),
    payments: Number(row.payments),
  }
}
