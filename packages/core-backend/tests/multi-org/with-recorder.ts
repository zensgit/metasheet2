/** MO-H0: a suite's own vitest config with the multi-organization recorder added after its setup. */
import { defineConfig, mergeConfig, type UserConfig } from 'vitest/config'

export const withRecorder = (suite: UserConfig): UserConfig => mergeConfig(suite, defineConfig({
  test: {
    setupFiles: ['./tests/multi-org/setup.ts'],
    globalSetup: ['./tests/multi-org/global-setup.ts'],
    sequence: { setupFiles: 'list' },
  },
}))
