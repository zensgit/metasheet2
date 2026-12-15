import { defineConfig } from '@playwright/test'

// These tests create records and must only run on the disposable editing stack.
export const editingTests = /multitable-(?:grid-editing|record-drawer|attachments|session-switch|conflict-recovery)\.e2e\.spec\.ts$/

/**
 * Minimal Playwright config for federated PLM E2E tests.
 *
 * Prerequisites (external — not auto-started by this config):
 *   1. Yuantus on http://127.0.0.1:7910
 *   2. Metasheet backend on API_BASE_URL or http://localhost:7778
 *   3. Metasheet frontend on FE_BASE_URL or http://127.0.0.1:8899
 *
 * Tests skip automatically if servers are not reachable.
 *
 * Run:
 *   cd packages/core-backend
 *   npx playwright test --config tests/e2e/playwright.config.ts
 */
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  testIgnore: editingTests,
  timeout: 60_000,
  retries: 0,
  use: {
    headless: true,
    baseURL: process.env.FE_BASE_URL?.trim() || 'http://127.0.0.1:8899',
  },
})
