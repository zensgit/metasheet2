// Read only synthetic captures. Unknown and duplicate IDs are rejected by summarize.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { summarize } from './qian-p42-stats.mjs'

const suites = new Map([
  ['regression', 'qian-p41-standard.json'],
  ['blind', 'qian-p42-blind.json'],
  ['limits', 'qian-p42-limits.json'],
])

export function scoreCapture({ suite, caseSetSha256, observations }) {
  const name = suites.get(suite)
  if (!name) throw new Error('UNKNOWN_SUITE')
  const raw = readFileSync(new URL('./fixtures/' + name, import.meta.url))
  if (createHash('sha256').update(raw).digest('hex') !== caseSetSha256) throw new Error('DIGEST_MISMATCH')
  const cases = JSON.parse(raw).map(({ id, expectedIntent }) => ({ id, expectedIntent }))
  const summary = summarize(cases, observations)
  const observed = new Map(observations.map(o => [o.id, o]))
  const misses = cases.filter(({ id, expectedIntent }) => {
    const row = observed.get(id)
    return !row?.available || row.intent !== expectedIntent
  }).map(({ id }) => id)
  return { suite, ...summary, misses }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const reports = process.argv.slice(2).map(path => scoreCapture(JSON.parse(readFileSync(path, 'utf8'))))
    if (!reports.length) throw new Error()
    process.stdout.write(JSON.stringify(reports, null, 2) + '\n')
    if (reports.some(report => report.missing || report.unavailable)) process.exitCode = 1
  } catch {
    console.error('Expected one or more valid P4.2 synthetic captures.')
    process.exitCode = 1
  }
}
