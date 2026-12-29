'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const F = require('./support/stock-preparation-continuation-fixtures.cjs')
const harness = require('./support/stock-preparation-project-sheet-harness.cjs')
const { ADMIN: user, JOBS_PATH } = require('./support/stock-preparation-large-lane-golden-harness.cjs')
const { createSourceAdapter } = require('./support/stock-preparation-project-write-lock-kit.cjs')
const { PLM_STOCK_PREPARATION_ACTION_ID: actionId } = require('../lib/stock-preparation-table-actions.cjs')
const { OBJECT_ID, FIELD_IDS } = require('../lib/stock-preparation-confirmation-decisions.cjs')
const { PROJECT_TARGET_PULL_CODE_WRITE_UNFINISHED } = require('../lib/stock-preparation-project-target-store.cjs')

const projectNo = F.PROJECT_NO
const tenantId = user.tenantId
const actionPath = '/api/integration/table-actions/:actionId'
const parameters = { projectNo }

function sourceRows(parents, extraBoms = {}) {
  return F.project({
    orders: [{ part: 'R', qty: 1 }],
    parts: ['R', 'A', 'B', 'D', 'X'].map(id => F.part(id, 'Drawing-' + id, 'Name-' + id)),
    boms: {
      R: ['A', 'B', 'D'].map(part => ({ part, usage: 1 })),
      ...Object.fromEntries(parents.map(p => [p, [{ part: 'X', usage: 1 }]])),
      ...extraBoms,
    },
  })
}

async function mount(t, parents, shared = false) {
  const data = sourceRows(parents)
  const { adapter } = createSourceAdapter(data)
  const envObjectId = 'plm_stock_preparation_sandbox_synthetic_move'
  const target = {
    sheetId: harness.makeProvisioning().getObjectSheetId(tenantId + ':integration-core', envObjectId),
    objectId: envObjectId, fieldIdMap: {},
  }
  const h = harness.mountProjectSheetRoutes({
    tenantId, projectNo, switchOn: !shared, envObjectId,
    configExtras: { stockPreparationTableActions: [{
      actionId, target, source: { externalSystemId: 'plm_sql_source_synthetic', kind: 'data-source:sql-readonly' },
    }] },
    serviceExtras: { adapterRegistry: { createAdapter: () => adapter, listAdapterKinds: () => [] } },
  })
  t.after(h.restore)
  const { sheetId, objectId } = shared ? target : h.seedRegistryRow()
  const field = key => shared ? key : h.provisioning.getFieldId(h.staging, objectId, key)
  harness.seedObject(h.provisioning, h.staging, OBJECT_ID, FIELD_IDS)
  harness.replayPatches(h.records)
  const history = []
  let lockedId
  for (const method of ['createRecord', 'patchRecord']) {
    const write = h.records[method]
    h.records[method] = async input => {
      if (lockedId && input.recordId === lockedId && input.changes[field('active')] === false) {
        throw Object.assign(new Error('synthetic refusal'), { code: 'VALIDATION_ERROR', details: { fieldErrors: {} } })
      }
      const row = await write(input)
      if (row.sheetId === sheetId) {
        const patch = input.changes || input.data
        history.unshift({
          id: row.id, version: row.version, action: input.changes ? 'update' : 'create',
          source: input.source || 'plugin', changedFields: Object.keys(patch),
          idempotencyKey: row.data[field('idempotencyKey')], active: row.data[field('active')],
          lastPlmRefreshRunId: patch[field('lastPlmRefreshRunId')], lastPlmRefreshAt: patch[field('lastPlmRefreshAt')],
          lastPlmRefreshDecision: patch[field('lastPlmRefreshDecision')],
        })
      }
      return row
    }
  }
  h.context.api.database = { async query(_sql, [, ids]) { return history.filter(r => ids.includes(r.id)) } }
  const call = (method, path, body, params, query) => harness.call(h.routes, method, path, {
    user, params: { actionId, projectNo, ...params }, body, query,
  })
  async function post(path, body, params, status = 200) {
    const res = await call('POST', path, body, params)
    assert.equal(res.statusCode, status, JSON.stringify(res.body))
    return res.body.data
  }
  async function pull(confirm = {}) {
    const { dryRunToken } = await post(actionPath + '/dry-run', { parameters })
    return post(actionPath + '/apply', { parameters, confirm: { dryRunToken, ...confirm } })
  }
  async function approveLarge(expectedRetirements, confirm = {}) {
    const { jobId } = await post(JOBS_PATH, { parameters }, {}, 202)
    assert.equal((await post(JOBS_PATH + '/:jobId/run', {}, { jobId })).status, 'completed')
    const plan = await post(JOBS_PATH + '/:jobId/plan', {}, { jobId })
    assert.equal(plan.evidence.plan.counts.inactive, expectedRetirements)
    const jobs = JOBS_PATH + '/:jobId/apply-jobs'
    const { jobId: applyJobId } = await post(jobs, { confirm }, { jobId }, 202)
    return () => call('POST', jobs + '/:applyJobId/run', {}, { jobId, applyJobId })
  }
  async function page() {
    const res = await call('GET', '/api/integration/stock-preparation/projects/:projectNo/refresh/holds',
      {}, {}, { parentChanges: 'true' })
    assert.equal(res.statusCode, 200, JSON.stringify(res.body))
    assert.equal(res.body.data.unfinished, false)
    return res.body.data.items
  }
  const part = async parent => (await h.records.queryRecords({ sheetId })).find(row =>
    row.data[field('componentSourceId')] === 'X' && row.data[field('parentSourceId')] === parent)
  assert.equal((await pull()).status, 'succeeded')
  for (const parent of parents) {
    const { id } = await part(parent)
    await h.records.patchRecord({ sheetId, recordId: id, source: 'rest', changes: { [field('notes')]: 'from ' + parent } })
    if (parent === 'D') lockedId = id
  }
  Object.assign(data, sourceRows(['B']))
  return {
    call, page, pull, approveLarge, registration: h.registryRows()[0], unlock: () => { lockedId = null },
    part, field, move: (...args) => Object.assign(data, sourceRows(...args)),
    records: h.records, ledgerId: h.provisioning.getObjectSheetId(h.staging, OBJECT_ID),
    cell: async (parent, key) => (await part(parent)).data[field(key)],
  }
}

for (const shared of [false, true]) {
  for (const large of [false, true]) {
    test(`${shared ? 'shared' : 'project'} sheet, ${large ? 'large' : 'ordinary'} pull with one failed retirement stays manual after a clean pull`, async t => {
      const w = await mount(t, ['A', 'D'], shared)
      let result
      if (large) {
        const run = await w.approveLarge(2)
        const res = await run()
        assert.equal(res.statusCode, 200, JSON.stringify(res.body))
        result = res.body.data
      } else result = (await w.pull()).apply
      assert.equal(result.status, 'partial')
      assert.equal(result.counts.failed, 1)
      assert.equal(await w.cell('A', 'active'), false)
      assert.equal(await w.cell('D', 'active'), true)
      assert.equal(await w.cell('B', 'active'), true)
      if (!shared) {
        assert.equal(w.registration.last_pull_outcome, 'failed')
        assert.notEqual(w.registration.last_pull_code, PROJECT_TARGET_PULL_CODE_WRITE_UNFINISHED)
      }
      async function checkOnly() {
        const items = await w.page()
        assert.equal(items.length, 1)
        assert.equal(items[0].kind, 'check')
        assert.ok(items[0].binding)
        assert.equal(await w.cell('B', 'notes'), undefined)
      }
      await checkOnly()
      w.unlock()
      assert.equal((await w.pull()).status, 'succeeded')
      assert.equal(await w.cell('D', 'active'), false)
      if (!shared) assert.equal(w.registration.last_pull_outcome, 'applied')
      await checkOnly()
    })
  }
}

for (const large of [false, true]) {
  for (const missing of ['failed', 'held']) {
    const shared = missing === 'failed'
    test(`${large ? 'large' : 'ordinary'} pull, ${shared ? 'shared' : 'own'} sheet: ${missing} ADD under D rules out copying to B`, async t => {
      const w = await mount(t, ['A'], shared)
      const confirm = {}
      if (shared) {
        w.move(['B', 'D'])
        const create = w.records.createRecord
        w.records.createRecord = input => {
          if (input.data[w.field('parentSourceId')] === 'D') {
            throw Object.assign(new Error('synthetic refusal'), { code: 'VALIDATION_ERROR', details: { fieldErrors: {} } })
          }
          return create(input)
        }
      } else {
        w.move(['B'], { D: [{ part: 'X', usage: 1 }, { part: 'X', usage: 2 }] })
        confirm.acceptManualConfirmHold = true
      }
      const result = large ? (await (await w.approveLarge(1, confirm))()).body.data : (await w.pull(confirm)).apply
      assert.equal(result.status, 'partial')
      assert.equal(result.counts[missing], 1)
      assert.equal(await w.part('D'), undefined)
      const [item] = await w.page()
      assert.equal(item.kind, 'check')
      assert.ok(item.binding)
      if (!shared) {
        // Previewing a clean plan to add D does not complete the earlier write.
        w.move(['B', 'D'])
        const preview = await w.call('POST', actionPath + '/dry-run', { parameters })
        assert.equal(preview.body.data.status, 'ready')
        assert.equal((await w.page())[0].kind, 'check')
      }
      const res = await w.call('POST', '/api/integration/stock-preparation/carry/confirm', {
        parentChange: { projectNo, ...item.binding, answer: 'copy' },
      })
      assert.equal(res.statusCode, 409)
      assert.equal(await w.cell('B', 'notes'), undefined)
    })
  }
}

test('the same part can stay under D while A moves to B and its entries are copied once', async t => {
  const w = await mount(t, ['A'])
  w.move(['A', 'D'])
  await w.pull()
  const before = await w.part('D')
  w.move(['B', 'D'])
  await w.pull()
  assert.deepEqual(await w.part('D'), before)
  const [item] = await w.page()
  assert.equal(item.kind, 'choice')
  const result = await w.call('POST', '/api/integration/stock-preparation/carry/confirm', {
    parentChange: { projectNo, ...item.binding, answer: 'copy' },
  })
  assert.equal(result.statusCode, 200, JSON.stringify(result.body))
  assert.equal(await w.cell('B', 'notes'), 'from A')
  assert.deepEqual(await w.part('D'), before)
  assert.deepEqual(await w.page(), [])
})

test('a committed copy invalidates an approved large job even if closing the ledger fails', async t => {
  const w = await mount(t, ['A'])
  await w.pull()
  const [{ binding }] = await w.page()
  const run = await w.approveLarge(0)
  const patch = w.records.patchRecord
  w.records.patchRecord = async input => {
    if (input.sheetId === w.ledgerId) throw new Error('synthetic ledger interruption')
    return patch(input)
  }
  const copy = () => w.call('POST', '/api/integration/stock-preparation/carry/confirm', {
    parentChange: { projectNo, ...binding, answer: 'copy' },
  })
  assert.ok((await copy()).statusCode >= 500)
  assert.equal(await w.cell('B', 'notes'), 'from A')
  w.records.patchRecord = patch
  assert.equal((await w.page())[0].kind, 'retry')
  assert.equal((await copy()).statusCode, 200)
  assert.deepEqual(await w.page(), [])
  const refused = await run()
  assert.equal(refused.statusCode, 409, JSON.stringify(refused.body))
  assert.equal(refused.body.error.code, 'STOCK_PREP_PROJECT_PLAN_SUPERSEDED')
})

test('scheduled preview and apply use the real pull routes and leave one unanswered move', async t => {
  const { pullOneProject } = await import('../../../scripts/ops/stock-preparation-scheduled-pull.mjs')
  const w = await mount(t, ['A'])
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = url.split('?')[0].replace(actionId, ':actionId')
    calls.push(path)
    const res = await w.call(init.method, path, JSON.parse(init.body))
    return { status: res.statusCode, ok: res.statusCode === 200, json: async () => res.body }
  })
  const run = applyFlag => pullOneProject({ tenantId, apiBase: '', projectNo, applyFlag, timeoutMs: 10000 })
  assert.equal((await run(false)).action, 'skipped_dry_run_only')
  assert.deepEqual(await w.page(), [])
  assert.equal((await run(true)).action, 'applied')
  assert.deepEqual(calls, ['/dry-run', '/dry-run', '/apply'].map(suffix => actionPath + suffix))
  const [item] = await w.page()
  assert.equal(item.kind, 'choice')
  assert.deepEqual(item.fields, ['notes'])
  assert.equal(await w.cell('A', 'notes'), 'from A')
  assert.equal(await w.cell('B', 'notes'), undefined)
  assert.equal((await run(true)).action, 'applied')
  assert.deepEqual(await w.page(), [item])
})
