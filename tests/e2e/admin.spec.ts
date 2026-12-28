import { expect, test } from '@playwright/test'
import { ADMIN_EMAIL, ADMIN_PASSWORD, resetScenario, restockWithFakeIntents, signIn, withDb } from './support'

test.describe('administrator dashboard', () => {
  test.beforeEach(async () => {
    await resetScenario()
  })

  test('refuses a wrong password and signs in with the right one', async ({ page }) => {
    await page.goto('/')
    await page.fill('#email', ADMIN_EMAIL)
    await page.fill('#password', 'not-the-password')
    await page.click('button[type=submit]')
    await expect(page.getByRole('status')).toContainText(/invalid/i)
    await expect(page.getByRole('button', { name: /Restock/ })).toHaveCount(0)

    await page.fill('#password', ADMIN_PASSWORD)
    await page.click('button[type=submit]')
    await expect(page.getByRole('button', { name: /Restock 3 jackets/ })).toBeVisible()
  })

  test('opens on fifty waiting customers and nothing in stock', async ({ page }) => {
    await signIn(page)
    await expect(page.locator('[data-metric="Total jackets"]')).toContainText('0')
    await expect(page.locator('[data-metric="Waiting"]')).toContainText('50')
    await expect(page.getByText('No reservations yet.')).toBeVisible()
  })

  test('shows the first three in line holding the three jackets, and nobody else', async ({ page }) => {
    await restockWithFakeIntents(3)
    await signIn(page)

    const reservations = page.locator('table tbody tr')
    await expect(reservations).toHaveCount(3)
    await expect(page.locator('[data-metric="Reserved"]')).toContainText('3')
    await expect(page.locator('[data-metric="Waiting"]')).toContainText('47')

    const queueNames = await withDb(async (client) => {
      const { rows } = await client.query(
        `select c.full_name from public.waitlist_entries w
         join public.customers c on c.id = w.customer_id order by w.position limit 4`,
      )
      return rows.map((r: { full_name: string }) => r.full_name)
    })

    for (const name of queueNames.slice(0, 3)) {
      await expect(reservations.filter({ hasText: name })).toHaveCount(1)
    }
    await expect(reservations.filter({ hasText: queueNames[3]! })).toHaveCount(0)
  })

  test('counts down each live reservation from thirty minutes', async ({ page }) => {
    await restockWithFakeIntents(1)
    await signIn(page)
    // Addressed by name rather than by position: a positional selector silently retargets
    // the moment a column is added, which is exactly what happened when Refund arrived.
    const timeLeft = page.locator('table tbody tr').first().locator('[data-cell="time-left"]')
    // The exact 1800 seconds is asserted against the database in tests/db and
    // tests/stripe. What matters here is that the interface shows a live window close to
    // thirty minutes, without sitting on a one-second timing cliff.
    await expect(timeLeft).toHaveText(/^(2[89]|30):\d{2}$/)
  })

  test('hides purchase links behind a reveal, and can copy and open them', async ({ page, context }) => {
    const tokens = await restockWithFakeIntents(3)
    await signIn(page)

    const inbox = page.getByRole('region', { name: 'Demonstration inbox' })
    const first = inbox.locator('li').first()

    // Masked by default: no token on screen.
    await expect(first.locator('code')).toHaveText(/^\/r\/•+$/)
    await expect(page.locator('body')).not.toContainText(tokens[0]!)

    await first.getByRole('button', { name: 'Reveal' }).click()
    await expect(first.locator('code')).toContainText(tokens[0]!)

    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await first.getByRole('button', { name: 'Copy' }).click()
    await expect(first.getByRole('button', { name: 'Copied' })).toBeVisible()

    await expect(first.getByRole('link', { name: 'Open' })).toHaveAttribute(
      'href',
      new RegExp(tokens[0]!),
    )
  })

  test('records every allocation in the activity log', async ({ page }) => {
    await restockWithFakeIntents(3)
    await signIn(page)
    const activity = page.getByRole('region', { name: 'Activity' })
    await expect(activity.getByText('inventory.restocked')).toHaveCount(1)
    await expect(activity.getByText('reservation.allocated')).toHaveCount(3)
    await expect(activity.getByText('reservation.activated')).toHaveCount(3)
  })

  test('reflects a sale and a reassignment without a page reload', async ({ page }) => {
    await restockWithFakeIntents(3)
    await signIn(page)
    await expect(page.locator('[data-metric="Sold"]')).toContainText('0')

    // A sale is finalised server-side; Realtime should bring it to this open page.
    await withDb(async (client) => {
      const { rows } = await client.query(
        `select r.id, p.stripe_payment_intent_id from public.reservations r
         join public.payments p on p.reservation_id = r.id limit 1`,
      )
      await client.query('select * from public.claim_payment_capture($1)', [rows[0].id])
      await client.query('select public.finalize_sale($1, $2, 18900, $3, null)', [
        rows[0].id,
        rows[0].stripe_payment_intent_id,
        'usd',
      ])
    })

    await expect(page.locator('[data-metric="Sold"]')).toContainText('1', { timeout: 15_000 })
    await expect(page.locator('table tbody tr')).toHaveCount(2)
  })

  test('shows a released jacket moving to the next person in line', async ({ page }) => {
    await restockWithFakeIntents(3)
    await signIn(page)

    const fourth = await withDb(async (client) => {
      const { rows: queue } = await client.query(
        `select c.full_name from public.waitlist_entries w
         join public.customers c on c.id = w.customer_id order by w.position offset 3 limit 1`,
      )
      const { rows } = await client.query(
        `select id from public.reservations order by created_at limit 1`,
      )
      await client.query('update public.reservations set expires_at = now() where id = $1', [rows[0].id])
      await client.query('select * from public.claim_reservation_expiry($1)', [rows[0].id])
      await client.query('select public.finalize_cancellation($1)', [rows[0].id])
      await client.query(
        `select * from public.allocate_available_inventory($1, null, 'http://localhost:5173')`,
        ['00000000-0000-4000-8000-000000000001'],
      )
      return queue[0].full_name as string
    })

    await expect(page.locator('table tbody tr').filter({ hasText: fourth })).toHaveCount(1, {
      timeout: 15_000,
    })
    await expect(page.locator('[data-metric="Reserved"]')).toContainText('3')
  })
})
