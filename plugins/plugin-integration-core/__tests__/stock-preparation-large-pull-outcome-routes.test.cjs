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
//   LP-9..13  admission, competing stamps, ordinary interruptions and the last handoff
//   LP-14..15  resuming old checkpoints across skips
//   LP-16  the notice about held rows stays until a complete preview or a write says otherwise, in both lanes
//   LP-17  a batch of held rows only is not an unfinished write
//   LP-18..22  the whole pull must fit below the last full page before its first write
//   LP-23  holds alone do not waive the capacity check
//   LP-24  a moved part filled after planning still stops the pull before any write
//   LP-25..26  on resume, count an unconfirmed ADD only once if the sheet proves it landed
//   LP-27..29  archive and a writer race in either order, on both lanes
//   LP-30  an unreadable registration fails closed before the token is spent
//   LP-31..32 only a strictly newer unchanged comparison can clear a failure without writing
//   LP-33..34 a successful writer cannot erase a later row failure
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

async function world({ lines, handoff }, run) {
  const source = harness.makeSourceAdapter(PROJECT)
  const readBase = source.adapter.read
  source.adapter.read = async (input = {}) => {
    if (w.sourceDown) throw new Error('synthetic: the source does not answer')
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
    configExtras: handoff ? { stockPreparationHandoff: {
      tenantId: TENANT,
      steps: [{ key: 'prep_entry', handlerUserIds: [PULLER.id] }, { key: 'final_review', handlerUserIds: [COLLEAGUE.id] }],
    } } : {},
    serviceExtras: {
      stockPreparationHandoffStore: handoff,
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
    mark: (at = new Date(0)) => w.store.recordPullOutcome({ tenantId: TENANT, projectNo: PROJECT, outcome: UNFINISHED[0], code: UNFINISHED[1], at }),
    stored: ({ applyJobId }) => [...h.context.storage.values()].find((job) => job.jobId === applyJobId),
    apply: ({ dryRunToken }) => call('POST', '/api/integration/table-actions/:actionId/apply', { body: { parameters: { projectNo: PROJECT }, confirm: { dryRunToken } } }),
    archive: () => call('POST', '/api/integration/stock-preparation/projects/:projectNo/target/archive', { user: COLLEAGUE, body: { confirmProjectNo: PROJECT, expectedTargetId: w.row().id } }),
    restore: () => call('POST', '/api/integration/stock-preparation/projects/:projectNo/target/restore', { user: COLLEAGUE, body: { confirmProjectNo: PROJECT, expectedTargetId: w.row().id } }),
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
  w.live = live
  w.source = source.adapter
  w.seedHistory = (count, activeCount = 0, projectNo = PROJECT) => {
    const { sheet_id: sheetId, object_id: objectId } = w.row()
    const field = (key) => h.provisioning.getFieldId(h.staging, objectId, key)
    const project = field('projectNo')
    const key = field('idempotencyKey')
    const active = field('active')
    for (let i = 0; i < count; i += 1) {
      const id = `old_${live.length}`
      live.push({ id, sheetId, version: 1, data: { [project]: projectNo, [key]: id, [active]: i < activeCount } })
    }
  }
  h.records.createRecord = async (input) => {
    h.records.calls.push(['createRecord', input.sheetId])
    if (w.onCreate) await w.onCreate(input)
    live.push({ id: `rec_${live.length + 1}`, sheetId: input.sheetId, version: 1, data: { ...input.data } })
    return harness.clone(live.at(-1))
  }
  h.records.queryRecords = async ({ sheetId, filters = {}, offset = 0, limit } = {}) => {
    const wanted = Object.entries(filters)
    const found = live.filter((entry) => entry.sheetId === sheetId && wanted.every(([key, value]) => entry.data[key] === value))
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
    assert.deepEqual(w.lastPull(), ['previewed', null], 'the plan was a preview; an approval writes nothing and marks nothing')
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
    const retry = (await w.batch(rest, COLLEAGUE)).body.data
    assert.equal(retry.status, 'succeeded', '100 skips and 25 writes fit in one batch')
    assert.deepEqual([retry.counts.skipped, retry.counts.created], [100, 25])
    assert.equal(w.creates(), 125, 'no row twice')
    assert.deepEqual(w.lastPull(), ['applied', null])
    assert.equal(w.row().row_count, 125)
    assert.deepEqual(await w.shown(), { overview: 'ready', listedRows: 125, pageRows: 125 })

    // A plan of skips alone proves the table whole in one request.
    await w.mark()
    const same = await w.approve(PULLER)
    const done = (await w.batch(same, PULLER)).body.data
    assert.equal(done.status, 'succeeded')
    assert.equal(done.counts.skipped, 125)
    assert.deepEqual(w.stored(same).checkpoint, { completedChunks: 1, nextDecisionIndex: 125 })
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

test('LP-4b a terminal partial job reports the row error when none of the writes landed', async () => {
  await world({ lines: numbered(125) }, async (w) => {
    w.onCreate = () => { throw Object.assign(new Error('refused'), { code: 'VALIDATION_ERROR', details: { fieldErrors: {} } }) }
    const job = await w.approve(PULLER)
    assert.equal((await w.batch(job, PULLER)).body.data.status, 'paused')
    const last = (await w.batch(job, PULLER)).body.data
    assert.equal(last.status, 'partial')
    assert.deepEqual([last.counts.created, last.counts.updated, last.counts.inactive, last.counts.failed], [0, 0, 0, 125])
    assert.equal(last.evidence.errorCodes[0].toUpperCase(), 'TARGET_RECORD_VALIDATION_FAILED')
    assert.deepEqual(w.lastPull(), ['failed', 'TARGET_RECORD_VALIDATION_FAILED'])
    assert.equal((await w.shown()).overview, 'pull_incomplete')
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
    await stamp('applied', { startedAt: new Date(at.getTime() + 1) })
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
    await w.mark()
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

test('LP-9 an unavailable mark refuses before running and the same job can retry', async () => {
  await world({ lines: numbered(2) }, async (w) => {
    const job = await w.approve(PULLER)
    const before = harness.clone(w.stored(job))
    const record = w.store.recordPullOutcome
    for (const unavailable of [async () => { throw new Error('unavailable') }, async () => false]) {
      w.store.recordPullOutcome = unavailable
      const refused = await w.batch(job, PULLER)
      assert.equal(refused.statusCode, 503)
      assert.equal(refused.body.error.code, 'STOCK_PREPARATION_PROJECT_TARGET_STORE_UNAVAILABLE')
      assert.equal(w.creates(), 0)
      assert.deepEqual(harness.clone(w.stored(job)), before)
    }
    w.store.recordPullOutcome = record
    assert.equal((await w.batch(job, PULLER)).body.data.status, 'succeeded')
    assert.equal(w.creates(), 2)
  })
})

for (const lane of ['apply', 'preview']) {
  test(`LP-10 a newer mark survives a late ${lane} stamp`, async () => {
    await world({ lines: numbered(2) }, async (w) => {
      const dry = await w.dryRun(PULLER)
      if (lane === 'preview') assert.equal((await w.apply(dry)).statusCode, 200)
      // A wall clock read by the route would put the operation after the synthetic mark.
      w.store.now = () => new Date(10)
      const record = w.store.recordPullOutcome
      w.store.recordPullOutcome = async (input) => {
        // The apply marks its own write first; the late stamp is the one after it.
        if (input.code === UNFINISHED[1]) return record(input)
        w.store.recordPullOutcome = record
        await w.mark(new Date(20))
        return record(input)
      }
      if (lane === 'preview') assert.equal((await w.dryRun(PULLER)).counts.skip, 2)
      else assert.equal((await w.apply(dry)).statusCode, 200)
      assert.deepEqual(w.lastPull(), UNFINISHED)
    })
  })
}

test('LP-11 a competing update is reconsidered, including a newer mark with the same outcome and code', async () => {
  await world({ lines: numbered(1) }, async (w) => {
    const { db } = w.h
    const update = db.updateRow
    const apply = () => w.store.recordPullOutcome({ tenantId: TENANT, projectNo: PROJECT, outcome: 'applied', startedAt: new Date(10) })
    await w.mark()
    db.updateRow = async (...args) => {
      db.updateRow = update
      assert.deepEqual(args[2], {
        tenant_id: TENANT, project_no: PROJECT, last_pull_at: new Date(0),
        last_pull_outcome: UNFINISHED[0], last_pull_code: UNFINISHED[1],
      })
      await w.mark(new Date(10))
      return update(...args)
    }
    await apply()
    assert.deepEqual(w.lastPull(), UNFINISHED, 'a tie cannot prove the apply began later')
    assert.equal(w.row().last_pull_at.getTime(), 10)
    await w.mark()
    let attempts = 0
    db.updateRow = async (...args) => ++attempts === 1 ? [] : update(...args)
    assert.equal(await apply(), true)
    assert.equal(attempts, 2)
    assert.deepEqual(w.lastPull(), ['applied', null])
    attempts = 0
    db.updateRow = async () => { attempts += 1; return [] }
    assert.equal(await apply(), false)
    assert.ok(attempts > 1 && attempts <= 5)
  })
})

test('LP-12 a stopped apply keeps the export blocked until a pull finishes, even with a refused row', async () => {
  await world({ lines: numbered(3) }, async (w) => {
    await w.mark()
    w.onCreate = () => {
      if (w.creates() === 2) throw Object.assign(new Error('stop'), { code: 'PLUGIN_WRITE_FENCE_UNAVAILABLE' })
    }
    const stopped = await w.apply(await w.dryRun(PULLER))
    assert.equal(stopped.statusCode, 503, JSON.stringify(stopped.body))
    assert.equal(stopped.body.error.details.partial, true)
    assert.deepEqual(w.lastPull(), UNFINISHED)
    assert.equal((await w.exportFile()).statusCode, 409)
    w.onCreate = () => {
      if (w.creates() === 3) throw Object.assign(new Error('refused'), { code: 'VALIDATION_ERROR', details: { fieldErrors: {} } })
    }
    const finished = await w.apply(await w.dryRun(PULLER))
    assert.equal(finished.statusCode, 200, JSON.stringify(finished.body))
    assert.equal(finished.body.data.apply.counts.failed, 1)
    assert.deepEqual(w.lastPull(), UNFINISHED, 'a row of the earlier write is still missing')
    assert.equal((await w.exportFile()).statusCode, 409)
    w.onCreate = null
    assert.equal((await w.apply(await w.dryRun(PULLER))).body.data.status, 'succeeded')
    assert.deepEqual(w.lastPull(), ['applied', null])
    assert.equal((await w.exportFile()).statusCode, 200)
  })
})

test('LP-13 only the final handoff waits for the write and the cursor does not move', async () => {
  const handoff = {
    stepIndex: 0,
    async get() { return { stepIndex: this.stepIndex } },
    async advance({ toStepIndex }) {
      this.stepIndex = toStepIndex
      return { changed: true, handoff: { stepIndex: toStepIndex, notifiedStepIndex: null } }
    },
    async claimNotification() { assert.fail('no destination') },
  }
  await world({ lines: numbered(2), handoff }, async (w) => {
    const advance = async (user, fromStepKey) => {
      const path = '/api/integration/stock-preparation/handoff'
      const turn = await w.call('GET', path, { user, query: { projectNo: PROJECT } })
      return w.call('POST', path + '/advance', { user, body: { projectNo: PROJECT, fromStepKey, expectedTargetId: turn.body.data.expectedTargetId } })
    }
    await w.finish(await w.approve(PULLER), PULLER)
    await w.mark()
    const first = await advance(PULLER, 'prep_entry')
    assert.equal(first.statusCode, 200, JSON.stringify(first.body))
    const refused = await advance(COLLEAGUE, 'final_review')
    assert.equal(refused.statusCode, 409, JSON.stringify(refused.body))
    assert.equal(refused.body.error.code, 'STOCK_PREP_HANDOFF_BLOCKED_BY_REFRESH_STATE')
    assert.equal(refused.body.error.details.reason, 'write_unfinished')
    assert.equal(handoff.stepIndex, 1)
    assert.equal(w.h.auditAppends.at(-1).detail.reason, 'write_unfinished')
    await w.dryRun(PULLER)
    assert.equal((await advance(COLLEAGUE, 'final_review')).statusCode, 200)
  })
})

test('LP-14 an old checkpoint resumes across skips, stops at the original index and consumes trailing skips', async () => {
  await world({ lines: numbered(125) }, async (w) => {
    await w.finish(await w.approve(PULLER), PULLER)
    w.lines = numbered(226)
    const job = await w.approve(PULLER)
    const stored = w.stored(job)
    const decisions = stored.plan.decisions
    assert.equal(decisions[124].decision, 'skip')
    // Move two skips behind the 101 writes, one between writes. The first ten skips are already counted.
    decisions.push(...decisions.splice(0, 2))
    decisions.splice(123, 0, decisions.shift())
    stored.status = 'paused'
    stored.counts.skipped = 10
    stored.checkpoint = { nextDecisionIndex: 10, completedChunks: 1 }
    w.onCreate = () => {
      if (w.creates() === 127) throw Object.assign(new Error('stop'), { code: 'PLUGIN_WRITE_FENCE_UNAVAILABLE' })
    }
    const stopped = await w.batch(job, PULLER)
    assert.equal(stopped.statusCode, 503)
    assert.equal(stopped.body.error.details.abortedAtDecisionIndex, 124)
    assert.deepEqual(w.stored(job).checkpoint, { nextDecisionIndex: 124, completedChunks: 1 })
    const done = (await w.batch(job, PULLER)).body.data
    assert.equal(done.status, 'succeeded')
    assert.deepEqual([done.counts.created, done.counts.skipped], [101, 125])
    assert.deepEqual(w.stored(job).checkpoint, { nextDecisionIndex: 226, completedChunks: 2 })
  })
})

test('LP-15 an old job with only trailing skips can finish its own write, but an older all-skip plan cannot clear a newer mark', async () => {
  await world({ lines: numbered(101) }, async (w) => {
    await w.finish(await w.approve(PULLER), PULLER)
    const same = await w.approve(PULLER)
    await w.mark(new Date())
    await w.finish(same, PULLER)
    assert.deepEqual(w.lastPull(), UNFINISHED)

    // Reconstruct an old checkpoint after 100 writes, before the last unchanged row.
    const legacy = await w.approve(PULLER)
    const stored = w.stored(legacy)
    for (const entry of stored.plan.decisions.slice(0, 100)) entry.decision = 'add'
    stored.checkpoint = { nextDecisionIndex: 100, completedChunks: 1 }
    stored.status = 'paused'
    stored.counts.created = 100
    await w.mark(new Date())
    stored.updatedAt = new Date().toISOString()
    const last = (await w.batch(legacy, PULLER)).body.data
    assert.equal(last.status, 'succeeded')
    assert.deepEqual([last.counts.created, last.counts.skipped], [100, 1])
    assert.deepEqual(w.lastPull(), ['applied', null])
  })
})

test('LP-16 the notice about held rows stays until a complete preview or a write says otherwise', async () => {
  await world({ lines: numbered(2) }, async (w) => {
    await w.batch(await w.approve(PULLER), PULLER)
    const hold = async () => {
      w.lines = ['0001', '0002', '0002']
      assert.equal((await w.dryRun(PULLER)).status, 'manual_confirm_required')
      assert.deepEqual(w.lastPull(), HELD)
    }
    await hold()
    w.sourceDown = true
    assert.notEqual((await w.dryRun(COLLEAGUE)).status, 'ready')
    assert.deepEqual(w.lastPull(), HELD, 'the source did not answer')
    assert.equal((await w.shown()).overview, 'pull_incomplete')
    w.sourceDown = false

    // A pull that ended before it read anything, and the first look at a large project, which stops at its limit.
    const stamp = (outcome, extra) => w.store.recordPullOutcome({ tenantId: TENANT, projectNo: PROJECT, outcome, ...extra })
    assert.equal(await stamp('refused', { code: 'TABLE_ACTION_PLAN_CHANGED' }), false)
    assert.equal(await stamp('previewed', { complete: false }), false)
    // A complete preview that began reading PLM before this one ended: PLM may have changed since.
    const before = new Date(new Date(w.row().last_pull_at).getTime() - 1)
    assert.equal(await stamp('previewed', { complete: true, startedAt: before }), false)
    assert.deepEqual(w.lastPull(), HELD)

    // Complete previews, also when the person does not write what they found.
    w.lines = [...numbered(2), '0003']
    assert.equal((await w.dryRun(PULLER)).status, 'ready')
    assert.deepEqual(w.lastPull(), ['previewed', null])
    await hold()
    w.lines = [...numbered(2), '0003']
    assert.equal((await w.plan(PULLER)).counts.manual_confirm, 0)
    assert.deepEqual(w.lastPull(), ['previewed', null], 'the background lane')
    assert.equal((await w.shown()).overview, 'ready')

    // The same in the background lane: the colleague's pull stops at held rows while this expansion is being planned.
    const plans = w.h.projectTargetStore.recordPullOutcome
    w.store.recordPullOutcome = async (input) => {
      w.store.recordPullOutcome = plans
      await plans({ tenantId: TENANT, projectNo: PROJECT, outcome: HELD[0], code: HELD[1], at: new Date(input.startedAt.getTime() + 1) })
      return plans(input)
    }
    assert.equal((await w.plan(PULLER)).counts.manual_confirm, 0)
    assert.deepEqual(w.lastPull(), HELD, 'the older expansion')

    // An older pull that finds the sheet unchanged, and writes nothing. The colleague's stops at held rows meanwhile.
    w.lines = numbered(2)
    const unchanged = await w.approve(PULLER)
    w.lines = ['0001', '0002', '0002']
    assert.notEqual((await w.plan(COLLEAGUE)).counts.manual_confirm, 0)
    assert.deepEqual(w.lastPull(), HELD)
    assert.equal((await w.finish(unchanged, PULLER)).status, 'succeeded')
    assert.deepEqual(w.lastPull(), HELD, 'the older pull without a write')

    w.lines = [...numbered(2), '0003']
    await w.finish(await w.approve(PULLER), PULLER)
    assert.deepEqual(w.lastPull(), ['applied', null])
  })
})

test('LP-17 a batch of held rows only does not mark the write as unfinished', async () => {
  // 101 held decisions fill the first batch and leave the job paused, although nothing on the sheet changes.
  const pairs = numbered(101).flatMap((part) => [part, part])
  await world({ lines: pairs }, async (w) => {
    const { jobId, counts } = await w.plan(PULLER)
    assert.deepEqual([counts.add, counts.manual_confirm], [0, 101])
    const approved = await w.call('POST', `${JOBS_PATH}/:jobId/apply-jobs`, { params: { jobId }, body: { confirm: { acceptManualConfirmHold: true } } })
    assert.equal(approved.statusCode, 202, JSON.stringify(approved.body))
    const job = { jobId, applyJobId: approved.body.data.jobId }
    assert.equal((await w.batch(job, PULLER)).body.data.status, 'paused')
    assert.equal(w.creates(), 0)
    assert.deepEqual(w.lastPull(), HELD)
    await w.store.recordPullOutcome({ tenantId: TENANT, projectNo: PROJECT, outcome: 'failed', code: 'VALIDATION_ERROR' })
    const last = await w.finish(job, PULLER)
    assert.equal(last.counts.held, 101)
    assert.deepEqual(w.lastPull(), ['failed', 'VALIDATION_ERROR'])
  })
})

function assertCapacityRefusal(w, res) {
  assert.equal(res.statusCode, 422)
  assert.equal(res.body.error.code, 'TABLE_ACTION_CAPACITY_EXCEEDED')
  assert.deepEqual(harness.clone(res.body.error.details), { partial: false })
  assert.equal(w.h.records.calls.some(([name]) => name === 'createRecord' || name === 'patchRecord'), false)
  assert.deepEqual(w.lastPull(), ['previewed', null])
}

test('LP-18 approval refuses 99,900 + 101 before the first 100 adds can strand 24,975 active rows', async () => {
  await world({ lines: numbered(101) }, async (w) => {
    w.seedHistory(99_900, 24_975)
    const { jobId, counts } = await w.plan(PULLER)
    assert.deepEqual([counts.add, counts.inactive, counts.skip], [101, 24_975, 74_925])
    assertCapacityRefusal(w, await w.call('POST', `${JOBS_PATH}/:jobId/apply-jobs`, { params: { jobId } }))
    assert.equal([...w.h.context.storage.keys()].some(key => key.startsWith('stock-preparation:large-bom:apply:')), false)
  })
})

test('LP-19 approval counts late inactive rows outside the project and refuses exactly 100,000', async () => {
  await world({ lines: numbered(101) }, async (w) => {
    const { jobId } = await w.plan(PULLER)
    w.seedHistory(99_899, 0, 'OTHER')
    assertCapacityRefusal(w, await w.call('POST', `${JOBS_PATH}/:jobId/apply-jobs`, { params: { jobId } }))
    const retry = await w.call('POST', `${JOBS_PATH}/:jobId/apply-jobs`, { params: { jobId } })
    assert.equal(retry.body.error.code, 'LARGE_BOM_PLAN_ARTIFACT_NOT_AUTHORITATIVE')
  })
})

test('LP-20 growth after approval refuses the whole plan before batch one, leaving the checkpoint untouched', async () => {
  await world({ lines: numbered(101) }, async (w) => {
    const job = await w.approve(PULLER)
    const before = harness.clone(w.stored(job))
    w.seedHistory(99_899)
    assertCapacityRefusal(w, await w.batch(job, PULLER))
    assert.deepEqual(harness.clone(w.stored(job)), before)
  })
})

test('LP-21 a pull ending at 99,999 can resume without counting the first 100 writes twice', async () => {
  await world({ lines: numbered(101) }, async (w) => {
    w.seedHistory(99_898, 0, 'OTHER')
    const job = await w.approve(PULLER)
    assert.equal((await w.batch(job, PULLER)).body.data.status, 'paused')
    assert.equal(w.creates(), 100)
    assert.equal((await w.batch(job, PULLER)).body.data.status, 'succeeded')
    assert.equal(w.creates(), 101)
    assert.deepEqual(w.lastPull(), ['applied', null])

    w.lines = numbered(100)
    const fewer = await w.approve(PULLER)
    assert.deepEqual([fewer.counts.add, fewer.counts.inactive], [0, 1])
    assert.equal((await w.batch(fewer, PULLER)).body.data.status, 'succeeded', 'an inactivation needs no new row')
    assert.equal(w.creates(), 101)
  })
})

test('LP-22 a stop midway through the first chunk can resume even with zero completed chunks', async () => {
  await world({ lines: numbered(2) }, async (w) => {
    const job = await w.approve(PULLER)
    w.seedHistory(99_997, 0, 'OTHER')
    w.onCreate = () => {
      if (w.creates() === 2) throw Object.assign(new Error('stop'), { code: 'PLUGIN_WRITE_FENCE_UNAVAILABLE' })
    }
    assert.equal((await w.batch(job, PULLER)).statusCode, 503)
    assert.deepEqual(w.stored(job).checkpoint, { nextDecisionIndex: 1, completedChunks: 0 })
    const resumed = (await w.batch(job, PULLER)).body.data
    assert.equal(resumed.status, 'succeeded')
    assert.equal(resumed.counts.created, 2)
  })
})

test('LP-23 a batch of holds does not waive the capacity check before the first add', async () => {
  const pairs = numbered(100).flatMap(part => [part, part])
  await world({ lines: [...pairs, '0101'] }, async w => {
    const { jobId } = await w.plan(PULLER)
    const approved = await w.call('POST', `${JOBS_PATH}/:jobId/apply-jobs`, { params: { jobId }, body: { confirm: { acceptManualConfirmHold: true } } })
    const job = { jobId, applyJobId: approved.body.data.jobId }
    assert.equal((await w.batch(job, PULLER)).body.data.status, 'paused')
    const before = harness.clone(w.stored(job))
    assert.equal(before.counts.held, 100)
    w.seedHistory(99_999, 0, 'OTHER')
    const refused = await w.batch(job, PULLER)
    assert.equal(refused.body.error.code, 'TABLE_ACTION_CAPACITY_EXCEEDED')
    assert.equal(w.creates(), 0)
    assert.deepEqual(harness.clone(w.stored(job)), before)
    assert.deepEqual(w.lastPull(), HELD)
  })
})

test('LP-24 a renamed predecessor filled after planning stops approval or the first write', async () => {
  await world({ lines: ['0001'] }, async w => {
    await w.finish(await w.approve(PULLER), PULLER)
    const { sheet_id: sheetId, object_id: objectId } = w.row()
    const old = w.live.find(row => row.sheetId === sheetId)
    const field = w.h.provisioning.getFieldId(w.h.staging, objectId, 'leadTimeDays')
    const read = w.source.read
    w.lines = ['0002']
    w.source.read = async input => {
      if (input.filters.part_id === 'PART-0002') return { records: [{ part_id: 'PART-0002', bom_id: 'B', SysVer: 'V1', bom_able: true }] }
      if (input.filters.bom_pid === 'B') return { records: [{ bom_pid: 'B', part_id: 'PART-0001', Bom_ExAttr1: 1 }] }
      if (input.filters.OBJ_ID === 'PART-0001') return { records: [{ OBJ_ID: 'PART-0001', IdentityNo: 'SYN-0001', IdentityName: 'Renamed', SysVer: 'V1' }] }
      return read(input)
    }
    const { jobId, counts } = await w.plan(PULLER)
    assert.deepEqual([counts.add, counts.inactive], [2, 1])
    const approve = () => w.call('POST', `${JOBS_PATH}/:jobId/apply-jobs`, { params: { jobId } })
    const refusal = 'LARGE_BOM_REPARENTED_PREP_FIELDS_REQUIRED'
    old.data[field] = 0
    assert.equal((await approve()).body.error.code, refusal)
    delete old.data[field]
    assert.equal((await approve()).body.error.code, 'LARGE_BOM_PLAN_ARTIFACT_NOT_AUTHORITATIVE')

    const job = await w.approve(PULLER)
    const before = harness.clone(w.stored(job))
    old.data[field] = 4
    assert.equal((await w.batch(job, PULLER)).body.error.code, refusal)
    assert.deepEqual(harness.clone(w.stored(job)), before)
    assert.equal(w.creates(), 1)
    assert.equal(w.h.records.calls.some(([name]) => name === 'patchRecord'), false)
    assert.equal(old.data[field], 4)
  })
})

test('LP-25 a lost first ADD reply does not count the landed row twice on resume', async () => {
  await world({ lines: numbered(2) }, async w => {
    w.seedHistory(99_997, 0, 'OTHER')
    const job = await w.approve(PULLER)
    assert.equal(job.counts.add, 2)
    const create = w.h.records.createRecord
    w.h.records.createRecord = async input => {
      await create(input)
      w.h.records.createRecord = create
      throw Object.assign(new Error('lost reply'), { code: 'PLUGIN_WRITE_FENCE_UNAVAILABLE' })
    }
    assert.equal((await w.batch(job, PULLER)).statusCode, 503)
    const stopped = w.stored(job)
    assert.equal(stopped.counts.created, 0)
    assert.equal(stopped.checkpoint.nextDecisionIndex, 0)
    const { sheet_id: sheetId, object_id: objectId } = w.row()
    const key = w.h.provisioning.getFieldId(w.h.staging, objectId, 'idempotencyKey')
    assert.equal(w.creates(), 1)
    const resumed = await w.finish(job, PULLER)
    assert.equal(resumed.status, 'succeeded')
    assert.deepEqual([resumed.counts.updated, resumed.counts.created], [1, 1])
    const rows = w.live.filter(row => row.sheetId === sheetId)
    assert.equal(rows.length, 99_999)
    assert.deepEqual(rows.slice(-2).map(row => row.data[key]), stopped.plan.decisions.map(d => d.idempotencyKey))
  })
})

test('LP-26 a stop before the first create still needs room for both ADDs', async () => {
  await world({ lines: numbered(2) }, async w => {
    const job = await w.approve(PULLER)
    w.onCreate = () => { throw Object.assign(new Error('stop'), { code: 'PLUGIN_WRITE_FENCE_UNAVAILABLE' }) }
    assert.equal((await w.batch(job, PULLER)).statusCode, 503)
    w.onCreate = null
    const before = harness.clone(w.stored(job))
    w.seedHistory(99_998, 0, 'OTHER')
    // A logical alias on a mapped sheet is not the column the writer looks up.
    const field = id => w.h.provisioning.getFieldId(w.h.staging, w.row().object_id, id)
    w.live.at(-1).data = {
      [field('projectNo')]: PROJECT, [field('active')]: true, idempotencyKey: before.plan.decisions[0].idempotencyKey,
      [field('lastPlmRefreshRunId')]: before.plan.runId, [field('lastPlmRefreshDecision')]: 'add',
    }
    const refused = await w.batch(job, PULLER)
    assert.equal(refused.body.error.code, 'TABLE_ACTION_CAPACITY_EXCEEDED')
    assert.deepEqual(harness.clone(w.stored(job)), before)
    assert.equal(w.creates(), 1, 'no second attempt')
  })
})

test('legacy expansions require a fresh pull before planning or approval, while approved jobs can finish', async () => {
  await world({ lines: numbered(101) }, async w => {
    const { jobId } = await w.plan(PULLER)
    const artifact = id => [...w.h.context.storage.values()].find(job => job.jobId === id).artifact
    delete artifact(jobId).version
    const plan = await w.call('POST', JOBS_PATH + '/:jobId/plan', { params: { jobId } })
    const approval = await w.call('POST', JOBS_PATH + '/:jobId/apply-jobs', { params: { jobId } })
    for (const res of [plan, approval]) {
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error.code, 'STOCK_PREP_PROJECT_PLAN_SUPERSEDED')
      assert.equal(res.body.error.details.reason, 'expansion_unbound')
    }
    assert.equal(w.creates(), 0)
    const job = await w.approve(PULLER)
    assert.equal(artifact(job.jobId).version, 1)
    delete artifact(job.jobId).version
    assert.equal((await w.batch(job, PULLER)).body.data.status, 'paused')
    assert.equal(w.creates(), 100)
    assert.equal((await w.finish(job, PULLER)).status, 'succeeded')
    assert.equal(w.creates(), 101)
  })
})

test('LP-27 archive during the apply source re-read is busy before the first row lands', async () => {
  await world({ lines: numbered(2) }, async (w) => {
    const preview = await w.dryRun()
    const adapter = w.h.services.adapterRegistry.createAdapter()
    const read = adapter.read
    let duringRead
    adapter.read = async (input) => {
      adapter.read = read
      const response = await w.archive()
      duringRead = [response.statusCode, response.body.error?.code, w.row().status, w.creates()]
      return read(input)
    }
    const applied = await w.apply(preview)
    assert.deepEqual(duringRead, [409, 'STOCK_PREP_PROJECT_WRITE_LOCKED', 'active', 0])
    assert.equal(applied.body.data.apply.status, 'succeeded')
    assert.equal(w.creates(), 2)
    assert.equal((await w.archive()).statusCode, 200)
    assert.equal((await w.apply(preview)).body.error.code, 'STOCK_PREPARATION_PROJECT_ARCHIVED')
    assert.deepEqual(w.lastPull(), ['applied', null])
    assert.equal(w.creates(), 2)
  })
})

test('LP-28 archive is busy during a chunk, succeeds between chunks and stops the next one', async () => {
  await world({ lines: numbered(101) }, async (w) => {
    const job = await w.approve(PULLER)
    let busy
    w.onCreate = async () => {
      w.onCreate = null
      busy = await w.archive()
    }
    const first = await w.batch(job, PULLER)
    assert.equal(busy.statusCode, 409)
    assert.equal(busy.body.error.code, 'STOCK_PREP_PROJECT_WRITE_LOCKED')
    assert.equal(first.body.data.status, 'paused')
    const markedAt = w.row().last_pull_at
    assert.equal((await w.archive()).statusCode, 200)
    assert.equal((await w.batch(job, PULLER)).body.error.code, 'STOCK_PREPARATION_PROJECT_ARCHIVED')
    assert.equal(w.creates(), 100)
    assert.equal(w.stored(job).checkpoint.completedChunks, 1)
    assert.deepEqual(w.lastPull(), UNFINISHED)
    assert.equal(w.row().last_pull_at, markedAt)
    assert.equal((await w.restore()).statusCode, 200)
    assert.deepEqual(w.lastPull(), UNFINISHED)
    assert.equal((await w.finish(job, PULLER)).status, 'succeeded')
    assert.equal(w.creates(), 101)
    assert.deepEqual(w.lastPull(), ['applied', null])
    assert.equal((await w.shown()).overview, 'ready')
  })
})

for (const large of [false, true]) {
  test(`LP-29 ${large ? 'chunk' : 'apply'} rechecks an archive committed between resolution and lease acquisition`, async () => {
    await world({ lines: numbered(2) }, async (w) => {
      const plan = large ? await w.approve(PULLER) : await w.dryRun()
      const get = w.store.get
      let archived
      w.store.get = async (scope) => {
        w.store.get = get
        const snapshot = await get(scope)
        archived = await w.archive()
        return snapshot
      }
      const result = large ? await w.batch(plan, PULLER) : await w.apply(plan)
      assert.equal(archived.statusCode, 200)
      assert.equal(result.statusCode, 409)
      assert.equal(result.body.error.code, 'STOCK_PREPARATION_PROJECT_ARCHIVED')
      assert.equal(w.creates(), 0)
      if (large) assert.equal(w.stored(plan).checkpoint.completedChunks, 0)
      assert.deepEqual(w.lastPull(), ['previewed', null])
      assert.equal((await w.restore()).statusCode, 200)
      const retry = large ? await w.batch(plan, PULLER) : await w.apply(plan)
      assert.equal(retry.statusCode, 200, JSON.stringify(retry.body))
      assert.equal(w.creates(), 2)
      assert.deepEqual(w.lastPull(), ['applied', null])
    })
  })
}

test('LP-30 a failed in-lease registration read exposes no host error and leaves the preview usable', async () => {
  await world({ lines: numbered(2) }, async (w) => {
    const preview = await w.dryRun()
    const get = w.store.get
    const lock = w.h.projectWriteLock
    const key = lock.scopeKeyFor(w.row().sheet_id)
    w.store.get = async (scope) => {
      if ((await lock.readState(key)).leaseHeld) throw Object.assign(new Error('synthetic internal failure'), { status: 503 })
      return get(scope)
    }
    const refused = await w.apply(preview)
    assert.equal(refused.statusCode, 503)
    assert.equal(refused.body.error.code, 'STOCK_PREPARATION_PROJECT_TARGET_STORE_UNAVAILABLE')
    assert.ok(!JSON.stringify(refused.body).includes('synthetic internal failure'))
    assert.equal(w.creates(), 0)
    w.store.get = get
    assert.equal((await w.apply(preview)).body.data.apply.status, 'succeeded')
  })
})

for (const mark of [['failed', 'VALIDATION_ERROR'], ['applied', HELD[1]]]) {
  test(`LP-31 a pull that left rows out (${mark[0]}) needs a complete unchanged preview starting strictly after it`, async () => {
    await world({ lines: numbered(1) }, async (w) => {
      await w.apply(await w.dryRun())
      const stamp = (facts) => w.store.recordPullOutcome({ tenantId: TENANT, projectNo: PROJECT, ...facts })
      const at = new Date(20)
      await stamp({ outcome: mark[0], code: mark[1], at })
      const preview = { outcome: 'previewed', complete: true, nothingToWrite: true }
      for (const startedAt of [new Date(19), at, undefined, new Date(NaN)]) {
        assert.equal(await stamp({ ...preview, startedAt }), false)
        assert.equal(await stamp({ outcome: 'applied', wroteNothing: true, startedAt }), false)
      }
      const later = new Date(21)
      assert.equal(await stamp({ ...preview, startedAt: later, complete: false }), false)
      assert.equal(await stamp({ ...preview, startedAt: later, nothingToWrite: false }), false)
      assert.equal(await stamp({ outcome: 'refused', code: 'SOURCE_UNAVAILABLE', startedAt: later }), false)
      assert.deepEqual(w.lastPull(), mark)
      assert.equal(w.row().last_pull_at, at)
      w.row().last_pull_at = null
      assert.equal(await stamp({ ...preview, startedAt: later }), false)
      w.row().last_pull_at = at

      w.store.now = () => later
      assert.equal((await w.dryRun()).counts.skip, 1)
      assert.deepEqual(w.lastPull(), ['previewed', null])
      assert.equal((await w.shown()).overview, 'ready')
    })
  })
}

for (const lane of ['ordinary', 'background']) {
  test(`LP-32 a late all-skip ${lane} apply cannot clear a newer row failure`, async () => {
    await world({ lines: numbered(1) }, async (w) => {
      await w.apply(await w.dryRun())
      const same = lane === 'ordinary' ? await w.dryRun() : await w.approve(PULLER)
      const record = w.store.recordPullOutcome
      w.store.recordPullOutcome = async (input) => {
        w.store.recordPullOutcome = record
        await record({ tenantId: TENANT, projectNo: PROJECT, outcome: 'failed', code: 'VALIDATION_ERROR', at: new Date(input.startedAt.getTime() + 1) })
        return record(input)
      }
      const result = lane === 'ordinary' ? (await w.apply(same)).body.data.apply : await w.finish(same, PULLER)
      assert.equal(result.counts.skipped, 1)
      assert.deepEqual(w.lastPull(), ['failed', 'VALIDATION_ERROR'])
      assert.equal((await w.shown()).overview, 'pull_incomplete')
    })
  })
}

test('LP-33 the next pull can start at release without losing its failure to the previous writer', async () => {
  await world({ lines: numbered(1) }, async (w) => {
    w.store.now = () => new Date(10)
    const plan = await w.dryRun()
    const { lockDb } = w.h
    const update = lockDb.updateRow
    let atRelease, unchanged, second
    lockDb.updateRow = async (name, set, where) => {
      const result = await update(name, set, where)
      if (set.lease_id === null && where.lease_id && result.length) {
        lockDb.updateRow = update
        atRelease = w.lastPull()
        w.store.now = () => new Date(20)
        unchanged = await w.dryRun()
        w.lines = numbered(2)
        w.onCreate = () => { throw Object.assign(new Error('refused'), { code: 'VALIDATION_ERROR', details: { fieldErrors: {} } }) }
        second = await w.apply(await w.dryRun())
      }
      return result
    }
    assert.equal((await w.apply(plan)).body.data.apply.counts.created, 1)
    assert.equal(unchanged.counts.skip, 1)
    assert.equal(second.body.data.apply.counts.failed, 1)
    assert.deepEqual(atRelease, ['applied', null])
    assert.deepEqual(w.lastPull(), ['failed', 'TARGET_RECORD_VALIDATION_FAILED'])
    assert.equal((await w.shown()).overview, 'pull_incomplete')
  })
})

for (const lane of ['ordinary', 'background']) {
  test(`LP-34 a retried ${lane} success cannot replace the next writer's row failure`, async () => {
    await world({ lines: numbered(1) }, async (w) => {
      const { db } = w.h
      const update = db.updateRow
      const stamp = (facts) => w.store.recordPullOutcome({ tenantId: TENANT, projectNo: PROJECT, ...facts })
      const recorded = []
      db.updateRow = async (name, set, where) => {
        if (set.last_pull_outcome === 'applied') {
          db.updateRow = update
          const preview = new Date(where.last_pull_at.getTime() + 1)
          const next = new Date(preview.getTime() + 1)
          recorded.push(await stamp({ outcome: 'previewed', complete: true, nothingToWrite: true, startedAt: preview, at: preview }))
          recorded.push(await w.mark(next))
          recorded.push(await stamp({ outcome: 'failed', code: 'VALIDATION_ERROR', startedAt: next, writtenThrough: next, at: next }))
        }
        return update(name, set, where)
      }
      const result = lane === 'ordinary' ? (await w.apply(await w.dryRun())).body.data.apply : await w.finish(await w.approve(PULLER), PULLER)
      assert.equal(result.counts.created, 1)
      assert.deepEqual(recorded, [true, true, true])
      assert.deepEqual(w.lastPull(), ['failed', 'VALIDATION_ERROR'])
      assert.equal((await w.shown()).overview, 'pull_incomplete')
    })
  })
}

require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('stock-preparation-large-pull-outcome-routes.test.cjs', tests)
