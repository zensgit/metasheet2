import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as p54 from './qian-p54-report.mjs'
import * as p55 from './qian-p55-report.mjs'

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

test('P5.5 enforces a separate seal, suite and ID space', () => {
  assert.deepEqual(Object.keys(p55), Object.keys(p54))
  assert.equal(p55.digest, '1774795e818e89523b9fd45810c4e362988d137ea5f5046d03156ca8608283ef')
  assert.notEqual(p54.digest, p55.digest)
  assert.throws(() => p55.sealedCases(Buffer.from('[]')), /CASE_HASH_MISMATCH/)
  assert.throws(() => p55.scoreShards(['["blind54",{}]']), /INVALID_SUITE/)
  assert.throws(() => p54.scoreShards(['["blind55",{}]']), /INVALID_SUITE/)
  const { cases, rows } = fixture(55)
  assert.throws(() => p54.scoreBlind(cases, rows), /INVALID_CASES/)
  assert.throws(() => p55.scoreBlind(fixture(54).cases, rows), /INVALID_CASES/)
  assert.throws(() => p55.scoreBlind(cases, fixture(54).rows), TypeError)
})

test('P5.5 preserves P5.4 scoring and pairs complete runs by ID', () => {
  const previous = fixture(54)
  const { cases, rows } = fixture(55)
  const lines = rows.map(row => JSON.stringify(['blind55', row]))
  const baseline = p55.parseShards([lines.slice(200).join('\n'), lines.slice(0, 200).join('\r\n')])
  assert.deepEqual(p55.scoreBlind(cases, baseline), p54.scoreBlind(previous.cases, previous.rows))
  baseline[0].intent = 'clarify'
  baseline[200].available = false
  rows[499].intent = 'active_rows'
  const result = p55.scoreBlind(cases, rows)
  assert.equal(result.accuracy, 499 / 500)
  assert.equal(result.falseAccepts, 1)
  assert.equal(result.meetsTarget, false)
  assert.equal(result.server.p95, 474)
  assert.equal(result.client.p95, 574)
  const pair = p55.compareRuns(cases, baseline, rows)
  assert.equal(pair.improved, 2)
  assert.equal(pair.regressed, 1)
  assert.equal(pair.accuracyDelta, 1 / 500)
  assert.throws(() => p55.compareRuns(cases, baseline, rows.slice(1)), /INCOMPLETE_RUN/)
})

test('P5.5 CLI requires shards before loading any questions', () => {
  const path = fileURLToPath(new URL('./qian-p55-report.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [path], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.equal(result.stderr.trim(), 'EXPECTED_NDJSON_FILES')
  assert.equal(result.stdout, '')
})
