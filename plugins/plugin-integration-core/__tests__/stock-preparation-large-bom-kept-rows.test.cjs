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
// AND WHAT A PERSON FILLED IN STAYS WITH ITS LINE, on both lanes over the same sheet:
//
//   KR-6  one line, two, one, two: a row stays the row of its line, the other one comes and goes, and pulling again
//         writes nothing
//   KR-7  rows that cannot be paired: held, with the numbers; written only under a yes that repeats the number of old rows;
//         the entries stay in the inactive rows
//   KR-8  large lane: a run that breaks off after a yes never gives an old row to a line, and the pull-batch plan covers
//         the rows that only the yes adds
//
//   KR-9  sheets written by the old planner keep their active replacement row after an upgrade
//   KR-10 a second replacement stops after retiring rows, then either lane resumes from the persisted sheet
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
  let orderLines = Array.from({ length: lines }, (_, index) => [(index + 1) * 10, index + 2])
  const source = harness.makeSourceAdapter(PROJECT)
  const readBase = source.adapter.read
  source.adapter.read = async (input = {}) => {
    if (input.object !== 'DN_PDM_OrderDetailInfo') return readBase(input)
    const rows = orderLines.map(([sortId, quantity]) => ({ order_id: 'ORDER-SYN', part_id: 'PART-SYN', quantity: String(quantity), sort_id: String(sortId) }))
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
  const patches = harness.replayPatches(h.records)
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
    setLines: (next) => { orderLines = next },
    rows: async () => (await h.records.queryRecords({ sheetId: w.sheetId })).map((record) => ({
      id: record.id, ...Object.fromEntries(Object.entries(record.data).map(([key, value]) => [key.replace(/^fld_[^_]+_/, ''), value])),
    })),
    /** What a person types into a row: here the quantity it stood for, so a test sees when an entry changes its line. */
    async fill() {
      for (const record of await h.records.queryRecords({ sheetId: w.sheetId })) {
        const prefix = Object.keys(record.data).find((key) => key.endsWith('_rawQuantity')).slice(0, -'rawQuantity'.length)
        if (!record.data[`${prefix}notes`]) patches.push({ recordId: record.id, sheetId: w.sheetId, changes: { [`${prefix}notes`]: `for ${record.data[`${prefix}rawQuantity`]}` } })
      }
    },
    state: async () => (await w.rows()).map((row) => `${row.active === false ? '-' : ''}${Number(row.rawQuantity)}: ${row.notes || ''}`).sort(),
    /** One pull of one lane, with the yes to kept rows where the page would send it. */
    async pull(lane, confirm = {}) {
      const body = (plan) => ({ ...(plan.duplicateExpandedKeyResolution?.resolvedGroupCount ? { acceptDuplicateResolution: true } : {}), ...confirm })
      if (lane === 'small') {
        const parameters = { projectNo: PROJECT }
        const { evidence: { plan }, dryRunToken } = (await call('POST', '/api/integration/table-actions/:actionId/dry-run', { body: { parameters } })).body.data
        return { plan, res: await call('POST', '/api/integration/table-actions/:actionId/apply', { body: { parameters, confirm: { dryRunToken, ...body(plan) } } }) }
      }
      const { jobId, plan } = await w.planned()
      const res = await w.approve(jobId, { confirm: body(plan) })
      return { plan, res: res.statusCode === 202 ? await w.chunk(jobId, res.body.data.jobId) : res }
    },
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
    w.sheetId = h.seedRegistryRow(PROJECT).sheetId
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

const LANES = ['small', 'large']
function assertPulled({ plan, res }, counts, label) {
  assert.equal(res.statusCode < 300 && res.body.data.status, 'succeeded', `${label}: ${JSON.stringify(res.body)}`)
  assert.deepEqual([plan.counts.add, plan.counts.update, plan.counts.inactive, plan.counts.manual_confirm], counts, label)
}

test('KR-6 one line, two, one, two: each row stays the row of its line, and a second pull writes nothing', async () => {
  const [one, two] = [[[10, 2]], [[10, 2], [20, 3]]]
  for (const lane of LANES) {
    await world({}, async (w) => {
      w.setLines(two)
      await w.keepAll()
      w.setLines(one)
      assertPulled(await w.pull(lane), [1, 0, 0, 0], lane)
      await w.fill()
      const [first] = await w.rows()
      const steps = [
        [two, [1, 0, 0, 0], ['2: for 2', '3: ']],
        [one, [0, 0, 1, 0], ['-3: for 3', '2: for 2']],
        [two, [0, 1, 0, 0], ['2: for 2', '3: for 3']],
        [[[20, 3]], [0, 0, 1, 0], ['-2: for 2', '3: for 3']],
      ]
      for (const [lines, counts, state] of steps) {
        w.setLines(lines)
        assertPulled(await w.pull(lane), counts, `${lane} ${JSON.stringify(lines)}`)
        assert.deepEqual(await w.state(), state, `${lane} ${JSON.stringify(lines)}`)
        const writes = w.writes()
        assertPulled(await w.pull(lane), [0, 0, 0, 0], `${lane} again`)
        assert.equal(w.writes(), writes, `${lane}: nothing written`)
        await w.fill()
      }
      const rows = await w.rows()
      assert.equal(rows[0].id, first.id)
      assert.equal(rows[0].idempotencyKey, first.idempotencyKey, 'the row written alone kept its key')
      assert.equal(new Set(rows.map((row) => row.idempotencyKey)).size, rows.length)
    })
  }
})

test('KR-7 rows that nobody can pair with a line are written only under a yes with their number, and no entry changes its line', async () => {
  for (const lane of LANES) {
    await world({ lines: 2 }, async (w) => {
      await w.keepAll()
      assertPulled(await w.pull(lane), [2, 0, 0, 0], lane)
      await w.fill()
      // The first line went and the second took its number, or the second went and the first changed.
      w.setLines([[10, 3]])
      const writes = w.writes()
      for (const confirm of [{}, { acceptIdentityUpdates: true }, { acceptIdentityUpdates: true, replacedRowCount: 1 }, { acceptIdentityUpdates: 'true', replacedRowCount: 2 }, { replacedRowCount: 2 }]) {
        const { plan, res } = await w.pull(lane, confirm)
        assert.deepEqual(plan.identityChanges, { rowCount: 0, changedFieldCounts: {}, replacedRowCount: 2, replacedLineCount: 1, onlyHolds: true })
        assert.deepEqual([res.statusCode, res.body.error.code], [409, lane === 'small' ? 'TABLE_ACTION_MANUAL_CONFIRM_REQUIRED' : 'LARGE_BOM_APPLY_MANUAL_CONFIRM_ACK_REQUIRED'], JSON.stringify(confirm))
        assert.equal(JSON.stringify(plan).includes(PROJECT) || JSON.stringify(plan).includes('SYN-0001'), false, 'values-free')
      }
      assert.equal(w.writes(), writes, `${lane}: nothing written without the yes`)

      const { res } = await w.pull(lane, { acceptIdentityUpdates: true, replacedRowCount: 2 })
      assert.equal(res.statusCode < 300 && res.body.data.status, 'succeeded', JSON.stringify(res.body))
      if (lane === 'large') assert.equal(w.applyJobs().at(-1)[1].approval.acceptIdentityUpdates, true, 'the yes is recorded')
      assert.deepEqual(await w.state(), ['-2: for 2', '-3: for 3', '3: '], lane)
      assertPulled(await w.pull(lane), [0, 0, 0, 0], `${lane} again`)
    })
  }
})

test('KR-8 a large run that breaks off after the yes gives no old row to a line, and the pull-batch plan covers what the yes adds', async () => {
  for (const landed of [0, 1, 2]) {
    await world({ lines: 2 }, async (w) => {
      await w.keepAll()
      assertPulled(await w.pull('large'), [2, 0, 0, 0], 'first')
      await w.fill()
      w.setLines([[10, 3]])
      const { jobId } = await w.planned()
      const approved = await w.approve(jobId, { confirm: { acceptIdentityUpdates: true, replacedRowCount: 2 } })
      const [key, job] = w.applyJobs().at(-1)
      assert.deepEqual(job.plan.decisions.map((entry) => entry.decision), ['inactive', 'inactive', 'add'], 'the old rows go first')
      if (landed) {
        await w.storage.set(key, { ...plain(job), plan: { ...plain(job.plan), decisions: plain(job.plan.decisions).slice(0, landed) } })
        assert.equal((await w.chunk(jobId, approved.body.data.jobId)).body.data.status, 'succeeded')
      }
      // Somebody pulls again instead of going on with that run.
      const { plan } = await w.planned()
      const confirm = plan.counts.manual_confirm ? { acceptIdentityUpdates: true, replacedRowCount: plan.identityChanges.replacedRowCount } : {}
      assert.equal(Boolean(plan.counts.manual_confirm), landed < 2, 'an old row that is still active is asked about again')
      assert.equal((await w.pull('large', confirm)).res.body.data.status, 'succeeded')
      assert.deepEqual(await w.state(), ['-2: for 2', '-3: for 3', '3: '], `broken off after ${landed}`)
    })
  }
  const { planLargeBomBackgroundExpansionJob } = require('../lib/stock-preparation-large-bom-jobs.cjs')
  await world({ lines: 2 }, async (w) => {
    await w.keepAll()
    await w.pull('large')
    w.setLines([[10, 3]])
    const { jobId } = await w.planned()
    const [key, job] = Array.from(w.storage.entries()).find(([, value]) => value && value.jobId === jobId)
    const seen = []
    await planLargeBomBackgroundExpansionJob({
      storage: w.storage, tenantId: job.tenantId, workspaceId: job.workspaceId, projectId: job.projectId, actionId: ACTION_ID, jobId, existingRows: (await w.rows()).map((row) => ({ ...row, rawQuantity: Number(row.rawQuantity) })),
      pullBatchPlanFor: ({ plan }) => { seen.push(plan.decisions.filter((entry) => entry.decision === 'add').length); return null },
    })
    assert.ok(key)
    assert.deepEqual(seen, [1], 'the writer refuses an added row that the stored pull-batch plan does not cover')
  })
})

test('KR-10 a fresh pull after a second replacement never revives notes from the first generation', async () => {
  for (const lane of LANES) {
    await world({ lines: 2 }, async (w) => {
      await w.keepAll()
      assertPulled(await w.pull('small'), [2, 0, 0, 0], 'original')
      await w.fill()
      const confirm = { acceptIdentityUpdates: true, replacedRowCount: 2, acceptDuplicateResolution: true }
      w.setLines([[10, 3], [20, 2]])
      assert.equal((await w.pull('small', confirm)).res.body.data.status, 'succeeded')
      await w.fill()
      w.setLines([[10, 2], [20, 3]])
      const { jobId } = await w.planned()
      const approved = await w.approve(jobId, { confirm })
      const [key, job] = w.applyJobs().at(-1)
      const decisions = plain(job.plan.decisions).slice(0, 2)
      assert.deepEqual(decisions.map((entry) => entry.decision), ['inactive', 'inactive'])
      await w.storage.set(key, { ...plain(job), plan: { ...plain(job.plan), decisions } })
      assert.equal((await w.chunk(jobId, approved.body.data.jobId)).body.data.status, 'succeeded')
      const history = await w.rows()
      assert.equal(history.length, 4)
      assert.ok(history.every((row) => row.active === false && row.lastPlmConflictSummary === '{"type":"confirmed_duplicate_replacement"}'))
      assertPulled(await w.pull(lane), [2, 0, 0, 0], lane)
      assert.deepEqual(await w.state(), ['-2: for 2', '-2: for 2', '-3: for 3', '-3: for 3', '2: ', '3: '])
      assertPulled(await w.pull(lane), [0, 0, 0, 0], 'settled')
    })
  }
})

test('KR-9 a single replacement row filled in after an old-server shrink stays active after upgrade', async () => {
  for (const lane of LANES) {
    await world({ lines: 2 }, async (w) => {
      await w.keepAll()
      assertPulled(await w.pull(lane), [2, 0, 0, 0], lane)
      await w.fill()
      // Before the fix a 2 -> 1 pull wrote one clean row and retired both originals during that same run.
      const records = await w.h.records.queryRecords({ sheetId: w.sheetId })
      const prefix = Object.keys(records[0].data).find((key) => key.endsWith('_rawQuantity')).slice(0, -'rawQuantity'.length)
      const stamp = { [prefix + 'lastPlmRefreshRunId']: 'old-shrink', [prefix + 'lastPlmRefreshAt']: '2026-12-25T09:00:00.000Z' }
      for (const { id } of records) {
        await w.h.records.patchRecord({
          recordId: id, sheetId: w.sheetId,
          changes: { ...stamp, [prefix + 'active']: false, [prefix + 'lastPlmRefreshDecision']: 'inactive' },
        })
      }
      const first = records.find(({ data }) => Number(data[prefix + 'rawQuantity']) === 2).data
      const replacement = await w.h.records.createRecord({
        sheetId: w.sheetId,
        data: {
          ...first, ...stamp, [prefix + 'idempotencyKey']: first[prefix + 'idempotencyKey'].split('::duplicate:')[0],
          [prefix + 'notes']: 'filled again', [prefix + 'lastPlmRefreshDecision']: 'add',
        },
      })
      for (const [lines, counts] of [
        [[[10, 2]], [0, 0, 0, 0]],
        [[[10, 5]], [0, 1, 0, 0]],
        [[[10, 5], [20, 3]], [0, 1, 0, 0]],
      ]) {
        w.setLines(lines)
        assertPulled(await w.pull(lane), counts, lane)
        const live = (await w.rows()).filter((entry) => entry.active)
        assert.equal(live.length, lines.length)
        const refilled = live.find((entry) => entry.id === replacement.id)
        assert.deepEqual([Number(refilled.rawQuantity), refilled.notes], [lines[0][1], 'filled again'])
      }
    })
  }
})

require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('stock-preparation-large-bom-kept-rows.test.cjs', tests)
