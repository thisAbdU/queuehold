import { expect, test } from '@playwright/test'
import { PRODUCT_ID, resetScenario, restockWithFakeIntents, withDb } from './support'

/** "29:58" -> 29.966…, so assertions can allow for one tick of real elapsed time. */
function minutes(clock: string | null): number {
  const [m = '0', s = '0'] = (clock ?? '').split(':')
  return Number(m) + Number(s) / 60
}

/**
 * The purchase page's states, driven from the database.
 *
 * The Stripe Payment Element itself is NOT exercised here -- that needs real Stripe test
 * credentials and lives in payment.spec.ts. What is proved here is that the page reports
 * the server's view of a reservation and never its own.
 */
test.describe('customer purchase page', () => {
  test.beforeEach(async () => {
    await resetScenario()
  })

  test('rejects a malformed link without touching the database', async ({ page }) => {
    await page.goto('/r/not-a-real-token')
    await expect(page.getByText('This link is not valid')).toBeVisible()
  })

  test('rejects a well-formed link that belongs to nothing', async ({ page }) => {
    await page.goto(`/r/${'a'.repeat(64)}`)
    await expect(page.getByText('This link is not valid')).toBeVisible()
  })

  test('shows the jacket, the server-side price and a thirty minute countdown', async ({ page }) => {
    const [token] = await restockWithFakeIntents(1)
    await page.goto(`/r/${token}`)

    await expect(page.getByRole('heading', { name: 'Classic Jacket' })).toBeVisible()
    // Price appears once in the product block and again on the pay button.
    await expect(page.getByText('$189.00').first()).toBeVisible()
    await expect(page.getByText('Reserved for you')).toBeVisible()

    const clock = page.locator('[aria-live="polite"]')
    await expect(clock).toHaveText(/^(29|30):\d{2}$/)

    // It is a countdown, not a static label.
    const first = await clock.textContent()
    await page.waitForTimeout(2200)
    expect(await clock.textContent()).not.toBe(first)
  })

  test('ignores the device clock being wrong before the page even loads', async ({ page }) => {
    const [token] = await restockWithFakeIntents(1)
    // This browser believes it is three days from now.
    await page.addInitScript(() => {
      const real = Date.now
      Date.now = () => real() + 3 * 24 * 60 * 60 * 1000
    })
    await page.goto(`/r/${token}`)
    await expect(page.locator('[aria-live="polite"]')).toHaveText(/^(2[89]|30):\d{2}$/)
  })

  test('ignores the device clock being changed while the page is open', async ({ page }) => {
    const [token] = await restockWithFakeIntents(1)
    await page.goto(`/r/${token}`)
    const clock = page.locator('[aria-live="polite"]')
    await expect(clock).toHaveText(/^(2[89]|30):\d{2}$/)
    const before = (await clock.textContent())!

    // A customer drags their system clock forward twenty minutes to see what happens,
    // then backwards an hour to try to buy more time. Elapsed time is measured with a
    // monotonic clock, so neither moves the countdown.
    await page.evaluate(() => {
      const real = Date.now
      Date.now = () => real() + 20 * 60 * 1000
    })
    await page.waitForTimeout(900)
    const forward = minutes(await clock.textContent())
    expect(Math.abs(forward - minutes(before))).toBeLessThanOrEqual(1)

    await page.evaluate(() => {
      const real = Date.now
      Date.now = () => real() - 60 * 60 * 1000
    })
    await page.waitForTimeout(900)
    expect(Math.abs(minutes(await clock.textContent()) - minutes(before))).toBeLessThanOrEqual(1)
  })

  test('asks the server for a verdict when the countdown reaches zero', async ({ page }) => {
    const [token] = await restockWithFakeIntents(1)
    await page.goto(`/r/${token}`)
    await expect(page.locator('[aria-live="polite"]')).toBeVisible()

    // The deadline passes for real, and the page's own clock runs out.
    await withDb((client) =>
      client.query(`update public.reservations set expires_at = now() - interval '1 second'`),
    )
    await page.evaluate(() => {
      const origin = performance.now.bind(performance)
      performance.now = () => origin() + 31 * 60 * 1000
    })

    // The page does not decide. It asks, and reports what it is told.
    await expect(page.getByText('Your reservation has ended')).toBeVisible()
    await expect(page.locator('form')).toHaveCount(0)
  })

  test('reports a lapsed reservation as ended even with no worker running', async ({ page }) => {
    const [token] = await restockWithFakeIntents(1)
    // The stored state is still HELD; only the deadline has passed. The page must not be
    // fooled by that, and must not be offering a payment form.
    await withDb((client) =>
      client.query(`update public.reservations set expires_at = now() - interval '1 second'`),
    )

    await page.goto(`/r/${token}`)
    await expect(page.getByText('Your reservation has ended')).toBeVisible()
    await expect(page.getByText(/released and you have not been charged/)).toBeVisible()
    await expect(page.locator('form')).toHaveCount(0)
  })

  test('confirms a completed purchase', async ({ page }) => {
    const [token] = await restockWithFakeIntents(1)
    await withDb(async (client) => {
      const { rows } = await client.query(
        `select r.id, p.stripe_payment_intent_id from public.reservations r
         join public.payments p on p.reservation_id = r.id limit 1`,
      )
      await client.query('select * from public.claim_payment_capture($1)', [rows[0].id])
      await client.query(`select public.finalize_sale($1, $2, 18900, 'usd', null)`, [
        rows[0].id,
        rows[0].stripe_payment_intent_id,
      ])
    })

    await page.goto(`/r/${token}`)
    await expect(page.getByText('Payment confirmed')).toBeVisible()
    await expect(page.getByText(/charged \$189\.00/)).toBeVisible()
    await expect(page.locator('form')).toHaveCount(0)
  })

  test('tells a customer plainly when their payment is being checked by hand', async ({ page }) => {
    const [token] = await restockWithFakeIntents(1)
    await withDb(async (client) => {
      const { rows } = await client.query('select id from public.reservations limit 1')
      await client.query(`select public.quarantine_reservation($1, 'capture_outcome_unknown')`, [
        rows[0].id,
      ])
    })

    await page.goto(`/r/${token}`)
    await expect(page.getByText('We are checking this payment')).toBeVisible()
    await expect(page.getByText(/Nothing further will be charged/)).toBeVisible()
  })

  test('waits rather than offering payment while the link is still being prepared', async ({ page }) => {
    const token = await withDb(async (client) => {
      const { rows } = await client.query(
        `select purchase_token from public.restock_inventory($1, 1, 'http://localhost:5173')`,
        [PRODUCT_ID],
      )
      return rows[0].purchase_token as string
    })

    await page.goto(`/r/${token}`)
    await expect(page.getByText('Preparing your checkout')).toBeVisible()
    await expect(page.locator('form')).toHaveCount(0)
  })

  test('never ships a secret key or a service role key to the browser', async ({ page }) => {
    const [token] = await restockWithFakeIntents(1)
    const scripts: string[] = []
    page.on('response', async (response) => {
      if (response.url().includes('.js') || response.url().includes('/src/')) {
        scripts.push(await response.text().catch(() => ''))
      }
    })
    // Not the default 'load': that waits on Stripe.js, which made this security check
    // time out before asserting anything. networkidle below is the wait that matters --
    // it is what gives the response handler time to collect every script.
    await page.goto(`/r/${token}`, { waitUntil: 'domcontentloaded' })
    await page.waitForLoadState('networkidle')

    const bundle = scripts.join('\n')
    // Match key SHAPES, not bare prefixes: Stripe.js legitimately contains the string
    // "sk_" inside its own "you may have used a secret key" guard, and matching that
    // would make this test pass for the wrong reason forever.
    expect(bundle).not.toMatch(/\bsk_(test|live)_[A-Za-z0-9]{16,}/)
    expect(bundle).not.toMatch(/\bsb_secret_[A-Za-z0-9_-]{16,}/)
    expect(bundle).not.toMatch(/\bwhsec_[A-Za-z0-9]{16,}/)
    expect(bundle).not.toMatch(/"role"\s*:\s*"service_role"/)
  })

  test('sets a no-referrer policy so the link cannot leak through Referer', async ({ page }) => {
    const [token] = await restockWithFakeIntents(1)
    await page.goto(`/r/${token}`)
    await expect(page.locator('meta[name="referrer"]')).toHaveAttribute('content', 'no-referrer')
  })
})
