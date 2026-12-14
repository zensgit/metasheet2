// Run with node from any directory. The frozen base must be in local git history.
// Only the archived plugin is executed. Vitest supplies the same clock and module
// interception as the matrix. CI consumes the resulting fixture without git access.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const base = '6096aea51df4ce49ca347d3f6a97fac2306c483e'
const here = dirname(fileURLToPath(import.meta.url))
const backend = resolve(here, '../../..')
const root = resolve(backend, '../..')
const tempRoot = join(backend, 'tmp')
mkdirSync(tempRoot, { recursive: true })
const scratch = mkdtempSync(join(tempRoot, 'report-org-oracle-'))
try {
  const plugin = 'plugins/plugin-attendance'
  const archive = join(scratch, 'base.tar')
  execFileSync('git', ['archive', '--output', archive, base, plugin], { cwd: root, stdio: 'inherit' })
  execFileSync('tar', ['xf', archive], { cwd: scratch, stdio: 'inherit' })
  const pluginDir = join(scratch, plugin)
  symlinkSync(join(root, plugin, 'node_modules'), join(pluginDir, 'node_modules'), 'dir')

  const driver = join(scratch, 'capture.test.ts')
  writeFileSync(driver, `
import { writeFileSync } from 'node:fs'
import { it, vi } from 'vitest'
import { DAY, routes, runMatrix } from '../../tests/utils/attendance-report-session-org-matrix'

it('captures the frozen AOI-1 report route outputs', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(new Date(DAY + 'T03:04:05.000Z'))
    const runs = await runMatrix('off', ${JSON.stringify(pluginDir)})
    writeFileSync(${JSON.stringify(join(scratch, 'runs.json'))}, JSON.stringify({ routes, runs }))
  } finally {
    vi.useRealTimers()
  }
})
`)
  execFileSync(join(backend, 'node_modules/.bin/vitest'), ['run', relative(backend, driver)], { cwd: backend, stdio: 'inherit' })
  const { routes, runs } = JSON.parse(readFileSync(join(scratch, 'runs.json'), 'utf8'))
  const tables = Object.fromEntries(['statements', 'calls', 'fragments', 'bodies', 'results'].map(name => [name, new Map()]))
  function intern(table, value) {
    const key = JSON.stringify(value)
    if (!table.has(key)) table.set(key, table.size)
    return table.get(key)
  }

  const families = {}
  for (const { id, method, path } of routes) {
    const cases = {}
    for (const [variant, { run }] of Object.entries(runs[id])) {
      const calls = run.calls.map(([name, ...args]) => intern(tables.calls, [intern(tables.statements, name), ...args]))
      // Large report catalogs share many serialized fields. Splitting and joining
      // on a literal byte sequence keeps the response byte comparison lossless.
      const body = intern(tables.bodies, run.bytes.split('},').map(part => intern(tables.fragments, part)))
      cases[variant] = intern(tables.results, { status: run.status, body, headers: run.headers, calls })
    }
    families[id] = { route: method + ' /api/attendance' + path, cases }
  }
  const sections = [`  "base": "${base}"`]
  sections.push('  "routes": {\n' + Object.entries(families).map(([id, entry]) =>
    '    ' + JSON.stringify(id) + ': ' + JSON.stringify(entry)).join(',\n') + '\n  }')
  for (const [name, table] of Object.entries(tables)) {
    sections.push('  "' + name + '": [\n    ' + [...table.keys()].join(',\n    ') + '\n  ]')
  }
  const fixture = 'report-session-org-aoi1.json'
  writeFileSync(join(scratch, fixture), '{\n' + sections.join(',\n') + '\n}\n')
  renameSync(join(scratch, fixture), join(here, fixture))
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
