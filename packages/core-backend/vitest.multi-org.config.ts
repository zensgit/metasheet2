/**
 * MO-H0: the whole integration suite on a database with a second organization and isolation enforced, counting the
 * inserts that bring no organization (tests/multi-org/). Clearing that count is a precondition of MO-S3.
 *
 *   DATABASE_URL=<disposable, migrated database> pnpm --filter @metasheet/core-backend exec \
 *     vitest --config vitest.multi-org.config.ts run
 *
 * Failures of single files do not stop the count. Files run serially, as in the integration suite.
 */
import { defineConfig, mergeConfig } from 'vitest/config'
import integration from './vitest.integration.config'

export default mergeConfig(integration, defineConfig({
  test: {
    // After the integration setup, which turns the bypass on.
    setupFiles: ['./tests/multi-org/setup.ts'],
    globalSetup: ['./tests/multi-org/global-setup.ts'],
    sequence: { setupFiles: 'list' },
  },
}))
