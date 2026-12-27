// Run after vitest-zero-skip.mjs. A clean summary alone also accepts a sibling file
// or a filtered run that collected only the database sentinel.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const expectedFile = fileURLToPath(new URL('../../packages/core-backend/tests/integration/api-token-issuance-fence.db.test.ts', import.meta.url))

function complete(report) {
  const files = report.testResults.filter(file => file.name === expectedFile)
  if (files.length !== 1) return false
  const cases = files[0].assertionResults
  // The original 28 cases and the two route checks must run together.
  if (cases.length < 30) return false
  return ['batch gate', 'user key'].every(target => {
    const name = 'API token issuance fence (real PostgreSQL) U16 (route): a held ' + target + ' makes create and rotate retryable without changing tokens'
    const matches = cases.filter(entry => entry.fullName.trim() === name)
    return matches.length === 1 && matches[0].status === 'passed'
  })
}

let passed = false
try {
  passed = process.argv.length === 3 && complete(JSON.parse(readFileSync(process.argv[2], 'utf8')))
} catch {
  // Never echo report contents, including parse errors.
}
if (passed) {
  console.log('API_TOKEN_ISSUANCE_REPORT: both route cases passed')
} else {
  console.error('API_TOKEN_ISSUANCE_REPORT: INCOMPLETE')
  process.exitCode = 1
}
