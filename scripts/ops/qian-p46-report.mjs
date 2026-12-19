import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { scoreBlindSuite } from './qian-p44-report.mjs'

export const digest = '5b6b89e54e9125d9a038fc77eb6e573a61cee8cafe67016370397cd482b5d276'
const categories = new Set(['write', 'scope', 'filter', 'decision', 'compound', 'ambiguous'])

export function scoreBlind(cases, observations) {
  return scoreBlindSuite(cases, observations, {
    total: 500, idPattern: /^q46-(\d{3})$/, perIntent: 30, clarify: 170,
    validCategory: (category, expectedIntent) => expectedIntent === 'clarify'
      ? categories.has(category)
      : category === 'supported',
  })
}

export function sealedCases(bytes = readFileSync(new URL('./fixtures/qian-p46-blind.json', import.meta.url))) {
  if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('CASE_HASH_MISMATCH')
  return JSON.parse(bytes)
}

export function scoreShards(shards) {
  const rows = []
  for (const shard of shards) {
    for (const line of shard.split(/\r?\n/)) {
      if (!line.trim()) continue
      let pair
      try {
        pair = JSON.parse(line)
      } catch {
        throw new Error('INVALID_JSON')
      }
      if (!Array.isArray(pair) || pair[0] !== 'blind46') throw new Error('INVALID_SUITE')
      // IDs are reused across revisions. Every shard must belong to these exact questions.
      if (pair.length !== 3 || pair[1] !== digest) throw new Error('CASE_HASH_MISMATCH')
      rows.push(pair[2])
    }
  }
  return scoreBlind(sealedCases(), rows)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const paths = process.argv.slice(2)
  if (paths.length === 0) {
    console.error('P46_REPORT_EXPECTED_NDJSON_FILES')
    process.exitCode = 1
  } else {
    try {
      const score = scoreShards(paths.map(path => readFileSync(path, 'utf8')))
      console.log(JSON.stringify(score, null, 2))
      if (score.missing) process.exitCode = 1
    } catch {
      // Neither filesystem errors nor parser errors should expose an input.
      console.error('P46_REPORT_INPUT_ERROR')
      process.exitCode = 1
    }
  }
}
