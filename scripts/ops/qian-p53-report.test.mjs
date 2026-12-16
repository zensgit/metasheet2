import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as p52 from './qian-p52-report.mjs'
import * as p53 from './qian-p53-report.mjs'

const labels = [
  'active_rows', 'pending_decisions', 'archive_batches', 'unanswered_purchases', 'unfinished_purchases',
  'bom_review_candidates', 'live_changes', 'archive_changes', 'missing_components', 'handoff_status', 'warehouse_status',
]
const prompt = '备料看板，每题独立分类，按顺序只输出1个字母。当前项目只读：'
  + 'A采购未回复 B采购未完成 C有效备料行数 D待确认数 E归档批数 F改版复核 '
  + 'G现场刷新差异 H归档快照差异 I缺档零件 J交接部门 K仓库完成 '
  + 'Z歧义/多问/操作/决策/筛选/跨项目/其他。问题：'
const cases = Array.from({ length: 500 }, (_, i) => ({
  id: 'q53-' + String(i + 1).padStart(3, '0'),
  question: (i < 375 ? '合成 "A" / B\\C\n' : 'Mock ') + i,
  expectedIntent: i < 330 ? labels[i % labels.length] : 'clarify',
  category: i < 330 ? 'supported' : 'scope',
}))
const samples = cases.map(({ id, question, expectedIntent }, i) => ({
  model: '495', packet: p53.digest, ids: [id],
  promptSha256: createHash('sha256').update(prompt + '[' + JSON.stringify(question) + ']').digest('hex'),
  intents: [expectedIntent], available: true, batchMs: i + 0.125,
  usage: { prompt_tokens: 42, completion_tokens: 1 },
}))
const lines = samples.map(row => JSON.stringify(row))
const replaceFirst = first => [JSON.stringify(first), ...lines.slice(1)].join('\n')

test('P5.3 binds the packet and shard version without reading any sealed questions', () => {
  assert.deepEqual(Object.keys(p53).filter(k => k !== 'parseSingle495'), Object.keys(p52))
  assert.equal(p53.digest, 'f21a53c96a3e4793301292396126b7181d48588e738a4785a3c2feb5c777965e')
  assert.throws(() => p53.sealedCases(Buffer.from('[]')), /CASE_HASH_MISMATCH/)
  assert.throws(() => p53.parseShards(['["blind52",{}]']), /INVALID_SUITE/)
  assert.throws(() => p52.scoreBlind(cases, []), /INVALID_CASES/)
  const path = fileURLToPath(new URL('./qian-p53-report.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [path], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.equal(result.stderr.trim(), 'EXPECTED_NDJSON_FILES')
  assert.equal(result.stdout, '')
})

test('single 495 calls preserve exact timings and pair with shuffled staging rows', () => {
  // Independent Python prepare() reference with Unicode, quoting, backslash and line break.
  assert.equal(samples[0].promptSha256, '1f62f6f9567763685547b31fd53519ebe1c7102b0c2a1c4a18a668b8f3171b53')
  const rows = p53.parseSingle495(cases, lines.join('\r\n') + '\r\n')
  assert.deepEqual(rows[0], {
    id: 'q53-001', intent: 'active_rows', source: 'model', available: true, latencyMs: 0.125, clientMs: 0.125,
  })
  const score = p53.scoreBlind(cases, rows)
  assert.equal(score.correct, 500)
  assert.equal(score.bySource.model.total, 500)
  assert.equal(score.server.p95, 474.125)
  assert.deepEqual(score.server, score.client)
  const shards = rows.map(r => JSON.stringify(['blind53', { ...r, source: 'local' }]))
  const baseline = p53.parseShards(shards.reverse())
  baseline[0].intent = 'active_rows'
  rows[0].intent = 'clarify'
  const pair = p53.compareRuns(cases, baseline, rows)
  assert.equal(pair.improved, 1)
  assert.equal(pair.regressed, 1)
})

test('an unavailable clarification still counts as a failed observation with latency', () => {
  const failed = { ...samples.at(-1), available: false, error: 'TimeoutError' }
  delete failed.usage
  const rows = p53.parseSingle495(cases, [...lines.slice(0, -1), JSON.stringify(failed)].join('\n'))
  const score = p53.scoreBlind(cases, rows)
  assert.equal(score.correct, 499)
  assert.equal(score.unavailable, 1)
  assert.equal(score.client.max, 499.125)
  assert.equal(score.meetsTarget, false)
  assert.deepEqual(score.failures, [{ id: 'q53-500', reason: 'unavailable' }])
})

test('single 495 captures must be complete, in order and prompt-bound', () => {
  const input = lines.join('\n')
  assert.throws(() => p53.parseSingle495(cases.slice(1), input), /INVALID_CASES/)
  assert.throws(() => p53.parseSingle495(cases, null), /MISSING_RUN/)
  assert.throws(() => p53.parseSingle495(cases, lines.slice(1).join('\n')), /INCOMPLETE_RUN/)
  assert.throws(() => p53.parseSingle495(cases, input + '\n{}'), /INCOMPLETE_RUN/)
  const malformed = ['{"sensitive":', ...lines.slice(1)].join('\n')
  assert.throws(() => p53.parseSingle495(cases, malformed), { message: 'INVALID_JSON' })
  assert.throws(() => p53.parseSingle495(cases, [...lines].reverse().join('\n')), /BATCH_IDENTITY_MISMATCH/)
  assert.throws(() => p53.parseSingle495([...cases].reverse(), input), /INVALID_CASES/)
  const edited = [{ ...cases[0], question: 'changed' }, ...cases.slice(1)]
  assert.throws(() => p53.parseSingle495(edited, input), /BATCH_IDENTITY_MISMATCH/)
  for (const change of [
    { model: 495 }, { model: 'qwen3' }, { packet: p52.digest }, { ids: ['q53-002'] },
    { ids: ['q53-001', 'q53-002'] }, { ids: 'q53-001' }, { promptSha256: samples[1].promptSha256 },
  ]) {
    const text = replaceFirst({ ...samples[0], ...change })
    assert.throws(() => p53.parseSingle495(cases, text), /BATCH_IDENTITY_MISMATCH/)
  }
})

test('malformed metadata, unknown intents and multi-answer batches are rejected', () => {
  const invalid = (change, code) => {
    const text = replaceFirst({ ...samples[0], ...change })
    assert.throws(() => p53.parseSingle495(cases, text), code)
  }
  for (const change of [
    { batchMs: -1 }, { batchMs: null }, { batchMs: '0' }, { available: 1 }, { extra: true },
    { intents: [] }, { intents: ['other'] }, { intents: ['active_rows', 'clarify'] },
    { intents: 'active_rows' }, { usage: undefined }, { error: 'unexpected' },
  ]) invalid(change, /INVALID_BATCH/)
  for (const usage of [
    null, {}, { prompt_tokens: 0, completion_tokens: 1 }, { prompt_tokens: 2.5, completion_tokens: 1 },
    { prompt_tokens: 3, completion_tokens: 0 }, { prompt_tokens: 3, completion_tokens: 2 },
    { prompt_tokens: 2, completion_tokens: 1, extra: 0 },
  ]) invalid({ usage }, /INVALID_USAGE/)
  invalid({ available: false }, /INVALID_FAILURE/)
  invalid({ available: false, usage: undefined, error: 'TimeoutError' }, /INVALID_FAILURE/)
  invalid({ available: false, usage: undefined, error: 'bad error', intents: ['clarify'] }, /INVALID_FAILURE/)
})
