import assert from 'node:assert/strict'
import { test } from 'node:test'
import { receiptBoundary } from './qian-cross-system-fixture.mjs'
import { verifyPurchaseContextRead, verifyPurchaseDictionaryRead } from './qian-cross-system-browser.mjs'
import { seedBrowserPurchaseFixture } from './qian-cross-system-pull.mjs'
import { deriveTargetBinding } from './stock-preparation-derive-target-binding.mjs'

const runKey = '1234567890abcdef'
const { target } = deriveTargetBinding({ tenantId: 'synthetic', objectId: 'plm_stock_preparation_sandbox_purchase' })
const f = target.fieldIdMap
const [right, root, left] = [1, 2, 3].map(n => `rec_00000000-0000-0000-0000-00000000000${n}`)

// A query double exercises the transaction without starting Postgres or the HTTP harness.
function setup() {
  const stock = { synthetic: true, receiptBoundary, baseId: `base_qian_g4_${runKey}`,
    projectNo: `QIAN-SYN-${runKey}`, sheetId: target.sheetId }
  const fixture = { runKey, target, db: { database: 'qian_g4_000000000000' } }
  const retry = {
    positions: [{ name: 'right', recordId: right }, { name: 'left', recordId: left }],
    purchaseRootRecordId: root,
    records: [right, root, left].map((id, index) => ({
      id, version: 1 + index, data: {
        [f.componentCode]: id === root ? 'QIAN-SYNTHETIC-ROOT' : 'QIAN-SYNTHETIC-BOLT',
        [f.componentName]: 'Synthetic', [f.idempotencyKey]: `machine-key-${index}`,
        [f.projectNo]: stock.projectNo, [f.lastPlmRefreshRunId]: 'writer-run',
      },
    })),
  }
  const locked = structuredClone(retry.records)
  const calls = []
  const patches = new Map()
  async function query(sql, params) {
    calls.push(sql)
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql) || sql.startsWith('SELECT pg_advisory')) return
    if (sql.startsWith('SELECT id, version')) {
      assert.match(sql, /sheet_id=\$1 AND current_database\(\)=\$2 ORDER BY id FOR UPDATE/)
      assert.deepEqual(params, [stock.sheetId, fixture.db.database])
      return { rows: locked }
    }
    if (sql.startsWith('UPDATE meta_fields')) {
      assert.match(sql, /sheet_id=\$1 AND id=\$2 AND type='select' AND property=\$4::jsonb/)
      assert.deepEqual(params.slice(0, 2), [stock.sheetId, f.makeOrBuy])
      assert.deepEqual(JSON.parse(params[3]), { stockPreparation: { ownership: 'human_preserved' } })
      assert.deepEqual(JSON.parse(params[2]), {
        stockPreparation: { ownership: 'human_preserved', optionSource: { type: 'config_info', key: 'make_or_buy' } },
        options: [{ value: '外购' }, { value: '自制' }],
      })
      return { rowCount: 1 }
    }
    if (sql.startsWith('UPDATE meta_records')) {
      assert.match(sql, /sheet_id=\$1 AND id=\$2 AND version=\$3 RETURNING data/)
      const [sheet, id, version, json] = params
      const row = locked.find(item => item.id === id)
      assert.equal(sheet, stock.sheetId)
      assert.equal(version, row.version)
      const patch = JSON.parse(json)
      patches.set(id, patch)
      return { rowCount: 1, rows: [{ data: { ...row.data, ...patch } }] }
    }
    assert.match(sql, /^INSERT INTO record_permissions/)
    assert.deepEqual(params, [stock.sheetId, right, `qian-g4-restricted-${runKey}`])
    return { rowCount: 1 }
  }
  const seed = (q = query) => seedBrowserPurchaseFixture(q, stock, fixture, retry)
  return { stock, retry, locked, calls, patches, query, seed }
}

test('two purchases are unfinished, only the root is unanswered, and updates stay in three human columns', async () => {
  const { retry, calls, patches, seed } = setup()
  const proof = structuredClone(retry)
  await seed()
  assert.deepEqual(retry, proof)
  assert.equal(patches.size, 3)
  assert.deepEqual(patches.get(root), { [f.makeOrBuy]: '外购', [f.procurementDone]: false })
  assert.deepEqual(patches.get(left), { [f.makeOrBuy]: '外购', [f.procurementDone]: false, [f.procurementReply]: 'Synthetic left reply' })
  assert.deepEqual(patches.get(right), { [f.makeOrBuy]: '自制', [f.procurementDone]: true, [f.procurementReply]: 'Synthetic right reply' })
  assert.equal(calls.filter(sql => sql.startsWith('UPDATE meta_fields')).length, 1)
  assert.equal(calls.filter(sql => sql.startsWith('INSERT INTO record_permissions')).length, 1)
  assert.equal(calls.at(-1), 'COMMIT')
})

async function purchaseReference() {
  const { stock, locked, retry, patches, seed } = setup()
  await seed()
  Object.assign(stock, { viewId: 'entry', positions: retry.positions, purchaseRootRecordId: root })
  const before = {
    rows: new Map(locked.map(row => [row.id, { version: row.version, data: { ...row.data, ...patches.get(row.id) } }])),
    option: f.makeOrBuy, project: f.projectNo, reply: f.procurementReply, done: f.procurementDone,
    code: f.componentCode, name: f.componentName, viewName: 'Stock entry',
  }
  return { stock, before }
}

test('dictionary discovery requests one row and binds the option and project fields to the ordinary grid', async () => {
  const { stock, before } = await purchaseReference()
  const params = { sheetId: stock.sheetId, viewId: stock.viewId, assistant: 'true', offset: '0', limit: '1' }
  const view = {
    id: stock.sheetId, view: { id: stock.viewId, sheetId: stock.sheetId, name: before.viewName }, rows: [{ id: left }],
    fields: [{ id: f.makeOrBuy, options: [{ value: '外购' }, { value: '自制' }] }],
    meta: { stockPreparationProcurementFields: f, permissions: { viewPermissions: { entry: { canAccess: true, canConfigure: false } } } },
  }
  const check = (query = {}, data = {}) => verifyPurchaseDictionaryRead(new URLSearchParams({ ...params, ...query }),
    { ...view, ...data }, stock, before)
  assert.equal(check(), false)
  for (const bad of [{ viewId: 'other' }, { assistant: 'false' }, { limit: '200' }, { offset: '200' }, { search: 'unrelated' }]) {
    assert.throws(() => check(bad), { code: 'PURCHASE_DICTIONARY_MISMATCH' })
  }
  for (const bad of [{ id: 'other' }, { meta: {} }, { rows: [{ id: 'other' }] }, { rows: [{ id: left }, { id: right }] },
    { fields: [] }, { meta: { ...view.meta, stockPreparationProcurementFields: { ...f, projectNo: f.componentCode } } }]) {
    assert.throws(() => check({}, bad), { code: 'PURCHASE_DICTIONARY_MISMATCH' })
  }
})

test('each project query must bind the original fields, status, all three grid identities and exact single evidence', async () => {
  const { stock, before } = await purchaseReference()
  const scope = { sheetId: stock.sheetId, viewId: stock.viewId, projectNo: stock.projectNo }
  for (const intent of ['unanswered_purchases', 'unanswered_unfinished_purchases']) {
    const combined = intent === 'unanswered_unfinished_purchases'
    const body = { ...scope, projectFieldId: f.projectNo, fieldId: f.makeOrBuy, purchaseOption: '外购', intent, filters: {} }
    const row = { id: root, group: combined ? 'unanswered_unfinished' : 'unanswered',
      label: 'Synthetic · QIAN-SYNTHETIC-ROOT', manual: false, replyDate: null }
    const result = { ...scope, viewName: before.viewName, reviewed: 3, matched: 1, distinctMaterials: null,
      truncated: false, canCreateFollowUp: true, canSaveView: !combined, rows: [row] }
    const check = (patch = {}, response = {}, snapshot = before) =>
      verifyPurchaseContextRead({ ...body, ...patch }, { ...result, ...response }, stock, snapshot, intent, true)
    check()
    const mismatch = { code: 'PURCHASE_CONTEXT_SCOPE_MISMATCH' }
    for (const wrong of [{ viewId: 'other' }, { sheetId: 'other' }, { projectNo: 'other' }]) {
      assert.throws(() => check(wrong), mismatch)
      assert.throws(() => check({}, wrong), mismatch)
    }
    for (const bad of [{ fieldId: f.componentCode }, { purchaseOption: '自制' }, { projectFieldId: f.componentCode },
      { intent: 'all_purchases' }, { filters: { supplier: 'other' } }, { limit: 200 }]) {
      assert.throws(() => check(bad), mismatch)
    }
    for (const bad of [{ matched: 2 }, { reviewed: 2 }, { truncated: true }, { rows: [] }, { rows: [row, row] },
      { rows: [{ ...row, id: left }] }, { rows: [{ ...row, group: 'unknown_reply' }] }, { rows: [{ ...row, label: 'other' }] },
      { canCreateFollowUp: false }, { canSaveView: combined }, { distinctMaterials: 1 }, { viewName: 'other' }]) {
      assert.throws(() => check({}, bad), mismatch)
    }
    const changed = structuredClone(before)
    changed.rows.set('other', changed.rows.get(right))
    changed.rows.delete(right)
    assert.throws(() => check({}, {}, changed), mismatch)
    const stale = structuredClone(before)
    stale.rows.get(left).data[f.procurementReply] = ''
    assert.throws(() => check({}, {}, stale), mismatch)
  }
})

test('a foreign target or child substituted for the root is rejected before any query', async () => {
  for (const alter of [
    ctx => { ctx.stock.sheetId = 'foreign-sheet' },
    ctx => { ctx.retry.purchaseRootRecordId = left },
    ctx => { ctx.retry.records[1].data[f.componentCode] = 'QIAN-SYNTHETIC-BOLT' },
  ]) {
    const ctx = setup()
    alter(ctx)
    await assert.rejects(ctx.seed(), { code: 'SYNTHETIC_PURCHASE_SCOPE_REQUIRED' })
    assert.deepEqual(ctx.calls, [])
  }
})

test('a stale proof, extra row or pre-existing human value aborts before updating the dictionary', async () => {
  for (const alter of [
    ctx => { ctx.locked[1].version++ },
    ctx => { ctx.locked.push(structuredClone(ctx.locked[0])) },
    ctx => { ctx.locked[2].data[f.procurementReply] = ctx.retry.records[2].data[f.procurementReply] = 'existing' },
    ctx => { ctx.locked[0].data[f.makeOrBuy] = ctx.retry.records[0].data[f.makeOrBuy] = '自制' },
    ctx => { ctx.locked[1].data[f.procurementDone] = ctx.retry.records[1].data[f.procurementDone] = false },
    ctx => { ctx.locked[0].data[f.procurementDone] = ctx.retry.records[0].data[f.procurementDone] = true },
  ]) {
    const ctx = setup()
    alter(ctx)
    await assert.rejects(ctx.seed(), { code: 'SYNTHETIC_PURCHASE_ROWS_CHANGED' })
    assert.equal(ctx.calls.some(sql => sql.startsWith('UPDATE')), false)
    assert.equal(ctx.calls.at(-1), 'ROLLBACK')
  }
})

test('dictionary mismatch, machine-cell drift and ACL failure each roll back the entire fixture', async () => {
  for (const [statement, code] of [
    ['UPDATE meta_fields', 'SYNTHETIC_PURCHASE_DICTIONARY_MISMATCH'],
    ['UPDATE meta_records', 'SYNTHETIC_PURCHASE_ROW_MISMATCH'],
    ['INSERT INTO record_permissions', 'SYNTHETIC_BROWSER_ACL_SETUP_FAILED'],
  ]) {
    const ctx = setup()
    await assert.rejects(ctx.seed(async (sql, params) => {
      const result = await ctx.query(sql, params)
      if (sql.startsWith(statement)) {
        if (result.rows) delete result.rows[0].data[f.idempotencyKey]
        else result.rowCount = 0
      }
      return result
    }), { code })
    assert.equal(ctx.calls.at(-1), 'ROLLBACK')
    assert.equal(ctx.calls.includes('COMMIT'), false)
  }
})
