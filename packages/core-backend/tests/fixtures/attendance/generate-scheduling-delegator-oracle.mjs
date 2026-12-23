// Run from any working directory. Only the frozen base plugin supplies off-mode outcomes.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const base = '2676436b57ef45f8403d0594362aba569325d975'
const here = dirname(fileURLToPath(import.meta.url))
const backend = resolve(here, '../../..')
const root = resolve(backend, '../..')
const plugin = 'plugins/plugin-attendance'
mkdirSync(join(backend, 'tmp'), { recursive: true })
const scratch = mkdtempSync(join(backend, 'tmp/scheduling-delegator-oracle-'))
try {
  const archive = join(scratch, 'base.tar')
  execFileSync('git', ['archive', '--output', archive, base, plugin], { cwd: root, stdio: 'inherit' })
  execFileSync('tar', ['xf', archive], { cwd: scratch, stdio: 'inherit' })
  const pluginDir = join(scratch, plugin)
  symlinkSync(join(root, plugin, 'node_modules'), join(pluginDir, 'node_modules'), 'dir')
  const driver = join(scratch, 'capture.test.ts')
  writeFileSync(driver, `
import { writeFileSync } from 'node:fs'
import { it } from 'vitest'
import { captureDelegatorOutcomes, captureDeepApplyTraces } from '../../tests/utils/attendance-scheduling-delegator-matrix'
it('captures the base RBAC and dispatch outcomes', async () => {
  const runs = await captureDelegatorOutcomes('off', ${JSON.stringify(pluginDir)})
  const deepApply = await captureDeepApplyTraces(${JSON.stringify(pluginDir)})
  writeFileSync(${JSON.stringify(join(scratch, 'runs.json'))}, JSON.stringify({ runs, deepApply }))
})
`)
  execFileSync(join(backend, 'node_modules/.bin/vitest'), ['run', relative(backend, driver)], { cwd: backend, stdio: 'inherit' })
  const values = new Map()
  const rows = {}
  const { runs, deepApply } = JSON.parse(readFileSync(join(scratch, 'runs.json'), 'utf8'))
  for (const [key, result] of Object.entries(runs)) {
    const packed = JSON.stringify(result)
    if (!values.has(packed)) values.set(packed, values.size)
    rows[key] = values.get(packed)
  }
  writeFileSync(join(here, 'scheduling-delegator-aoi3a.json'), JSON.stringify({ base, deepApply, rows, outcomes: [...values.keys()].map(s => JSON.parse(s)) }, null, 2) + '\n')
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
