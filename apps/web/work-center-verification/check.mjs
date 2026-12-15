import { readFileSync } from 'node:fs'

const browsers = ['chromium', 'firefox', 'webkit']
const file = 'work-center.spec.mjs'
const reject = () => { throw Error('rejected') }

try {
  const report = JSON.parse(readFileSync(process.argv[2], 'utf8'))
  const { config, suites, errors, stats } = report
  if (!config || config.workers !== 1 || config.shard !== null) reject()
  if (!Array.isArray(errors) || errors.length !== 0) reject()
  if (stats?.expected !== 24 || stats.skipped !== 0 ||
      stats.flaky !== 0 || stats.unexpected !== 0) reject()

  const projects = config.projects
  if (!Array.isArray(projects) || projects.length !== 3) reject()
  const names = projects.map(project => project?.name).sort()
  if (JSON.stringify(names) !== JSON.stringify([...browsers].sort())) reject()
  for (const project of projects) {
    if (project.retries !== 0) reject()
    if (project.use?.browserName !== undefined &&
        project.use.browserName !== project.name) reject()
  }

  if (!Array.isArray(suites) || suites.length !== 1) reject()
  const seen = new Map(browsers.map(name => [name, new Set()]))
  const walk = suite => {
    if (suite?.file !== file || !Array.isArray(suite.specs)) reject()
    for (const spec of suite.specs) {
      if (spec.file !== file || spec.ok !== true ||
          typeof spec.title !== 'string' || !spec.title.trim() || !Array.isArray(spec.tests) ||
          spec.tests.length === 0) reject()
      for (const test of spec.tests) {
        const titles = seen.get(test.projectName)
        if (!titles || titles.has(spec.title)) reject()
        titles.add(spec.title)
        if (test.expectedStatus !== 'passed' || test.status !== 'expected' ||
            !Array.isArray(test.results) || test.results.length !== 1) reject()
        const result = test.results[0]
        if (result.status !== 'passed' || result.retry !== 0 ||
            !Array.isArray(result.errors) || result.errors.length !== 0) reject()
      }
    }
    for (const child of suite.suites ?? []) walk(child)
  }
  walk(suites[0])

  const reference = JSON.stringify([...seen.get(browsers[0]).keys()].sort())
  for (const name of browsers) {
    const titles = seen.get(name)
    if (titles.size !== 8 ||
        JSON.stringify([...titles.keys()].sort()) !== reference) reject()
  }

  const counts = Object.fromEntries(
    browsers.map(name => [name, seen.get(name).size])
  )
  console.log(JSON.stringify({ ok: true, counts }))
} catch {
  console.log(JSON.stringify({ ok: false, code: 'REPORT_REJECTED' }))
  process.exitCode = 1
}
