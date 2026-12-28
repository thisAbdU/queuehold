import { expect, test } from '@playwright/test'
import { REAL_STRIPE, resetScenario, signIn, withDb } from './support'

/**
 * [real-stripe] The complete purchase journey against Stripe's test-mode API.
 *
 * Skipped unless E2E_REAL_STRIPE=1 and the Edge Functions are running with a real
 * sk_test_ key, because a passing-by-default test that silently never ran is worse than
 * no test at all.
 *
 * Run with:
 *   npm run functions                 # terminal 1, with real keys in supabase/functions/.env
 *   stripe listen --forward-to http://127.0.0.1:54321/functions/v1/stripe-webhook
 *   E2E_REAL_STRIPE=1 npx playwright test tests/e2e/payment.spec.ts
 */
test.describe('[real-stripe] purchase journey', () => {
  test.skip(!REAL_STRIPE, 'needs real Stripe test credentials (set E2E_REAL_STRIPE=1)')
  // Real network round trips to Stripe: creation, authorisation, capture. The default
  // 30s budget is shorter than the per-assertion waits these legitimately need.
  test.describe.configure({
    timeout: 180_000,
    // These three are the only specs in the suite whose result depends on a third-party
    // iframe finishing a network load. They pass reliably on their own and fail
    // intermittently in a long full run, always with the card inputs never mounting --
    // never with a wrong amount, a second intent or a changed reservation state. The
    // retry is for that load, and is deliberately not applied to any other spec.
    retries: 2,
  })

  test.beforeEach(async () => {
    await resetScenario()
  })

  /**
   * Stripe renders several iframes titled "Secure payment input frame", so selecting by
   * title is ambiguous. Find the one that actually holds the card inputs instead.
   */
  async function cardFrame(page: import('@playwright/test').Page) {
    // 20s was too tight. The Payment Element mounts its skeleton quickly and then loads
    // the card inputs over the network; observed here taking anywhere from 3s to past 20s
    // for the same code on the same machine. A longer budget does not weaken anything --
    // the test still has to fill a real card and reconcile a real capture -- it just stops
    // Stripe's load time from deciding the result.
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      for (const frame of page.frames()) {
        const found = await frame
          .locator('input[name="number"]')
          .count()
          .catch(() => 0)
        if (found > 0) return frame
      }
      await page.waitForTimeout(250)
    }
    throw new Error('Stripe card input frame never appeared')
  }

  async function fillCard(page: import('@playwright/test').Page, number: string) {
    const frame = await cardFrame(page)
    await frame.locator('input[name="number"]').fill(number)
    await frame.locator('input[name="expiry"]').fill('12 / 34')
    await frame.locator('input[name="cvc"]').fill('123')
    const postal = frame.locator('input[name="postalCode"]')
    if (await postal.count()) await postal.fill('12345')
  }

  /**
   * The Payment Element keeps growing as Link and wallet blocks load, which pushes the
   * pay button below the fold and shifts it under Playwright's feet mid-click. Scroll to
   * it, let the layout settle, then click -- and confirm the click actually took by
   * waiting for the button's own busy state.
   */
  async function pay(page: import('@playwright/test').Page) {
    const button = page.getByRole('button', { name: /^Pay / })
    await button.scrollIntoViewIfNeeded()
    await page.waitForTimeout(500)
    await button.click()
    await expect(
      page.getByRole('button', { name: /Authorising|Confirming/ }),
    ).toBeVisible({ timeout: 15_000 })
  }

  test('restocks, pays with a test card, and records exactly one capture', async ({ page, context }) => {
    await signIn(page)
    await page.getByRole('button', { name: /Restock 3 jackets/ }).click()
    await expect(page.getByRole('status')).toContainText(/3 offered to the queue/, { timeout: 30_000 })

    // Three real PaymentIntents now exist, one per reservation.
    const before = await withDb(async (client) => {
      const { rows } = await client.query(
        `select stripe_payment_intent_id, status from public.payments order by created_at`,
      )
      return rows as { stripe_payment_intent_id: string; status: string }[]
    })
    expect(before).toHaveLength(3)
    expect(new Set(before.map((p) => p.stripe_payment_intent_id)).size).toBe(3)
    for (const payment of before) expect(payment.stripe_payment_intent_id).toMatch(/^pi_/)

    // Open the first customer's private link.
    const inbox = page.getByRole('region', { name: 'Demonstration inbox' })
    await inbox.locator('li').first().getByRole('button', { name: 'Reveal' }).click()
    const url = await inbox.locator('li').first().locator('code').textContent()
    const shop = await context.newPage()
    await shop.goto(url!.trim(), { waitUntil: 'domcontentloaded' })

    await expect(shop.getByText('Reserved for you')).toBeVisible()
    await fillCard(shop, '4242424242424242')
    await pay(shop)

    await expect(shop.getByText('Payment confirmed')).toBeVisible({ timeout: 60_000 })

    // The money moved exactly once, and our records agree.
    const after = await withDb(async (client) => {
      const { rows } = await client.query(
        `select (select count(*) from public.reservations where state = 'SOLD') as sold,
                (select coalesce(sum(amount_captured_minor),0) from public.payments
                  where status = 'succeeded') as captured,
                (select count(*) from public.payments) as payments,
                (select count(*) from public.inventory_units where state = 'SOLD') as units_sold`,
      )
      return rows[0]
    })
    expect(Number(after.sold)).toBe(1)
    expect(Number(after.captured)).toBe(18900)
    expect(Number(after.payments)).toBe(3)
    expect(Number(after.units_sold)).toBe(1)

    // The dashboard reflects it without a reload.
    await expect(page.locator('[data-metric="Sold"]')).toContainText('1', { timeout: 20_000 })
  })

  test('a declined card leaves the reservation payable and creates no second intent', async ({
    page,
    context,
  }) => {
    await signIn(page)
    await page.getByRole('button', { name: /Restock 3 jackets/ }).click()
    await expect(page.getByRole('status')).toContainText(/offered to the queue/, { timeout: 30_000 })

    const inbox = page.getByRole('region', { name: 'Demonstration inbox' })
    await inbox.locator('li').first().getByRole('button', { name: 'Reveal' }).click()
    const url = await inbox.locator('li').first().locator('code').textContent()
    const shop = await context.newPage()
    await shop.goto(url!.trim(), { waitUntil: 'domcontentloaded' })

    // Stripe's always-declines test card.
    await fillCard(shop, '4000000000000002')
    await pay(shop)
    await expect(shop.getByRole('status')).toContainText(/declined|could not be authorised/i, {
      timeout: 45_000,
    })

    // Still payable, still exactly one PaymentIntent, nothing captured.
    await expect(shop.getByText('Reserved for you')).toBeVisible()
    const state = await withDb(async (client) => {
      const { rows } = await client.query(
        `select (select count(*) from public.payments) as payments,
                (select coalesce(sum(amount_captured_minor),0) from public.payments) as captured,
                (select count(*) from public.reservations where state = 'HELD') as held`,
      )
      return rows[0]
    })
    expect(Number(state.payments)).toBe(3)
    expect(Number(state.captured)).toBe(0)
    expect(Number(state.held)).toBe(3)
  })

  test('an expired link cannot take money even with a valid card', async ({ page, context }) => {
    await signIn(page)
    await page.getByRole('button', { name: /Restock 3 jackets/ }).click()
    await expect(page.getByRole('status')).toContainText(/offered to the queue/, { timeout: 30_000 })

    const inbox = page.getByRole('region', { name: 'Demonstration inbox' })
    await inbox.locator('li').first().getByRole('button', { name: 'Reveal' }).click()
    const url = await inbox.locator('li').first().locator('code').textContent()
    const shop = await context.newPage()
    await shop.goto(url!.trim(), { waitUntil: 'domcontentloaded' })
    await expect(shop.getByText('Reserved for you')).toBeVisible()

    // The deadline passes while the customer is filling in their card.
    const token = url!.trim().split('/r/')[1]!
    await withDb((client) =>
      client.query(
        `update public.reservations set expires_at = now() - interval '1 second'
          where token_hash = extensions.digest($1, 'sha256')`,
        [token],
      ),
    )

    await fillCard(shop, '4242424242424242')
    await pay(shop)

    // The authorisation may succeed at Stripe; the capture must not.
    await expect(shop.getByText(/reservation ran out|reservation has ended/)).toBeVisible({
      timeout: 45_000,
    })
    const money = await withDb(async (client) => {
      const { rows } = await client.query(
        `select coalesce(sum(amount_captured_minor),0) as captured,
                (select count(*) from public.reservations where state = 'SOLD') as sold
           from public.payments where status = 'succeeded'`,
      )
      return rows[0]
    })
    expect(Number(money.captured)).toBe(0)
    expect(Number(money.sold)).toBe(0)
  })
})
