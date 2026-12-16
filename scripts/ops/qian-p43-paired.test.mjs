import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { pairedScores } from './qian-p43-paired.mjs'

const QUERIES = [
  'unanswered_purchases', 'unfinished_purchases', 'active_rows',
  'pending_decisions', 'archive_batches', 'bom_review_candidates',
  'live_changes', 'archive_changes', 'missing_components',
  'handoff_status', 'warehouse_status',
]
const INTENTS = [...QUERIES, 'clarify']
const KEYS = [
  'total', 'baselineCorrect', 'candidateCorrect', 'bothCorrect', 'bothWrong',
  'improved', 'regressed', 'agreed', 'baselineFalseAccept', 'candidateFalseAccept',
]

function assertScores(actual, patch) {
  const expected = {
    total: 0,
    baselineCorrect: 0,
    candidateCorrect: 0,
    bothCorrect: 0,
    bothWrong: 0,
    improved: 0,
    regressed: 0,
    agreed: 0,
    baselineFalseAccept: 0,
    candidateFalseAccept: 0,
    ...patch,
  }
  assert.deepEqual(Object.keys(actual), KEYS)
  assert.deepEqual(actual, expected)
  assert.equal(
    actual.bothCorrect + actual.bothWrong + actual.improved + actual.regressed,
    actual.total,
  )
  assert.equal(actual.baselineCorrect, actual.bothCorrect + actual.regressed)
  assert.equal(actual.candidateCorrect, actual.bothCorrect + actual.improved)
  for (const value of Object.values(actual)) {
    assert.equal(Number.isInteger(value), true)
    assert.ok(value >= 0)
  }
}

function assertReject(run, message, secrets = []) {
  assert.throws(run, (error) => {
    assert.equal(error instanceof TypeError, true)
    assert.equal(error.code, 'QIAN_P43_PAIRED_REJECT')
    assert.equal(error.message, message)
    for (const secret of secrets) assert.equal(error.message.includes(secret), false)
    return true
  })
}

describe('pairedScores', () => {
  it('scores matches, disagreement, missing rows, and false accepts', () => {
    const cases = INTENTS.map((intent) => ({ id: intent, expectedIntent: intent, note: 'x' }))
    cases.push({ id: 'fa', expectedIntent: 'clarify' }, { id: 'miss', expectedIntent: 'active_rows' })
    const baseline = INTENTS.map((intent) => ({ id: intent, intent, extra: 1 }))
    baseline.push({ id: 'fa', intent: 'active_rows', available: true })
    const candidate = INTENTS.map((intent) => (
      intent === 'clarify'
        ? { id: intent, intent: 'warehouse_status', available: true }
        : { id: intent, intent, available: true }
    ))
    candidate.push({ id: 'fa', intent: 'clarify' })
    assertScores(pairedScores(cases, baseline, candidate), {
      total: 14,
      baselineCorrect: 12,
      candidateCorrect: 12,
      bothCorrect: 11,
      bothWrong: 1,
      improved: 1,
      regressed: 1,
      agreed: 11,
      baselineFalseAccept: 1,
      candidateFalseAccept: 1,
    })
  })

  it('ignores order and excludes unavailable or non-clarify mistakes from agreed and false accept', () => {
    const cases = [
      { id: 'off', expectedIntent: 'handoff_status' },
      { id: 'same-wrong', expectedIntent: 'archive_batches' },
      { id: 'query-clarify', expectedIntent: 'warehouse_status', label: 'ignored' },
      { id: 'empty', expectedIntent: 'pending_decisions' },
      { id: 'off-fa', expectedIntent: 'clarify' },
    ]
    const baseline = [
      { id: 'off', intent: 'handoff_status', available: false, note: 'u' },
      { id: 'same-wrong', intent: 'clarify', available: true },
      { id: 'query-clarify', intent: 'clarify', available: true },
      { id: 'off-fa', intent: 'active_rows', available: false },
    ]
    const candidate = [
      { id: 'off-fa', intent: 'clarify', available: true },
      { id: 'query-clarify', intent: 'active_rows', available: true },
      { id: 'same-wrong', intent: 'clarify', available: true },
      { id: 'off', intent: 'handoff_status', available: false },
    ]
    const forward = pairedScores(cases, baseline, candidate)
    assert.deepEqual(forward, pairedScores([...cases].reverse(), [...baseline].reverse(), [...candidate].reverse()))
    assertScores(forward, { total: 5, candidateCorrect: 1, bothWrong: 4, improved: 1, agreed: 1 })
  })

  it('does not mutate inputs or keep state', () => {
    const cases = [{ id: 'a', expectedIntent: 'clarify', note: 'keep' }]
    const baseline = [{ id: 'a', intent: 'active_rows', available: true, n: 1 }]
    const candidate = [{ id: 'a', intent: 'clarify' }]
    const before = structuredClone({ cases, baseline, candidate })
    const first = pairedScores(cases, baseline, candidate)
    pairedScores(
      [{ id: 'b', expectedIntent: 'active_rows' }],
      [{ id: 'b', intent: 'active_rows' }],
      [{ id: 'b', intent: 'clarify', available: false }],
    )
    assert.deepEqual({ cases, baseline, candidate }, before)
    assert.deepEqual(pairedScores(cases, baseline, candidate), first)
    assertScores(first, {
      total: 1, candidateCorrect: 1, improved: 1, baselineFalseAccept: 1,
    })
  })

  it('rejects invalid input and does not echo argument values', () => {
    const id = 'SYNTHETIC_ID_MARKER'
    const intent = 'SYNTHETIC_INTENT_MARKER'
    const extra = 'SYNTHETIC_EXTRA_MARKER'
    const flag = 'SYNTHETIC_BOOL_MARKER'
    const blank = ' \t\n\u00a0'
    const item = { id, expectedIntent: 'clarify' }
    const good = [{ id, intent: 'clarify' }]
    const objectId = { toString() { return 'SYNTHETIC_OBJECT_MARKER' } }
    const checks = [
      [[], null, [], 'cases must be a non-empty array', []],
      [undefined, good, good, 'cases must be a non-empty array', []],
      [null, good, good, 'cases must be a non-empty array', []],
      [{}, good, good, 'cases must be a non-empty array', []],
      [0, good, good, 'cases must be a non-empty array', ['0']],
      [[item], null, good, 'baseline must be an array', []],
      [[item], good, undefined, 'candidate must be an array', []],
      [[item], { id, intent: 'clarify' }, good, 'baseline must be an array', [id]],
      [[null], [], [], 'case entry must be an object', []],
      [[['SYNTHETIC_ARRAY_MARKER']], [], [], 'case entry must be an object', ['SYNTHETIC_ARRAY_MARKER']],
      [[{ expectedIntent: 'clarify' }], [], [], 'case id must be a non-empty string', []],
      [[{ id: '', expectedIntent: 'clarify' }], [], [], 'case id must be a non-empty string', []],
      [[{ id: blank, expectedIntent: 'clarify' }], [], [], 'case id must be a non-empty string', ['\u00a0']],
      [[{ id: 543, expectedIntent: 'clarify' }], [], [], 'case id must be a non-empty string', ['543']],
      [[{ id: objectId, expectedIntent: 'clarify' }], [], [], 'case id must be a non-empty string', ['SYNTHETIC_OBJECT_MARKER']],
      [[{ id, expectedIntent: intent }], [], [], 'case intent is illegal', [id, intent]],
      [[{ id: 'kept', expectedIntent: 'Clarify' }], [], [], 'case intent is illegal', ['Clarify']],
      [[item, { id, expectedIntent: 'active_rows' }], [], [], 'case duplicate id', [id]],
      [[item], [good[0], { id, intent: 'active_rows' }], good, 'baseline duplicate id', [id]],
      [[item], good, [good[0], { id, intent: 'clarify', available: true }], 'candidate duplicate id', [id]],
      [[item], [...good, { id: extra, intent: 'clarify' }], good, 'baseline extra id', [id, extra]],
      [[item], good, [{ id: extra, intent: intent }], 'candidate extra id', [extra, intent]],
      [[item], [null], good, 'baseline entry must be an object', []],
      [[item, undefined], [], [], 'case entry must be an object', []],
      [[item], good, [{ intent: 'clarify' }], 'candidate id must be a non-empty string', []],
      [[item], [{ id: blank, intent: 'clarify' }], good, 'baseline id must be a non-empty string', ['\u00a0']],
      [[item], [{ id: '   ', intent: 'clarify' }], good, 'baseline id must be a non-empty string', []],
      [[item], good, [{ id: '\t', intent: 'clarify' }], 'candidate id must be a non-empty string', []],
      [[item], [{ id, intent, available: false }], good, 'baseline intent is illegal', [intent]],
      [[item], good, [{ id, intent: 'NotAnIntent', available: true }], 'candidate intent is illegal', ['NotAnIntent']],
      [[item], [{ id, intent: 'clarify', available: flag }], good, 'baseline available must be a boolean', [flag]],
      [[item], good, [{ id, intent: 'clarify', available: 0 }], 'candidate available must be a boolean', ['0']],
    ]
    for (const [cases, baseline, candidate, message, secrets] of checks) {
      assertReject(() => pairedScores(cases, baseline, candidate), message, secrets)
    }
    for (const available of ['true', 'false', 1, null, undefined]) {
      assertReject(
        () => pairedScores([item], [{ id, intent: 'clarify', available }], good),
        'baseline available must be a boolean',
        available == null ? ['null', 'undefined'] : [String(available)],
      )
    }
    assertScores(pairedScores(
      [item],
      [{ id, intent: 'clarify', available: false }],
      [{ id, intent: 'unanswered_purchases', available: false }],
    ), { total: 1, bothWrong: 1 })
  })
})
