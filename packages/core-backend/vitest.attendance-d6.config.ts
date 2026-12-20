import { defineConfig, type UserConfig } from 'vitest/config'
import integration from './vitest.integration.config'

// Preserve the real integration setup. Replace the include list instead of
// concatenating it, so this browser gate can never collect the shared DB suite.
const base = integration as UserConfig
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ['tests/attendance-d6/attendance-d6-dates-browser.db.test.ts'],
    retry: 0,
    allowOnly: false,
  },
})
