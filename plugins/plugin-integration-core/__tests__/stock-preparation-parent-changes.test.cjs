'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const F = require('./support/stock-preparation-continuation-fixtures.cjs')
const { createRecordsApi, createInMemoryProjectWriteLock } = require('./support/stock-preparation-project-write-lock-kit.cjs')
const { sheetWriteScopeKey } = require('../lib/stock-preparation-project-write-lock.cjs')
const { STOCK_PREPARATION_MAIN_TABLE_TEMPLATE: template } = require('../lib/stock-preparation-templates.cjs')
const { applyStockPreparationPlan } = require('../lib/stock-preparation-apply-writer.cjs')
const { __internals: { readExistingStockPreparationRows, expectedRecordsOf } } = require('../lib/stock-preparation-table-actions.cjs')
const { deriveParentChanges } = require('../lib/stock-preparation-parent-changes.cjs')
const { EXISTING_ROW_RECORD_REF: REF } = require('../lib/stock-preparation-conflict-planner.cjs')

const projectNo = F.PROJECT_NO
const target = {
  objectId: template.objectId, sheetId: 'synthetic-sheet',
  fieldIdMap: Object.fromEntries(template.fields.map(field => [field.id, 'test_' + field.id])),
}

async function expand(parents, usage = 1, extra = false) {
  const roots = ['A', 'B', 'C', 'D']
  const children = roots.map(part => ({ part, usage: 1 }))
  if (extra) children.push({ part: 'Y', usage: 1 })
  return F.expand(F.project({
    orders: [{ part: 'R', qty: 1 }],
    parts: [...roots, 'R', 'X', 'Y'].map(id => F.part(id, 'Drawing-' + id, 'Name-' + id)),
    boms: { R: children, ...Object.fromEntries(parents.map(p => [p, [{ part: 'X', usage }]])) },
  }))
}

// Use the real expansion, planner, writer and project-scoped reader. The fake
// records host mirrors the projection of the transactional revision history.
function sheet(beforeWrite) {
  const { recordsApi } = createRecordsApi({ hostFence: false, beforeWrite })
  const history = []
  const rows = () => readExistingStockPreparationRows(recordsApi, target, projectNo)
  const database = {
    async query(sql, params) {
      const [sheetId, ids, project, key, active, run, at, decision, scope] = params
      assert.equal(sheetId, target.sheetId)
      assert.equal(scope, projectNo)
      assert.match(sql, /sheet_id = \$1 AND record_id = ANY/)
      return history.filter(r => ids.includes(r.id) && r.snapshot[project] === scope).map(r => ({
        id: r.id, version: r.version, action: r.action, source: r.source, writtenAt: r.writtenAt, changedFields: Object.keys(r.patch),
        idempotencyKey: r.snapshot[key], active: r.snapshot[active], lastPlmRefreshRunId: r.patch[run],
        lastPlmRefreshAt: r.patch[at], lastPlmRefreshDecision: r.patch[decision],
      }))
    },
  }
  let ready = false
  const read = async () => deriveParentChanges({ database, projectNo, target, rows: await rows(), ready })
  const part = async parent => (await rows()).find(row => row.componentSourceId === 'X' && row.parentSourceId === parent)
  for (const method of ['createRecord', 'patchRecord']) {
    const write = recordsApi[method]
    recordsApi[method] = async input => {
      const r = await write(input)
      history.unshift({
        id: r.id, version: r.version, action: method === 'createRecord' ? 'create' : 'update',
        source: input.source || 'plugin', patch: input.changes || input.data, snapshot: r.data,
      })
      return r
    }
  }
  async function edit(parent, values, source = 'rest') {
    const row = await part(parent)
    await recordsApi.patchRecord({
      sheetId: target.sheetId, recordId: row[REF].id, source,
      changes: Object.fromEntries(Object.entries(values).map(([k, v]) => [target.fieldIdMap[k], v])),
    })
  }
  let tick = 0
  async function plan(parents, { pilot, large, usage, extra } = {}) {
    const expansion = await expand(parents, usage, extra)
    const planned = F.plan(expansion, await rows(), {
      plannedAt: new Date(Date.parse(F.PLANNED_AT) + tick++).toISOString(),
      runId: large ? 'large-bom:fixture' : 'table-action:fixture',
      preserveReparentedPrepFields: !large,
      ...(pilot ? { continuation: F.continuationInput({ demandEvidence: expansion.demandEvidence }) } : {}),
    })
    assert.equal(planned.valid, true)
    assert.equal(planned.counts.manual_confirm, 0)
    assert.notEqual(planned.suspended, true)
    return planned
  }
  async function apply(plan, failed = 0) {
    const result = await applyStockPreparationPlan({ plan, permission: 'write', target, recordsApi })
    ready = result.status === 'succeeded'
    assert.equal(result.counts.failed, failed, JSON.stringify(result.errors))
    return result
  }
  const pull = async (...args) => apply(await plan(...args))
  return { history, read, part, rows, edit, plan, apply, pull }
}

for (const pilot of [false, true]) {
  test((pilot ? 'pilot child' : 'ordinary apply') + ' moves only after commit and leaves unrelated work ready', async () => {
    const s = sheet()
    await s.pull(['A'])
    await s.edit('A', { notes: 'schedule', procurementReply: 'sent', leadTimeDays: 0, warehouseDone: false })
    const move = await s.plan(['B'], { pilot, extra: true })
    assert.deepEqual(await s.read(), [])
    await s.apply(move)
    assert.ok((await s.rows()).some(row => row.componentSourceId === 'Y'))
    const [pair] = await s.read()
    assert.deepEqual(pair.item, {
      kind: 'choice', oldParents: ['Drawing-A Name-A'], newParents: ['Drawing-B Name-B'],
      partNumber: 'Drawing-X', partName: 'Name-X', fields: ['leadTimeDays', 'notes', 'procurementReply', 'warehouseDone'],
    })
    assert.equal(pair.source.active, false)
    assert.equal(pair.source.notes, 'schedule')
    assert.equal(pair.destination.notes, undefined)
    assert.equal(pair.destination.leadTimeDays, undefined)
    await s.pull(['B'], { extra: true })
    assert.deepEqual((await s.read()).map(p => p.binding), [pair.binding])
    await s.pull(['B'], { extra: true, usage: 2 })
    const [restamped] = await s.read()
    assert.notEqual(restamped.source.lastPlmRefreshAt, restamped.destination.lastPlmRefreshAt)
    assert.equal(restamped.item.kind, 'choice')
    assert.equal(restamped.binding.moveId, pair.binding.moveId)
    assert.ok(restamped.binding.targetVersion > pair.binding.targetVersion)
  })
}

test('large chunks need both committed transitions with the same stamp', async () => {
  const s = sheet()
  await s.pull(['A'])
  await s.edit('A', { notes: 'old' })
  const plan = await s.plan(['B'], { large: true })
  const chunk = type => s.apply({ ...plan, decisions: plan.decisions.filter(d => d.decision === type) })
  await chunk('add')
  assert.deepEqual(await s.read(), [])
  await chunk('inactive')
  assert.equal((await s.read())[0].item.kind, 'choice')
})

test('A → B → A → B reuses both rows but each move gets its own decision and respects existing entries', async () => {
  const s = sheet()
  await s.pull(['A'])
  await s.edit('A', { notes: 'keep A' })
  await s.pull(['B'])
  const [first] = await s.read()
  await s.edit('B', { procurementReply: 'reply', notes: 'keep B' })
  assert.deepEqual((await s.read())[0].fields, [])
  await s.pull(['A'])
  const [back] = await s.read()
  assert.equal(back.item.kind, 'choice')
  assert.equal(back.destination.lastPlmRefreshDecision, 'update')
  assert.deepEqual(back.fields, ['procurementReply'])
  assert.equal(back.destination.notes, 'keep A')
  assert.equal(back.binding.targetId, first.binding.sourceId)
  assert.equal(back.binding.sourceId, first.binding.targetId)
  await s.pull(['A'], { usage: 3 })
  assert.equal((await s.read())[0].binding.moveId, back.binding.moveId)
  await s.edit('A', { warehouseConfirmation: 'ready' })
  await s.pull(['B'])
  const [again] = await s.read()
  assert.deepEqual(again.fields, ['warehouseConfirmation'])
  assert.equal(new Set([first, back, again].map(p => p.binding.moveId)).size, 3)
})

test('a skipped second position needs an unbroken earlier history and a complete pull', async () => {
  const s = sheet()
  await s.pull(['A', 'C'])
  await s.edit('A', { notes: 'keep' })
  await s.pull(['A', 'C'], { usage: 2 })
  const ref = (await s.part('C'))[REF]
  await s.pull(['B', 'C'], { usage: 2 })
  assert.deepEqual((await s.part('C'))[REF], ref)
  const [pair] = await s.read()
  assert.equal(pair.item.kind, 'choice')
  assert.deepEqual(pair.item.newParents, ['Drawing-B Name-B'])
  const latest = s.history.find(r => r.id === ref.id)
  latest.writtenAt = new Date(pair.source.lastPlmRefreshAt)
  assert.equal((await s.read())[0].item.kind, 'check')
  latest.writtenAt = new Date(latest.writtenAt.getTime() - 1)
  assert.equal((await s.read())[0].item.kind, 'choice')
  const prior = s.history.find(r => r.id === ref.id && r.version === 1)
  s.history.splice(s.history.indexOf(prior), 1)
  assert.equal((await s.read())[0].item.kind, 'check')
})

test('a later edit and pull leave the same history for a skipped and a refused retirement', async () => {
  async function history(refused) {
    let other
    const s = sheet((method, input) => {
      if (refused && method === 'patchRecord' && input.changes.test_active === false && input.recordId === other) throw new Error('refused')
    })
    await s.pull(['A', 'D'])
    other = (await s.part('D'))[REF].id
    await s.edit('A', { notes: 'first' })
    await s.edit('D', { notes: 'second' })
    s.history[0].writtenAt = new Date(F.PLANNED_AT)
    await s.apply(await s.plan(refused ? ['B'] : ['B', 'D']), refused ? 1 : 0)
    assert.equal((await s.read())[0].item.kind, refused ? 'check' : 'choice')
    await s.edit('D', { notes: 'later' })
    s.history[0].writtenAt = new Date(Date.parse(F.PLANNED_AT) + 2)
    await s.pull(['B', 'D'], { usage: 2 })
    assert.equal((await s.read())[0].item.kind, 'check')
    return s.history.filter(r => r.snapshot.test_componentSourceId === 'X')
  }
  assert.deepEqual(await history(false), await history(true))
})

test('an unchanged second position is neither a move nor a second destination, even when restamped', async () => {
  const s = sheet()
  await s.pull(['A', 'C'])
  await s.edit('A', { notes: 'old' })
  await s.pull(['A', 'C'], { usage: 2 })
  assert.deepEqual(await s.read(), [])
  await s.pull(['B', 'C'], { usage: 3 })
  const [pair] = await s.read()
  assert.equal(pair.item.kind, 'choice')
  assert.deepEqual(pair.item.newParents, ['Drawing-B Name-B'])
  await s.pull(['B', 'C'], { usage: 4 })
  assert.equal((await s.read())[0].item.kind, 'choice')
  const c = (await s.part('C'))[REF]
  const revisions = s.history.filter(r => r.id === c.id)
  assert.equal(revisions.length, 4)
  s.history.splice(s.history.indexOf(revisions[3]), 1)
  // Versions 2 and 3 still prove C stayed live when A moved. Losing v2
  // removes that proof even though the latest update is still present.
  assert.equal((await s.read())[0].item.kind, 'choice')
  s.history.splice(s.history.indexOf(revisions[2]), 1)
  assert.equal((await s.read())[0].item.kind, 'check')
  const removed = sheet()
  await removed.pull(['A', 'C'])
  await removed.edit('A', { notes: 'old' })
  await removed.pull(['C'], { usage: 2 })
  assert.deepEqual(await removed.read(), [])
  await removed.pull(['C', 'D'])
  const [later] = await removed.read()
  assert.equal(later.item.kind, 'check')
  assert.deepEqual(later.item.newParents, ['Drawing-D Name-D'])
})

test('a missing ADD created by the next pull only offers a check, even after another restamp', async () => {
  let refuse = true
  const s = sheet((method, input) => {
    if (refuse && method === 'createRecord' && input.data.test_parentSourceId === 'B') throw new Error('refused')
  })
  await s.pull(['A'])
  await s.edit('A', { notes: 'keep' })
  await s.apply(await s.plan(['B']), 1)
  assert.deepEqual(await s.read(), [])
  refuse = false
  await s.pull(['B'])
  await s.pull(['B'], { usage: 2 })
  const [pair] = await s.read()
  assert.equal(pair.item.kind, 'check')
  assert.deepEqual(pair.item.oldParents, ['Drawing-A Name-A'])
  assert.deepEqual(pair.item.newParents, ['Drawing-B Name-B'])
})

test('an older unanswered retirement still competes for a destination after its ADD was refused', async () => {
  let refuse = true
  const s = sheet((method, input) => {
    if (refuse && method === 'createRecord' && input.data.test_parentSourceId === 'B') throw new Error('refused')
  })
  await s.pull(['A', 'D'])
  await s.edit('A', { notes: 'first' })
  await s.edit('D', { notes: 'second' })
  await s.apply(await s.plan(['A', 'B']), 1)
  refuse = false
  await s.pull(['B'])
  const pairs = await s.read()
  assert.deepEqual(pairs.map(p => p.source.parentSourceId).sort(), ['A', 'D'])
  assert.deepEqual(pairs.map(p => p.item.kind), ['check', 'check'])
})

test('when the unanswered target moves again, list only possible later positions and clear once filled', async () => {
  const s = sheet()
  await s.pull(['A', 'C'])
  await s.edit('A', { notes: 'keep' })
  await s.pull(['B', 'C'])
  await s.pull(['A', 'C'])
  await s.pull(['B', 'C'])
  await s.pull(['C', 'D'])
  const [later] = await s.read()
  assert.equal(later.item.kind, 'check')
  assert.deepEqual(later.item.oldParents, ['Drawing-A Name-A'])
  assert.deepEqual(later.item.newParents, ['Drawing-D Name-D'])
  await s.pull(['B', 'C', 'D'])
  const [several] = await s.read()
  assert.equal(several.item.kind, 'manual')
  assert.equal(several.binding.otherTargets.length, 1)
  assert.deepEqual(several.item.newParents.sort(), ['Drawing-B Name-B', 'Drawing-D Name-D'])
  await s.edit('B', { notes: 'entered' })
  await s.edit('D', { notes: 'entered' })
  assert.deepEqual(await s.read(), [])
})

for (const failed of ['retirement', 'revival']) {
  test('a failed ' + failed + ' cannot make a pair unique, even after later successful pulls', async () => {
    let locked
    const s = sheet((method, input) => {
      if (method === 'patchRecord' && input.recordId === locked) throw new Error('row locked')
    })
    await s.pull(['A', 'D'])
    await s.edit('A', { notes: 'first' })
    await s.edit('D', { notes: 'second' })
    if (failed === 'revival') await s.pull(['A'])
    locked = (await s.part('D'))[REF].id
    const result = await s.apply(await s.plan(failed === 'revival' ? ['B', 'D'] : ['B']), 1)
    assert.equal(result.status, 'partial')
    assert.equal((await s.part('D')).active, failed === 'retirement')
    assert.equal((await s.read())[0].item.kind, 'check')
    locked = undefined
    await s.pull(['B', 'D'], { usage: 2 })
    assert.equal((await s.read())[0].item.kind, 'check')
    await s.pull(['B'])
    assert.equal((await s.read())[0].item.kind, 'check')
  })
}

test('retaining only ten revisions cannot erase a second destination from the original move', async () => {
  const s = sheet()
  await s.pull(['A'])
  await s.edit('A', { notes: 'old' })
  await s.pull(['B', 'C'])
  for (let i = 0; i < 9; ++i) await s.edit('C', { notes: 'edit ' + i })
  await s.pull(['B'])
  assert.equal((await s.read())[0].item.kind, 'manual')
  const ref = (await s.part('C'))[REF]
  const retained = s.history.filter(r => r.id === ref.id)
  assert.equal(retained.length, 11)
  s.history.splice(s.history.indexOf(retained[10]), 1)
  assert.equal((await s.read())[0].item.kind, 'check')
})

for (const [before, after] of [[['A'], ['B', 'C']], [['A', 'D'], ['B']], [['A', 'D'], ['B', 'C']]]) {
  test('manual only for ' + before.join('/') + ' → ' + after.join('/') + ', including a blank source or filled target', async () => {
    const s = sheet()
    await s.pull(before)
    await s.edit('A', { notes: 'old' })
    await s.pull(after)
    if (after.length > 1) await s.edit('C', { notes: 'taken' })
    const items = await s.read()
    assert.equal(items.length, 1)
    assert.equal(items[0].item.kind, 'manual')
    assert.equal(items[0].binding, undefined)
    if (after.length > 1) {
      await s.pull(['B'])
      assert.equal((await s.read())[0].item.kind, 'manual')
    }
  })
}

test('blank, whitespace and machine-only entries do not propose a copy, nor do fully filled targets', async () => {
  const s = sheet()
  await s.pull(['A'])
  await s.edit('A', { notes: '  ', issueConfirmDate: '2026-12-20' })
  await s.pull(['B'])
  assert.deepEqual(await s.read(), [])
  await s.edit('A', { notes: 'note', procurementReply: 'reply' })
  await s.edit('B', { notes: 'already here' })
  const [partial] = await s.read()
  assert.deepEqual(partial.fields, ['procurementReply', 'issueConfirmDate'])
  assert.ok(partial.item.fields.includes('notes'))
  await s.edit('B', { procurementReply: 'also filled' })
  assert.deepEqual((await s.read())[0].fields, [])
})

test('untrusted, missing or inconsistent activation evidence cannot authorize copying', async () => {
  const s = sheet()
  await s.pull(['A'])
  await s.edit('A', { notes: 'old' })
  await s.pull(['B'])
  const rev = s.history.find(r => r.patch.test_lastPlmRefreshDecision === 'add')
  const stamp = rev.patch.test_lastPlmRefreshAt
  rev.patch.test_lastPlmRefreshAt = F.PLANNED_AT
  assert.deepEqual(await s.read(), [])
  rev.patch.test_lastPlmRefreshAt = stamp
  rev.source = 'rest'
  assert.equal((await s.read())[0].item.kind, 'check')
  rev.source = 'plugin'
  await s.edit('B', { procurementDone: false })
  s.history.splice(s.history.indexOf(rev), 1)
  assert.equal((await s.read())[0].item.kind, 'check')
})

test('a nested path retaining its immediate parent is excluded and the five inherited cells stay filled', async () => {
  const prior = await F.firstPullSheet()
  const exp = await F.expand(F.secondPullSource())
  const prep = { materialType: 'steel', blankType: 'plate', stockPreparationStatus: 'ready', demandDate: '2026-12-31', leadTimeDays: 0 }
  for (const row of prior) Object.assign(row, { ...prep, notes: 'old' })
  const { lock, db } = createInMemoryProjectWriteLock()
  const { sheetId } = target
  const { recordsApi } = createRecordsApi({
    lockDb: db,
    existing: prior.map(row => ({
      ...row[REF], sheetId, data: Object.fromEntries(Object.entries(row).map(([k, v]) => [target.fieldIdMap[k], v])),
    })),
  })
  const replaced = new Set()
  recordsApi.replaceStockPreparationRecord = async ({ predecessorId, predecessorChanges, expectedVersion, data, writeFence }) => {
    replaced.add(predecessorId)
    await recordsApi.patchRecord({ sheetId, recordId: predecessorId, expectedVersion, changes: predecessorChanges, writeFence })
    return recordsApi.createRecord({ sheetId, data, writeFence })
  }
  const read = () => readExistingStockPreparationRows(recordsApi, target, projectNo)
  const existingRows = await read()
  const plan = F.plan(exp, existingRows, { preserveReparentedPrepFields: true, plannedAt: '2026-12-29T06:00:00.000Z' })
  const result = await lock.withProjectWriteLease(sheetWriteScopeKey(sheetId), { purpose: 'small_apply' }, writeFence =>
    applyStockPreparationPlan({ plan, permission: 'write', target, recordsApi, writeFence, expectedRecords: expectedRecordsOf({ plan, existingRows }) }))
  assert.equal(result.status, 'succeeded', JSON.stringify(result.errors))
  assert.deepEqual(replaced, new Set(existingRows.map(row => row[REF].id)))
  const rows = await read()
  for (const old of prior) {
    const successor = rows.find(r => r.active && r.componentSourceId === old.componentSourceId)
    assert.ok(successor && successor.idempotencyKey !== old.idempotencyKey)
    for (const [key, value] of Object.entries(prep)) assert.equal(successor[key], value, key)
    assert.equal(successor.notes, undefined)
  }
  const queried = []
  const database = { async query(_sql, [, ids]) { queried.push(...ids); return [] } }
  const pairs = await deriveParentChanges({ rows, target, projectNo, database })
  assert.equal(pairs.length, 1)
  assert.deepEqual(queried.sort(), [pairs[0].binding.sourceId, pairs[0].binding.targetId].sort())
  assert.equal(pairs[0].source.componentSourceId, 'S-001')
  assert.deepEqual(pairs[0].fields, ['notes'])
  assert.deepEqual(pairs[0].item.oldParents, [''])
})
