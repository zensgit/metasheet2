'use strict'

// A part that was renamed in PLM (same place, same PLM id) — the REAL routes of both lanes over the project-sheet
// substrate.
//
//   RP-1  small lane: the preview is held and says how many rows and which columns; the apply writes them only under the
//         literal `confirm.acceptIdentityUpdates: true`, leaves the human columns alone, and says the count in its
//         evidence and its log line; the next pull is clean
//   RP-2  large lane: the same yes at the approval; without it, or with `acceptManualConfirmHold`, the row stays as it is
//   RP-3  large lane: next to another held row the yes changes nothing
//   RP-4  every caller of the planner and of the writer, and the scheduled pull: only the two confirm bodies carry a yes
//   RP-5  both lanes: PLM drops the specification under the same name; the yes must carry the number of cleared ones
//
// Synthetic values only.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const harness = require('./support/stock-preparation-project-sheet-harness.cjs')

const ACTION_ID = 'plm.stock-preparation.pull-bom.v1'
const TENANT = 'tenant-renamed'
const PROJECT = 'PRJ-RENAMED'
const ADMIN = Object.freeze({ id: 'u_renamed', tenantId: TENANT, roles: ['admin'], permissions: ['integration:admin'] })
const DRY_RUN = '/api/integration/table-actions/:actionId/dry-run'
const APPLY = '/api/integration/table-actions/:actionId/apply'
const JOBS = '/api/integration/table-actions/:actionId/large-bom/expansion-jobs'
const LIB = path.join(__dirname, '..', 'lib')
const REPO = path.join(__dirname, '..', '..', '..')

const tests = []
const test = (name, fn) => tests.push([name, fn])

/** The row under its template's own column ids (the substrate stores `fld_<object>_<id>`). */
const logical = (data) => Object.fromEntries(Object.entries(data).map(([key, value]) => [key.replace(/^fld_[^_]+_/, ''), value]))

/** One project with a written first pull; then PLM renames the part. `held` adds a duplicate nobody decided. */
async function world(run, { held = false, extensionFieldIds = [] } = {}) {
  const part = { OBJ_ID: 'PART-SYN', IdentityNo: 'SYN-0001', IdentityName: 'OldName', Material: 'Synthetic', SysVer: 'V1' }
  const lines = [{ order_id: 'ORDER-SYN', part_id: 'PART-SYN', quantity: '2', sort_id: '10' }]
  const parts = [part, { ...part, OBJ_ID: 'PART-DUP', IdentityNo: 'SYN-0002' }]
  const source = harness.makeSourceAdapter(PROJECT)
  const readBase = source.adapter.read
  source.adapter.read = async (input = {}) => {
    const own = { DN_PDM_OrderDetailInfo: lines, DN_PDM_PartLibraryInfo: parts }[input.object]
    if (!own) return readBase(input)
    return { records: own.filter((row) => Object.entries(input.filters || {}).every(([field, wanted]) => row[field] === wanted)).map((row) => ({ ...row })), nextCursor: null, done: true }
  }
  const logs = []
  const h = harness.mountProjectSheetRoutes({
    tenantId: TENANT,
    projectNo: PROJECT,
    extensionFieldIds,
    serviceExtras: { adapterRegistry: { createAdapter: () => source.adapter, listAdapterKinds: () => [] } },
    logger: { info() {}, warn() {}, error() {}, logWithoutRequestContext: (level, message, fields) => logs.push(fields) },
  })
  const patches = harness.replayPatches(h.records)
  const call = (method, routePath, { params = {}, body = {} } = {}) => harness.call(h.routes, method, routePath, {
    user: ADMIN, params: { actionId: ACTION_ID, ...params }, body, query: { tenantId: TENANT },
  })
  const w = {
    h,
    logs,
    call,
    parameters: { projectNo: PROJECT },
    rows: async () => (await h.records.queryRecords({ sheetId: w.sheetId })).map((record) => logical(record.data)),
    preview: async () => (await call('POST', DRY_RUN, { body: { parameters: w.parameters } })).body.data,
    apply: (token, confirm = {}) => call('POST', APPLY, { body: { parameters: w.parameters, confirm: { dryRunToken: token, ...confirm } } }),
    async planned() {
      const jobId = (await call('POST', JOBS, { body: { parameters: w.parameters } })).body.data.jobId
      await call('POST', `${JOBS}/:jobId/run`, { params: { jobId } })
      const planned = await call('POST', `${JOBS}/:jobId/plan`, { params: { jobId } })
      assert.equal(planned.statusCode, 200, JSON.stringify(planned.body))
      return { jobId, plan: planned.body.data.evidence.plan }
    },
    approve: (jobId, confirm) => call('POST', `${JOBS}/:jobId/apply-jobs`, { params: { jobId }, body: { confirm } }),
    chunk: async (jobId, approved) => (await call('POST', `${JOBS}/:jobId/apply-jobs/:applyJobId/run`, { params: { jobId, applyJobId: approved.body.data.jobId } })).body.data,
    stored: (prefix) => Array.from(h.context.storage.entries()).filter(([key]) => String(key).startsWith(prefix)).map(([, value]) => value),
  }
  try {
    const { sheetId, objectId } = h.seedRegistryRow(PROJECT)
    w.sheetId = sheetId
    if (extensionFieldIds.length) harness.seedObject(h.provisioning, h.staging, objectId, extensionFieldIds)
    const rowCount = async () => (await call('GET', '/api/integration/stock-preparation/projects/:projectNo/target', { params: w.parameters })).body.data.rowCount
    assert.equal(await rowCount(), 0)
    const first = await w.apply((await w.preview()).dryRunToken)
    assert.equal(first.body.data.status, 'succeeded', JSON.stringify(first.body))
    assert.equal(await rowCount(), (await w.rows()).length)
    // A person fills in the row, then PLM renames the part and changes its quantity.
    const [record] = await h.records.queryRecords({ sheetId: w.sheetId })
    const prefix = Object.keys(record.data).find((key) => key.endsWith('_componentName')).slice(0, -'componentName'.length)
    patches.push({ recordId: record.id, sheetId: w.sheetId, changes: { [`${prefix}notes`]: 'typed by a person', [`${prefix}demandDate`]: '2026-12-31' } })
    Object.assign(part, { IdentityName: 'NewName', Material: 'Other' })
    lines[0].quantity = '5'
    if (held) lines.push({ ...lines[0], part_id: 'PART-DUP', sort_id: '20' }, { ...lines[0], part_id: 'PART-DUP', sort_id: '30' })
    logs.length = 0
    w.part = part
    w.edit = async (values) => patches.push({ recordId: record.id, sheetId: w.sheetId, changes: Object.fromEntries(Object.entries(values).map(([id, value]) => [`${prefix}${id}`, value])) })
    const before = patches.length
    w.patches = () => patches.slice(before).filter((patch) => patch.sheetId === w.sheetId).map((patch) => logical(patch.changes))
    await run(w)
  } finally {
    h.restore()
  }
}

const HELD = { rowCount: 1, changedFieldCounts: { componentName: 1, material: 1 }, onlyHolds: true }

async function assertRenamedAndKept(w) {
  const [row] = await w.rows()
  assert.deepEqual(
    [row.componentName, row.material, Number(row.totalQuantity), row.notes, row.demandDate],
    ['NewName', 'Other', 5, 'typed by a person', '2026-12-31'],
  )
  assert.equal(JSON.parse(row.lastPlmConflictSummary).type, 'confirmed_identity_update')
  for (const changes of w.patches()) assert.equal('notes' in changes || 'demandDate' in changes, false)
}

test('RP-1 the small apply writes a renamed part only under the literal yes, and says how many it accepted', async () => {
  await world(async (w) => {
    const held = await w.preview()
    assert.equal(held.status, 'manual_confirm_required')
    assert.deepEqual(held.evidence.plan.identityChanges, HELD)
    for (const confirm of [{}, { acceptIdentityUpdates: 'true' }, { acceptIdentityUpdates: 1 }, { acceptDuplicateResolution: true }]) {
      const refused = await w.apply((await w.preview()).dryRunToken, confirm)
      assert.deepEqual([refused.statusCode, refused.body.error.code], [409, 'TABLE_ACTION_MANUAL_CONFIRM_REQUIRED'], JSON.stringify(confirm))
    }
    assert.deepEqual(w.patches(), [])

    const applied = await w.apply((await w.preview()).dryRunToken, { acceptIdentityUpdates: true })
    assert.equal(applied.body.data.status, 'succeeded', JSON.stringify(applied.body))
    assert.equal(applied.body.data.apply.counts.updated, 1)
    assert.equal(applied.body.data.evidence.dryRun.plan.acceptedIdentityUpdates, 1)
    await assertRenamedAndKept(w)
    const logged = w.logs.filter((fields) => fields && fields.operation === 'apply')
    assert.deepEqual(logged.map((fields) => [fields.plannedUpdate, fields.updated, fields.acceptedIdentityUpdates]), [[1, 1, 1]])
    assert.equal(/NewName|OldName|SYN-/.test(JSON.stringify([held.evidence.plan, applied.body, w.logs])), false, 'values-free')

    const next = await w.preview()
    assert.deepEqual([next.status, next.counts.skip], ['ready', 1])
    assert.equal('identityChanges' in next.evidence.plan, false)
  })
})

test('RP-2 the large lane takes the same yes at its approval, and leaves the row alone without it', async () => {
  await world(async (w) => {
    const { jobId, plan } = await w.planned()
    assert.deepEqual(plan.identityChanges, HELD)
    for (const confirm of [{}, { acceptIdentityUpdates: 'true' }, { acceptDuplicateResolution: true }]) {
      const refused = await w.approve(jobId, confirm)
      assert.deepEqual([refused.statusCode, refused.body.error.code], [409, 'LARGE_BOM_APPLY_MANUAL_CONFIRM_ACK_REQUIRED'], JSON.stringify(confirm))
    }
    assert.deepEqual(w.stored('stock-preparation:large-bom:apply:'), [], 'no job was stored')

    const accepted = await w.approve(jobId, { acceptIdentityUpdates: true })
    assert.equal(accepted.statusCode, 202, JSON.stringify(accepted.body))
    assert.equal(w.stored('stock-preparation:large-bom:apply:')[0].approval.acceptIdentityUpdates, true, 'the yes is recorded')
    const ran = await w.chunk(jobId, accepted)
    assert.deepEqual([ran.status, ran.counts.updated, ran.counts.held, ran.evidence.acceptedIdentityUpdates], ['succeeded', 1, 0, 1])
    await assertRenamedAndKept(w)
    const again = await w.planned()
    assert.deepEqual([again.plan.valid, again.plan.counts.skip], [true, 1])
  })
  // The administrator's older acknowledgement still means "leave the held rows": it is not this yes.
  await world(async (w) => {
    const { jobId } = await w.planned()
    const acknowledged = await w.approve(jobId, { acceptManualConfirmHold: true })
    const [job] = w.stored('stock-preparation:large-bom:apply:')
    assert.equal('acceptIdentityUpdates' in job.approval, false)
    const ran = await w.chunk(jobId, acknowledged)
    assert.deepEqual([ran.counts.updated, ran.counts.held, 'acceptedIdentityUpdates' in ran.evidence], [0, 1, false])
    assert.equal((await w.rows())[0].componentName, 'OldName')
  })
})

test('RP-3 next to another held row the yes changes nothing in the large lane', async () => {
  await world(async (w) => {
    const { jobId, plan } = await w.planned()
    assert.deepEqual([plan.counts.manual_confirm, plan.identityChanges.onlyHolds], [2, false])
    assert.equal(w.stored('stock-preparation:large-bom:').some((job) => job.planArtifact && 'planWithIdentityUpdates' in job.planArtifact), false)
    const refused = await w.approve(jobId, { acceptIdentityUpdates: true })
    assert.deepEqual([refused.statusCode, refused.body.error.code], [409, 'LARGE_BOM_APPLY_MANUAL_CONFIRM_ACK_REQUIRED'])
    assert.deepEqual(w.patches(), [])
  }, { held: true })
})

test('RP-4 no caller of the planner or the writer can accept a rename without a confirm body', () => {
  const read = (file) => fs.readFileSync(file, 'utf8')
  const sources = fs.readdirSync(LIB).filter((name) => name.endsWith('.cjs')).map((name) => [name, read(path.join(LIB, name))])
  const holders = (pattern) => sources.filter(([, text]) => pattern.test(text)).map(([name]) => name).sort()
  const linesOf = (name, needle) => read(path.join(LIB, name)).split('\n').map((line) => line.trim()).filter((line) => line.includes(needle) && !line.startsWith('//'))

  assert.deepEqual(holders(/\bplanStockPreparationConflicts\b\s*[(,)]/), [
    'stock-preparation-conflict-planner.cjs',
    'stock-preparation-large-bom-jobs.cjs',
    'stock-preparation-selected-append-data.cjs',
    'stock-preparation-table-actions.cjs',
  ])
  assert.deepEqual(holders(/\bapplyStockPreparationPlan\(/), [
    'stock-preparation-apply-writer.cjs',
    'stock-preparation-large-bom-jobs.cjs',
    'stock-preparation-table-actions.cjs',
  ])
  // The flag itself: the two confirm bodies, and the lanes behind them.
  assert.deepEqual(holders(/acceptIdentityUpdates/), [
    'http-routes.cjs',
    'stock-preparation-conflict-planner.cjs',
    'stock-preparation-large-bom-jobs.cjs',
    'stock-preparation-table-actions.cjs',
  ])
  assert.deepEqual(linesOf('http-routes.cjs', 'acceptIdentityUpdates'), Array(2).fill('acceptIdentityUpdates: confirm.acceptIdentityUpdates === true,'))
  assert.deepEqual(linesOf('stock-preparation-table-actions.cjs', 'planWithIdentityUpdates'), [
    'planWithIdentityUpdates: () => planWithReview(conflictPolicyReview, true),',
    'dryRun.plan = dryRun.planWithIdentityUpdates()',
  ])
  assert.deepEqual(linesOf('http-routes.cjs', 'clearedSpecCount'), Array(2).fill('clearedSpecCount: confirm.clearedSpecCount,'))
  assert.deepEqual(linesOf('http-routes.cjs', 'replacedRowCount'), Array(2).fill('replacedRowCount: confirm.replacedRowCount,'))
  assert.deepEqual(linesOf('stock-preparation-table-actions.cjs', 'saysYesToIdentityUpdates('), [
    'if (saysYesToIdentityUpdates(input, heldIdentityChangesOf(dryRun.plan))) {',
  ])
  assert.deepEqual(linesOf('stock-preparation-large-bom-jobs.cjs', 'saysYesToIdentityUpdates('), [
    'const identityUpdatesAccepted = isPlainObject(planArtifact.planWithIdentityUpdates) && saysYesToIdentityUpdates(input, heldIdentityChangesOf(planArtifact.plan))',
  ])
  // The planner's third caller hands it no existing rows, so it can only ADD.
  assert.equal(read(path.join(LIB, 'stock-preparation-selected-append-data.cjs')).includes('existingRows'), false)
  // The scheduled pull skips a held preview and never sends a yes.
  const scheduled = read(path.join(REPO, 'scripts', 'ops', 'stock-preparation-scheduled-pull.mjs'))
  assert.equal(/accept(IdentityUpdates|DuplicateResolution|ManualConfirmHold)/.test(scheduled), false)
  assert.match(scheduled, /if \(data\.status === 'manual_confirm_required'\) \{\r?\n\s+return \{ \.\.\.record, action: 'skipped_manual_confirm_required'/)
})

test('RP-5 a specification that PLM dropped under the same name is cleared only under a yes that says how many, in both lanes', async () => {
  for (const lane of ['small', 'large']) {
    await world(async (w) => {
      // The sheet shows where the old value came from.
      await w.edit({ componentName: 'Valve', material: 'Synthetic', componentSpec: 'DN50', ext_nameAndSpec: 'Valve DN50' })
      Object.assign(w.part, { IdentityName: 'Valve', Material: 'Synthetic' })
      const ask = async (confirm) => {
        if (lane === 'small') {
          const preview = await w.preview()
          return { plan: preview.evidence.plan, answer: await w.apply(preview.dryRunToken, confirm) }
        }
        const { jobId, plan } = await w.planned()
        const answer = await w.approve(jobId, confirm)
        if (answer.statusCode === 202) await w.chunk(jobId, answer)
        return { plan, answer }
      }
      for (const confirm of [{}, { acceptIdentityUpdates: true }, { acceptIdentityUpdates: true, clearedSpecCount: 2 }]) {
        const { plan, answer } = await ask(confirm)
        assert.deepEqual(plan.identityChanges, { rowCount: 1, changedFieldCounts: { componentSpec: 1 }, clearedSpecCount: 1, onlyHolds: true }, lane)
        assert.equal(answer.statusCode, 409, `${lane}: ${JSON.stringify(confirm)}`)
      }
      assert.equal((await w.rows())[0].componentSpec, 'DN50', lane)
      assert.equal((await ask({ acceptIdentityUpdates: true, clearedSpecCount: 1 })).answer.statusCode < 300, true, lane)
      const [row] = await w.rows()
      assert.deepEqual([row.componentSpec, row.componentName, row.notes], [null, 'Valve', 'typed by a person'], lane)
      assert.equal((await w.preview()).counts.skip, 1, `${lane}: the next pull asks nothing`)
    }, { extensionFieldIds: ['ext_nameAndSpec'] })
  }
})

require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('stock-preparation-renamed-part-routes.test.cjs', tests)
