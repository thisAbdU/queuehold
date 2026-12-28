import { expect, test } from '@playwright/test'
import {
  PRODUCT_ID,
  REAL_STRIPE,
  markSold,
  requestQuantity,
  resetScenario,
  restockWithFakeIntents,
  restockWithRealIntents,
  signIn,
  withDb,
} from './support'

/**
 * The surfaces added with multi-quantity: the join form's selector, the partial-offer
 * controls on the purchase page, and the quantity and refund columns on the dashboard.
 *
 * Stripe is not exercised here -- the reservations are armed with synthetic intents, so
 * these specs cover the interface, not the payment. The real card journey is
 * payment.spec.ts.
 */
test.describe('joining with a quantity', () => {
  test.beforeEach(async () => {
    await resetScenario()
  })

  test('offers one, two or three and prices the total as it changes', async ({ page }) => {
    await page.goto('/join', { waitUntil: 'domcontentloaded' })
    await expect(page.getByText('Classic Jacket')).toBeVisible()

    // One is the default, and the total is one jacket.
    await expect(page.getByText(/Total \$189\.00/)).toBeVisible()

    await page.locator('[data-quantity="3"]').click()
    await expect(page.getByText(/Total \$567\.00/)).toBeVisible()
  })

  test('puts a new person at the back of the queue with what they asked for', async ({ page }) => {
    await page.goto('/join', { waitUntil: 'domcontentloaded' })
    await page.fill('#join-name', 'Nadia Okonkwo')
    await page.fill('#join-email', 'nadia.okonkwo@queuehold.test')
    await page.locator('[data-quantity="2"]').click()
    await page.getByRole('button', { name: 'Join the waiting list' }).click()

    await expect(page.getByText('Added to the waiting list')).toBeVisible()
    await expect(page.getByText(/Position\s*51/)).toBeVisible()
    await expect(page.getByText(/asking for\s*2\s*jackets/)).toBeVisible()

    const entry = await withDb(async (client) => {
      const { rows } = await client.query(
        `select w.quantity_requested, w.position from public.waitlist_entries w
           join public.customers c on c.id = w.customer_id
          where c.email = $1`,
        ['nadia.okonkwo@queuehold.test'],
      )
      return rows[0] as { quantity_requested: number; position: string }
    })
    expect(entry.quantity_requested).toBe(2)
  })

  test('refuses a quantity the form cannot produce', async ({ request }) => {
    // The selector only offers 1-3; the database is what makes that true.
    const response = await request.post(
      'http://127.0.0.1:54321/functions/v1/join',
      {
        headers: { 'content-type': 'application/json' },
        data: { product_id: PRODUCT_ID, email: 'crafted@queuehold.test', full_name: 'Crafted', quantity: 9 },
      },
    )
    expect(response.status()).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'invalid_quantity' })
  })
})

test.describe('a partial offer on the purchase page', () => {
  test.beforeEach(async () => {
    await resetScenario()
    await requestQuantity(3)
  })

  test('says what is available and what was asked for', async ({ page }) => {
    const [token] = await restockWithFakeIntents(2)
    await page.goto(`/r/${token}`, { waitUntil: 'domcontentloaded' })

    await expect(page.getByRole('heading', { name: /Classic Jacket/ })).toBeVisible()
    // Two jackets, priced as two.
    await expect(page.getByText('× 2')).toBeVisible()
    await expect(page.getByText('$378.00').first()).toBeVisible()
    await expect(
      page.getByRole('heading', { name: /We can only offer 2 of 3/ }),
    ).toBeVisible()
    await expect(page.getByRole('button', { name: 'Accept 2' })).toBeVisible()
    await expect(page.getByRole('button', { name: /Pass, keep my place/ })).toBeVisible()
  })

  test('accepting is a step towards paying, not a state change', async ({ page }) => {
    const [token] = await restockWithFakeIntents(2)
    await page.goto(`/r/${token}`, { waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: 'Accept 2' }).click()

    await expect(page.getByText(/Taking 2 of the 3 you asked for/)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Accept 2' })).toHaveCount(0)

    // Nothing about the reservation moved: accepting only reveals the payment form.
    const state = await withDb(async (client) => {
      const { rows } = await client.query(
        `select state, declined_at from public.reservations limit 1`,
      )
      return rows[0] as { state: string; declined_at: string | null }
    })
    expect(state).toMatchObject({ state: 'HELD', declined_at: null })
  })

  test('passing releases the jackets and keeps the place in the queue', async ({ page }) => {
    // Gated: a pass cancels the authorisation, and a synthetic PaymentIntent cannot be
    // cancelled at Stripe. With a fake intent the cancel is rejected and the reservation
    // is quarantined -- correct behaviour, but not what this test is about.
    test.skip(!REAL_STRIPE, 'passing cancels a real authorisation (set E2E_REAL_STRIPE=1)')
    const [token] = await restockWithRealIntents(2)
    await page.goto(`/r/${token}`, { waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: /Pass, keep my place/ }).click()

    await expect(page.getByText('Your reservation has ended')).toBeVisible({ timeout: 20_000 })

    const after = await withDb(async (client) => {
      const { rows } = await client.query(
        `select (select state from public.reservations limit 1) as reservation,
                (select count(*) from public.inventory_units where state = 'AVAILABLE') as available,
                (select state from public.waitlist_entries order by position limit 1) as head,
                (select passed_round from public.waitlist_entries order by position limit 1) as passed`,
      )
      return rows[0]
    })
    expect(after.reservation).toBe('EXPIRED')
    expect(Number(after.available)).toBe(2)
    // Back in line, at the position they never left, excluded from this round only.
    expect(after.head).toBe('WAITING')
    expect(after.passed).not.toBeNull()
  })

  test('does not offer Pass on a full offer', async ({ page }) => {
    await requestQuantity(1)
    const [token] = await restockWithFakeIntents(1)
    await page.goto(`/r/${token}`, { waitUntil: 'domcontentloaded' })

    await expect(page.getByText('Reserved for you')).toBeVisible()
    await expect(page.getByRole('button', { name: /Pass, keep my place/ })).toHaveCount(0)
  })
})

test.describe('quantities and refunds on the dashboard', () => {
  test.beforeEach(async () => {
    await resetScenario()
  })

  test('shows offered against requested, and marks a partial offer', async ({ page }) => {
    await requestQuantity(3)
    await restockWithFakeIntents(2)
    await signIn(page)

    const row = page.locator('table tbody tr').first()
    await expect(row.locator('[data-cell="quantity"]')).toContainText('2')
    await expect(row.locator('[data-cell="quantity"]')).toContainText('of 3')
    await expect(row.locator('[data-cell="quantity"]')).toContainText('partial offer')
  })

  test('offers a refund only once an order is paid for', async ({ page }) => {
    const tokens = await restockWithFakeIntents(3)
    await signIn(page)

    // Nothing is paid for yet, so nothing is refundable.
    await expect(page.locator('[data-cell="refund"] button')).toHaveCount(0)

    const reservationId = await withDb(async (client) => {
      const { rows } = await client.query(
        `select r.id from public.reservations r
           join public.notifications n on n.reservation_id = r.id
          where n.purchase_url like $1`,
        [`%${tokens[0]}`],
      )
      return (rows[0] as { id: string }).id
    })
    await markSold(reservationId)

    // The dashboard picks the sale up over Realtime, without a reload.
    await expect(page.locator('[data-metric="Sold"]')).toContainText('1', { timeout: 20_000 })

    // A sold order is settled, and settled rows are hidden by default -- so the refund
    // action lives behind this toggle. Recorded as a limitation in the README.
    await page.getByLabel('Show settled').check()
    await expect(page.getByRole('button', { name: 'Refund 1' })).toHaveCount(1)
  })
})
