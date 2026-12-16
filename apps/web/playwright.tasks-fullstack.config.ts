import { defineConfig, devices } from '@playwright/test'

const PORT = 5186
const output = './verification-output/_tasks-fullstack'

export default defineConfig({
  testDir: './fullstack-verification',
  testMatch: ['**/tasks-fullstack-*.spec.ts'],
  globalSetup: './fullstack-verification/setup.ts',
  outputDir: `${output}/results`,
  timeout: 60_000,
  retries: 0,
  workers: 1,
  fullyParallel: false,
  forbidOnly: true,
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    trace: process.env.CI ? 'retain-on-failure' : 'off',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
  webServer: {
    command: `pnpm exec vite --host 127.0.0.1 --port ${PORT} --strictPort > ${output}/vite.log 2>&1`,
    url: `http://127.0.0.1:${PORT}`,
    env: { VITE_API_URL: process.env.TASKS_TEST_API_URL ?? '' },
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
})
