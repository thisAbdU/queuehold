import { expect, type Page } from '@playwright/test'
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

/** Truncate the application tables and replay the committed seed. Auth is left alone. */
export async function resetScenario(): Promise<void> {
  const { readFileSync } = await import('node:fs')
  await withDb(async (client) => {
    await client.query(`truncate
      public.audit_logs, public.notifications, public.payment_operations, public.stripe_events,
      public.payments, public.reservations, public.waitlist_entries, public.inventory_units,
      public.customers, public.products, public.rate_limits restart identity cascade`)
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

export async function signIn(page: Page): Promise<void> {
  await page.goto('/')
  await page.fill('#email', ADMIN_EMAIL)
  await page.fill('#password', ADMIN_PASSWORD)
  await page.click('button[type=submit]')
  await expect(page.getByRole('button', { name: /Restock 3 jackets/ })).toBeVisible()
}
