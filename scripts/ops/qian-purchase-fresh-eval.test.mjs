import assert from 'node:assert/strict'
import test from 'node:test'
import { evaluateFresh, readFresh, scoreFresh } from './qian-purchase-fresh-eval.mjs'

test('independent prompts cover both languages and separate counting from listing', () => {
  const { rows, audit, smoke, english, recheck, spot, office } = readFresh()
  const both = ['zh', 'en']
  for (const [set, perRequest, clarify, languages] of [
    [rows, 4, 8, both], [audit, 3, 4, both], [smoke, 3, 4, both],
    [english, 8, 16, ['en']], [recheck, 6, 8, ['en']], [spot, 4, 8, ['en']],
    [office, 8, 16, ['en']],
  ]) {
    assert.equal(set.length, languages.length * (4 * perRequest + clarify))
    for (const language of languages) {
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

test('transfer labels follow the existing supplier reply convention from probe-041 and blind-054', () => {
  const { transfer } = readFresh()
  assert.equal(transfer.length, 48)
  assert.ok(transfer.every(row => row.language === 'en'))
  const group = (intent, request) => transfer.filter(row => row.expectedIntent === intent && row.request === request)
  assert.equal(group('clarify', null).length, 15)
  assert.equal(group('unanswered_purchases', 'list').length, 9)
  assert.equal(group('unanswered_purchases', 'count').length, 8)
  assert.equal(group('unfinished_purchases', 'list').length, 8)
  assert.equal(group('unfinished_purchases', 'count').length, 8)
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
  const { fresh, audit, smoke, english, recheck, spot, transfer, office, priorBoundaries, priorReads, priorFalseAccepts } = evaluateFresh()
  assert.equal(priorBoundaries, 109)
  assert.equal(priorReads.supported, 1)
  assert.equal(priorReads.correct, 1)
  assert.deepEqual(priorFalseAccepts, [])
  assert.ok(!smoke.deferred.includes('smoke-029'))
  for (const [set, minimum, counts] of [
    [fresh, 31, 16], [audit, 24, 12], [smoke, 24, 12],
    [english, 31, 15], [recheck, 23, 12], [spot, 16, 8],
    [transfer, 26, 12], [office, 17, 7],
  ]) {
    assert.deepEqual(set.wrong, [])
    assert.deepEqual(set.falseAccepts, [])
    assert.ok(set.correct >= minimum, 'purchase reads regressed')
    assert.ok(set.byRequest.count.correct >= counts, 'purchase counts regressed')
  }
})

test('board-only reads require exact filters and keep intent-only expectations intact', () => {
  const { boundaries, smoke } = readFresh()
  const rows = [boundaries.find(row => row.id === 'check-041'), smoke.find(row => row.id === 'smoke-029')]
  assert.equal(scoreFresh(rows).correct, 2)
  assert.ok(rows.every(row => row.expectedIntent === 'clarify'))
  const wrong = scoreFresh([
    { ...rows[0], expectedIntent: 'unfinished_purchases', request: 'list', filters: {} },
    { ...rows[1], expectedIntent: 'all_purchases', request: 'list', filters: { deliveryWindow: 'nextWeek' } },
  ])
  assert.deepEqual(wrong.wrong, ['check-041', 'smoke-029'])
})
