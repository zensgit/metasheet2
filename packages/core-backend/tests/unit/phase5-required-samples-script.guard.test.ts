import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, test } from 'vitest'

const run = promisify(execFile)
const repoRoot = resolve(__dirname, '../../../..')
// The 19 cases run 33 validator shells sequentially and took 132 s in standalone CI.
// Allow for concurrent unit suites and keep 30 s for child termination and TAP checks.
const contractTimeoutMs = 300_000

// 14 latency and sampling contracts plus the five cache regressions from main.
test('runs the whole Phase5 validity and sampling union without skipped cases', async () => {
  const { stdout } = await run(process.execPath, [
    '--test', '--test-reporter=tap', 'scripts/ops/phase5-required-samples-contract.test.mjs',
  ], {
    cwd: repoRoot,
    env: { ...process.env, npm_config_offline: 'true' },
    timeout: contractTimeoutMs,
    maxBuffer: 10 * 1024 * 1024,
  })
  const summary = Object.fromEntries([...stdout.matchAll(
    /^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm,
  )].map(match => [match[1], Number(match[2])]))
  expect(summary).toEqual({ tests: 19, pass: 19, fail: 0, cancelled: 0, skipped: 0, todo: 0 })
}, contractTimeoutMs + 30_000)
