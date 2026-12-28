import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    include: ['tests/**/*.test.ts'],
    // Every suite runs against one real local Postgres database, so files must not
    // overlap. Concurrency inside a file is deliberate; concurrency between files is not.
    fileParallelism: false,
    // The local stack schedules a real worker pass every minute against this same
    // database. Tests drive the worker explicitly; a background one racing them is not a
    // test. See tests/support/global-setup.ts.
    globalSetup: ['./tests/support/global-setup.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
