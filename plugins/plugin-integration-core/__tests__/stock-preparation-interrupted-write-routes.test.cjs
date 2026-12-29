'use strict'

// A pull whose backend goes away half-way — the real routes, over one table per project and over one shared table.
//
// The process "dies" by a host write that never answers: nothing after it runs, and its lease is left behind. The clock
// then passes the lease, and other people go on with the same database.
//
//   IW-1  ordinary pull: list, page, preview, export refused; the next pull writes the rest and frees the export
//   IW-2  the same after the LAST row: the next pull finds nothing to change, and that frees it
//   IW-3  an earlier unfinished write stays while rows are held or refused, and goes when everything is in
//   IW-4  no mark, no write; a plan that changes nothing marks nothing
//   IW-5  a write stopped before its first row leaves no mark, and what stood there before is back
//   IW-6  the same rules in the background lane
//   IW-7  shared table, background write: refused until a later pull is complete; another project is not touched
//   IW-8  shared table: a replaced job, a repeated request and a late preview
//   IW-9  shared table: an archive row without a project number does not hide the hint of the others
//
//   IW-10 a late cleanup never clears a newer writer, even after the old process lost its lease between read and delete
//   IW-11 marks are scoped to tenant, sheet and project and a resumed job keeps at most one mark
//
//   IW-12 a delayed preview removes only the older lease it actually checked
//   IW-13 unreadable progress cannot turn a remembered success into permission to export
//
// Synthetic values only.

const assert = require('node:assert/strict')
const harness = require('./support/stock-preparation-project-sheet-harness.cjs')
const { createClock, createInMemoryProjectWriteLock } = require('./support/stock-preparation-project-write-lock-kit.cjs')

const ACTION_ID = 'plm.stock-preparation.pull-bom.v1'
const TENANT = 'tenant-iw'
const PROJECT = 'PRJ-IW'
const NEIGHBOUR = 'PRJ-IW-OTHER'
const SHARED_OBJECT = 'plm_stock_preparation_sandbox_synthetic_iw'
const UNFINISHED = ['failed', 'STOCK_PREP_LARGE_WRITE_UNFINISHED']
const HELD = ['previewed', 'STOCK_PREP_PULL_HELD']
const USER = Object.freeze({ id: 'u_iw', tenantId: TENANT, permissions: ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'] })
const JOBS_PATH = '/api/integration/table-actions/:actionId/large-bom/expansion-jobs'

const tests = []
const test = (name, fn) => tests.push([name, fn])
const numbered = (count, from = 1) => Array.from({ length: count }, (_, index) => String(index + from).padStart(4, '0'))

async function world({ shared, lines }, run) {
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
  const staging = `${TENANT}:integration-core`
  const sharedSheet = `sheet_${staging}_${SHARED_OBJECT}`.replace(/[^A-Za-z0-9_]/g, '_')
  const clock = createClock()
  const { lock } = createInMemoryProjectWriteLock({ clock })
  const h = harness.mountProjectSheetRoutes({
    tenantId: TENANT,
    projectNo: PROJECT,
    switchOn: !shared,
    stampsSystemKind: true,
    envObjectId: SHARED_OBJECT,
    configExtras: {
      stockPreparationTableActions: [{
        actionId: ACTION_ID,
        source: { externalSystemId: 'plm_sql_source_synthetic', kind: 'data-source:sql-readonly' },
        target: { sheetId: sharedSheet, objectId: SHARED_OBJECT, fieldIdMap: {} },
      }],
    },
    serviceExtras: {
      stockPreparationProjectWriteLock: lock,
      adapterRegistry: { createAdapter: () => source.adapter, listAdapterKinds: () => [] },
      stockPreparationXlsxExport: { async buildWorkbookBuffer({ rows }) { return Buffer.from(String(rows.length)) } },
    },
  })
  const call = (method, routePath, { params = {}, body = {}, query = {} } = {}) => harness.call(h.routes, method, routePath, {
    user: USER, params: { actionId: ACTION_ID, projectNo: PROJECT, ...params }, body, query,
  })
  const ok = (res, status = 200) => { assert.equal(res.statusCode, status, JSON.stringify(res.body)); return res.body.data }
  const live = []
  const w = {
    h, call, lines, live, ok, sharedSheet,
    creates: () => h.records.calls.filter(([name]) => name === 'createRecord').length,
    row: () => h.registryRows().find((entry) => entry.project_no === PROJECT),
    dryRun: async () => ok(await call('POST', '/api/integration/table-actions/:actionId/dry-run', { body: { parameters: { projectNo: PROJECT } } })),
    apply: ({ dryRunToken }, confirm = {}) => call('POST', '/api/integration/table-actions/:actionId/apply', { body: { parameters: { projectNo: PROJECT }, confirm: { dryRunToken, ...confirm } } }),
    pull: async (confirm) => ok(await w.apply(await w.dryRun(), confirm)),
    exportFile: (projectNo = PROJECT) => call('GET', '/api/integration/stock-preparation/prep-lines/export', { query: { projectNo } }),
    async exported(rows, projectNo) {
      const file = await w.exportFile(projectNo)
      assert.equal(file.statusCode, 200, JSON.stringify(file.body))
      assert.equal(String(file.sentBuffer), String(rows))
    },
    async exportRefused(reason = 'write_unfinished') {
      const refused = await w.exportFile()
      assert.equal(refused.statusCode, 409, JSON.stringify(refused.body))
      assert.equal(refused.body.error.code, 'STOCK_PREP_EXPORT_BLOCKED')
      assert.equal(refused.body.error.details.reason, reason)
      assert.equal(refused.sentBuffer, undefined)
    },
    /** What the project list and the project page are told about the last pull. */
    async told(projectNo = PROJECT) {
      const directory = ok(await call('GET', '/api/integration/stock-preparation/operator/projects', { query: { includePullTargets: '1' } }))
      const listed = directory.projects.find((project) => project.projectNo === projectNo)
      const page = ok(shared
        ? await call('GET', '/api/integration/stock-preparation/projects/:projectNo/board', { params: { projectNo } })
        : await call('GET', '/api/integration/stock-preparation/projects/:projectNo/target', { params: { projectNo } }))
      const facts = [listed.lastPullOutcome ?? null, listed.lastPullCode ?? null]
      assert.deepEqual([page.lastPullOutcome ?? null, page.lastPullCode ?? null], facts, 'the page says what the list says')
      return facts
    },
    async approve(confirm) {
      const { jobId } = ok(await call('POST', JOBS_PATH, { body: { parameters: { projectNo: PROJECT } } }), 202)
      assert.equal(ok(await call('POST', `${JOBS_PATH}/:jobId/run`, { params: { jobId } })).status, 'completed')
      const { counts } = ok(await call('POST', `${JOBS_PATH}/:jobId/plan`, { params: { jobId } })).evidence.plan
      const { jobId: applyJobId } = ok(await call('POST', `${JOBS_PATH}/:jobId/apply-jobs`, { params: { jobId }, ...(confirm ? { body: { confirm } } : {}) }), 202)
      return { jobId, applyJobId, counts }
    },
    batch: ({ jobId, applyJobId }) => call('POST', `${JOBS_PATH}/:jobId/apply-jobs/:applyJobId/run`, { params: { jobId, applyJobId } }),
    async finish(job) {
      let last
      do last = ok(await w.batch(job))
      while (last.status === 'paused')
      return last
    },
    /** Start `send`, and lose the process at row `at`: before that row lands, or right after it. */
    async dieAt(at, send, { landed = false } = {}) {
      const before = w.creates()
      const died = new Promise((resolve) => {
        const hang = () => { if (w.creates() - before === at) { w.onCreate = w.afterCreate = null; resolve(); return new Promise(() => {}) } }
        if (landed) w.afterCreate = hang
        else w.onCreate = hang
      })
      const answered = send().then((res) => { throw new Error(`the request was answered: ${JSON.stringify(res.body)}`) })
      await Promise.race([died, answered])
    },
    /** The dead process renews nothing: its lease and the grace after it pass. The outcome stamps use the real
     *  clock and a later pull has to start strictly later, so let that clock move on as well. */
    leasePasses: () => {
      clock.advance(10 * 60 * 1000)
      const at = Date.now()
      while (Date.now() < at + 2);
    },
  }
  h.records.createRecord = async (input) => {
    h.records.calls.push(['createRecord', input.sheetId])
    if (w.onCreate) await w.onCreate(input)
    live.push({ id: `rec_${live.length + 1}`, sheetId: input.sheetId, version: 1, data: { ...input.data } })
    if (w.afterCreate) await w.afterCreate(input)
    return harness.clone(live.at(-1))
  }
  h.records.queryRecords = async ({ sheetId, filters = {}, offset = 0, limit } = {}) => harness.clone(live
    .filter((entry) => entry.sheetId === sheetId && Object.entries(filters).every(([key, value]) => entry.data[key] === value))
    .slice(offset, limit ? offset + limit : undefined))
  try {
    if (!shared) h.seedRegistryRow(PROJECT)
    await run(w)
  } finally {
    h.restore()
  }
}

const refuseRow = () => { throw Object.assign(new Error('refused'), { code: 'VALIDATION_ERROR', details: { fieldErrors: {} } }) }
const NOTHING = [null, null]

test('an applied pull with held rows warns on the overview, home and board', () => {
  const { projectOverviewPosture } = require('../lib/stock-preparation-project-overview.cjs')
  const { stockPrepPosture, stockPrepPullGap } = require('tsx/cjs/api').require(
    '../../../apps/web/src/services/integration/stockPreparation/projectPosture.ts', __filename)
  const input = { pulledRowCount: 5, lastPullOutcome: 'applied', lastPullCode: HELD[1], refreshStatus: 'not_governed' }
  const warning = { key: 'pull_incomplete', zh: '有些行没有写进去', en: 'Some rows were not written', tone: 'warning' }
  assert.deepEqual(projectOverviewPosture(input), warning)
  assert.deepEqual(stockPrepPosture(input), warning)
  assert.equal(stockPrepPullGap(input), 'partial')
  assert.equal(stockPrepPullGap({ ...input, lastPullOutcome: 'previewed' }), 'held')
  assert.equal(stockPrepPullGap({ ...input, lastPullCode: null }), null)
})

for (const shared of [false, true]) {
  const where = shared ? 'shared table' : 'own table'
  const later = shared ? NOTHING : ['applied', null]

  test(`IW-1 ${where}: an ordinary pull that dies half-way`, async () => {
    await world({ shared, lines: numbered(5) }, async (w) => {
      const preview = await w.dryRun()
      assert.deepEqual(shared ? NOTHING : [w.row().last_pull_outcome, w.row().last_pull_code], shared ? NOTHING : ['previewed', null])
      await w.dieAt(3, () => w.apply(preview))
      assert.equal(w.live.length, 2)
      assert.deepEqual(await w.told(), UNFINISHED)
      await w.exportRefused('lease_in_flight')

      w.leasePasses()
      const again = await w.dryRun()
      assert.deepEqual([again.counts.add, again.counts.skip], [3, 2])
      assert.deepEqual(await w.told(), UNFINISHED, 'looking at a preview finishes nothing')
      await w.exportRefused()

      const done = w.ok(await w.apply(again))
      assert.equal(done.status, 'succeeded')
      assert.equal(w.live.length, 5, 'no row twice')
      assert.deepEqual(await w.told(), later)
      await w.exported(5)
    })
  })

  test(`IW-2 ${where}: a process that dies after the last row`, async () => {
    for (const finishBy of ['preview', 'write']) {
      await world({ shared, lines: numbered(2) }, async (w) => {
        const preview = await w.dryRun()
        await w.dieAt(2, () => w.apply(preview), { landed: true })
        assert.equal(w.live.length, 2)
        w.leasePasses()
        assert.deepEqual(await w.told(), UNFINISHED)
        if (finishBy === 'preview') {
          assert.equal((await w.dryRun()).counts.skip, 2)
        } else {
          const { jobId, applyJobId, counts } = await w.approve()
          assert.notDeepEqual(await w.told(), UNFINISHED, 'the complete plan of a large project is such a preview too')
          assert.deepEqual([counts.add, counts.skip], [0, 2])
          assert.equal((await w.finish({ jobId, applyJobId })).status, 'succeeded')
        }
        assert.notDeepEqual(await w.told(), UNFINISHED)
        await w.exported(2)
      })
    }
  })

  test(`IW-3 ${where}: held or refused rows do not finish an earlier write`, async () => {
    await world({ shared, lines: numbered(4) }, async (w) => {
      const preview = await w.dryRun()
      await w.dieAt(2, () => w.apply(preview))
      w.leasePasses()
      // The same part twice is a group that a person has to decide.
      w.lines = ['0001', '0002', '0003', '0003']
      const held = await w.pull({ acceptManualConfirmHold: true })
      assert.equal(held.apply.counts.held, 1, JSON.stringify(held.apply.counts))
      assert.ok(held.apply.counts.created > 0)
      assert.deepEqual(await w.told(), UNFINISHED)
      await w.exportRefused()
      // Nothing changes on the sheet any more, and the group is still open.
      const same = await w.pull({ acceptManualConfirmHold: true })
      assert.deepEqual([same.apply.written, same.apply.counts.held], [0, 1])
      assert.deepEqual(await w.told(), UNFINISHED)

      w.lines = numbered(4)
      w.onCreate = refuseRow
      assert.ok((await w.pull()).apply.counts.failed > 0)
      assert.deepEqual(await w.told(), UNFINISHED)
      await w.exportRefused()
      w.onCreate = null
      assert.equal((await w.pull()).status, 'succeeded')
      assert.deepEqual(await w.told(), later)
      await w.exported(4)

      // Without an earlier unfinished write such a pull ends with its own outcome.
      w.lines = [...numbered(4), '0005', '0005', '0006']
      assert.equal((await w.pull({ acceptManualConfirmHold: true })).apply.counts.held, 1)
      assert.deepEqual(await w.told(), shared ? NOTHING : ['applied', HELD[1]])
      await w.exported(5)
    })
  })

  test(`IW-4 ${where}: no mark, no write; and a plan without changes marks nothing`, async () => {
    await world({ shared, lines: numbered(2) }, async (w) => {
      const preview = await w.dryRun()
      const { storage } = w.h.context
      const store = w.h.projectTargetStore
      const [set, record] = [storage.set, store.recordPullOutcome]
      const marks = []
      const down = () => { throw new Error('synthetic: the store does not answer') }
      storage.set = async (key, value) => (String(key).startsWith('stock-preparation:shared-write-mark:') ? down() : set.call(storage, key, value))
      store.recordPullOutcome = async (input) => (input.code === UNFINISHED[1] ? down() : record(input))
      const refused = await w.apply(preview)
      assert.equal(refused.statusCode, 503, JSON.stringify(refused.body))
      assert.deepEqual([refused.body.error.code, refused.body.error.details.reason, refused.body.error.details.partial],
        ['STOCK_PREPARATION_PROJECT_TARGET_STORE_UNAVAILABLE', 'write_mark', false])
      assert.equal(w.creates(), 0)

      storage.set = async (key, value) => { if (String(key).startsWith('stock-preparation:shared-write-mark:')) marks.push(key); return set.call(storage, key, value) }
      store.recordPullOutcome = async (input) => { if (input.code === UNFINISHED[1]) marks.push(input.code); return record(input) }
      const atFirstRow = []
      w.onCreate = async () => { if (!atFirstRow.length) atFirstRow.push(marks.length) }
      await w.pull()
      assert.deepEqual(atFirstRow, [1], 'stored before the first row')
      marks.length = 0
      await w.pull()
      assert.deepEqual(marks, [])
      await w.exported(2)
    })
  })

  test(`IW-5 ${where}: a write stopped before its first row leaves no mark`, async () => {
    await world({ shared, lines: ['0001', '0002', '0002'] }, async (w) => {
      const stopped = async () => {
        w.onCreate = () => { throw Object.assign(new Error('stop'), { code: 'PLUGIN_WRITE_FENCE_UNAVAILABLE' }) }
        const res = await w.apply(await w.dryRun(), { acceptManualConfirmHold: true })
        w.onCreate = null
        assert.equal(res.statusCode, 503, JSON.stringify(res.body))
        assert.equal(res.body.error.details.partial, false)
        assert.equal(w.live.length, rows)
      }
      let rows = 0
      await stopped()
      assert.deepEqual(shared ? NOTHING : [w.row().last_pull_outcome, w.row().last_pull_code], shared ? NOTHING : HELD, 'the notice that stood there is back')

      // An unfinished write that stood there is back as well.
      w.lines = numbered(3)
      const preview = await w.dryRun()
      await w.dieAt(2, () => w.apply(preview))
      w.leasePasses()
      rows = 1
      await stopped()
      assert.deepEqual(await w.told(), UNFINISHED)
      // One that did write a row stays unfinished.
      w.onCreate = () => { if (w.live.length === 2) throw Object.assign(new Error('stop'), { code: 'PLUGIN_WRITE_FENCE_UNAVAILABLE' }) }
      const half = await w.apply(await w.dryRun())
      assert.equal(half.body.error.details.partial, true, JSON.stringify(half.body))
      w.onCreate = null
      assert.deepEqual(await w.told(), UNFINISHED)
      await w.exportRefused()
      await w.pull()
      await w.exported(3)
    })
  })

  test(`IW-6 ${where}: a background pull with held rows does not finish an earlier write`, async () => {
    await world({ shared, lines: numbered(125) }, async (w) => {
      const first = await w.approve()
      assert.equal(w.ok(await w.batch(first)).status, 'paused')
      assert.deepEqual(await w.told(), UNFINISHED)
      w.lines = [...numbered(249), '0250', '0250']
      const held = await w.approve({ acceptManualConfirmHold: true })
      assert.equal(held.counts.manual_confirm, 1)
      assert.equal((await w.finish(held)).status, 'partial')
      assert.deepEqual(await w.told(), UNFINISHED)
      await w.exportRefused()
      w.lines = numbered(250)
      assert.equal((await w.finish(await w.approve())).status, 'succeeded')
      assert.deepEqual(await w.told(), later)
      await w.exported(250)
    })
  })
}

test('IW-7 shared table: a background write that dies half-way, and the neighbour on the same table', async () => {
  await world({ shared: true, lines: numbered(125) }, async (w) => {
    w.live.push({ id: 'rec_neighbour', sheetId: w.sharedSheet, version: 1, data: { projectNo: NEIGHBOUR, idempotencyKey: 'neighbour-1', active: false } })
    const job = await w.approve()
    await w.dieAt(30, () => w.batch(job))
    w.leasePasses()
    assert.deepEqual(await w.told(), UNFINISHED)
    assert.deepEqual(await w.told(NEIGHBOUR), NOTHING)

    assert.equal((await w.dryRun()).counts.add, 96)
    // The dead lease held up the whole sheet until this preview, as before; the mark holds up only its own project.
    const other = await w.exportFile(NEIGHBOUR)
    assert.equal(other.statusCode, 200, JSON.stringify(other.body))
    assert.deepEqual(await w.told(), UNFINISHED)
    await w.exportRefused()
    // The ordinary lane may finish what the background lane began.
    assert.equal((await w.pull()).status, 'succeeded')
    assert.deepEqual(await w.told(), NOTHING)
    await w.exported(125)
    assert.deepEqual([...w.h.context.storage.keys()].filter((key) => key.startsWith('stock-preparation:shared-write-mark:')), [], 'nothing is left behind')
  })
})

test('IW-8 shared table: a replaced job, a repeated request and a late preview', async () => {
  await world({ shared: true, lines: numbered(125) }, async (w) => {
    const replaced = await w.approve()
    await w.batch(replaced)
    const finished = await w.approve()
    await w.finish(finished)
    assert.deepEqual(await w.told(), NOTHING)
    assert.equal((await w.batch(replaced)).statusCode, 409)
    assert.equal(w.ok(await w.batch(finished)).status, 'succeeded')
    assert.deepEqual(await w.told(), NOTHING)
    await w.exported(125)

    // A preview that began before a later write says nothing about it.
    const marks = require('../lib/stock-preparation-shared-write-marks.cjs')
    const scope = { tenantId: TENANT, sheetId: w.sharedSheet, projectNo: PROJECT }
    const { storage } = w.h.context
    await marks.begin(storage, scope, { runId: 'later', fencingEpoch: 1, at: new Date(20) })
    await marks.foundNothingToWrite(storage, scope, { startedAt: new Date(20) })
    assert.equal(await marks.isUnfinished(storage, scope), true, 'a tie proves nothing')
    await marks.foundNothingToWrite(storage, scope, { startedAt: new Date(21) })
    assert.equal(await marks.isUnfinished(storage, scope), false)
    await marks.foundNothingToWrite(storage, scope, { startedAt: new Date(5) })
    assert.equal(await marks.isUnfinished(storage, scope), false, 'an older one takes nothing back')
    await marks.begin(storage, scope, { runId: 'newest', fencingEpoch: 2, at: new Date(30) })
    assert.equal(await marks.isUnfinished(storage, scope), true)
    await marks.finish(storage, scope, { runId: 'other', fencingEpoch: 3, complete: true, startedAt: new Date(25) })
    assert.equal(await marks.isUnfinished(storage, scope), true, 'an older pull without a write')
    await marks.finish(storage, scope, { runId: 'other', fencingEpoch: 3, complete: false, startedAt: new Date(31) })
    assert.equal(await marks.isUnfinished(storage, scope), true, 'rows left open')
    await marks.finish(storage, scope, { runId: 'other', fencingEpoch: 3, complete: true, startedAt: new Date(31) })
    assert.equal(await marks.isUnfinished(storage, scope), false, 'a newer pull that found every row in place')
    await marks.begin(storage, scope, { runId: 'newest', fencingEpoch: 2, at: new Date(32) })
    // A record nobody can read is not "finished".
    await marks.finish(storage, scope, { runId: 'newest', fencingEpoch: 2, complete: true, startedAt: new Date(29) })
    assert.equal(await marks.isUnfinished(storage, scope), false)
    await marks.begin(storage, scope, { runId: 'damaged', fencingEpoch: 4, at: new Date(40) })
    const [key] = [...storage.keys()].filter((entry) => entry.startsWith('stock-preparation:shared-write-mark:') && entry.endsWith(':write'))
    storage.set(key, { tenantId: TENANT, projectNo: PROJECT })
    assert.equal(await marks.isUnfinished(storage, scope), true)
    storage.list = async () => { throw new Error('synthetic: the store does not answer') }
    assert.notEqual((await w.exportFile()).statusCode, 200)
  })
})

test('IW-9 shared table: an archive row without a project number does not hide the unfinished write of another project', async () => {
  await world({ shared: true, lines: numbered(5) }, async (w) => {
    const { provisioning } = w.h.context.api.multitable
    const find = provisioning.findObjectSheet
    const archive = { id: 'sheet_archive_projects', baseId: 'base_syn', name: 'Projects', description: null, systemKind: null }
    provisioning.findObjectSheet = async (input) => (input.objectId === 'plm_stock_preparation_project' ? archive : find.call(provisioning, input))
    w.live.push({ id: 'rec_archive', sheetId: archive.id, version: 1, data: { projectId: 'archive-1', projectName: 'Synthetic' } })
    const preview = await w.dryRun()
    await w.dieAt(3, () => w.apply(preview))
    const { projects } = w.ok(await w.call('GET', '/api/integration/stock-preparation/operator/projects', { query: { includePullTargets: '1' } }))
    const unnumbered = projects.find((project) => project.projectId === 'archive-1')
    assert.equal(unnumbered.projectNo, null)
    assert.equal(unnumbered.lastPullOutcome, undefined)
    assert.deepEqual(await w.told(), UNFINISHED)
  })
})

test('IW-10 shared table: a late finish leaves every newer lease marked, even if it starts during cleanup', async () => {
  for (const duringDelete of [false, true]) {
    await world({ shared: true, lines: numbered(1) }, async (w) => {
      await w.pull()
      const marks = require('../lib/stock-preparation-shared-write-marks.cjs')
      const scope = { tenantId: TENANT, sheetId: w.sharedSheet, projectNo: PROJECT }
      const { storage } = w.h.context
      const previous = { runId: 'previous', fencingEpoch: 7, at: new Date(100) }
      const next = { runId: 'next', fencingEpoch: 8, at: new Date(100) }
      await marks.begin(storage, scope, previous)
      if (duringDelete) {
        const remove = storage.delete.bind(storage)
        storage.delete = async (key) => {
          storage.delete = remove
          await marks.begin(storage, scope, next)
          return remove(key)
        }
      } else {
        await marks.begin(storage, scope, next)
      }
      await marks.finish(storage, scope, { ...previous, complete: true, startedAt: new Date(90) })
      assert.deepEqual(await w.told(), UNFINISHED, 'the previous writer cannot release the new writer')
      await w.exportRefused()
      await marks.finish(storage, scope, { ...next, complete: true, startedAt: new Date(95) })
      assert.deepEqual(await w.told(), NOTHING)
      await w.exported(1)
    })
  }
})

test('IW-11 shared table: lease marks stay separate by tenant, sheet and project and a resumed job keeps one', async () => {
  await world({ shared: true, lines: numbered(1) }, async (w) => {
    const marks = require('../lib/stock-preparation-shared-write-marks.cjs')
    const scope = { tenantId: TENANT, sheetId: w.sharedSheet, projectNo: PROJECT }
    const { storage } = w.h.context
    const own = { runId: 'job', fencingEpoch: 1, at: new Date(100) }
    await marks.begin(storage, scope, own)
    for (const other of [{ tenantId: 'another' }, { sheetId: 'elsewhere' }, { projectNo: NEIGHBOUR }]) {
      assert.equal(await marks.isUnfinished(storage, { ...scope, ...other }), false)
      await marks.finish(storage, { ...scope, ...other }, { ...own, complete: true, startedAt: new Date(90) })
      assert.equal(await marks.isUnfinished(storage, scope), true)
    }
    for (let epoch = 2; epoch <= 5; epoch += 1) {
      await marks.begin(storage, scope, { ...own, fencingEpoch: epoch })
    }
    assert.equal([...storage.keys()].filter((key) => key.startsWith(marks.SHARED_WRITE_MARK_KEY_PREFIX)).length, 1)
    await marks.finish(storage, scope, { ...own, complete: true, startedAt: new Date(90) })
    assert.equal(await marks.isUnfinished(storage, scope), true, 'a late finish of the same job is also stale')
    await marks.finish(storage, scope, { ...own, fencingEpoch: 5, complete: true, startedAt: new Date(90) })
    assert.equal(await marks.isUnfinished(storage, scope), false)
  })
})

test('IW-12 shared table: a complete preview finishing late only removes the old lease', async () => {
  await world({ shared: true, lines: numbered(1) }, async (w) => {
    await w.pull()
    const marks = require('../lib/stock-preparation-shared-write-marks.cjs')
    const scope = { tenantId: TENANT, sheetId: w.sharedSheet, projectNo: PROJECT }
    const { storage } = w.h.context
    await marks.begin(storage, scope, { runId: 'previous', fencingEpoch: 4, at: new Date(100) })
    const remove = storage.delete.bind(storage)
    storage.delete = async (key) => {
      storage.delete = remove
      await marks.begin(storage, scope, { runId: 'later', fencingEpoch: 5, at: new Date(200) })
      return remove(key)
    }
    await marks.foundNothingToWrite(storage, scope, { startedAt: new Date(150) })
    assert.deepEqual(await w.told(), UNFINISHED)
    await w.exportRefused()
    await marks.foundNothingToWrite(storage, scope, { startedAt: new Date(200) })
    await w.exportRefused()
    await marks.foundNothingToWrite(storage, scope, { startedAt: new Date(201) })
    await w.exported(1)
  })
})

test('IW-13 shared table: unreadable marks mean unknown progress and no export, even over a previous success', async () => {
  await world({ shared: true, lines: numbered(1) }, async (w) => {
    await w.pull()
    const { storage } = w.h.context
    const list = storage.list
    storage.list = async () => { throw new Error('synthetic: the store does not answer') }
    const directory = w.ok(await w.call('GET', '/api/integration/stock-preparation/operator/projects', { query: { includePullTargets: '1' } }))
    const page = w.ok(await w.call('GET', '/api/integration/stock-preparation/projects/:projectNo/board'))
    assert.equal(directory.pullProgressUnread, true)
    assert.equal(page.pullProgressUnread, true)
    assert.equal(page.pulledRowCount, 1)
    assert.equal(page.lastPullCode, undefined)
    assert.equal(directory.projects.find((entry) => entry.projectNo === PROJECT).lastPullCode, undefined)
    const refusal = await w.exportFile()
    assert.equal(refusal.statusCode, 503)
    assert.equal(refusal.body.error.code, 'STOCK_PREP_EXPORT_STATE_UNREADABLE')
    assert.equal(refusal.sentBuffer, undefined)
    storage.list = list
    assert.equal(w.ok(await w.call('GET', '/api/integration/stock-preparation/projects/:projectNo/board')).pullProgressUnread, undefined)
    await w.exported(1)
  })
})

require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('stock-preparation-interrupted-write-routes.test.cjs', tests)
