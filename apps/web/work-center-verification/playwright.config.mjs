import { defineConfig } from '@playwright/test'

const baseURL = 'http://127.0.0.1:18952'
export default defineConfig({
  testDir: '.',
  testMatch: 'work-center.spec.mjs',
  outputDir: '../verification-output/_work-center/screens',
  forbidOnly: true,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 12_000 },
  reporter: [
    ['list'],
    ['json', { outputFile: '../verification-output/_work-center/results.json' }],
  ],
  use: {
    baseURL,
    locale: 'zh-CN',
    timezoneId: 'Pacific/Kiritimati',
    serviceWorkers: 'block',
    trace: 'off',
    video: 'off',
  },
  projects: ['chromium', 'firefox', 'webkit'].map((browserName) => ({
    name: browserName,
    use: { browserName },
  })),
  webServer: {
    command: 'node server.mjs',
    url: baseURL,
    reuseExistingServer: false,
  },
})
