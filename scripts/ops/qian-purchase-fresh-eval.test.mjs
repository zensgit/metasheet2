import assert from 'node:assert/strict'
import test from 'node:test'
import { evaluateFresh, readFresh, scoreFresh } from './qian-purchase-fresh-eval.mjs'

test('independent prompts cover both languages and separate counting from listing', () => {
  const { rows, audit } = readFresh()
  assert.equal(rows.length, 48)
  assert.equal(audit.length, 32)
  for (const language of ['zh', 'en']) {
    const group = rows.filter(row => row.language === language)
    const recheck = audit.filter(row => row.language === language)
    assert.equal(group.filter(row => row.expectedIntent === 'clarify' && row.request === null).length, 8)
    assert.equal(recheck.filter(row => row.expectedIntent === 'clarify' && row.request === null).length, 4)
    for (const intent of ['unanswered_purchases', 'unfinished_purchases']) {
      for (const request of ['count', 'list']) {
        assert.equal(group.filter(row => row.expectedIntent === intent && row.request === request).length, 4)
        assert.equal(recheck.filter(row => row.expectedIntent === intent && row.request === request).length, 3)
      }
    }
  }
})

test('checks the secondary purchase parser and scores both intent and presentation', () => {
  const count = { expectedIntent: 'unanswered_purchases', language: 'en', request: 'count' }
  const result = scoreFresh([
    { ...count, id: 'list', question: 'Which purchases have no reply?' },
    { ...count, id: 'other', question: 'How many purchases are unfinished?' },
    { ...count, id: 'defer', question: 'Tell me more' },
    { id: 'query', expectedIntent: 'clarify', question: '供应商“星河”，未完成的外购件有几条？' },
    { id: 'command', expectedIntent: 'clarify', question: 'Undo last filter' },
    { id: 'invalid', expectedIntent: 'clarify', question: '回复日期为2026-02-30的采购有哪些？' },
  ])
  assert.deepEqual(result.wrong, ['list', 'other'])
  assert.deepEqual(result.falseAccepts, ['query', 'command'])
  assert.deepEqual(result.deferred, ['defer'])
  assert.equal(result.correct, 0)
})

test('no wrong answers or false accepts on the independent set and prior boundaries', () => {
  const { fresh, audit, priorBoundaries, priorFalseAccepts } = evaluateFresh()
  assert.equal(priorBoundaries, 110)
  assert.deepEqual(priorFalseAccepts, [])
  assert.deepEqual(fresh.wrong, [])
  assert.deepEqual(fresh.falseAccepts, [])
  assert.equal(fresh.boundaries, 16)
  assert.equal(fresh.supported, 32)
  assert.ok(fresh.correct >= 30, 'purchase reads regressed on the first set')
  assert.equal(fresh.byRequest.count.correct, 16)
  assert.deepEqual(audit.wrong, [])
  assert.deepEqual(audit.falseAccepts, [])
  assert.equal(audit.supported, 24)
  assert.equal(audit.boundaries, 8)
  assert.ok(audit.correct >= 23, 'purchase reads regressed on the second set')
  assert.equal(audit.byRequest.count.correct, 12)
})
