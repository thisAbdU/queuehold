import { expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { Client } from 'pg'

export const ADMIN_EMAIL = 'admin@queuehold.test'
export const ADMIN_PASSWORD = 'queuehold-local-demo'
export const PRODUCT_ID = '00000000-0000-4000-8000-000000000001'

/** True when a real Stripe test key is configured for the Edge Functions. */
export const REAL_STRIPE = Boolean(
  process.env.E2E_REAL_STRIPE && process.env.E2E_REAL_STRIPE !== 'false',
)

export async function db(): Promise<Client> {
  const client = new Client({
    connectionString:
      process.env.SUPABASE_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
  })
  await client.connect()
  return client
}

export async function withDb<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = await db()
  try {
    return await fn(client)
  } finally {
    await client.end()
  }
}

/**
 * Reset the application tables and replay the committed seed. Auth is left alone.
 *
 * DELETE rather than TRUNCATE: TRUNCATE's ACCESS EXCLUSIVE locks deadlock against Supabase
 * Realtime's change poller, which holds ACCESS SHARE on the same published tables. See
 * tests/db/helpers.ts for the full reasoning.
 */
export async function resetScenario(): Promise<void> {
  const { RESET_ORDER, RESET_SEQUENCES } = await import('../db/helpers')
  await withDb(async (client) => {
    for (const table of RESET_ORDER) await client.query(`delete from public.${table}`)
    for (const [table, column] of RESET_SEQUENCES) {
      await client.query('select setval(pg_get_serial_sequence($1, $2), 1, false)', [table, column])
    }
    await client.query(readFileSync('supabase/seed.sql', 'utf8'))
  })
}

/**
 * Restocks at the database level and arms each reservation with a synthetic PaymentIntent.
 * Used by specs that exercise the INTERFACE rather than the Stripe integration; specs that
 * need real Stripe use the dashboard's own Restock button and are gated on REAL_STRIPE.
 */
export async function restockWithFakeIntents(quantity = 3): Promise<string[]> {
  return withDb(async (client) => {
    const { rows } = await client.query(
      `select reservation_id, purchase_token from public.restock_inventory($1, $2, 'http://localhost:5173')`,
      [PRODUCT_ID, quantity],
    )
    for (const [index, row] of rows.entries()) {
      await client.query(
        `select * from public.activate_reservation($1, $2, $3)`,
        [row.reservation_id, `pi_e2e_${Date.now()}_${index}`, `pi_e2e_${index}_secret_fake`],
      )
    }
    return rows.map((r: { purchase_token: string }) => r.purchase_token)
  })
}

const FUNCTIONS_URL = process.env.SUPABASE_FUNCTIONS_URL ?? 'http://127.0.0.1:54321/functions/v1'
const SUPABASE_URL = process.env.SUPABASE_URL ?? 'http://127.0.0.1:54321'

/**
 * Restock through the real admin-restock endpoint, so the PaymentIntents are real.
 *
 * restockWithFakeIntents is enough for specs about the interface, but anything that
 * cancels or captures needs an authorisation Stripe actually knows about. Takes a
 * quantity, unlike the dashboard button, so a partial offer can be staged.
 */
export async function restockWithRealIntents(quantity: number): Promise<string[]> {
  const anonKey = process.env.VITE_SUPABASE_ANON_KEY ?? readAnonKey()
  const auth = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: anonKey, 'content-type': 'application/json' },
    body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
  })
  const { access_token: token } = (await auth.json()) as { access_token?: string }
  if (!token) throw new Error('could not sign in as the administrator')

  const response = await fetch(`${FUNCTIONS_URL}/admin-restock`, {
    method: 'POST',
    headers: { apikey: anonKey, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ product_id: PRODUCT_ID, quantity }),
  })
  if (!response.ok) throw new Error(`restock failed: ${response.status} ${await response.text()}`)

  // The endpoint deliberately does not return purchase tokens; read them from the
  // admin-only notification rows, which is where the plaintext link lives.
  return withDb(async (client) => {
    const { rows } = await client.query(
      `select purchase_url from public.notifications
        where purchase_url is not null order by created_at`,
    )
    return rows.map((r: { purchase_url: string }) => r.purchase_url.split('/r/')[1]!)
  })
}

function readAnonKey(): string {
  const line = readFileSync('.env.local', 'utf8')
    .split('\n')
    .find((l) => l.startsWith('VITE_SUPABASE_ANON_KEY='))
  if (!line) throw new Error('VITE_SUPABASE_ANON_KEY is not set')
  return line.slice(line.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '')
}

/** Make the person at the head of the queue ask for `quantity` jackets. */
export async function requestQuantity(quantity: number): Promise<void> {
  await withDb(async (client) => {
    await client.query(
      `update public.waitlist_entries set quantity_requested = $1
        where id = (select id from public.waitlist_entries order by position limit 1)`,
      [quantity],
    )
  })
}

/** Drives a reservation to SOLD without Stripe, so the dashboard's sold state can be shown. */
export async function markSold(reservationId: string): Promise<void> {
  await withDb(async (client) => {
    const { rows } = await client.query(
      'select stripe_payment_intent_id, amount_minor, currency from public.payments where reservation_id = $1',
      [reservationId],
    )
    const p = rows[0] as { stripe_payment_intent_id: string; amount_minor: number; currency: string }
    await client.query('select public.claim_payment_capture($1)', [reservationId])
    await client.query('select public.finalize_sale($1, $2, $3, $4)', [
      reservationId, p.stripe_payment_intent_id, p.amount_minor, p.currency,
    ])
  })
}

export async function signIn(page: Page): Promise<void> {
  await page.goto('/')
  await page.fill('#email', ADMIN_EMAIL)
  await page.fill('#password', ADMIN_PASSWORD)
  await page.click('button[type=submit]')

  // Two signals, neither of which depends on how much stock exists.
  //
  // This used to wait for a button labelled "Restock 3 jackets". That label changes to
  // "Stocked" once the stock cap is reached, so for any spec that restocked before
  // signing in, sign-in passed or failed on whether the first read had landed yet --
  // a race that only shows up some of the time.
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
  // The panels render only once loading is done, so this is also "the data is here".
  await expect(page.getByRole('region', { name: 'Reservations' })).toBeVisible()
}
