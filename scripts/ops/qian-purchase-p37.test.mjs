import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { require as load } from 'tsx/cjs/api'
import { routeFreshBoard } from './qian-nlu-score.mjs'

const read = name => load('../../apps/web/src/services/integration/stockPreparation/' + name + '.ts', import.meta.url)
const { routeBoardQuestion } = read('boardAssistant')
const { parsePurchaseQuery } = read('purchaseQueryLanguage')
const { nextPurchaseRead } = read('purchaseConversation')
const fixture = readFileSync(new URL('./fixtures/qian-p37-fresh.json', import.meta.url))
const rows = JSON.parse(fixture)

test('P3.7 keeps the original questions, contexts and expectations together', () => {
  assert.equal(createHash('sha256').update(fixture).digest('hex'), '3f91f00021127c6bad2c56819c6a7e88f4559e6dead803f84b0d23a13b495f92')
  assert.equal(rows.length, 100)
  assert.equal(new Set(rows.map(row => row.id)).size, 100)
  assert.equal(new Set(rows.map(row => row.question)).size, 100)
})

test('new purchases preserve intent, presentation, dates and grouping through follow-ups', () => {
  let reads = 0
  for (const row of rows) {
    let route
    if (row.turn) {
      const previous = { intent: 'all_purchases', history: [], showCount: false, filters: row.prior }
      const board = routeBoardQuestion(row.turn)
      const command = board.kind === 'command' ? board.command : parsePurchaseQuery(row.turn, true)
      assert(command && (typeof command === 'string' || command.kind === 'refine'), row.id)
      route = nextPurchaseRead(previous, command, false)
    } else {
      route = routeFreshBoard(row.question)
    }
    if (!row.board && row.expectedIntent === 'clarify') {
      assert(!route || route.intent === 'clarify', row.id)
      continue
    }
    assert.equal(route?.intent, row.board?.intent ?? row.expectedIntent, row.id)
    assert.deepEqual(route.filters ?? {}, row.board?.filters ?? {}, row.id)
    if (row.request) assert.equal(route.showCount, row.request === 'count', row.id)
    reads++
  }
  assert.equal(reads, 90)
})

