'use strict'

// 「上次拉取」 for a pull that did not write everything — the real routes over the project-sheet substrate.
//
// The page drives a background write batch by batch and can go away between two of them. The registry's last pull must
// then say so, and must say what really happened once the write ends. A pull that stopped at rows needing a decision
// wrote nothing and must say that too.
//
//   LP-1  the project says "not finished" before the first row lands, and after a batch that was not the last one
//   LP-2  another person pulls again: only the missing rows are written, then the true outcome and the new count
//   LP-3  a repeated request for a finished job, and a late one for a replaced job, change nothing
//   LP-4  a write with refused rows ends as `failed` with the row code, as the ordinary apply records it
//   LP-5  a batch that breaks off leaves "not finished" and the rows that did land are counted
//   LP-6  looking at a preview does not take the mark away; a preview that finds nothing left to write does
//   LP-7  a preview that stops at held rows is recorded, in both lanes; one that found changes is recorded as before
//   LP-8  the export is refused while a write is unfinished, and only then
//
// Synthetic values only.

const assert = require('node:assert/strict')
const harness = require('./support/stock-preparation-project-sheet-harness.cjs')

const ACTION_ID = 'plm.stock-preparation.pull-bom.v1'
const TENANT = 'tenant-lp'
const PROJECT = 'PRJ-LP'
const OVERVIEW_OBJECT = 'plm_stock_preparation_project_overview'
const UNFINISHED = ['failed', 'STOCK_PREP_LARGE_WRITE_UNFINISHED']
const HELD = ['previewed', 'STOCK_PREP_PULL_HELD']
const PERMISSIONS = ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull']
const PULLER = Object.freeze({ id: 'u_lp_first', tenantId: TENANT, permissions: PERMISSIONS })
const COLLEAGUE = Object.freeze({ id: 'u_lp_second', tenantId: TENANT, permissions: PERMISSIONS })

const JOBS_PATH = '/api/integration/table-actions/:actionId/large-bom/expansion-jobs'
const tests = []
const test = (name, fn) => tests.push([name, fn])

/** `lines`: the part number of each order line. The same part twice is a group that needs a decision. */
const numbered = (count) => Array.from({ length: count }, (_, index) => String(index + 1).padStart(4, '0'))

async function world({ lines }, run) {
  const source = harness.makeSourceAdapter(PROJECT)
  const readBase = source.adapter.read
  source.adapter.read = async (input = {}) => {
    const wanted = Object.entries(input.filters || {})
    const answer = (rows) => ({ records: rows.filter((row) => wanted.every(([field, value]) => row[field] === value)), nextCursor: null, done: true })
    if (input.object === 'DN_PDM_OrderDetailInfo') {
      return answer(w.lines.map((part, index) => ({ order_id: 'ORDER-SYN', part_id: `PART-${part}`, quantity: String(index + 2), sort_id: String((index + 1) * 10) })))
    }
    if (input.object === 'DN_PDM_PartLibraryInfo') {
      return answer([...new Set(w.lines)].map((part) => ({ OBJ_ID: `PART-${part}`, IdentityNo: `SYN-${part}`, IdentityName: 'Synthetic part', Material: 'Synthetic', SysVer: 'V1' })))
    }
    return readBase(input)
  }
  const h = harness.mountProjectSheetRoutes({
    tenantId: TENANT,
    projectNo: PROJECT,
    stampsSystemKind: true,
    serviceExtras: {
      adapterRegistry: { createAdapter: () => source.adapter, listAdapterKinds: () => [] },
      stockPreparationXlsxExport: { async buildWorkbookBuffer({ rows }) { return Buffer.from(String(rows.length)) } },
    },
  })
  const call = (method, routePath, { user = PULLER, params = {}, body = {}, query = {} } = {}) => harness.call(h.routes, method, routePath, {
    user, params: { actionId: ACTION_ID, projectNo: PROJECT, ...params }, body, query,
  })
  const ok = (res, status = 200) => { assert.equal(res.statusCode, status, JSON.stringify(res.body)); return res.body.data }
  const w = {
    h,
    call,
    lines,
    row: () => h.registryRows().find((entry) => entry.project_no === PROJECT),
    lastPull: () => [w.row().last_pull_outcome, w.row().last_pull_code],
    creates: () => h.records.calls.filter(([name]) => name === 'createRecord').length,
    store: h.projectTargetStore,
    async dryRun(user) { return ok(await call('POST', '/api/integration/table-actions/:actionId/dry-run', { user, body: { parameters: { projectNo: PROJECT } } })) },
    async plan(user) {
      const { jobId } = ok(await call('POST', JOBS_PATH, { user, body: { parameters: { projectNo: PROJECT } } }), 202)
      assert.equal(ok(await call('POST', `${JOBS_PATH}/:jobId/run`, { user, params: { jobId } })).status, 'completed')
      return { jobId, counts: ok(await call('POST', `${JOBS_PATH}/:jobId/plan`, { user, params: { jobId } })).evidence.plan.counts }
    },
    async approve(user) {
      const planned = await w.plan(user)
      const { jobId: applyJobId } = ok(await call('POST', `${JOBS_PATH}/:jobId/apply-jobs`, { user, params: { jobId: planned.jobId } }), 202)
      return { ...planned, applyJobId }
    },
    batch: ({ jobId, applyJobId }, user) => call('POST', `${JOBS_PATH}/:jobId/apply-jobs/:applyJobId/run`, { user, params: { jobId, applyJobId } }),
    async finish(job, user) {
      let last
      do last = ok(await w.batch(job, user))
      while (last.status === 'paused')
      return last
    },
    exportFile: () => call('GET', '/api/integration/stock-preparation/prep-lines/export', { query: { projectNo: PROJECT } }),
    /** What the overview sheet, the project list and the project page are told. */
    async shown() {
      const sheetId = h.provisioning.sheetIdOf(h.staging, OVERVIEW_OBJECT)
      const postureField = h.provisioning.getFieldId(h.staging, OVERVIEW_OBJECT, 'postureKey')
      const [overviewRow] = await h.records.queryRecords({ sheetId })
      const directory = ok(await call('GET', '/api/integration/stock-preparation/operator/projects', { query: { includePullTargets: '1' } }))
      const listed = directory.projects.find((project) => project.projectNo === PROJECT)
      const target = ok(await call('GET', '/api/integration/stock-preparation/projects/:projectNo/target'))
      assert.deepEqual([listed.lastPullOutcome, listed.lastPullCode], w.lastPull(), 'the list')
      assert.deepEqual([target.lastPullOutcome, target.lastPullCode], w.lastPull(), 'the project page')
      return { overview: overviewRow.data[postureField], listedRows: listed.pulledRowCount, pageRows: target.rowCount }
    },
  }
  // The harness does not store a patch; the overview is patched, so this suite needs it stored.
  const live = []
  h.records.createRecord = async (input) => {
    h.records.calls.push(['createRecord', input.sheetId])
    if (w.onCreate) await w.onCreate(input)
    live.push({ id: `rec_${live.length + 1}`, sheetId: input.sheetId, version: 1, data: { ...input.data } })
    return harness.clone(live.at(-1))
  }
  h.records.queryRecords = async ({ sheetId, filters = {}, offset = 0, limit } = {}) => {
    const found = live.filter((entry) => entry.sheetId === sheetId && Object.entries(filters).every(([key, value]) => entry.data[key] === value))
    return harness.clone(found.slice(offset, limit ? offset + limit : undefined))
  }
  const overviewSheet = (projectId) => h.provisioning.sheetIdOf(projectId, OVERVIEW_OBJECT)
  h.records.stockPreparationOverview = {
    async createRecord({ projectId, data }) { live.push({ id: `rec_${live.length + 1}`, sheetId: overviewSheet(projectId), version: 1, data: { ...data } }); return harness.clone(live.at(-1)) },
    async patchRecord({ recordId, changes }) { const entry = live.find(({ id }) => id === recordId); Object.assign(entry.data, changes); return harness.clone(entry) },
    async deleteRecord({ recordId }) { live.splice(live.findIndex(({ id }) => id === recordId), 1); return { id: recordId } },
  }
  try {
    h.seedRegistryRow(PROJECT)
    ok(await call('POST', '/api/integration/stock-preparation/project-overview/ensure'))
    await run(w)
  } finally {
    h.restore()
  }
}

test('LP-1 the project says "not finished" before the first row lands and after a batch that was not the last one', async () => {
  await world({ lines: numbered(125) }, async (w) => {
    const job = await w.approve(PULLER)
    assert.equal(job.counts.add, 125)
    assert.deepEqual(w.lastPull(), [undefined, undefined], 'an approval writes nothing and marks nothing')
    const atFirstRow = []
    w.onCreate = () => { if (atFirstRow.length === 0) atFirstRow.push(w.lastPull()) }
    const first = await w.batch(job, PULLER)
    assert.equal(first.body.data.status, 'paused', JSON.stringify(first.body))
    assert.deepEqual(atFirstRow, [UNFINISHED], 'a crash right after the first row leaves the mark')
    assert.equal(w.creates(), 100)
    assert.deepEqual(w.lastPull(), UNFINISHED)
    assert.equal((await w.shown()).overview, 'pull_incomplete')
  })
})

test('LP-2 another person pulls again: only the missing rows are written, then the true outcome and count are shown', async () => {
  await world({ lines: numbered(125) }, async (w) => {
    await w.batch(await w.approve(PULLER), PULLER)
    const rest = await w.approve(COLLEAGUE)
    assert.deepEqual([rest.counts.add, rest.counts.update, rest.counts.skip], [25, 0, 100], 'the rows of the first batch are recognised')
    assert.deepEqual(w.lastPull(), UNFINISHED, 'planning alone does not finish anything')
    assert.equal((await w.finish(rest, COLLEAGUE)).status, 'succeeded')
    assert.equal(w.creates(), 125, 'no row twice')
    assert.deepEqual(w.lastPull(), ['applied', null])
    assert.equal(w.row().row_count, 125)
    assert.deepEqual(await w.shown(), { overview: 'ready', listedRows: 125, pageRows: 125 })

    // Nothing new in PLM: the page still runs the plan. Leaving it half-way is no reason for a warning, and finishing it
    // proves the table whole even when the mark of an earlier write was left behind.
    const same = await w.approve(PULLER)
    assert.equal((await w.batch(same, PULLER)).body.data.status, 'paused')
    assert.deepEqual(w.lastPull(), ['applied', null])
    await w.store.recordPullOutcome({ tenantId: TENANT, projectNo: PROJECT, outcome: UNFINISHED[0], code: UNFINISHED[1] })
    assert.equal((await w.finish(same, PULLER)).status, 'succeeded')
    assert.equal(w.creates(), 125)
    assert.deepEqual(w.lastPull(), ['applied', null])
  })
})

test('LP-3 a repeated request for a finished job and a late one for a replaced job change nothing', async () => {
  await world({ lines: numbered(125) }, async (w) => {
    const replaced = await w.approve(PULLER)
    await w.batch(replaced, PULLER)
    const finished = await w.approve(COLLEAGUE)
    await w.finish(finished, COLLEAGUE)
    const newer = ['failed', 'SELECT_OPTION_NOT_FOUND']
    await w.store.recordPullOutcome({ tenantId: TENANT, projectNo: PROJECT, outcome: newer[0], code: newer[1] })
    const before = { ...w.row() }

    const repeated = await w.batch(finished, COLLEAGUE)
    assert.equal(repeated.body.data.status, 'succeeded', JSON.stringify(repeated.body))
    assert.deepEqual(w.row(), before, 'the finished job does not bring its own outcome back')
    const late = await w.batch(replaced, PULLER)
    assert.equal(late.statusCode, 409, JSON.stringify(late.body))
    assert.deepEqual(w.row(), before, 'the replaced job does not mark the project again')
    assert.equal(w.creates(), 125)
  })
})

test('LP-4 a write with refused rows ends as failed with the row code, and only the rows that landed are counted', async () => {
  await world({ lines: numbered(125) }, async (w) => {
    let seen = 0
    w.onCreate = () => {
      seen += 1
      if (seen === 7 || seen === 120) throw Object.assign(new Error('refused'), { code: 'VALIDATION_ERROR', details: { fieldErrors: {} } })
    }
    const job = await w.approve(PULLER)
    await w.batch(job, PULLER)
    assert.deepEqual(w.lastPull(), UNFINISHED)
    const last = (await w.batch(job, PULLER)).body.data
    assert.equal(last.status, 'partial', JSON.stringify(last))
    assert.equal(last.counts.failed, 2)
    const [outcome, code] = w.lastPull()
    assert.equal(outcome, 'failed')
    assert.equal(code, last.evidence.errorCodes[0].toUpperCase())
    assert.notEqual(code, UNFINISHED[1])
    assert.deepEqual(await w.shown(), { overview: 'pull_incomplete', listedRows: 123, pageRows: 123 })
  })
})

test('LP-5 a batch that breaks off leaves "not finished", and the rows that did land are counted', async () => {
  await world({ lines: numbered(125) }, async (w) => {
    const job = await w.approve(PULLER)
    const { storage } = w.h.context
    const set = storage.set.bind(storage)
    // The process dies after the rows are in and before the job is stored.
    storage.set = async (key, value) => {
      if (w.creates() > 0 && String(key).startsWith('stock-preparation:large-bom:apply:')) throw new Error('synthetic crash')
      return set(key, value)
    }
    assert.ok((await w.batch(job, PULLER)).statusCode >= 500)
    storage.set = set
    assert.deepEqual(w.lastPull(), UNFINISHED)
    assert.deepEqual(await w.shown(), { overview: 'pull_incomplete', listedRows: 100, pageRows: 100 })
    const rest = await w.approve(COLLEAGUE)
    assert.equal(rest.counts.add, 25)
    await w.finish(rest, COLLEAGUE)
    assert.equal(w.creates(), 125)
    assert.deepEqual(w.lastPull(), ['applied', null])
  })
})

test('LP-6 looking at a preview does not take the mark away; one that finds nothing left to write does', async () => {
  await world({ lines: numbered(3) }, async (w) => {
    const stamp = (outcome, extra = {}) => w.store.recordPullOutcome({ tenantId: TENANT, projectNo: PROJECT, outcome, ...extra })
    await stamp('failed', { code: UNFINISHED[1] })
    const at = w.row().last_pull_at
    assert.equal((await w.dryRun(PULLER)).counts.add, 3)
    assert.deepEqual(w.lastPull(), UNFINISHED, 'a preview the person did not write')
    assert.equal(w.row().last_pull_at, at)
    assert.equal(await stamp('refused', { code: 'TABLE_ACTION_PLAN_CHANGED', missingComponentsCount: 4 }), true)
    assert.deepEqual(w.lastPull(), UNFINISHED, 'a refused pull wrote nothing either')
    assert.equal(w.row().missing_components_count, 4, 'the other fact of the same stamp is kept')

    // A write that marks the project between the read and the update of a preview's stamp is not overwritten.
    await stamp('applied')
    const { db } = w.h
    const selectOne = db.selectOne
    db.selectOne = async (table, where) => {
      const row = await selectOne(table, where)
      db.selectOne = selectOne
      const seen = row && { ...row }
      await stamp('failed', { code: UNFINISHED[1] })
      return seen
    }
    assert.equal(await stamp('previewed'), false)
    assert.deepEqual(w.lastPull(), UNFINISHED)

    await w.batch(await w.approve(PULLER), PULLER)
    await stamp('failed', { code: UNFINISHED[1] })
    const same = await w.dryRun(PULLER)
    assert.deepEqual([same.status, same.counts.add, same.counts.skip], ['ready', 0, 3])
    assert.deepEqual(w.lastPull(), ['previewed', null])
  })
})

test('LP-7 a pull that stopped at held rows is recorded in both lanes; any other preview as before', async () => {
  await world({ lines: numbered(2) }, async (w) => {
    await w.batch(await w.approve(PULLER), PULLER)
    w.lines = [...numbered(2), '0003']
    assert.equal((await w.dryRun(PULLER)).status, 'ready')
    assert.deepEqual(w.lastPull(), ['previewed', null], 'new rows the person has not written yet: no code')
    assert.equal((await w.shown()).overview, 'ready')

    w.lines = ['0001', '0002', '0002']
    assert.equal((await w.dryRun(PULLER)).status, 'manual_confirm_required')
    assert.deepEqual(w.lastPull(), HELD)
    assert.equal((await w.shown()).overview, 'pull_incomplete')

    await w.store.recordPullOutcome({ tenantId: TENANT, projectNo: PROJECT, outcome: 'previewed' })
    assert.ok((await w.plan(PULLER)).counts.manual_confirm > 0)
    assert.deepEqual(w.lastPull(), HELD, 'the background lane stops at its plan')
    assert.equal((await w.shown()).overview, 'pull_incomplete')
    assert.equal((await w.exportFile()).statusCode, 200, 'the earlier data may still be exported')
  })
})

test('LP-8 the export is refused while a write is unfinished, and works again when the write is done', async () => {
  await world({ lines: numbered(125) }, async (w) => {
    await w.batch(await w.approve(PULLER), PULLER)
    const refused = await w.exportFile()
    assert.equal(refused.statusCode, 409, JSON.stringify(refused.body))
    assert.equal(refused.body.error.code, 'STOCK_PREP_EXPORT_BLOCKED')
    assert.deepEqual(harness.clone(refused.body.error.details), { reason: 'write_unfinished', partial: false })
    assert.equal(refused.sentBuffer, undefined)
    const audited = w.h.auditAppends.filter((entry) => entry.action === 'prep_line_export')
    assert.deepEqual(audited.map((entry) => [entry.mode, entry.detail]), [['export_refused', { operation: 'prep_line_export', refusal: 'STOCK_PREP_EXPORT_BLOCKED', reason: 'write_unfinished' }]])

    await w.finish(await w.approve(COLLEAGUE), COLLEAGUE)
    const file = await w.exportFile()
    assert.equal(file.statusCode, 200, JSON.stringify(file.body))
    assert.equal(String(file.sentBuffer), '125')

    // Some rows the table refused: known, shown on the page, and no reason to hold the other rows back.
    await w.store.recordPullOutcome({ tenantId: TENANT, projectNo: PROJECT, outcome: 'failed', code: 'SELECT_OPTION_NOT_FOUND' })
    assert.equal((await w.exportFile()).statusCode, 200)
  })
})

require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('stock-preparation-large-pull-outcome-routes.test.cjs', tests)
