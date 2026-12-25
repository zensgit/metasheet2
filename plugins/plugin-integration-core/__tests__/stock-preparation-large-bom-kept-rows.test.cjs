'use strict'

// 大 BOM 后台通道 × 「几条都留着」 — the REAL large-lane routes over the project-sheet substrate, driven with a saved
// table-scope `keep_multiple_rows` policy.
//
// THE GAP THIS SUITE CLOSES. The small apply refuses a plan that writes several kept rows for one material unless the
// request says `confirm.acceptDuplicateResolution: true` (409 TABLE_ACTION_DUPLICATE_RESOLUTION_REVIEW_REQUIRED). The
// large lane plans with the same saved policy but approved such a plan on an empty body and wrote the rows.
//
//   KR-1  an approval without the literal `true` is refused with the small lane's code, before any job, generation bump
//         or host write; the SAME expansion is then approved with the yes, and exactly the planned rows are written
//   KR-2  pulling again: the rows already written are skipped, never written twice, and the approval still asks
//   KR-3  a run-only choice sent with the plan call is held to the same rule
//   KR-4  a job approved before the rule existed (queued / paused / failed) is refused at its next chunk and left as it
//         was; a new expansion with the yes writes only the missing rows
//   KR-5  a plan without kept rows: approved on an empty body, its stored approval has no new key
//
// Synthetic values only.

const assert = require('node:assert/strict')
const harness = require('./support/stock-preparation-project-sheet-harness.cjs')

const ACTION_ID = 'plm.stock-preparation.pull-bom.v1'
const TENANT = 'tenant-lb-kept'
const PROJECT = 'PRJ-LB-KEPT'
const ADMIN = Object.freeze({ id: 'u_lb_kept', tenantId: TENANT, roles: ['admin'], permissions: ['integration:admin'] })
const JOBS_PATH = '/api/integration/table-actions/:actionId/large-bom/expansion-jobs'
const POLICIES_PATH = '/api/integration/table-actions/:actionId/conflict-policies'
const REVIEW_REQUIRED = 'TABLE_ACTION_DUPLICATE_RESOLUTION_REVIEW_REQUIRED'

const tests = []
const test = (name, fn) => tests.push([name, fn])
const plain = (value) => JSON.parse(JSON.stringify(value === undefined ? null : value))

/** `lines` order lines of ONE part: more than one is one material group that only a saved choice can tell apart. */
async function world({ lines = 3 } = {}, run) {
  const source = harness.makeSourceAdapter(PROJECT)
  const readBase = source.adapter.read
  source.adapter.read = async (input = {}) => {
    if (input.object !== 'DN_PDM_OrderDetailInfo') return readBase(input)
    const rows = Array.from({ length: lines }, (_, index) => ({ order_id: 'ORDER-SYN', part_id: 'PART-SYN', quantity: String(index + 2), sort_id: String((index + 1) * 10) }))
    return { records: rows.filter((row) => Object.entries(input.filters || {}).every(([field, wanted]) => row[field] === wanted)), nextCursor: null, done: true }
  }
  const h = harness.mountProjectSheetRoutes({
    tenantId: TENANT,
    projectNo: PROJECT,
    serviceExtras: { adapterRegistry: { createAdapter: () => source.adapter, listAdapterKinds: () => [] } },
  })
  const call = (method, routePath, { params = {}, body = {}, query = {} } = {}) => harness.call(h.routes, method, routePath, {
    user: ADMIN, params: { actionId: ACTION_ID, ...params }, body, query: { tenantId: TENANT, ...query },
  })
  const storage = h.context.storage
  const applyJobs = () => Array.from(storage.entries()).filter(([key]) => String(key).startsWith('stock-preparation:large-bom:apply:'))
  const w = {
    h,
    storage,
    applyJobs,
    writes: () => h.records.calls.filter(([name]) => name === 'createRecord' || name === 'patchRecord').length,
    async planned(planBody = {}) {
      const started = await call('POST', JOBS_PATH, { body: { parameters: { projectNo: PROJECT } } })
      assert.equal(started.statusCode, 202, JSON.stringify(started.body))
      const jobId = started.body.data.jobId
      const ran = await call('POST', `${JOBS_PATH}/:jobId/run`, { params: { jobId } })
      assert.equal(ran.body.data.status, 'completed', JSON.stringify(ran.body))
      const planned = await call('POST', `${JOBS_PATH}/:jobId/plan`, { params: { jobId }, body: planBody })
      assert.equal(planned.statusCode, 200, JSON.stringify(planned.body))
      return { jobId, plan: planned.body.data.evidence.plan }
    },
    approve: (jobId, body) => call('POST', `${JOBS_PATH}/:jobId/apply-jobs`, { params: { jobId }, body }),
    chunk: (jobId, applyJobId) => call('POST', `${JOBS_PATH}/:jobId/apply-jobs/:applyJobId/run`, { params: { jobId, applyJobId } }),
    async keepAll() {
      const { plan } = await w.planned()
      const { fingerprint } = plan.duplicateExpandedKeyDiagnostics.groups[0]
      const saved = await call('PUT', POLICIES_PATH, {
        body: { conflictType: 'duplicate_expanded_key', policies: [{ fingerprint, policy: 'keep_multiple_rows' }] },
        query: { projectNo: PROJECT },
      })
      assert.equal(saved.statusCode, 200, JSON.stringify(saved.body))
      return fingerprint
    },
  }
  try {
    h.seedRegistryRow(PROJECT)
    await run(w)
  } finally {
    h.restore()
  }
}

function assertKept(plan, groups, rows) {
  assert.equal(plan.counts.manual_confirm, 0, 'the saved choice releases the group')
  assert.equal(plan.duplicateExpandedKeyResolution.resolvedGroupCount, groups)
  assert.equal(plan.duplicateExpandedKeyResolution.resolvedRowCount, rows)
}

function assertReviewRequired(res, details, label) {
  assert.equal(res.statusCode, 409, `${label}: ${JSON.stringify(res.body)}`)
  assert.equal(res.body.error.code, REVIEW_REQUIRED, label)
  assert.deepEqual(plain(res.body.error.details), details, label)
  assert.equal(JSON.stringify(res.body).includes(PROJECT) || JSON.stringify(res.body).includes('SYN-0001'), false, `${label}: values-free`)
}

test('KR-1 an approval without the literal yes is refused before any job, bump or write; the same expansion is approved with it', async () => {
  await world({}, async (w) => {
    await w.keepAll()
    const { jobId, plan } = await w.planned()
    assertKept(plan, 1, 3)
    assert.equal(plan.counts.add, 3)
    for (const body of [
      {},
      { confirm: {} },
      { confirm: { acceptManualConfirmHold: true } },
      { confirm: { acceptDuplicateResolution: 'true' } },
      { confirm: { acceptDuplicateResolution: false } },
    ]) assertReviewRequired(await w.approve(jobId, body), { partial: false }, JSON.stringify(body))
    assert.deepEqual(w.applyJobs(), [], 'no checkpoint job was stored')
    assert.equal(w.writes(), 0, 'nothing was written')

    // A bump would have superseded this expansion, so its approval passing proves the refusals bumped nothing.
    const approved = await w.approve(jobId, { confirm: { acceptDuplicateResolution: true } })
    assert.equal(approved.statusCode, 202, JSON.stringify(approved.body))
    assert.equal(w.applyJobs()[0][1].approval.acceptDuplicateResolution, true, 'the yes is recorded on the job')
    const ran = await w.chunk(jobId, approved.body.data.jobId)
    assert.equal(ran.body.data.status, 'succeeded', JSON.stringify(ran.body))
    assert.equal(ran.body.data.counts.created, 3)
    assert.equal(w.writes(), 3)
  })
})

test('KR-2 pulling again skips the rows already written, and the approval still asks', async () => {
  await world({}, async (w) => {
    await w.keepAll()
    const first = await w.planned()
    const approved = await w.approve(first.jobId, { confirm: { acceptDuplicateResolution: true } })
    await w.chunk(first.jobId, approved.body.data.jobId)
    const again = await w.planned()
    assertKept(again.plan, 1, 3)
    assert.equal(again.plan.counts.add, 0)
    assertReviewRequired(await w.approve(again.jobId, {}), { partial: false }, 'again')
    const accepted = await w.approve(again.jobId, { confirm: { acceptDuplicateResolution: true } })
    const ran = await w.chunk(again.jobId, accepted.body.data.jobId)
    assert.equal(ran.body.data.status, 'succeeded', JSON.stringify(ran.body))
    assert.equal(ran.body.data.counts.created, 0)
    assert.equal(w.h.records.calls.filter(([name]) => name === 'createRecord').length, 3, 'no second copy of a kept row')
  })
})

test('KR-3 a run-only choice sent with the plan call is held to the same rule', async () => {
  await world({}, async (w) => {
    const { fingerprint } = (await w.planned()).plan.duplicateExpandedKeyDiagnostics.groups[0]
    const { jobId, plan } = await w.planned({
      conflictPolicyReview: { conflictType: 'duplicate_expanded_key', scope: 'run_only', policies: [{ fingerprint, policy: 'keep_multiple_rows' }] },
    })
    assertKept(plan, 1, 3)
    assertReviewRequired(await w.approve(jobId, {}), { partial: false }, 'run_only')
    assert.deepEqual(w.applyJobs(), [])
  })
})

test('KR-4 a job approved before the rule existed is refused at its next chunk and left as it was; a new expansion writes only what is missing', async () => {
  for (const status of ['queued', 'paused', 'failed']) {
    await world({}, async (w) => {
      await w.keepAll()
      const { jobId } = await w.planned()
      const approved = await w.approve(jobId, { confirm: { acceptDuplicateResolution: true } })
      const applyJobId = approved.body.data.jobId
      const [key, job] = w.applyJobs()[0]
      const landed = status === 'queued' ? 0 : 1
      if (landed) {
        // One chunk of one decision really lands, through the same route, before the job is turned into an old one.
        await w.storage.set(key, { ...plain(job), plan: { ...plain(job.plan), decisions: plain(job.plan.decisions).slice(0, 1) } })
        assert.equal((await w.chunk(jobId, applyJobId)).body.data.counts.created, 1)
      }
      const old = { ...plain(job), status, checkpoint: { nextDecisionIndex: landed, completedChunks: landed }, counts: { ...plain(job.counts), created: landed } }
      delete old.approval.acceptDuplicateResolution
      // A copy: this storage hands back the very object it was given, so `old` itself would follow any change to the job.
      await w.storage.set(key, plain(old))

      assertReviewRequired(await w.chunk(jobId, applyJobId), { reason: 'job_unacknowledged', partial: false }, status)
      assert.equal(w.writes(), landed, `${status}: this chunk wrote nothing`)
      assert.deepEqual(plain(await w.storage.get(key)), old, `${status}: the job is left as it was`)

      const again = await w.planned()
      assert.equal(again.plan.counts.add, 3 - landed)
      const accepted = await w.approve(again.jobId, { confirm: { acceptDuplicateResolution: true } })
      assert.equal((await w.chunk(again.jobId, accepted.body.data.jobId)).body.data.status, 'succeeded')
      assert.equal(w.h.records.calls.filter(([name]) => name === 'createRecord').length, 3, `${status}: three rows in all, none twice`)
    })
  }
})

test('KR-5 a plan without kept rows is approved on an empty body and its stored approval has no new key, even when the yes is sent', async () => {
  for (const body of [{}, { confirm: { acceptDuplicateResolution: true } }]) {
    await world({ lines: 1 }, async (w) => {
      const { jobId, plan } = await w.planned()
      assert.equal(plan.duplicateExpandedKeyResolution, undefined)
      const approved = await w.approve(jobId, body)
      assert.equal(approved.statusCode, 202, JSON.stringify(approved.body))
      assert.deepEqual(Object.keys(w.applyJobs()[0][1].approval), ['principal', 'permission', 'acceptManualConfirmHold', 'approvedAt'])
      const ran = await w.chunk(jobId, approved.body.data.jobId)
      assert.equal(ran.body.data.status, 'succeeded', JSON.stringify(ran.body))
      assert.equal(w.writes(), 1)
    })
  }
})

require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('stock-preparation-large-bom-kept-rows.test.cjs', tests)
