import { defineConfig, devices } from '@playwright/test'
import original from './playwright.attendance-makeup.config'

const port = Number(process.env.ATTENDANCE_D6_UI_PORT ?? 5197)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('D6_UI_PORT_INVALID')
const baseURL = 'http://127.0.0.1:' + port

export default defineConfig({
  ...original,
  testDir: './attendance-d6-verification',
  testMatch: 'attendance-makeup-request.spec.ts',
  retries: 0,
  workers: 1,
  outputDir: './artifacts/attendance-d6',
  forbidOnly: true,
  use: { ...original.use, baseURL, timezoneId: 'Asia/Shanghai' },
  webServer: {
    command: 'node node_modules/vite/bin/vite.js --host 127.0.0.1 --port ' + port + ' --strictPort',
    url: baseURL + '/verification/attendance-makeup-request-harness.html',
    reuseExistingServer: false,
    timeout: 120_000,
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
})
