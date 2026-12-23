import { isAbsolute, normalize } from 'node:path'

const suiteTitle = 'selected stock preparation append (isolated PostgreSQL)'
const canonicalFenceTitle = 'holds the canonical fence while a leased dispatch observes the project sheet'
const sharedRowTitle = 'keeps the dispatch row shared but leaves the cleanup fence available with the writer off'
const requiredFullNames = [
  `${suiteTitle} ${canonicalFenceTitle} (archive='true' writer='true')`,
  `${suiteTitle} ${canonicalFenceTitle} (archive='false' writer='true')`,
  `${suiteTitle} ${canonicalFenceTitle} (archive='true' writer=' TRUE ')`,
  `${suiteTitle} ${sharedRowTitle} (archive=false)`,
  `${suiteTitle} ${sharedRowTitle} (archive=true)`,
]

// Run after vitest-zero-skip.mjs, which checks all case statuses and the report totals.
export function assertDispatchReport(report, expectedFile) {
  const files = report?.testResults
  if (report?.success !== true || !Array.isArray(files) || files.length !== 1) {
    throw new Error('STOCK_PREPARATION_DISPATCH_REPORT: INVALID_REPORT')
  }

  const [file] = files
  if (typeof expectedFile !== 'string' || !isAbsolute(expectedFile)
    || typeof file?.name !== 'string' || !isAbsolute(file.name)
    || normalize(file.name) !== normalize(expectedFile) || file.status !== 'passed') {
    throw new Error('STOCK_PREPARATION_DISPATCH_REPORT: INVALID_FILE')
  }

  const cases = file.assertionResults
  if (!Array.isArray(cases) || cases.length < 89) {
    throw new Error('STOCK_PREPARATION_DISPATCH_REPORT: INCOMPLETE_SUITE')
  }

  for (const fullName of requiredFullNames) {
    // Vitest 1.6.1 prefixes fullName with a space. Keep spaces inside parameter values.
    const matches = cases.filter(entry => typeof entry?.fullName === 'string' && entry.fullName.trim() === fullName)
    if (matches.length !== 1 || matches[0].status !== 'passed') {
      throw new Error('STOCK_PREPARATION_DISPATCH_REPORT: REQUIRED_CASE')
    }
  }
}
