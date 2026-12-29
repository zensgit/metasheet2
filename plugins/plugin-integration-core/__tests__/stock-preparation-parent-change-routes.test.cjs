'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const harness = require('./support/stock-preparation-project-sheet-harness.cjs')
const kit = require('./support/stock-preparation-project-write-lock-kit.cjs')
const { __internals: { makeIdempotencyKey, makePath } } = require('../lib/stock-preparation-bom-expansion.cjs')
const { OBJECT_ID, FIELD_IDS, reconcileConfirmationDecisions } = require('../lib/stock-preparation-confirmation-decisions.cjs')
const { PROJECT_TARGET_PULL_CODE_WRITE_UNFINISHED } = require('../lib/stock-preparation-project-target-store.cjs')
const { sheetWriteScopeKey } = require('../lib/stock-preparation-project-write-lock.cjs')
const { STOCK_PREP_ADMIN, STOCK_PREP_OPERATE, STOCK_PREP_PULL, STOCK_PREP_READ } = require('../lib/stock-preparation-workbench-access.cjs')

const tenantId = 'synthetic-move'
const projectNo = 'MOVE-01'
const admin = { id: 'first', tenantId, roles: ['admin'] }
const colleague = { id: 'second', tenantId, permissions: ['integration:admin'] }
const puller = { id: 'puller', tenantId, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL] }
const holds = '/api/integration/stock-preparation/projects/:projectNo/refresh/holds'
const carry = '/api/integration/stock-preparation/carry/confirm'
const note = 'synthetic old note'

function position(parent, active) {
  const path = ['R', parent, 'X']
  return {
    projectNo, componentSourceId: 'X', parentSourceId: parent, path: makePath(path),
    idempotencyKey: makeIdempotencyKey(projectNo, 'X', parent, path),
    componentCode: 'X-01', componentName: 'Bracket', parentComponentCode: parent + '-01',
    depth: 2, totalQuantity: 1, active,
    lastPlmRefreshRunId: 'run-move-01', lastPlmRefreshAt: '2026-12-29T05:31:10.123Z',
    lastPlmRefreshDecision: active ? 'add' : 'inactive',
    lastPlmConflictSummary: active ? '' : JSON.stringify({ type: 'missing_from_plm' }),
  }
}

function mount(t, carryPolicy) {
  const hooks = {}
  const { lock, db } = kit.createInMemoryProjectWriteLock()
  const h = harness.mountProjectSheetRoutes({
    tenantId, projectNo,
    configExtras: carryPolicy ? { stockPreparationTableActions: [kit.goldenAction({ carryPolicy })] } : {},
    serviceExtras: {
      stockPreparationProjectWriteLock: {
        ...lock,
        withProjectWriteLease(scope, options, run) {
          return lock.withProjectWriteLease(scope, options, guard => {
            hooks.onLease?.()
            return run(guard)
          })
        },
      },
    },
  })
  t.after(h.restore)
  const { sheetId, objectId } = h.seedRegistryRow()
  harness.seedObject(h.provisioning, h.staging, OBJECT_ID, FIELD_IDS)
  const ledgerId = h.provisioning.getObjectSheetId(h.staging, OBJECT_ID)
  const field = key => h.provisioning.getFieldId(h.staging, objectId, key)
  const data = cells => Object.fromEntries(Object.entries(cells).map(([k, v]) => [field(k), v]))
  const fake = kit.createRecordsApi({
    lockDb: db,
    existing: [
      { id: 'old', sheetId, version: 2, data: data({
        ...position('A', false), notes: note, leadTimeDays: 0, procurementReply: 'old reply', issueConfirmDate: '2026-12-18',
      }) },
      { id: 'new', sheetId, version: 1, data: data({ ...position('B', true), procurementReply: 'new reply' }) },
    ],
    async beforeWrite(method, input) {
      await hooks.beforeWrite?.(method, input)
      if (method === 'patchRecord') {
        const current = fake.rows.find(row => row.sheetId === input.sheetId && row.id === input.recordId)
        if (input.expectedVersion !== current.version) throw Object.assign(new Error('version changed'), { code: 'VERSION_CONFLICT' })
      }
    },
  })
  h.context.api.multitable.records = fake.recordsApi
  const ledger = () => fake.rows.filter(row => row.sheetId === ledgerId).map(row => Object.fromEntries(
    FIELD_IDS.map(key => [key, row.data[h.provisioning.getFieldId(h.staging, OBJECT_ID, key)]]),
  ))
  const read = (user = admin, query = { parentChanges: 'true' }) =>
    harness.call(h.routes, 'GET', holds, { user, query, params: { projectNo } })
  const page = async user => ok(await read(user))
  const answer = (binding, answer, user = admin) =>
    harness.call(h.routes, 'POST', carry, { user, body: { parentChange: { projectNo, ...binding, answer } } })
  const [source, target] = fake.rows
  return { ...h, ...fake, hooks, sheetId, ledgerId, field, data, ledger, read, page, answer, source, target }
}

function ok(res) {
  assert.equal(res.statusCode, 200, JSON.stringify(res.body))
  return res.body.data
}

async function choice(h) {
  const { canAnswer, items } = await h.page()
  assert.equal(canAnswer, true)
  assert.equal(items.length, 1)
  assert.equal(items[0].kind, 'choice')
  const { moveId, ...versions } = items[0].binding
  assert.ok(moveId)
  assert.deepEqual(versions, { sourceId: 'old', sourceVersion: 2, targetId: 'new', targetVersion: 1 })
  return items[0].binding
}

function recorded(h, answer, phase = 'done') {
  const rows = h.ledger()
  assert.equal(rows.length, 1)
  const row = rows[0]
  assert.equal(row.projectNo, projectNo)
  assert.equal(row.conflictType, 'parent_change')
  assert.equal(row.status, 'confirmed')
  assert.equal(row.resolutionAction, answer)
  assert.equal(row.resolvedAuxValue, phase)
  assert.equal(row.confirmedBy, admin.id)
  assert.ok(Number.isFinite(Date.parse(row.confirmedAt)))
  assert.equal(JSON.stringify(rows).includes(note), false)
  return row.confirmedAt
}

// Project just the activation and retirement facts a revision read returns.
function withHistory(h) {
  const history = []
  function capture(row, changedFields) {
    const value = field => row.data[h.field(field)]
    history.unshift({
      id: row.id, version: row.version, action: row.version === 1 ? 'create' : 'update', source: 'plugin',
      idempotencyKey: value('idempotencyKey'), active: value('active'),
      lastPlmRefreshRunId: value('lastPlmRefreshRunId'), lastPlmRefreshAt: value('lastPlmRefreshAt'),
      lastPlmRefreshDecision: value('lastPlmRefreshDecision'), changedFields,
    })
  }
  capture({ ...h.source, version: 1, data: h.data({ ...position('A', true), lastPlmRefreshAt: '2026-12-28T00:00:00.000Z' }) }, ['active'])
  capture(h.source, ['active'])
  capture(h.target, ['active'])
  const patchRecord = h.recordsApi.patchRecord
  h.recordsApi.patchRecord = async input => {
    const updated = await patchRecord(input)
    if (input.sheetId === h.sheetId) capture(updated, Object.keys(input.changes))
    return updated
  }
  h.context.api.database = { async query() { return history } }
  return (row, patch) => {
    Object.assign(row.data, h.data(patch))
    row.version++
    capture(row, Object.keys(patch).map(h.field))
  }
}

test('answers stay closed on a restamp and a return to the same two record ids asks anew', async t => {
  const h = mount(t)
  const change = withHistory(h)
  const first = await choice(h)
  ok(await h.answer(first, 'leave'))
  change(h.target, { totalQuantity: 4, lastPlmRefreshAt: '2026-12-29T05:32:00.001Z', lastPlmRefreshDecision: 'update' })
  assert.deepEqual((await h.page()).items, [])
  function move(from, to, at) {
    change(from, {
      active: false, lastPlmRefreshAt: at, lastPlmRefreshDecision: 'inactive',
      lastPlmConflictSummary: JSON.stringify({ type: 'missing_from_plm' }),
    })
    change(to, {
      active: true, lastPlmRefreshAt: at, lastPlmRefreshDecision: 'update',
      lastPlmConflictSummary: JSON.stringify({ type: 'plm_system_refresh', changedFields: ['active'] }),
    })
  }
  change(h.target, { warehouseDone: false })
  move(h.target, h.source, '2026-12-29T05:33:00.001Z')
  const back = (await h.page()).items[0].binding
  assert.equal(back.sourceId, first.targetId)
  assert.equal((await h.answer(first, 'copy')).statusCode, 409)
  ok(await h.answer(back, 'copy', colleague))
  assert.equal(h.source.data[h.field('warehouseDone')], false)
  assert.equal(h.source.data[h.field('procurementReply')], 'old reply')
  move(h.source, h.target, '2026-12-29T05:34:00.001Z')
  const again = (await h.page()).items[0].binding
  assert.notEqual(again.moveId, first.moveId)
  assert.equal(again.sourceId, first.sourceId)
  ok(await h.answer(again, 'copy'))
  assert.deepEqual(h.ledger().map(r => [r.resolutionAction, r.confirmedBy]), [
    ['leave', admin.id], ['copy', colleague.id], ['copy', admin.id],
  ])
})

test('an interrupted answer survives a later quantity refresh and retries against the new displayed version', async t => {
  const h = mount(t)
  const change = withHistory(h)
  const binding = await choice(h)
  h.hooks.beforeWrite = (method, input) => {
    if (input.sheetId === h.sheetId) throw new Error('pause')
  }
  assert.ok((await h.answer(binding, 'copy')).statusCode >= 400)
  const at = recorded(h, 'copy', 'applying')
  delete h.hooks.beforeWrite
  change(h.target, { totalQuantity: 3, lastPlmRefreshAt: '2026-12-29T05:35:00.001Z', lastPlmRefreshDecision: 'update' })
  const [item] = (await h.page()).items
  assert.equal(item.kind, 'retry')
  assert.equal(item.binding.targetVersion, 2)
  assert.equal((await h.answer(binding, 'copy')).statusCode, 409)
  assert.equal((await h.answer(item.binding, 'leave')).statusCode, 409)
  ok(await h.answer(item.binding, 'copy', colleague))
  assert.equal(recorded(h, 'copy'), at)
  assert.equal(h.target.data[h.field('notes')], note)
  assert.equal(h.target.data[h.field('totalQuantity')], 3)
})

test('the ordinary project page lists moves separately from holds and reports who can answer', async t => {
  const h = mount(t)
  const original = ok(await h.read(puller, {}))
  assert.equal(original.refresh.status, 'not_governed')
  assert.equal(original.parentChangesAvailable, true)
  assert.deepEqual(original.page.holds, [])
  const binding = await choice(h)
  for (const user of [puller, { ...puller, permissions: [STOCK_PREP_ADMIN] }]) {
    const res = await h.read(user)
    assert.equal(res.headers['Cache-Control'], 'private, no-store')
    const page = ok(res)
    assert.equal(page.canAnswer, false)
    assert.equal(page.items.length, 1)
    const item = page.items[0]
    assert.equal(item.partNumber, 'X-01')
    assert.equal(item.partName, 'Bracket')
    assert.deepEqual(item.oldParents, ['A-01'])
    assert.deepEqual(item.newParents, ['B-01'])
    assert.ok(item.fields.includes('notes') && item.fields.includes('procurementReply'))
    assert.equal(JSON.stringify(page).includes(note), false)
    for (const answer of ['copy', 'leave']) assert.equal((await h.answer(binding, answer, user)).statusCode, 403)
  }
  assert.equal((await h.read({ ...puller, permissions: [STOCK_PREP_READ] })).statusCode, 403)
  assert.equal(h.refresh.stepFourRowCount(), 0)
  assert.deepEqual(h.writes(), [])
})

for (const answer of ['copy', 'leave']) {
  test(answer + ' preserves existing values and records one durable answer across repeats and later pulls', async t => {
    const h = mount(t)
    if (answer === 'copy') Object.assign(h.registryRows()[0], {
      pilot_enabled_at: new Date('2026-12-01T00:00:00Z'), pilot_enabled_by: admin.id, pilot_readiness_version: 1,
    })
    const before = harness.clone(h.rows)
    const binding = await choice(h)
    assert.deepEqual(h.rows, before)
    const result = ok(await h.answer(binding, answer))
    assert.equal(result.answer, answer)
    assert.equal(result.completed, true)
    const at = recorded(h, answer)
    assert.deepEqual(h.source, before[0])
    const patches = h.writes().filter(([, input]) => input.sheetId === h.sheetId)
    if (answer === 'copy') {
      assert.equal(patches.length, 1)
      assert.equal(patches[0][1].expectedVersion, 1)
      assert.deepEqual(patches[0][1].changes, h.data({ notes: note, leadTimeDays: 0, issueConfirmDate: '2026-12-18' }))
      assert.equal(h.target.data[h.field('procurementReply')], 'new reply')
    } else {
      assert.deepEqual(patches, [])
      assert.deepEqual(h.target, before[1])
    }
    assert.equal(h.fences.length, h.writes().length)
    for (const [, fence] of h.fences) assert.equal(fence.scopeKey, sheetWriteScopeKey(h.sheetId))
    assert.equal(JSON.stringify(h.auditAppends).includes(note), false)
    const count = h.writes().length
    assert.equal(ok(await h.answer(binding, answer, colleague)).completed, true)
    assert.equal((await h.answer(binding, answer === 'copy' ? 'leave' : 'copy', colleague)).statusCode, 409)
    assert.equal(recorded(h, answer), at)
    assert.equal(h.writes().length, count)
    assert.deepEqual((await h.page()).items, [])
    Object.assign(h.target.data, h.data({
      lastPlmRefreshRunId: 'later', lastPlmRefreshAt: '2026-12-30T09:00:00.001Z', lastPlmRefreshDecision: 'update',
    }))
    h.target.version++
    assert.deepEqual((await h.page()).items, [])
  })
}

for (const row of ['source', 'target']) {
  test('a changed ' + row + ' version under the lease rejects both choices without any writes', async t => {
    const h = mount(t)
    const binding = await choice(h)
    h.hooks.onLease = () => { h[row].version++ }
    for (const answer of ['copy', 'leave']) assert.equal((await h.answer(binding, answer)).statusCode, 409)
    assert.deepEqual(h.writes(), [])
  })

  test('K2 rechecks the ' + row + ' version before saving an answer', async t => {
    const h = mount(t)
    const binding = await choice(h)
    const query = h.recordsApi.queryRecords
    const key = h.field('idempotencyKey')
    h.recordsApi.queryRecords = input => {
      if (input.filters?.[key] === h[row].data[key]) h[row].version++
      return query(input)
    }
    const res = await h.answer(binding, 'copy')
    assert.equal(res.statusCode, 409)
    assert.equal(res.body.error.code, 'PARENT_CHANGE_STALE')
    assert.deepEqual(h.writes(), [])
  })
}

test('a decision binds the two records and the move and requires positive versions', async t => {
  const h = mount(t)
  const binding = await choice(h)
  for (const edit of [{ sourceId: 'wrong' }, { targetId: 'wrong' }, { moveId: 'wrong' }, { sourceVersion: 0 }, { targetVersion: undefined }]) {
    const res = await h.answer({ ...binding, ...edit }, 'copy')
    assert.ok([400, 409, 422].includes(res.statusCode), JSON.stringify(res.body))
  }
  h.hooks.onLease = () => {
    h.rows.push({ ...h.target, id: 'other', data: h.data(position('C', true)) })
  }
  assert.equal((await h.answer(binding, 'copy')).statusCode, 409)
  assert.deepEqual(h.writes(), [])
})

test('archive between the initial lookup and the lease prevents any decision', async t => {
  const h = mount(t)
  const binding = await choice(h)
  h.hooks.onLease = () => Object.assign(h.registryRows()[0], { status: 'archived', archived_at: new Date(), archived_by: admin.id })
  const res = await h.answer(binding, 'leave')
  assert.equal(res.statusCode, 409)
  assert.equal(res.body.error.code, 'STOCK_PREPARATION_PROJECT_ARCHIVED')
  const page = await h.page()
  assert.equal(page.archived, true)
  assert.equal(page.canAnswer, false)
  assert.deepEqual(h.writes(), [])
})

test('an unfinished chunk can still add positions, so no decision is possible until it finishes', async t => {
  const h = mount(t)
  const binding = await choice(h)
  h.hooks.onLease = () => Object.assign(h.registryRows()[0], {
    last_pull_at: new Date(), last_pull_outcome: 'failed', last_pull_code: PROJECT_TARGET_PULL_CODE_WRITE_UNFINISHED,
  })
  assert.equal((await h.answer(binding, 'copy')).statusCode, 409)
  const page = await h.page()
  assert.equal(page.unfinished, true)
  assert.deepEqual(page.items, [])
  assert.deepEqual(h.writes(), [])
})

test('missing ledger, full target and no entries never offer a fresh decision', async t => {
  const h = mount(t)
  const binding = await choice(h)
  h.provisioning.objects.delete(h.staging + '/' + OBJECT_ID)
  const [item] = (await h.page()).items
  assert.equal(item.kind, 'unavailable')
  assert.equal(item.binding, undefined)
  assert.equal((await h.answer(binding, 'copy')).statusCode, 409)
  Object.assign(h.target.data, h.data({ notes: 'taken', leadTimeDays: 5 }))
  assert.deepEqual((await h.page()).items, [])
  Object.assign(h.source.data, h.data({ notes: '', procurementReply: null, leadTimeDays: null }))
  assert.deepEqual((await h.page()).items, [])
  assert.deepEqual(h.writes(), [])
})

test('two people choosing at once can record only one answer', async t => {
  const h = mount(t)
  const binding = await choice(h)
  let second
  h.hooks.beforeWrite = async method => {
    if (method !== 'createRecord') return
    delete h.hooks.beforeWrite
    second = await h.answer(binding, 'leave', colleague)
  }
  assert.equal(ok(await h.answer(binding, 'copy')).completed, true)
  assert.equal(second.statusCode, 409)
  assert.equal(second.body.error.code, 'STOCK_PREP_PROJECT_WRITE_LOCKED')
  assert.equal((await h.answer(binding, 'leave', colleague)).statusCode, 409)
  recorded(h, 'copy')
})

test('a refused ledger insert leaves the row untouched and both choices available', async t => {
  const h = mount(t)
  const binding = await choice(h)
  h.hooks.beforeWrite = method => { if (method === 'createRecord') throw new Error('insert refused') }
  assert.ok((await h.answer(binding, 'copy')).statusCode >= 400)
  assert.deepEqual(h.ledger(), [])
  assert.equal(h.target.version, 1)
  assert.deepEqual(await choice(h), binding)
  delete h.hooks.beforeWrite
  ok(await h.answer(binding, 'leave'))
  recorded(h, 'leave')
})

test('a user edit after the answer is recorded wins the conditional target patch', async t => {
  const h = mount(t)
  const binding = await choice(h)
  h.hooks.beforeWrite = (method, input) => {
    if (method === 'patchRecord' && input.sheetId === h.sheetId) {
      delete h.hooks.beforeWrite
      h.target.version++
      h.target.data[h.field('notes')] = 'someone edited this'
    }
  }
  const result = await h.answer(binding, 'copy')
  assert.ok(result.statusCode >= 400 || result.body.data.completed === false)
  recorded(h, 'copy', 'applying')
  assert.equal(h.target.data[h.field('notes')], 'someone edited this')
  assert.equal(h.target.data[h.field('leadTimeDays')], undefined)
  assert.equal((await h.answer(binding, 'leave')).statusCode, 409)
})

for (const afterPatch of [false, true]) {
  test('retry after interruption ' + (afterPatch ? 'after' : 'before') + ' copying preserves the original person, time and single patch', async t => {
    const h = mount(t)
    const binding = await choice(h)
    h.hooks.beforeWrite = (method, input) => {
      if (method === 'patchRecord' && input.sheetId === (afterPatch ? h.ledgerId : h.sheetId)) {
        delete h.hooks.beforeWrite
        throw new Error('interrupted')
      }
    }
    const failed = await h.answer(binding, 'copy')
    assert.ok(failed.statusCode >= 400 || failed.body.data.completed === false)
    const at = recorded(h, 'copy', 'applying')
    assert.equal(h.target.version, afterPatch ? 2 : 1)
    await reconcileConfirmationDecisions({
      recordsApi: h.recordsApi, provisioning: h.provisioning, targetProjectId: h.staging, permission: 'admin',
      projectNo, plan: { decisions: [] }, sourceRevision: 'later-preview',
      reconcileLease: { async acquire() { return { held: true } }, async renew() { return true }, async release() {} },
    })
    assert.equal(recorded(h, 'copy', 'applying'), at)
    const { items } = await h.page()
    assert.equal(items.length, 1)
    assert.equal(items[0].kind, 'retry')
    assert.equal(items[0].binding.targetVersion, h.target.version)
    assert.equal((await h.answer(items[0].binding, 'leave', colleague)).statusCode, 409)
    assert.equal(ok(await h.answer(binding, 'copy', colleague)).completed, true)
    assert.equal(recorded(h, 'copy'), at)
    assert.equal(h.target.version, 2)
    assert.equal(h.target.data[h.field('notes')], note)
    assert.deepEqual((await h.page()).items, [])
  })
}

test('after an interrupted completion, a later manual clearing cannot cause a second copy', async t => {
  const h = mount(t)
  const binding = await choice(h)
  h.hooks.beforeWrite = (method, input) => {
    if (method === 'patchRecord' && input.sheetId === h.ledgerId) throw new Error('completion interrupted')
  }
  await h.answer(binding, 'copy')
  recorded(h, 'copy', 'applying')
  assert.equal(h.target.data[h.field('notes')], note)
  delete h.hooks.beforeWrite
  h.target.version++
  h.target.data[h.field('notes')] = ''
  const { items } = await h.page()
  assert.equal(items.length, 1)
  assert.equal(items[0].kind, 'interrupted')
  assert.ok(!items[0].binding)
  const count = h.writes().length
  for (const answer of ['leave', 'copy']) assert.equal((await h.answer(binding, answer)).statusCode, 409)
  assert.equal(h.writes().length, count)
  assert.equal(h.target.data[h.field('notes')], '')
})

for (const policy of [{}, { carryKey: 'idempotency_key' }, { carryKey: 'component_source_id', manualRowReattach: 'propose_confirm' }, { carryKey: 'component_source_id', manualRowReattach: 'none' }]) {
  test('an explicit carry policy keeps its own handling ' + JSON.stringify(policy), async t => {
    const h = mount(t, policy)
    assert.deepEqual((await h.page()).items, [])
    assert.deepEqual(h.writes(), [])
  })
}
