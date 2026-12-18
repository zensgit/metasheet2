import { defineConfig } from 'vitest/config'

// This lane must fail before collection when its PostgreSQL service is absent.
// Do not load the generic integration setup: it enables token trust and RBAC bypass.
if (!process.env.DATABASE_URL?.trim()) {
  throw new Error('BUSINESS_ASSISTANT_REALDB: DATABASE_URL is required')
}

export default defineConfig({
  envDir: false,
  test: {
    globals: true,
    environment: 'node',
    pool: 'forks',
    include: ['tests/integration/business-assistant-*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    setupFiles: ['./tests/setup.business-assistant-realdb.ts'],
    fileParallelism: false,
    maxConcurrency: 1,
    poolOptions: { forks: { minForks: 1, maxForks: 1 } },
    testTimeout: 60000,
    hookTimeout: 60000,
    retry: 0,
  },
})
