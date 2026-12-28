import { defineConfig, devices } from '@playwright/test'

/**
 * Browser tests run against the real local stack: Vite, the Supabase Edge Functions and a
 * real PostgreSQL database. Nothing is stubbed except, where marked, Stripe.
 */
export default defineConfig({
  testDir: './tests/e2e',
  // Same reason as the Vitest suite: stop pg_cron's worker racing the specs.
  globalSetup: './tests/support/global-setup.ts',
  // One shared database. Parallel specs would fight over the same three jackets.
  workers: 1,
  fullyParallel: false,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [['github'], ['list']] : [['list']],
  use: {
    baseURL: 'http://localhost:5173',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'npm run dev',
    url: 'http://localhost:5173',
    reuseExistingServer: true,
    timeout: 60_000,
  },
})
