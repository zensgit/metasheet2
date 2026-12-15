// Run with node from any directory using the installed backend dependencies.
// Run only the plugin archived from the frozen AOI-2 base.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const base = 'cf08f704945c392f808fe41e1b308c1c2128a2bd'
const here = dirname(fileURLToPath(import.meta.url))
const backend = resolve(here, '../../..')
const root = resolve(backend, '../..')
const tempRoot = join(backend, 'tmp')
mkdirSync(tempRoot, { recursive: true })
const scratch = mkdtempSync(join(tempRoot, 'report-period-summary-target-oracle-'))
try {
  const plugin = 'plugins/plugin-attendance'
  const archive = join(scratch, 'base.tar')
  execFileSync('git', ['archive', '--output', archive, base, plugin], { cwd: root, stdio: 'inherit' })
  execFileSync('tar', ['xf', archive], { cwd: scratch, stdio: 'inherit' })
  const pluginDir = join(scratch, plugin)
  symlinkSync(join(root, plugin, 'node_modules'), join(pluginDir, 'node_modules'), 'dir')

  const driver = join(scratch, 'capture.test.ts')
  const output = join(scratch, 'runs.json')
  writeFileSync(driver, `
import { writeFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { activatePeriodSummaryTargets, day, explicitTargets } from '../../tests/utils/attendance-report-period-summary-targets'

it('captures explicit period-summary sync traces from the frozen AOI-2 base', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(new Date(day + 'T03:04:05.000Z'))
    const fixture = await activatePeriodSummaryTargets('off', ${JSON.stringify(pluginDir)})
    try {
      const runs = []
      for (const [key, target] of Object.entries(explicitTargets)) {
        const { status, bytes, headers, calls, body } = await fixture.sync(target)
        expect(status, key).toBe(200)
        expect(body.data.created, key).toBeGreaterThan(0)
        runs.push([key, { status, bytes, headers, calls }])
      }
      writeFileSync(${JSON.stringify(output)}, JSON.stringify(runs))
    } finally {
      await fixture.deactivate()
    }
  } finally {
    vi.useRealTimers()
  }
})
`)
  execFileSync(join(backend, 'node_modules/.bin/vitest'), ['run', relative(backend, driver)], { cwd: backend, stdio: 'inherit' })
  const calls = new Map()
  const cases = {}
  for (const [key, run] of JSON.parse(readFileSync(output, 'utf8'))) {
    cases[key] = {
      ...run,
      calls: run.calls.map(call => {
        const json = JSON.stringify(call)
        if (!calls.has(json)) calls.set(json, calls.size)
        return calls.get(json)
      }),
    }
  }

  // The report schemas recur on every write. Store one copy of each call and
  // preserve the complete response bytes and call order for every request.
  const fixture = 'report-period-summary-targets-aoi2.json'
  writeFileSync(join(scratch, fixture), '{\n'
    + '  "base": ' + JSON.stringify(base) + ',\n'
    + '  "cases": {\n' + Object.entries(cases).map(([key, run]) =>
      '    ' + JSON.stringify(key) + ': ' + JSON.stringify(run)).join(',\n') + '\n  },\n'
    + '  "calls": [\n    ' + [...calls.keys()].join(',\n    ') + '\n  ]\n}\n')
  renameSync(join(scratch, fixture), join(here, fixture))
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
