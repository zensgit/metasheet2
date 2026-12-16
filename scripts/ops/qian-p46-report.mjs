import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { scoreBlindSuite } from './qian-p44-report.mjs'

export const digest = 'ec74c0fb7e46b82a5b448ae6e1205e8584e5cda3937c2c31be919882a53e7a16'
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
      if (!Array.isArray(pair) || pair.length !== 2 || pair[0] !== 'blind46') throw new Error('INVALID_SUITE')
      rows.push(pair[1])
    }
  }
  return scoreBlind(sealedCases(), rows)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const paths = process.argv.slice(2)
  if (!paths.length) throw new Error('EXPECTED_NDJSON_FILES')
  const score = scoreShards(paths.map(path => readFileSync(path, 'utf8')))
  console.log(JSON.stringify(score, null, 2))
  if (score.missing) process.exitCode = 1
}
