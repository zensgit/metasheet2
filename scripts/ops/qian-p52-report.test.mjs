import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as p51 from './qian-p51-report.mjs'
import * as p52 from './qian-p52-report.mjs'

const intents = [
  'active_rows', 'pending_decisions', 'archive_batches', 'unanswered_purchases', 'unfinished_purchases',
  'bom_review_candidates', 'live_changes', 'archive_changes', 'missing_components', 'handoff_status', 'warehouse_status',
]

function fixture(version) {
  const cases = Array.from({ length: 500 }, (_, i) => ({
    id: 'q' + version + '-' + String(i + 1).padStart(3, '0'),
    question: (i < 375 ? '合成' : 'Mock') + i,
    expectedIntent: i < 330 ? intents[i % intents.length] : 'clarify',
    category: i < 330 ? 'supported' : 'scope',
  }))
  const rows = cases.map(({ id, expectedIntent }, i) => ({
    id, intent: expectedIntent, available: true, source: 'local', latencyMs: i, clientMs: i + 100,
  }))
  return { cases, rows }
}

test('P5.2 enforces a separate seal, suite and ID space', () => {
  assert.deepEqual(Object.keys(p52), Object.keys(p51))
  assert.equal(p52.digest, '158e4f7ed47fe6de1c724200371f71b269096e6601fc395d0713a054eed6539f')
  assert.notEqual(p51.digest, p52.digest)
  assert.throws(() => p52.sealedCases(Buffer.from('[]')), /CASE_HASH_MISMATCH/)
  assert.throws(() => p52.scoreShards(['["blind51",{}]']), /INVALID_SUITE/)
  assert.throws(() => p51.scoreShards(['["blind52",{}]']), /INVALID_SUITE/)
  const { cases, rows } = fixture(52)
  assert.throws(() => p51.scoreBlind(cases, rows), /INVALID_CASES/)
  assert.throws(() => p52.scoreBlind(fixture(51).cases, rows), /INVALID_CASES/)
  assert.throws(() => p52.scoreBlind(cases, fixture(51).rows), TypeError)
})

test('P5.2 preserves P5.1 scoring and pairs complete runs by ID', () => {
  const previous = fixture(51)
  const { cases, rows } = fixture(52)
  const lines = rows.map(row => JSON.stringify(['blind52', row]))
  const baseline = p52.parseShards([lines.slice(200).join('\n'), lines.slice(0, 200).join('\r\n')])
  assert.deepEqual(p52.scoreBlind(cases, baseline), p51.scoreBlind(previous.cases, previous.rows))
  baseline[0].intent = 'clarify'
  baseline[200].available = false
  rows[499].intent = 'active_rows'
  const result = p52.scoreBlind(cases, rows)
  assert.equal(result.accuracy, 499 / 500)
  assert.equal(result.falseAccepts, 1)
  assert.equal(result.meetsTarget, false)
  assert.equal(result.server.p95, 474)
  assert.equal(result.client.p95, 574)
  const pair = p52.compareRuns(cases, baseline, rows)
  assert.equal(pair.improved, 2)
  assert.equal(pair.regressed, 1)
  assert.equal(pair.accuracyDelta, 1 / 500)
  assert.throws(() => p52.compareRuns(cases, baseline, rows.slice(1)), /INCOMPLETE_RUN/)
})

test('P5.2 CLI requires shards before loading any questions', () => {
  const path = fileURLToPath(new URL('./qian-p52-report.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [path], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.equal(result.stderr.trim(), 'EXPECTED_NDJSON_FILES')
  assert.equal(result.stdout, '')
})
