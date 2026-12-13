import assert from 'node:assert/strict'
import test from 'node:test'
import { evaluateFresh, readFresh, scoreFresh } from './qian-purchase-fresh-eval.mjs'

test('independent prompts cover both languages and separate counting from listing', () => {
  const { rows, audit, smoke } = readFresh()
  for (const [set, perRequest, clarify] of [[rows, 4, 8], [audit, 3, 4], [smoke, 3, 4]]) {
    assert.equal(set.length, 2 * (4 * perRequest + clarify))
    for (const language of ['zh', 'en']) {
      const group = set.filter(row => row.language === language)
      assert.equal(group.filter(row => row.expectedIntent === 'clarify' && row.request === null).length, clarify)
      for (const intent of ['unanswered_purchases', 'unfinished_purchases']) {
        for (const request of ['count', 'list']) {
          assert.equal(group.filter(row => row.expectedIntent === intent && row.request === request).length, perRequest)
        }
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
  const { fresh, audit, smoke, priorBoundaries, priorFalseAccepts } = evaluateFresh()
  assert.equal(priorBoundaries, 110)
  assert.deepEqual(priorFalseAccepts, [])
  for (const [set, minimum, counts] of [[fresh, 30, 16], [audit, 23, 12], [smoke, 20, 10]]) {
    assert.deepEqual(set.wrong, [])
    assert.deepEqual(set.falseAccepts, [])
    assert.ok(set.correct >= minimum, 'purchase reads regressed')
    assert.ok(set.byRequest.count.correct >= counts, 'purchase counts regressed')
  }
})
