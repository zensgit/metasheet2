import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    pool: 'forks',
    include: ['tests/integration/org-hard-rule-scanner.db.test.ts'],
    testTimeout: 180000,
    hookTimeout: 360000,
    fileParallelism: false,
  },
})
