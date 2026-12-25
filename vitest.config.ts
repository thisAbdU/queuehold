import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    include: ['tests/**/*.test.ts'],
    // Every suite runs against one real local Postgres database, so files must not
    // overlap. Concurrency inside a file is deliberate; concurrency between files is not.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
