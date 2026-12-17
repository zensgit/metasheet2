import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as p52 from './qian-p52-report.mjs'
import * as p54 from './qian-p54-report.mjs'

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

test('P5.4 enforces a separate seal, suite and ID space', () => {
  assert.deepEqual(Object.keys(p54), Object.keys(p52))
  assert.equal(p54.digest, 'a6ad811ce3d4b6e065fb1fc6e29d4d9568836ce93b58e35fb733de3722c4cff9')
  assert.notEqual(p52.digest, p54.digest)
  assert.throws(() => p54.sealedCases(Buffer.from('[]')), /CASE_HASH_MISMATCH/)
  assert.throws(() => p54.scoreShards(['["blind52",{}]']), /INVALID_SUITE/)
  assert.throws(() => p52.scoreShards(['["blind54",{}]']), /INVALID_SUITE/)
  const { cases, rows } = fixture(54)
  assert.throws(() => p52.scoreBlind(cases, rows), /INVALID_CASES/)
  assert.throws(() => p54.scoreBlind(fixture(52).cases, rows), /INVALID_CASES/)
  assert.throws(() => p54.scoreBlind(cases, fixture(52).rows), TypeError)
})

test('P5.4 preserves P5.2 scoring and pairs complete runs by ID', () => {
  const previous = fixture(52)
  const { cases, rows } = fixture(54)
  const lines = rows.map(row => JSON.stringify(['blind54', row]))
  const baseline = p54.parseShards([lines.slice(200).join('\n'), lines.slice(0, 200).join('\r\n')])
  assert.deepEqual(p54.scoreBlind(cases, baseline), p52.scoreBlind(previous.cases, previous.rows))
  baseline[0].intent = 'clarify'
  baseline[200].available = false
  rows[499].intent = 'active_rows'
  const result = p54.scoreBlind(cases, rows)
  assert.equal(result.accuracy, 499 / 500)
  assert.equal(result.falseAccepts, 1)
  assert.equal(result.meetsTarget, false)
  assert.equal(result.server.p95, 474)
  assert.equal(result.client.p95, 574)
  const pair = p54.compareRuns(cases, baseline, rows)
  assert.equal(pair.improved, 2)
  assert.equal(pair.regressed, 1)
  assert.equal(pair.accuracyDelta, 1 / 500)
  assert.throws(() => p54.compareRuns(cases, baseline, rows.slice(1)), /INCOMPLETE_RUN/)
})

test('P5.4 CLI requires shards before loading any questions', () => {
  const path = fileURLToPath(new URL('./qian-p54-report.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [path], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.equal(result.stderr.trim(), 'EXPECTED_NDJSON_FILES')
  assert.equal(result.stdout, '')
})
