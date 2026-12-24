import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      '@epscheduler/plugin-tooling': fileURLToPath(
        new URL('../EPScheduler_v1/packages/plugin-tooling/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    include: ['tests/*.test.ts'],
    testTimeout: 30_000,
  },
})
