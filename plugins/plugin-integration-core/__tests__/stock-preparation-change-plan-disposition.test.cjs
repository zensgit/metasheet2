'use strict'

// Synthetic, in-memory only. Exercise the same template, PLM writer, physical column mapping,
// planner and private read as a project pull. No HTTP, database, live connector or file fixtures.
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { applyStockPreparationPlan } = require('../lib/stock-preparation-apply-writer.cjs')
const { __internals: { makeIdempotencyKey } } = require('../lib/stock-preparation-bom-expansion.cjs')
const { planStockPreparationConflicts, __internals: { stableFingerprint } } = require('../lib/stock-preparation-conflict-planner.cjs')
const { __internals: { expectedKeyForTokens } } = require('../lib/stock-preparation-continuation-pairing.cjs')
const { holdSetFingerprintOf } = require('../lib/stock-preparation-continuation-store.cjs')
const { readChangePlanCurrent } = require('../lib/stock-preparation-refresh-decisions.cjs')
const { __internals: { readExistingStockPreparationRows } } = require('../lib/stock-preparation-table-actions.cjs')
const { STOCK_PREPARATION_MAIN_TABLE_TEMPLATE: template, HUMAN_PRESERVED_FIELD_IDS } = require('../lib/stock-preparation-templates.cjs')

const scope = { tenantId: 'syn-tenant', projectNo: 'syn-project', sheetId: 'syn-sheet' }
const { projectNo, sheetId } = scope
const extension = { fieldId: 'ext_synNote', property: { stockPreparation: { ownership: 'human_preserved', extension: true } } }
const unexpected = () => assert.fail('Unexpected store or sheet operation')

async function fixture({
  pack = [], initial = {}, unmapped = {}, count = 1, evidence = true, next = { sourceVersion: 'B' }, prepare,
} = {}) {
  const fieldIdMap = Object.fromEntries([...template.fields.map(field => field.id), ...pack.map(field => field.fieldId)]
    .map(id => [id, 'physical_' + id]))
  const target = { objectId: template.objectId, sheetId, fieldIdMap }
  const sheet = []
  const recordsApi = {
    queryRecords: ({ filters, offset, limit }) => sheet
      .filter(row => Object.entries(filters).every(([id, value]) => row.data[id] === value))
      .slice(offset, offset + limit),
    createRecord({ data }) {
      const row = { id: 'syn-record-' + sheet.length, version: 1, data }
      sheet.push(row)
      return row
    },
    patchRecord: unexpected,
  }
  const readSheetRows = () => readExistingStockPreparationRows(recordsApi, target, projectNo)
  const expandedRows = Array.from({ length: count }, (_, index) => {
    const componentSourceId = 'syn-component-' + index
    return {
      projectNo, componentSourceId, path: JSON.stringify([componentSourceId]),
      idempotencyKey: expectedKeyForTokens(projectNo, [componentSourceId]),
      componentName: 'Part', componentCode: 'C', material: 'M', sourceVersion: 'A',
      componentSpec: 'S', rawQuantity: 2, totalQuantity: 2, active: true,
    }
  })
  const options = { template, installedFieldProperties: pack, runId: 'syn-run', plannedAt: '2026-01-01T00:00:00.000Z' }
  if (prepare) prepare(expandedRows, options)
  const add = planStockPreparationConflicts({ ...options, expandedRows, existingRows: [] })
  await applyStockPreparationPlan({ ...options, plan: add, target, permission: 'write', recordsApi })
  assert.equal(sheet.length, count)
  const change = (cells) => {
    for (const [id, value] of Object.entries(cells)) sheet[0].data[fieldIdMap[id] || id] = value
  }
  change(initial)
  Object.assign(sheet[0].data, unmapped)
  const plan = planStockPreparationConflicts({
    ...options, expandedRows: expandedRows.map(row => ({ ...row, ...next })), existingRows: await readSheetRows(),
    continuation: {
      projectNo, pilot: true, storeState: 'ok', continuations: [], members: [], persistedHolds: [], specSlotDeclared: true,
      sourceIdentity: { externalSystemId: 'syn-source', sourceScopeDigest: 'syn-scope', readPlanDigest: 'syn-read' },
      demandEvidence: evidence ? { completeness: { status: 'complete' }, observations: [] } : null,
    },
  })
  const holds = plan.holds.map((hold, index) => ({ ...hold, status: 'open', id: 'syn-hold-' + index }))
  const audit = []
  const ctx = {
    scope, actorId: 'syn-actor', action: { template, target }, installedFieldProperties: pack, readSheetRows,
    store: { readHold: unexpected, readContinuation: unexpected, readChangePlan: unexpected },
    receipts: { record: unexpected }, audit: { append: entry => audit.push(entry) },
    consult: {
      ok: true, pilot: { enabled: true }, continuations: [], executions: [], changePlans: [], holds,
      lock: { state: { leaseLive: false, leaseHeld: false }, generation: { leaseId: null } },
      state: { holdSetFingerprint: holdSetFingerprintOf(holds.map(h => h.fingerprint)), lastComputationSourceContentDigest: 'syn-content' },
    },
  }
  const read = async (query) => (await readChangePlanCurrent(ctx, query)).proposal
  const check = async () => (await read()).records[0].dispositionCheck
  return { sheet, fieldIdMap, change, holds, ctx, audit, read, check }
}

test('an ordinary PLM add has no human defaults, and a clean, current change can be classified', async () => {
  const { sheet, fieldIdMap, read, audit } = await fixture()
  for (const id of HUMAN_PRESERVED_FIELD_IDS) assert.equal(Object.hasOwn(sheet[0].data, fieldIdMap[id]), false)
  const page = await read()
  assert.equal(page.records[0].dispositionCheck, 'verified')
  assert.deepEqual(page.records[0].humanColumnsPresent, Object.fromEntries(HUMAN_PRESERVED_FIELD_IDS.map(id => [id, false])))
  assert.deepEqual(page.records[0].fields, { sourceVersion: { before: 'A', after: 'B' } })
  assert.doesNotMatch(JSON.stringify(audit), /dispositionCheck|syn-record|humanColumnsPresent/)
  const quantity = await fixture({ next: { totalQuantity: 5 } })
  assert.equal(await quantity.check(), 'verified', 'evidence eligibility does not resolve the quantity decision')
})

test('every human column, explicit false and zero, a cleared observation and an issue confirmation stay manual', async () => {
  const { change, check } = await fixture()
  for (const id of HUMAN_PRESERVED_FIELD_IDS) {
    change({ [id]: id.endsWith('Done') ? false : id === 'leadTimeDays' ? 0 : 'private-cell' })
    assert.equal(await check(), 'manual', id)
    change({ [id]: null })
  }
  change({ issueConfirmDate: '2026-01-01' })
  assert.equal(await check(), 'manual')
  const cleared = await fixture({ initial: { stockPreparationStatus: 'private-status' } })
  cleared.change({ stockPreparationStatus: null })
  assert.equal(await cleared.check(), 'manual')
})

test('strict live ownership protects both old and newly entered extension values without exposing the fields', async () => {
  const f = await fixture({ pack: [extension] })
  const before = await f.read()
  assert.equal(before.records[0].dispositionCheck, 'verified')
  f.change({ ext_synNote: 'private-after' })
  const after = await f.read()
  assert.equal(after.records[0].dispositionCheck, 'manual')
  assert.deepEqual(after, { ...before, records: [{ ...before.records[0], dispositionCheck: 'manual' }] })
  assert.doesNotMatch(JSON.stringify([after, f.audit]), /ext_synNote|private-after/)
  const filled = await fixture({ pack: [extension], initial: { ext_synNote: 'private-before' } })
  assert.equal(filled.holds[0].detail.humanColumnsPresent.ext_synNote, true)
  assert.equal(await filled.check(), 'manual')
  const added = await fixture()
  added.ctx.installedFieldProperties = [extension]
  added.change({ physical_ext_synNote: 'private-new' })
  assert.equal(await added.check(), 'manual')
})

test('two physical cells for one logical field require manual review without changing the plan or exposing cells', async () => {
  const clean = await fixture({ initial: { notes: null }, count: 2 })
  const shadow = await fixture({ initial: { notes: 'private-old' }, unmapped: { notes: null }, count: 2 })
  assert.equal(shadow.holds[0].detail.humanColumnsPresent.notes, false)
  assert.deepEqual(shadow.holds, clean.holds, 'legacy planner still sees the last cell')
  const before = await clean.read()
  const after = await shadow.read()
  assert.deepEqual(after.records.map(record => record.dispositionCheck), ['manual', 'verified'])
  assert.deepEqual(after, { ...before, records: [{ ...before.records[0], dispositionCheck: 'manual' }, before.records[1]] })
  assert.deepEqual(shadow.audit, clean.audit)
  assert.doesNotMatch(JSON.stringify([after, shadow.audit]), /private-old|physical_notes|ambiguousFields/)

  // The same collision can appear after planning, in either key order and even for equal values.
  clean.sheet[0].data = { notes: 'private-new', ...clean.sheet[0].data }
  assert.equal(await clean.check(), 'manual')
  assert.doesNotMatch(JSON.stringify([await clean.read(), clean.audit]), /private-new|physical_notes|ambiguousFields/)
  const machine = await fixture({ unmapped: { sourceVersion: 'A' } })
  assert.equal(await machine.check(), 'manual')
  const installed = await fixture({ pack: [extension], initial: { ext_synNote: false }, unmapped: { ext_synNote: null } })
  assert.equal(await installed.check(), 'manual')
})

test('resolved duplicate keys keep their full identity while their base must still match the live path', async () => {
  const twins = await fixture({ count: 2, prepare(rows, options) {
    const path = ['parent', rows[0].componentSourceId]
    rows[0].parentSourceId = 'parent'
    rows[0].path = JSON.stringify(path)
    rows[0].idempotencyKey = expectedKeyForTokens(projectNo, path)
    rows[0].sortLine = 1
    rows[1] = { ...rows[0], sortLine: 2 }
    options.duplicatePolicyReview = {
      conflictType: 'duplicate_expanded_key',
      selectedPolicies: [{ fingerprint: stableFingerprint(rows[0].idempotencyKey), policy: 'keep_multiple_rows', scope: 'table_scope' }],
    }
  } })
  const { records } = await twins.read()
  assert.equal(records.length, 2)
  assert.notEqual(records[0].key, records[1].key)
  for (const record of records) {
    assert.match(record.key, /::duplicate:sortLine:sha16:[0-9a-f]{16}$/)
    assert.equal(record.dispositionCheck, 'verified')
  }
  twins.change({ path: '["parent","other"]', componentSourceId: 'other' })
  assert.deepEqual((await twins.read()).records.map(record => record.dispositionCheck), ['manual', 'verified'])
  twins.change({ path: '["parent","syn-component-0"]', componentSourceId: 'syn-component-0', idempotencyKey: records[1].key })
  assert.deepEqual((await twins.read()).records.map(record => record.dispositionCheck), ['manual', 'manual'])
  const malformed = await fixture({ prepare([row]) { row.idempotencyKey += '::duplicate:sortLine:invalid' } })
  assert.equal(await malformed.check(), 'manual')
})

test('a named relationship still matches its exact held key and the complete live ancestry', async () => {
  const named = configs => fixture({ prepare([row]) {
    const path = ['grandparent', 'parent', row.componentSourceId]
    row.parentSourceId = 'parent'
    row.path = JSON.stringify(path)
    row.sourceRelationship = { id: 'syn-relation', config: 'second' }
    row.idempotencyKey = makeIdempotencyKey(projectNo, row.componentSourceId, row.parentSourceId, path, configs)
  } })
  const item = await named(['first::duplicate:config', 'second'])
  assert.equal(await item.check(), 'verified')
  item.change({ path: '["other","parent","syn-component-0"]' })
  assert.equal(await item.check(), 'manual')
  for (const invalid of [['second'], [' ', 'second'], ['first', 2]]) {
    assert.equal(await (await named(invalid)).check(), 'manual')
  }
})

test('a stale or ambiguous live binding stays manual, including duplicates outside the requested page', async () => {
  for (const mutate of [
    f => f.change({ idempotencyKey: 'other-key' }), f => f.change({ projectNo: 'other-project' }),
    f => f.change({ active: false }), f => f.change({ sourceVersion: 'moved' }),
    f => f.change({ path: '["other"]' }), f => f.change({ parentSourceId: 'other' }),
    f => f.change({ path: '["other"]', componentSourceId: 'other' }),
    f => f.change({ path: '["new-parent","syn-component-0"]', parentSourceId: 'new-parent' }),
    f => f.change({ totalQuantity: null }), f => f.change({ unmappedPhysical: 'private' }),
    f => { f.sheet[0].version++ }, f => { delete f.sheet[0].version },
    f => { f.sheet.push({ ...f.sheet[0], id: 'same-key' }) },
    f => {
      const original = f.sheet[0]
      f.sheet.unshift({ ...original, data: { ...original.data, [f.fieldIdMap.idempotencyKey]: 'different-key' } })
    },
    f => { f.sheet.shift() },
  ]) {
    const f = await fixture({ count: 2 })
    mutate(f)
    const record = (await f.read({ recordLimit: 1 })).records[0]
    assert.equal(record.dispositionCheck, 'manual', String(mutate))
    const nextPage = await f.read({ recordLimit: 1, recordCursor: 1 })
    assert.equal(nextPage.records[0].dispositionCheck, 'verified', 'independent record unaffected')
  }
})

test('every change on the row needs a typed pair and a current baseline, even beside a valid revision', async () => {
  for (const after of [null, false, [], 8, ' ', ' S ']) {
    const f = await fixture({ next: { sourceVersion: 'B', componentSpec: after } })
    const record = (await f.read()).records[0]
    assert.deepEqual(Object.keys(record.fields).sort(), ['componentSpec', 'sourceVersion'])
    assert.equal(record.dispositionCheck, 'manual')
  }
  const f = await fixture({ next: { sourceVersion: 'B', componentSpec: 'new' } })
  assert.equal(await f.check(), 'verified')
  f.change({ componentSpec: 'changed again' })
  assert.equal(await f.check(), 'manual')
})

test('a prior confirmed or written plan never acquires a current suggestion', async () => {
  const f = await fixture()
  const { dispositionCheck, humanColumnsPresent, present, ...record } = (await f.read()).records[0]
  assert.equal(dispositionCheck, 'verified')
  for (const status of ['confirmed', 'written']) {
    const header = { id: 'syn-plan', status }
    f.ctx.consult.changePlans = [header]
    f.ctx.store.readChangePlan = () => ({ ...header, recordSet: [record], recordCount: 1 })
    f.ctx.receipts.record = () => ({ id: 'syn-receipt' })
    const page = await readChangePlanCurrent(f.ctx)
    const prior = page.current[status].records[0]
    assert.equal(Object.hasOwn(prior, 'dispositionCheck'), false)
    assert.equal(prior.present, present)
    assert.deepEqual(prior.humanColumnsPresent, humanColumnsPresent)
  }
})

test('old or incomplete evidence cannot authorize a lighter suggestion or change the private plan', async () => {
  const missing = await fixture({ evidence: false })
  assert.ok(missing.holds.some(hold => hold.kind === 'candidate_incomplete_evidence'))
  assert.equal((await missing.read()).blocked, null, 'the existing confirmation contract is unchanged')
  assert.equal(await missing.check(), 'manual')
  for (const mutate of [
    f => { delete f.ctx.installedFieldProperties },
    f => { f.ctx.installedFieldProperties = [extension, extension] },
    f => { f.ctx.installedFieldProperties = [{ fieldId: 'ext_unknown', property: {} }] },
    f => { delete f.fieldIdMap.stockPreparationStatus },
    f => { f.fieldIdMap.notes = f.fieldIdMap.stockPreparationStatus },
    f => { delete f.holds[0].detail.humanColumnsPresent.warehouseDone },
    f => { delete f.holds[0].detail.recordVersion },
    f => { f.holds[0].detail.humanColumnsPresent.notes = 'false' },
    f => { f.holds[0].detail.reason = 'reviewed_content_moved' },
  ]) {
    const f = await fixture()
    const before = await f.read()
    mutate(f)
    const after = await f.read()
    assert.equal(after.records[0].dispositionCheck, 'manual', String(mutate))
    assert.equal(after.planFingerprint, before.planFingerprint)
  }
})
