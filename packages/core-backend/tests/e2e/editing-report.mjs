// The shared smoke harness can skip unreachable services. Require every editing
// case to actually pass on the first attempt, including in a manual run.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const out = process.argv[2]
const browser = process.argv[4] ?? 'chromium'
const allowedBrowsers = ['chromium', 'firefox', 'webkit']
const { config, errors, stats, suites } = JSON.parse(readFileSync(join(out, 'results.json'), 'utf8'))
const expected = {
  'multitable-grid-editing.e2e.spec.ts': 11,
  'multitable-record-drawer.e2e.spec.ts': 8,
  'multitable-attachments.e2e.spec.ts': 3,
  'multitable-session-switch.e2e.spec.ts': 5,
  'multitable-conflict-recovery.e2e.spec.ts': browser === 'firefox' ? 9 : 7,
}
const cases = []
const ids = new Set()
// A raw trace contains authorization headers, request bodies and storage state.
// Keep only action kinds and timestamps. Screenshots come from scoped locators.
function publishFailure(trace, index) {
  const unzip = (...args) => execFileSync('unzip', args, { stdio: ['ignore', 'pipe', 'ignore'] })
  const events = unzip('-p', trace, 'test.trace').toString().trim().split('\n').map(line => JSON.parse(line))
  const timeline = events.filter(event => event.type === 'before' && Number.isFinite(event.startTime)
    && ['expect', 'fixture', 'hook', 'pw:api', 'test.attach'].includes(event.method))
    .map(({ method, startTime }) => ({ method, startTime }))
  writeFileSync(join(out, 'evidence', `trace-${index}.json`), JSON.stringify(timeline))
}

for (const { file, specs } of suites) {
  for (const spec of specs) {
    const [test] = spec.tests
    const result = test?.results[0]
    const passed = typeof spec.id === 'string' && spec.id.length > 0 && spec.ok && spec.tests.length === 1
      && test.projectName === browser && test.expectedStatus === 'passed'
      && test.status === 'expected' && test.results.length === 1
      && result.status === 'passed' && result.retry === 0 && result.errors.length === 0
    ids.add(spec.id)
    cases.push({ file, line: spec.line, passed })
    const shot = result?.attachments.find(attachment => attachment.name === 'editing-cells')
    if (shot?.path) writeFileSync(join(out, 'evidence', `cells-${cases.length}.png`), readFileSync(shot.path))
    const trace = result?.attachments.find(attachment => attachment.name === 'trace')
    if (!passed && trace?.path) publishFailure(trace.path, cases.length)
  }
}

const complete = Object.entries(expected).every(([file, count]) =>
  cases.filter(item => item.file === file && item.passed).length === count)
const total = Object.values(expected).reduce((sum, count) => sum + count, 0)
const ok = process.argv[3] === '0' && complete && cases.length === total && ids.size === total && errors.length === 0
  && allowedBrowsers.includes(browser) && config.projects[0]?.name === browser
  && config.workers === 1 && config.projects.length === 1 && config.projects[0].retries === 0 && !config.shard
  && stats.expected === total && stats.skipped === 0 && stats.unexpected === 0 && stats.flaky === 0
writeFileSync(join(out, 'evidence', 'report.json'), JSON.stringify({ ok, browser: allowedBrowsers.includes(browser) ? browser : null, cases }, null, 2))
console.log(`Editing checks passed ${cases.filter(item => item.passed).length}/${total}, gate ${ok ? 'passed' : 'failed'}`)
if (!ok) process.exitCode = 1
