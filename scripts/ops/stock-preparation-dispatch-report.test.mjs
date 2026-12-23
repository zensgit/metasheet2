import assert from 'node:assert/strict'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { assertDispatchReport } from './lib/stock-preparation-dispatch-report.mjs'

const expectedFile = fileURLToPath(new URL(
  '../../packages/core-backend/tests/integration/stock-preparation-selected-append-realdb.test.ts',
  import.meta.url,
))
const fullNames = [
  " selected stock preparation append (isolated PostgreSQL) holds the canonical fence while a leased dispatch observes the project sheet (archive='true' writer='true')",
  " selected stock preparation append (isolated PostgreSQL) holds the canonical fence while a leased dispatch observes the project sheet (archive='false' writer='true')",
  " selected stock preparation append (isolated PostgreSQL) holds the canonical fence while a leased dispatch observes the project sheet (archive='true' writer=' TRUE ')",
  ' selected stock preparation append (isolated PostgreSQL) keeps the dispatch row shared but leaves the cleanup fence available with the writer off (archive=false)',
  ' selected stock preparation append (isolated PostgreSQL) keeps the dispatch row shared but leaves the cleanup fence available with the writer off (archive=true)',
]

function makeReport() {
  return {
    success: true,
    testResults: [{
      name: expectedFile,
      status: 'passed',
      assertionResults: [
        ...fullNames.map(fullName => ({ fullName, status: 'passed' })),
        ...Array.from({ length: 84 }, (_, index) => ({ fullName: `Unrelated case ${index}`, status: 'passed' })),
      ],
    }],
  }
}

test('accepts the Vitest full names and permits additional passing cases', () => {
  const report = makeReport()
  assert.doesNotThrow(() => assertDispatchReport(report, expectedFile))
  report.testResults[0].assertionResults.push({ fullName: 'New case', status: 'passed' })
  assert.doesNotThrow(() => assertDispatchReport(report, expectedFile))
})

test('requires a successful report with exactly one result for the expected absolute file', () => {
  for (const mutate of [
    report => { report.success = false },
    report => { report.testResults = [] },
    report => { report.testResults.push(structuredClone(report.testResults[0])) },
  ]) {
    const report = makeReport()
    mutate(report)
    assert.throws(() => assertDispatchReport(report, expectedFile), {
      message: 'STOCK_PREPARATION_DISPATCH_REPORT: INVALID_REPORT',
    })
  }

  const report = makeReport()
  const [file] = report.testResults
  const invalidFile = { message: 'STOCK_PREPARATION_DISPATCH_REPORT: INVALID_FILE' }
  assert.throws(() => assertDispatchReport(report, basename(expectedFile)), invalidFile)
  file.name = join(dirname(expectedFile), 'unrelated', basename(expectedFile))
  assert.throws(() => assertDispatchReport(report, expectedFile), invalidFile)
  file.name = expectedFile
  file.status = 'failed'
  assert.throws(() => assertDispatchReport(report, expectedFile), invalidFile)
})

test('requires the minimum number of actual case records', () => {
  const report = makeReport()
  report.testResults[0].assertionResults.pop()
  assert.throws(() => assertDispatchReport(report, expectedFile), {
    message: 'STOCK_PREPARATION_DISPATCH_REPORT: INCOMPLETE_SUITE',
  })
})

test('rejects any missing or non-passing target even with a passing report', () => {
  const requiredCase = { message: 'STOCK_PREPARATION_DISPATCH_REPORT: REQUIRED_CASE' }
  for (const [index, fullName] of fullNames.entries()) {
    const report = makeReport()
    const cases = report.testResults[0].assertionResults
    cases[index] = { fullName: 'Replacement case', status: 'passed' }
    assert.throws(() => assertDispatchReport(report, expectedFile), requiredCase)

    for (const status of ['skipped', 'todo', 'pending', 'failed']) {
      cases[index] = { fullName, status }
      assert.throws(() => assertDispatchReport(report, expectedFile), requiredCase)
    }
  }
})

test('rejects duplicate cases, wrong suite names, and changed parameter whitespace', () => {
  for (const edit of [
    cases => cases.push({ ...cases[0] }),
    cases => { cases[0].fullName = cases[0].fullName.replace('append (isolated PostgreSQL)', 'another suite') },
    cases => { cases[2].fullName = cases[2].fullName.replace("' TRUE '", "'TRUE'") },
  ]) {
    const report = makeReport()
    edit(report.testResults[0].assertionResults)
    assert.throws(() => assertDispatchReport(report, expectedFile), {
      message: 'STOCK_PREPARATION_DISPATCH_REPORT: REQUIRED_CASE',
    })
  }
})
