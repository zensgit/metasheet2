// Generate only from the fixed AOI-2 base in local Git history. CI uses the JSON without Git.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const base = 'cf08f704945c392f808fe41e1b308c1c2128a2bd'
const here = dirname(fileURLToPath(import.meta.url))
const backend = resolve(here, '../../..')
const root = resolve(backend, '../..')
const temp = join(backend, 'tmp')
mkdirSync(temp, { recursive: true })
const scratch = mkdtempSync(join(temp, 'report-job-oracle-'))
try {
  const plugin = 'plugins/plugin-attendance'
  const archive = join(scratch, 'base.tar')
  execFileSync('git', ['archive', '--output', archive, base, plugin], { cwd: root, stdio: 'inherit' })
  execFileSync('tar', ['xf', archive], { cwd: scratch, stdio: 'inherit' })
  const pluginDir = join(scratch, plugin)
  symlinkSync(join(root, plugin, 'node_modules'), join(pluginDir, 'node_modules'), 'dir')

  const driver = join(scratch, 'capture.test.ts')
  const captures = join(scratch, 'captures.json')
  writeFileSync(driver, `
import { writeFileSync } from 'node:fs'
import { it, vi } from 'vitest'
import { jobTime, replayReportSyncJobs } from '../../tests/utils/attendance-report-sync-job-replay'

it('captures the frozen AOI-2 job route and scheduler outputs', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(new Date(jobTime))
    const off = await replayReportSyncJobs('off', ${JSON.stringify(pluginDir)})
    const shadow = await replayReportSyncJobs('shadow', ${JSON.stringify(pluginDir)})
    writeFileSync(${JSON.stringify(captures)}, JSON.stringify({ off, shadow }))
  } finally {
    vi.useRealTimers()
  }
})
`)
  execFileSync(join(backend, 'node_modules/.bin/vitest'), ['run', relative(backend, driver)], { cwd: backend, stdio: 'inherit' })
  const { off, shadow } = JSON.parse(readFileSync(captures, 'utf8'))
  assert.equal(JSON.stringify(shadow), JSON.stringify(off), 'Base off and shadow business traces differ')
  const calls = new Map()
  for (const stages of Object.values(off)) {
    for (const stage of Object.values(stages)) {
      stage.calls = stage.calls.map(call => {
        const bytes = JSON.stringify(call)
        if (!calls.has(bytes)) calls.set(bytes, calls.size)
        return calls.get(bytes)
      })
    }
  }
  const fixture = 'report-sync-jobs-aoi2.json'
  writeFileSync(join(scratch, fixture), `{
  "base": ${JSON.stringify(base)},
  "scenarios": ${JSON.stringify(off, null, 2).replaceAll('\n', '\n  ')},
  "calls": [
    ${[...calls.keys()].join(',\n    ')}
  ]
}
`)
  renameSync(join(scratch, fixture), join(here, fixture))
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
