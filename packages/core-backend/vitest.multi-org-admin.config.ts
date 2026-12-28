/**
 * MO-H0: the two admin review suites in the multi-organization run. They keep their own config (token trust off
 * before anything imports RBAC) and get the same recorder as the rest (tests/multi-org/lanes.ts).
 */
import { defineConfig, mergeConfig } from 'vitest/config'
import admin from './vitest.admin-users-realdb.config'

export default mergeConfig(admin, defineConfig({
  test: {
    setupFiles: ['./tests/multi-org/setup.ts'],
    globalSetup: ['./tests/multi-org/global-setup.ts'],
    sequence: { setupFiles: 'list' },
  },
}))
