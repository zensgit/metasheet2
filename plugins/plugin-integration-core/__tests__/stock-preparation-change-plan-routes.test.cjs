'use strict'

// Batch-refresh step 5, PR-8 — THE THREE CHANGE-PLAN ROUTES (lib/http-routes.cjs stockPreparationRefreshChangePlan*;
// lib/stock-preparation-refresh-decisions.cjs readChangePlanCurrent / confirmChangePlan / completeChangeReview) on the
// shared project-sheet substrate: the REAL store, the REAL governance reader and the REAL lock over ONE fake db
// (`lockOnRefreshDb`), the REAL dry-run / apply routes over the canonical synthetic S/P source, and a version-faithful
// sheet (records.ts: `expectedVersion` compared, version + 1 per patch). Design §10.3 (1)-(5), §13; plan §9.3 C01-C12;
// register R-63.
//
//   CR-E2E  the whole step-5 loop through the routes: first pull, a person's note, a changed read suspends with two
//           content holds; GET current (the proposal, presence booleans only, ONE audit row, no receipt); GET holds
//           (the receipt); POST confirm (201: the plan confirmed, the holds resolved, the bump `change_plan_confirm`,
//           the audit row on the transaction); the re-preview mints a token bound to the plan; the apply writes ONLY
//           the plan's fields + RUN, each patch carrying the version; the preview answers review_pending (no token,
//           stamped); GET current shows the written plan with the current values and a receipt; POST review (200, the
//           audit row); the next preview mints again.
//   CR-G    the gate on all three: unwired governance 501 after the gate; read / operate / legacy 403, anonymous 401, a
//           tenantless platform admin 403 OPERATOR_SCOPE_TENANT_REQUIRED with zero audit / host work / receipts; the
//           closed allow-lists and the typed confirmProjectNo (400).
//   CR-W2   a continuation store without the change-plan transactions (an older build): 501 decision_store by name.
//   CR-404  the review by id is never an existence oracle: another tenant's plan, another project's plan and an unknown
//           id answer the same bytes.
//   CR-FP   the confirm's fast path (never takes the state row, nothing persisted, no decision audit row): the hold
//           set incomplete, each echo moved, the receipt short, a structure hold (C07), a runbook-only hold (S25), an
//           unfinished execution (RECOVERY_PENDING); the page names each as `proposal.blocked`.
//   CR-CMB  the combined confirm (candidate_content_differs): the history acknowledgement (400), NOT_PILOT without the
//           pilot marker (before the state row); with it 201 — the relationship and the plan in ONE transaction.
//   CR-N1   review fix N1: the pilot marker cleared AFTER the route's consult (the fast path passed) is refused 409
//           NOT_PILOT by the store under the state-row lock — no plan, no relationship, no bump, no audit row.
//   CR-N3   review fix N3 (C06): after a review the source moves AND a host-side write puts exactly that value into the
//           reviewed cell: the next preview is suspended on a reviewed_content_moved hold (the formal surfaces refused),
//           and confirm -> controlled update -> review closes it with the reviewed digest as the review baseline.
//   CR-RV   the review: a confirmed (unwritten) plan STALE not_written; a live writer WRITE_LOCKED; a moved echo; a
//           person's edit after the page => the receipt fingerprint_moved, then content_moved; an open hold BLOCKED; a
//           confirmed plan BLOCKED change_plan_pending; that plan's write absorbs the written one (STALE plan_replaced)
//           and its own review completes (B1: no deadlock).
//   CR-AU   the read order (PR-4 note 0): an audit failure serves no receipt and no body; a not-governed project's page
//           is audited and carries no receipt; its confirm and review refuse.
// Synthetic values only.

const assert = require('node:assert/strict')
const path = require('node:path')

const LIB = path.join(__dirname, '..', 'lib')
const harness = require('./support/stock-preparation-project-sheet-harness.cjs')
const refreshKit = require('./support/stock-preparation-refresh-store-kit.cjs')
const { world: executionWorld } = require('./support/stock-preparation-execution-confirmation-kit.cjs')
const lockKit = require('./support/stock-preparation-project-write-lock-kit.cjs')
const F = require('./support/stock-preparation-continuation-fixtures.cjs')
const tableActions = require(path.join(LIB, 'stock-preparation-table-actions.cjs'))
const pairing = require(path.join(LIB, 'stock-preparation-continuation-pairing.cjs'))
const storeModule = require(path.join(LIB, 'stock-preparation-continuation-store.cjs'))
const { createSelectedDispatchService } = require(path.join(LIB, 'stock-preparation-selected-dispatch-service.cjs'))
const { RUN_FIELD_IDS } = require(path.join(LIB, 'stock-preparation-conflict-planner.cjs'))
const { STOCK_PREP_OPERATE, STOCK_PREP_PULL, STOCK_PREP_READ } = require(path.join(LIB, 'stock-preparation-workbench-access.cjs'))
const { PROJECT_WRITE_LOCK_TABLE, PROJECT_WRITE_ERROR_CODES, sheetWriteScopeKey } = require(path.join(LIB, 'stock-preparation-project-write-lock.cjs'))
const { REFRESH_DECISION_ERROR_CODES: CODES, REFRESH_DECISION_AUDIT, READ_RECEIPT_KEY_PREFIX, readChangePlanCurrent } = require(path.join(LIB, 'stock-preparation-refresh-decisions.cjs'))
const { readProjectRefreshState, formalSurfaceVerdict } = require(path.join(LIB, 'stock-preparation-refresh-state.cjs'))

const tests = []
const test = (name, fn) => tests.push([name, fn])

const T = storeModule.REFRESH_STORE_TABLES
const TENANT = 'tenant-cr-a'
const OTHER_TENANT = 'tenant-cr-b'
const PROJECT = F.PROJECT_NO
const BASE = '/api/integration/stock-preparation/projects/:projectNo/refresh'
const PATHS = Object.freeze({
  current: `${BASE}/change-plans/current`,
  confirm: `${BASE}/change-plans/confirm`,
  selectionCheck: `${BASE}/change-plans/selection-check`,
  review: `${BASE}/change-reviews/complete`,
  holds: `${BASE}/holds`,
})
const DRY_RUN_PATH = '/api/integration/table-actions/:actionId/dry-run'
const APPLY_PATH = '/api/integration/table-actions/:actionId/apply'
const PULLER = Object.freeze({ id: 'u_cr_pull', tenantId: TENANT, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL] })
const OPERATOR = Object.freeze({ id: 'u_cr_operate', tenantId: TENANT, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE] })
const READER = Object.freeze({ id: 'u_cr_read', tenantId: TENANT, permissions: [STOCK_PREP_READ] })
const LEGACY_READER = Object.freeze({ id: 'u_cr_legacy', tenantId: TENANT, permissions: ['integration:read'] })
const TENANTLESS_ADMIN = Object.freeze({ id: 'u_cr_platform', roles: ['admin'], permissions: ['integration:admin'] })
const TENANT_ADMIN = Object.freeze({ id: 'u_cr_admin', tenantId: TENANT, roles: ['admin'], permissions: ['integration:admin'] })
const LEASE = Object.freeze({ async acquire() { return { leaseId: 'lease_cr' } }, async release() { return true }, async renew() { return true } })
const FLOOR_NOTE = 'synthetic floor note cr'
const CHANGED_MATERIAL = 'M-ALU-CR'

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function errorOf(res) {
  return res.body && res.body.error ? JSON.parse(JSON.stringify(res.body.error)) : {}
}

function dataOf(res) {
  assert.equal(res.statusCode < 300, true, `expected a 2xx, got ${res.statusCode} ${JSON.stringify(res.body)}`)
  return res.body.data
}

function expectRefusal(res, { status = 409, code, reason }) {
  assert.equal(res.statusCode, status, JSON.stringify(res.body))
  const error = errorOf(res)
  assert.equal(error.code, code, JSON.stringify(error))
  if (reason !== undefined) assert.equal(error.details && error.details.reason, reason, JSON.stringify(error.details))
  return error
}

// The canonical second read: PART-A's material and PART-C's usage change on S-001's own order (two content holds).
function changedSource({ material = CHANGED_MATERIAL, partBUsage = 3, partCUsage = 5 } = {}) {
  const parts = F.PARTS.map((part) => (part.OBJ_ID === 'PART-A' ? { ...part, Material: material } : part))
  return F.project({ orders: [{ part: 'S-001', qty: 10 }], parts, boms: { 'S-001': [{ part: 'PART-A', usage: 2 }, { part: 'PART-B', usage: partBUsage }], 'PART-A': [{ part: 'PART-C', usage: partCUsage }] } })
}

// The project sheet's columns are PHYSICAL ids (`fld_<hash>_<logical>`, the target's fieldIdMap); the suite speaks
// logical ids.
const PHYSICAL_PREFIX = /^fld_[0-9a-z]+_/
function logicalOf(fieldId) {
  return String(fieldId).replace(PHYSICAL_PREFIX, '')
}
function physicalPrefixOf(row) {
  const key = Object.keys(row.data).find((fieldId) => logicalOf(fieldId) === 'componentSourceId')
  return key.slice(0, key.length - 'componentSourceId'.length)
}
function cellOf(row, logical) {
  const key = Object.keys(row.data).find((fieldId) => logicalOf(fieldId) === logical)
  return key === undefined ? undefined : row.data[key]
}

// The main sheet, version-faithful: installed on the harness's records api (the host's write-fence proxy forwards to
// these methods at call time). `writes` logs every host write the routes make: [op, recordId, expectedVersion, LOGICAL
// fields].
function installSheet(h) {
  const rows = []
  const writes = []
  const textOf = (value) => (typeof value === 'object' ? JSON.stringify(value) : String(value))
  h.records.queryRecords = async (input = {}) => {
    const filters = input.filters && typeof input.filters === 'object' ? input.filters : {}
    const hit = (row) => Object.entries(filters).every(([key, wanted]) => {
      const present = Object.prototype.hasOwnProperty.call(row.data, key) && row.data[key] !== undefined
      if (wanted === null || wanted === undefined) return !present
      if (!present || row.data[key] === null) return false
      return Array.isArray(wanted) ? wanted.map(String).includes(textOf(row.data[key])) : textOf(row.data[key]) === String(wanted)
    })
    const matched = rows.filter((row) => row.sheetId === input.sheetId && hit(row))
    const offset = Number.isInteger(input.offset) ? input.offset : 0
    return matched.slice(offset, Number.isInteger(input.limit) ? offset + input.limit : undefined).map(clone)
  }
  h.records.createRecord = async (input = {}) => {
    const record = { id: `rec_cr_${rows.length + 1}`, sheetId: input.sheetId, version: 1, data: { ...(input.data || {}) } }
    rows.push(record)
    writes.push(['createRecord', record.id, null, Object.keys(input.data || {}).map(logicalOf).sort()])
    return clone(record)
  }
  h.records.patchRecord = async (input = {}) => {
    writes.push(['patchRecord', input.recordId, input.expectedVersion === undefined ? null : input.expectedVersion, Object.keys(input.changes || {}).map(logicalOf).sort()])
    const record = rows.find((row) => row.sheetId === input.sheetId && row.id === input.recordId)
    if (!record) throw Object.assign(new Error('Record not found'), { code: 'NOT_FOUND' })
    if (input.expectedVersion !== undefined && record.version !== input.expectedVersion) {
      throw Object.assign(new Error('Record version conflict'), { code: 'VERSION_CONFLICT', name: 'MultitableRecordVersionConflictError' })
    }
    record.version += 1
    record.data = { ...record.data, ...(input.changes || {}) }
    return clone(record)
  }
  return {
    rows,
    writes,
    byComponent: (component) => rows.find((row) => cellOf(row, 'componentSourceId') === component),
    cellOf,
    // A person's edit through the grid (LOGICAL ids): the cells change and the version moves (no route, no lock).
    personEdits(component, changes) {
      const record = rows.find((row) => cellOf(row, 'componentSourceId') === component)
      const prefix = physicalPrefixOf(record)
      record.data = { ...record.data, ...Object.fromEntries(Object.entries(changes).map(([field, value]) => [`${prefix}${field}`, value])) }
      record.version += 1
    },
  }
}

function setPilot(h, enabled) {
  for (const row of h.registryRows()) {
    if (row.project_no !== PROJECT) continue
    row.pilot_enabled_at = enabled ? new Date('2026-10-26T00:00:00Z') : null
    row.pilot_enabled_by = enabled ? 'u_cr_admin' : null
    row.pilot_readiness_version = enabled ? 1 : null
  }
}

function mount({ pilot = true, unwired = false, register = true, consultHook = null, writerActivity, stockPreparationSelectedDispatch, readPlan, sourceBindingStore } = {}) {
  const source = { data: F.firstPullSource() }
  const adapter = {
    async read(input = {}) {
      if (source.beforeRead) await source.beforeRead()
      const rows = Array.isArray(source.data[input.object]) ? source.data[input.object] : []
      const matches = rows.filter((row) => Object.entries(input.filters || {}).every(([field, expected]) => row[field] === expected))
      return { records: matches.map(clone), done: true, nextCursor: null }
    },
  }
  const h = harness.mountProjectSheetRoutes({
    tenantId: TENANT,
    projectNo: PROJECT,
    switchOn: true,
    writerActivity,
    sourceBindingStore,
    ...(readPlan ? { configExtras: { stockPreparationTableActions: [{
      actionId: tableActions.PLM_STOCK_PREPARATION_ACTION_ID,
      source: { externalSystemId: 'plm_sql_source_synthetic', kind: 'data-source:sql-readonly', readPlan },
      target: { sheetId: 'sheet_env_synthetic', objectId: 'plm_stock_preparation_sandbox_synthetic_env', fieldIdMap: {} },
    }] } } : {}),
    // Review fix N1: `consultHook(n, scope)` runs after the n-th consult answered (a decision landing between a route's
    // consult and its store transaction).
    refreshOptions: { lockOnRefreshDb: true, ...(typeof consultHook === 'function' ? { consultHook } : {}) },
    serviceExtras: {
      stockPreparationSelectedDispatch,
      stockPreparationConfirmationDecisionLease: LEASE,
      adapterRegistry: { createAdapter() { return adapter }, listAdapterKinds() { return [] } },
      ...(unwired ? { stockPreparationRefreshGovernance: null } : {}),
    },
  })
  const sheet = installSheet(h)
  const registered = register ? h.seedRegistryRow(PROJECT) : null
  if (register && pilot) setPilot(h, true)
  const sheetId = registered ? registered.sheetId : null
  const scope = { tenantId: TENANT, sheetId, projectNo: PROJECT }
  const env = h.refresh
  // The fake HOST's fence check reads the lock row the routes' REAL lock writes — here on the refresh db
  // (`lockOnRefreshDb`), so the host half is re-wired to look there (the default looks only at the lock kit's dbs).
  if (env) {
    const fenceDb = {
      fenceRowExists: (fence) => env.rows(PROJECT_WRITE_LOCK_TABLE).some((row) => row.scope_key === fence.scopeKey && row.lease_id === fence.leaseId
        && Number(row.fencing_epoch) === Number(fence.fencingEpoch) && row.generation_token === fence.generationToken),
    }
    h.context.api.multitable.records = lockKit.withFakeHostWriteFence(h.records, { lockDb: fenceDb })
  }
  const tableCall = (routePath, body, user = PULLER) => harness.call(h.routes, 'POST', routePath, { user, params: { actionId: tableActions.PLM_STOCK_PREPARATION_ACTION_ID }, body, query: { tenantId: TENANT } })
  const st = {
    h,
    env,
    source,
    sheet,
    sheetId,
    scope,
    scopeKey: sheetId ? sheetWriteScopeKey(sheetId) : null,
    lockRow: () => (env ? env.rows(PROJECT_WRITE_LOCK_TABLE).find((row) => row.scope_key === sheetWriteScopeKey(sheetId)) || null : null),
    holds: () => (env ? env.rows('hold') : []),
    openHolds: () => (env ? env.rows('hold').filter((row) => row.status === 'open') : []),
    plans: () => (env ? env.rows('changePlan') : []),
    continuations: () => (env ? env.rows('continuation') : []),
    executions: () => (env ? env.rows('execution') : []),
    state: () => (env ? env.rows('state')[0] || null : null),
    audits: () => h.auditAppends,
    receipts: () => Array.from(h.context.storage.keys()).filter((key) => String(key).startsWith(READ_RECEIPT_KEY_PREFIX)),
    registryRow: () => h.registryRows().find((row) => row.project_no === PROJECT),
    dryRun: () => tableCall(DRY_RUN_PATH, { parameters: { projectNo: PROJECT } }),
    apply: (dryRunToken) => tableCall(APPLY_PATH, { parameters: { projectNo: PROJECT }, confirm: { dryRunToken } }),
    restore: () => h.restore(),
  }
  return st
}

const call = (st, method, routePath, { user = PULLER, body, query = {}, authenticatedTenantId } = {}) =>
  harness.call(st.h.routes, method, routePath, { user, body, query, params: { projectNo: PROJECT }, ...(authenticatedTenantId !== undefined ? { authenticatedTenantId } : {}) })
const current = (st, query = {}, options = {}) => call(st, 'GET', PATHS.current, { query, ...options })
const latestQuantity = (st, options = {}) => current(st, { quantityReview: 'latest', tenantId: TENANT }, options)
const listHolds = (st, query = {}, options = {}) => call(st, 'GET', PATHS.holds, { query, ...options })
const confirm = (st, body, options = {}) => call(st, 'POST', PATHS.confirm, { body: { confirmProjectNo: PROJECT, ...body }, ...options })
const checkSelection = (st, body, options = {}) => call(st, 'POST', PATHS.selectionCheck, { body: { confirmProjectNo: PROJECT, ...body }, ...options })
const review = (st, body, options = {}) => call(st, 'POST', PATHS.review, { body: { confirmProjectNo: PROJECT, ...body }, ...options })

// Whether a request's store transaction took the state row FOR UPDATE (reset `st.env.db.log` before the call).
function stateRowTaken(st) {
  return st.env.db.statements('trx.').some(([method, table]) => method === 'trx.selectOneForUpdate' && table === T.state)
}

// The first pull through the routes (a pilot project with no row yet: a plain preview + apply).
async function firstPull(st) {
  const preview = dataOf(await st.dryRun())
  assert.equal(preview.status, 'ready', JSON.stringify(preview.status))
  assert.equal(Object.hasOwn(preview, 'receivedArchive'), false)
  assert.ok(preview.dryRunToken)
  dataOf(await st.apply(preview.dryRunToken))
  assert.ok(st.sheet.byComponent('PART-A'), 'the first pull landed')
}

// First pull, a person's note on PART-A, then the changed read previewed: suspended on two content holds.
async function suspendedWorld({ independent = false, ...options } = {}) {
  const st = mount(options)
  await firstPull(st)
  st.sheet.personEdits('PART-A', { notes: FLOOR_NOTE })
  st.source.data = changedSource(independent ? { partBUsage: 4, partCUsage: 4 } : {})
  const suspended = dataOf(await st.dryRun())
  assert.equal(suspended.status, 'suspended')
  assert.equal(st.openHolds().length, 2)
  assert.ok(st.openHolds().every((row) => row.kind === 'content_change'))
  return st
}

// The confirm body exactly as the page offers it (+ a receipt over every page of every content hold).
async function boundConfirmBody(st, { receipt } = {}) {
  const page = dataOf(await current(st))
  const read = receipt || dataOf(await listHolds(st)).readReceipt
  return {
    page,
    body: {
      holdIds: page.proposal.holdIds,
      holdSetFingerprint: page.proposal.holdSetFingerprint,
      planFingerprint: page.proposal.planFingerprint,
      sourceContentDigest: page.proposal.sourceContentDigest,
      readReceipt: read.id,
    },
  }
}

async function confirmedWorld(options = {}) {
  const st = await suspendedWorld(options)
  const { body } = await boundConfirmBody(st)
  const res = await confirm(st, body)
  assert.equal(res.statusCode, 201, JSON.stringify(res.body))
  return { st, confirmed: res.body.data }
}

async function withConfirmedUnitChanges(run) {
  const { PLM_STOCK_PREPARATION_BOM_READ_PLAN: base } = require('../lib/stock-preparation-bom-expansion.cjs')
  const st = mount({ readPlan: { ...base, part: { ...base.part, designUnitField: 'PartUnit' } } })
  try {
    const parts = st.source.data.DN_PDM_PartLibraryInfo
    st.source.data.DN_PDM_PartLibraryInfo = parts.map(part =>
      ['PART-A', 'PART-C'].includes(part.OBJ_ID) ? { ...part, PartUnit: '件' } : part)
    await firstPull(st)
    const a = st.sheet.byComponent('PART-A')
    const c = st.sheet.byComponent('PART-C')
    const keys = [a, c].map(row => cellOf(row, 'idempotencyKey'))
    assert.deepEqual([a, c].map(row => cellOf(row, 'designUnit')), ['件', '件'])
    st.source.data = changedSource()
    st.source.data.DN_PDM_PartLibraryInfo.find(part => part.OBJ_ID === 'PART-A').PartUnit = '箱'
    assert.equal(dataOf(await st.dryRun()).status, 'suspended')
    const { body, page } = await boundConfirmBody(st)
    assert.doesNotMatch(JSON.stringify(page.proposal.records), /designUnit/)
    const confirmed = dataOf(await confirm(st, body))
    assert.equal(confirmed.recordCount, 2)
    const preview = dataOf(await st.dryRun())
    await run({ st, a, c, keys, body, token: preview.dryRunToken, start: st.sheet.writes.length })
  } finally { st.restore() }
}

test('the confirmed material and quantity changes each write their unit in the same patch', async () => {
  await withConfirmedUnitChanges(async ({ st, a, c, keys, body, token, start }) => {
    assert.equal(dataOf(await st.apply(token)).status, 'succeeded')
    const writes = st.sheet.writes.slice(start)
    assert.deepEqual(writes.map(([op, id]) => [op, id]).sort(), [['patchRecord', a.id], ['patchRecord', c.id]].sort())
    assert.ok(writes.every(([, , , fields]) => fields.includes('designUnit')))
    assert.deepEqual([cellOf(a, 'material'), cellOf(a, 'designUnit')], [CHANGED_MATERIAL, '箱'])
    assert.deepEqual([cellOf(c, 'rawQuantity'), cellOf(c, 'designUnit')], [5, null])
    assert.deepEqual([a, c].map(row => cellOf(row, 'idempotencyKey')), keys)
    const written = dataOf(await current(st)).current.written
    assert.equal(written.contentMatchesWrite, true)
    assert.equal(written.planFingerprint, body.planFingerprint)
    const executionId = written.reviewOrigin.executionId
    const read = await st.env.store.readExecutionForRecovery({ ...st.scope, executionId })
    assert.equal(read.intentState, 'ok')
    assert.deepEqual(read.intent.chunks[0].fieldsets, [['designUnit', 'material'], ['designUnit', 'rawQuantity', 'totalQuantity']])
  })
})

test('recovery checks both units after an interrupted finish and closes without another patch', async () => {
  await withConfirmedUnitChanges(async ({ st, c, token, start }) => {
    st.env.db.faults.updateRow = ({ table, set }) => table === T.execution && set.status === 'succeeded'
      ? refreshKit.sqlError('57P01', 'interrupted finish') : null
    const applied = await st.apply(token)
    delete st.env.db.faults.updateRow
    assert.ok(applied.statusCode >= 500)
    const executionId = st.executions().find(row => row.status === 'running').id
    const recover = async body => dataOf(await harness.call(st.h.routes, 'POST', `${BASE}/executions/:executionId/recover`, {
      user: PULLER, params: { projectNo: PROJECT, executionId }, body: { confirmProjectNo: PROJECT, ...body },
    }))
    const unit = physicalPrefixOf(c) + 'designUnit'
    c.data[unit] = '件'
    assert.equal((await recover({ mode: 'verify' })).report.result, 'unprovable')
    c.data[unit] = null
    const { report } = await recover({ mode: 'verify' })
    assert.equal(report.result, 'landed')
    assert.equal(report.changePlan.landedRecords, 2)
    assert.equal(report.remaining.update, 0)
    assert.equal((await recover({ mode: 'close', verifyDigest: report.verifyDigest })).closed, true)
    assert.equal(st.sheet.writes.length - start, 2)
  })
})

test('unit changes preserve holds but require reconfirming a plan bound to the full source digest', async () => {
  const { PLM_STOCK_PREPARATION_BOM_READ_PLAN: base } = require('../lib/stock-preparation-bom-expansion.cjs')
  const st = await suspendedWorld({ readPlan: { ...base, bomDetail: { ...base.bomDetail, designUnitField: 'LineUnit' } } })
  try {
    const initial = dataOf(await current(st)).proposal
    const detail = st.source.data.DN_PDM_BomDetailsInfo[0]
    for (const unit of ['件', '', '箱']) {
      detail.LineUnit = unit
      assert.equal(dataOf(await st.dryRun()).status, 'suspended')
      const next = dataOf(await current(st)).proposal
      assert.equal(next.sourceContentDigest === initial.sourceContentDigest, unit === '')
      assert.equal(next.holdSetFingerprint, initial.holdSetFingerprint)
      assert.equal(next.planFingerprint, pairing.changePlanFingerprintOf({
        projectNo: PROJECT, records: initial.records, sourceContentDigest: next.sourceContentDigest,
      }))
      assert.deepEqual(next.records, initial.records)
    }
    const { body } = await boundConfirmBody(st)
    const answer = await confirm(st, body)
    assert.equal(answer.statusCode, 201, JSON.stringify(answer.body))
    assert.equal(dataOf(await st.dryRun()).status, 'ready')
    st.env.clock.advance(1000)
    detail.LineUnit = '包'
    const moved = dataOf(await st.dryRun())
    assert.equal(moved.status, 'suspended')
    assert.equal(moved.evidence.plan.continuation.changePlan.verdict, 'stale')
    const renewed = await boundConfirmBody(st)
    assert.notEqual(renewed.body.planFingerprint, body.planFingerprint)
    assert.deepEqual(renewed.page.proposal.records, initial.records)
    assert.equal((await confirm(st, renewed.body)).statusCode, 201)
    const matched = dataOf(await st.dryRun())
    assert.equal(matched.status, 'ready')
    assert.equal(matched.evidence.plan.continuation.changePlan.verdict, 'matches')
    assert.equal(dataOf(await st.apply(matched.dryRunToken)).status, 'succeeded')
    assert.equal(cellOf(st.sheet.byComponent(detail.part_id), 'designUnit'), '包')
    const plan = dataOf(await current(st)).current.written
    const history = dataOf(await harness.call(st.h.routes, 'GET', `${BASE}/executions/:executionId/confirmed-changes`, {
      user: PULLER, params: { projectNo: PROJECT, executionId: plan.reviewOrigin.executionId },
    }))
    assert.equal(history.planFingerprint, renewed.body.planFingerprint)
    assert.equal(history.recordCount, 2)
    assert.equal(history.queueEvidence.directCount, 2)
    assert.doesNotMatch(JSON.stringify(history), /designUnit/)
  } finally { st.restore() }
})

const projectBatches = (st, query = {}, options = {}) =>
  call(st, 'GET', '/api/integration/stock-preparation/projects/:projectNo/snapshot-batches', { query, ...options })

function batchIndexFixture(st, list) {
  const { db } = st.env
  st.h.services.stockPreparationSelectedDispatchHistory = {
    transaction: work => db.transaction(work),
    async listWithin(trx, input) {
      assert.equal(trx, db.lastTransactionHandle)
      assert.deepEqual(input, { ...st.scope, registrationId: st.registryRow().id, actorId: PULLER.id, page: input.page })
      return list(input.page)
    },
  }
}

test('the PULL batch index uses only this locked registration, projects identifiers and audits the read privately', async () => {
  const st = mount({ pilot: false })
  try {
    const batches = [{ snapshotBatchId: 'synthetic-batch', snapshotVersion: 6 }]
    const pages = []
    batchIndexFixture(st, page => {
      pages.push(page)
      return { batches: page ? [] : [{ ...batches[0], payload: 'never-return-this' }], page: { index: page, next: null } }
    })
    const before = st.env.snapshot()
    const response = await projectBatches(st)
    assert.deepEqual(dataOf(response), { batches, page: { index: 0, next: null } })
    assert.equal(response.headers['Cache-Control'], 'private, no-store')
    assert.deepEqual(dataOf(await projectBatches(st, { page: '2' })), { batches: [], page: { index: 2, next: null } })
    assert.deepEqual(pages, [0, 2])
    assert.equal(st.audits().length, 2)
    assert.deepEqual(st.audits().map(entry => entry.detail.recordCount), [1, 0])
    assert.equal(st.audits()[0].detail.operation, 'selected_snapshot_batches_read')
    assert.equal(st.audits()[0].subjectId, st.registryRow().id)
    assert.equal(st.audits()[0].actor, PULLER.id)
    assert.doesNotMatch(JSON.stringify(st.audits()), /synthetic-batch|never-return-this/)
    assert.equal(st.env.snapshot(), before)
    assert.equal(st.receipts().length, 0)
  } finally { st.restore() }
})

test('the PULL batch index refuses lower tiers, scope overrides and malformed page selectors before the source read', async () => {
  const st = mount()
  try {
    let invoked = false
    batchIndexFixture(st, () => { invoked = true })
    for (const query of [{ projectId: 'x' }, { sheetId: st.sheetId }, { tenantId: TENANT }, { registrationId: 'x' },
      ...['', ' 1', '01', '-1', '2.1', '9007199254740991', ['0', '1']].map(page => ({ page }))]) {
      expectRefusal(await projectBatches(st, query), { status: 400, code: 'STOCK_PREPARATION_PROJECT_SNAPSHOT_BATCHES_INVALID' })
    }
    for (const options of [{ user: READER }, { user: OPERATOR }, { user: TENANTLESS_ADMIN }, { authenticatedTenantId: OTHER_TENANT }]) {
      const response = await projectBatches(st, {}, options)
      assert.equal(response.statusCode, 403)
      assert.equal(response.headers['Cache-Control'], 'private, no-store')
      assert.equal(response.body.data, undefined)
    }
    assert.equal(invoked, false)
    assert.equal(st.audits().length, 0)
  } finally { st.restore() }
})

test('a replaced batch registration and a membership lost during audit both withhold the index', async () => {
  for (const replace of [true, false]) {
    const st = mount()
    try {
      let invoked = false
      batchIndexFixture(st, () => {
        invoked = true
        return { batches: [{ snapshotBatchId: 'private-batch', snapshotVersion: 1 }], page: { index: 0, next: null } }
      })
      if (replace) {
        st.h.services.stockPreparationSelectedDispatchHistory.transaction = work => {
          st.registryRow().id = 'replaced'
          return st.env.db.transaction(work)
        }
      } else {
        st.h.services.stockPreparationAuditStore.appendWithin = async trx => {
          assert.equal(trx, st.env.db.lastTransactionHandle)
          st.h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member: false })
        }
      }
      const response = await projectBatches(st)
      expectRefusal(response, replace ? { code: 'STOCK_PREP_REFRESH_DECISION_STALE' }
        : { status: 403, code: 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED' })
      assert.equal(invoked, !replace)
      assert.equal(response.body.data, undefined)
      assert.equal(st.env.db.statements().at(-1)[0], 'rollback')
    } finally { st.restore() }
  }
})

function registeredSnapshotFixture(st, extraLines = []) {
  const { BATCH_OBJECT_ID, LINE_OBJECT_ID, RUN_OBJECT_ID } = require('../lib/stock-preparation-snapshot-reads.cjs')
  const { provisioning, staging, context, services } = st.h
  const batches = [1, 2].map(snapshotVersion => ({
    projectId: 'business', sourceSystem: 'synthetic', snapshotStatus: 'draft', snapshotVersion,
    snapshotBatchId: 'batch-' + snapshotVersion, syncRunId: 'sync-' + snapshotVersion,
  }))
  const physical = new Map()
  function seed(objectId, rows) {
    harness.seedObject(provisioning, staging, objectId)
    physical.set(provisioning.sheetIdOf(staging, objectId), rows.map((row, i) => ({
      id: 'record-' + i, data: Object.fromEntries(Object.entries(row).map(([key, value]) =>
        [provisioning.getFieldId(staging, objectId, key), value])),
    })))
  }
  seed('plm_stock_preparation_project', [{ projectId: 'business', sourceProjectNo: PROJECT, sourceSystem: 'synthetic' }])
  seed(BATCH_OBJECT_ID, batches)
  seed(RUN_OBJECT_ID, batches.map(batch => ({ runId: batch.syncRunId, runType: 'plm_sync', status: 'succeeded',
    resultShape: JSON.stringify({ snapshotLines: 1 + extraLines.filter(line => line.snapshotBatchId === batch.snapshotBatchId).length }) })))
  seed(LINE_OBJECT_ID, [...batches.map(batch => ({
    snapshotBatchId: batch.snapshotBatchId, snapshotLineId: 'line-' + batch.snapshotVersion, childDrawingNo: 'SYN-PART',
    designUnit: 'pc', spec: 'M' + batch.snapshotVersion, totalQuantity: batch.snapshotVersion * 2, pathKey: 'private-position',
  })), ...extraLines])
  const reads = []
  context.api.multitable.records.queryRecords = async ({ sheetId, filters }) => {
    reads.push(sheetId)
    return physical.get(sheetId).filter(row => Object.entries(filters).every(([k, v]) => row.data[k] === v))
  }
  const { db } = st.env
  const registrationId = st.registryRow().id
  const receipts = batches.map(batch => ({
    tenant_id: TENANT, project_no: PROJECT, sheet_id: st.sheetId, registration_id: registrationId,
    source_batch_id: batch.snapshotBatchId, source_version: batch.snapshotVersion,
  }))
  const checked = []
  const dispatches = []
  let unavailableHistory = null
  services.stockPreparationSelectedDispatchHistory = {
    transaction: work => db.transaction(async trx => {
      const historyEvidence = type => async input => {
        assert.deepEqual(input, { ...st.scope, registrationId, snapshotBatchId: 'batch-' + input.snapshotVersion, snapshotVersion: input.snapshotVersion })
        if (unavailableHistory === type) throw new Error('synthetic private history read error')
        return []
      }
      trx.readProtectedSnapshotSpecEvidence = historyEvidence('protected')
      trx.readAppliedSnapshotSpecEvidence = historyEvidence('applied')
      trx.countRows = async (table, where) => {
        assert.equal(table, 'integration_stock_prep_selected_source')
        checked.push(where)
        return receipts.filter(row => Object.entries(where).every(([k, v]) => row[k] === v)).length
      }
      return work(trx)
    }),
    async readWithin(trx, input) {
      assert.equal(trx, db.lastTransactionHandle)
      assert.deepEqual(input, { ...st.scope, actorId: PULLER.id, registrationId,
        snapshotBatchId: 'batch-' + input.snapshotVersion, snapshotVersion: input.snapshotVersion })
      return dispatches
    },
  }
  const read = (view, options) => harness.call(st.h.routes, 'GET',
    '/api/integration/stock-preparation/snapshot-batches/:snapshotBatchId/' + view,
    { user: PULLER, params: { snapshotBatchId: 'batch-2' }, ...options })
  return { request: options => read('changes', options), history: options => read('dispatch-history', options),
    received: options => read('received-lines', options), receipts, dispatches, checked, reads,
    makeDecisionHistoryUnavailable(type) { unavailableHistory = type },
    dropBatch(id) {
      const sheet = provisioning.sheetIdOf(staging, BATCH_OBJECT_ID)
      physical.set(sheet, physical.get(sheet).filter(row => !Object.values(row.data).includes(id)))
    },
  }
}

const committedDispatch = {
  sourceBatchId: 'batch-2', sourceVersion: 2, sourceLineId: 'line-2', designUnit: 'pc', sourceQuantity: 4,
  mode: 'supplement', quantity: 2, recordId: 'synthetic-written-record', operationId: 'private-operation',
}

test('only committed history with the matching source receipt identifies the locked project sheet', async () => {
  const st = mount({ pilot: false })
  try {
    const { history, request, received, dispatches, checked, receipts } = registeredSnapshotFixture(st)
    const batch = { snapshotBatchId: 'batch-2', snapshotVersion: 2 }
    assert.deepEqual(dataOf(await history()), { ...batch, dispatchedCount: 0, rows: [] })
    assert.deepEqual(checked, [])
    dispatches.push(committedDispatch)
    const response = await history()
    assert.equal(response.headers['Cache-Control'], 'private, no-store')
    assert.deepEqual(checked, [receipts[1]])
    const priorShape = {
      ...batch, dispatchedCount: 1,
      rows: [{ snapshotLineId: 'line-2', componentCode: 'SYN-PART', designUnit: 'pc', receivedQuantity: 4,
        comparisonQuantity: 2, dispatchedQuantity: 2, recordId: 'synthetic-written-record', mode: 'supplement' }],
    }
    assert.deepEqual(dataOf(response), {
      ...priorShape, registeredTarget: { projectNo: PROJECT, sheetId: st.sheetId, registrationId: st.registryRow().id },
    })
    assert.equal(st.audits()[1].detail.operation, 'selected_dispatch_history_read')
    assert.equal(st.audits()[1].detail.recordCount, 1)
    assert.doesNotMatch(JSON.stringify(st.audits()), /synthetic-written-record|private-operation|registeredTarget|SYN-PART/)
    for (const read of [request, received]) assert.equal(Object.hasOwn(dataOf(await read()), 'registeredTarget'), false)
    const source = receipts[1]
    for (const key of Object.keys(source)) {
      receipts[1] = { ...source, [key]: 'unrelated' }
      assert.deepEqual(dataOf(await history()), priorShape)
    }
    receipts.splice(1, 1, source, { ...source })
    assert.deepEqual(dataOf(await history()), priorShape)
  } finally { st.restore() }
})

test('only received-line evidence needs the workspace source binding when reading registered snapshots', async () => {
  const scopes = []
  const sourceBindingStore = {
    async get({ workspaceId }) {
      scopes.push(workspaceId)
      return null
    },
  }
  const st = mount({ pilot: false, sourceBindingStore })
  try {
    const { received, history } = registeredSnapshotFixture(st)
    const query = { workspaceId: 'received_workspace' }
    assert.equal((await history({ query })).statusCode, 200)
    assert.equal((await received({ query })).statusCode, 200)
    assert.deepEqual(scopes, [null, query.workspaceId])
  } finally { st.restore() }
})

test('received lines keep the ordinary response when no protected confirmation is proven', async () => {
  const st = mount({ pilot: false })
  try {
    const { received } = registeredSnapshotFixture(st)
    const response = await received()
    assert.equal(response.headers['Cache-Control'], 'private, no-store')
    assert.equal(dataOf(response).rows[0].receivedQuantity, 4)
    assert.equal(Object.hasOwn(response.body.data, 'protectedSpecReviews'), false)
    assert.equal(Object.hasOwn(response.body.data, 'appliedSpecChanges'), false)
    assert.equal(st.audits().at(-1).detail.operation, 'selected_snapshot_received_read')
  } finally { st.restore() }
})

test('received lines withhold confirmation history after a database read failure or a lost audit-time membership', async () => {
  for (const cause of ['protected', 'applied', 'membership']) {
    const lostMembership = cause === 'membership'
    const st = mount()
    try {
      const { received, makeDecisionHistoryUnavailable } = registeredSnapshotFixture(st)
      if (lostMembership) {
        st.h.services.stockPreparationAuditStore.appendWithin = async trx => {
          assert.equal(trx, st.env.db.lastTransactionHandle)
          st.h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member: false })
        }
      } else {
        makeDecisionHistoryUnavailable(cause)
      }
      const response = await received()
      expectRefusal(response, lostMembership
        ? { status: 403, code: 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED' }
        : { status: 503, code: 'STOCK_PREP_PROTECTED_SPEC_HISTORY_UNAVAILABLE' })
      assert.equal(response.body.data, undefined)
      assert.equal(st.env.db.statements().at(-1)[0], 'rollback')
      assert.doesNotMatch(JSON.stringify(response.body), /synthetic private|SYN-PART|private-position/)
    } finally { st.restore() }
  }
})


test('dispatch history rejects caller target overrides, lower tiers and mismatched tenants before reading', async () => {
  const st = mount()
  try {
    const { history, reads, dispatches } = registeredSnapshotFixture(st)
    dispatches.push(committedDispatch)
    for (const query of [{ sheetId: st.sheetId }, { registrationId: st.registryRow().id }, { projectNo: PROJECT }]) {
      expectRefusal(await history({ query }), { status: 400, code: 'STOCK_PREPARATION_SNAPSHOT_DISPATCH_HISTORY_INVALID' })
    }
    for (const options of [{ user: READER }, { user: OPERATOR }, { authenticatedTenantId: OTHER_TENANT }]) {
      const res = await history(options)
      assert.equal(res.statusCode, 403)
      assert.equal(res.body.data, undefined)
    }
    assert.deepEqual(reads, [])
    assert.deepEqual(st.audits(), [])
  } finally { st.restore() }
})

test('dispatch history withholds the record and target on a bad receipt or lost access during audit', async () => {
  for (const reason of ['receipt', 'registration', 'membership']) {
    const st = mount()
    try {
      const { history, dispatches } = registeredSnapshotFixture(st)
      dispatches.push(reason === 'receipt' ? { ...committedDispatch, sourceVersion: 1 } : committedDispatch)
      st.h.services.stockPreparationAuditStore.appendWithin = async trx => {
        assert.equal(trx, st.env.db.lastTransactionHandle)
        if (reason === 'registration') st.registryRow().id = 'replaced'
        if (reason === 'membership') st.h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member: false })
      }
      const res = await history()
      assert.equal(res.statusCode, reason === 'membership' ? 403 : 409, JSON.stringify(res.body))
      assert.equal(res.body.data, undefined)
      assert.equal(st.env.db.statements().at(-1)[0], 'rollback')
      assert.doesNotMatch(JSON.stringify(res.body), /synthetic-written-record|registeredTarget|SYN-PART/)
    } finally { st.restore() }
  }
})

test('PULL compares two registered intakes with zero dispatches and audits only the page size', async () => {
  const st = mount({ pilot: false })
  try {
    const { request, receipts, checked } = registeredSnapshotFixture(st)
    const response = await request({ query: { page: '0' } })
    const data = dataOf(response)
    assert.equal(response.headers['Cache-Control'], 'private, no-store')
    assert.deepEqual(checked, [receipts[1], receipts[0]])
    assert.deepEqual(data.rows, [{ snapshotLineId: 'line-2', componentCode: 'SYN-PART', componentName: null,
      designUnit: 'pc', beforeQuantity: 2, afterQuantity: 4, beforeSpecification: 'M1', afterSpecification: 'M2',
      changes: ['increased', 'specChanged'] }])
    assert.equal(data.baseSnapshotVersion, 1)
    assert.equal(data.reviewCount, 0)
    assert.equal(st.audits()[0].detail.operation, 'selected_snapshot_changes_read')
    assert.equal(st.audits()[0].detail.recordCount, 1)
    assert.deepEqual(data.details.rows[0].changes, ['increased', 'specChanged'])
    assert.deepEqual([data.details.reviewItems, data.details.notCompared], [[], {}])
    assert.doesNotMatch(JSON.stringify(st.audits()), /private-position|SYN-PART|line-2|M1|M2/)
    const first = dataOf(await request({ params: { snapshotBatchId: 'batch-1' } }))
    assert.equal(first.baseSnapshotVersion, null)
    assert.equal(first.reviewCount, 0)
    assert.deepEqual(first.rows, [])
    assert.deepEqual(checked.slice(2), [receipts[0]])
    expectRefusal(await request({ query: { page: '1' } }), { status: 400, code: 'STOCK_PREPARATION_SNAPSHOT_CHANGES_INVALID' })
    assert.equal(st.audits().length, 2)
  } finally { st.restore() }
})

test('the change audit counts version-only lines and review materials that the older rows leave out', async () => {
  const st = mount({ pilot: false })
  try {
    const line = (version, id, childDrawingNo, pathKey, childVersion) => ({ snapshotBatchId: 'batch-' + version,
      snapshotLineId: id + '-' + version, childDrawingNo, pathKey, childVersion, designUnit: 'pc', spec: 'S', totalQuantity: 1 })
    const { request } = registeredSnapshotFixture(st, [
      line(1, 'version', 'SYN-VERSION', 'private-v', 'A'), line(2, 'version', 'SYN-VERSION', 'private-v', 'B'),
      line(1, 'twice-a', 'SYN-TWICE', 'private-1', 'A'), line(1, 'twice-b', 'SYN-TWICE', 'private-2', 'A'),
      line(2, 'twice-a', 'SYN-TWICE', 'private-3', 'A'), line(2, 'twice-b', 'SYN-TWICE', 'private-4', 'A'),
    ])
    const data = dataOf(await request())
    assert.deepEqual([data.rows.length, data.details.rows.length, data.details.reviewItems.length], [1, 2, 1])
    assert.equal(st.audits()[0].detail.recordCount, 3)
    assert.doesNotMatch(JSON.stringify(st.audits()), /private-|SYN-/)
  } finally { st.restore() }
})

test('change reads reject caller-defined scope, prior batch, malformed pages and incomplete tiers before reading', async () => {
  const st = mount()
  try {
    const { request, reads } = registeredSnapshotFixture(st)
    for (const query of [{ projectId: 'business' }, { sheetId: st.sheetId }, { tenantId: TENANT }, { workspaceId: TENANT },
      { baseSnapshotBatchId: 'batch-1' }, { registrationId: st.registryRow().id },
      ...['', ' 0', '-1', '01', '1.5', ['0', '0'], '9007199254740991'].map(page => ({ page }))]) {
      expectRefusal(await request({ query }), { status: 400, code: 'STOCK_PREPARATION_SNAPSHOT_CHANGES_INVALID' })
    }
    assert.equal((await request({ body: { projectId: 'business' } })).statusCode, 400)
    for (const user of [READER, OPERATOR, TENANTLESS_ADMIN, { ...PULLER, permissions: [STOCK_PREP_PULL] }]) {
      assert.equal((await request({ user })).statusCode, 403)
    }
    assert.equal((await request({ authenticatedTenantId: OTHER_TENANT })).statusCode, 403)
    assert.deepEqual(reads, [])
    assert.deepEqual(st.audits(), [])
  } finally { st.restore() }
})

test('an impossible comparison says why with codes only, after the requested receipt is proven', async () => {
  const st = mount()
  try {
    const { request, receipts, dropBatch } = registeredSnapshotFixture(st)
    dropBatch('batch-1')
    const res = await request()
    expectRefusal(res, { status: 409, code: 'STOCK_PREPARATION_SNAPSHOT_CHANGES_UNAVAILABLE' })
    assert.deepEqual({ ...res.body.error.details }, { reason: 'base_missing', target: 'base' })
    assert.deepEqual(st.audits(), [])
    receipts[1].registration_id = 'replaced'
    const unproven = await request()
    expectRefusal(unproven, { status: 404, code: 'STOCK_PREPARATION_SNAPSHOT_CHANGES_NOT_FOUND' })
    assert.deepEqual({ ...unproven.body.error.details }, {})
  } finally { st.restore() }
})

test('change reads withhold both archives after registration drift, lost membership or either unproven receipt', async () => {
  for (const reason of ['prior', 'current', 'registration', 'membership']) {
    const st = mount()
    try {
      const { request, receipts } = registeredSnapshotFixture(st)
      if (reason === 'prior') receipts[0].registration_id = 'replaced'
      if (reason === 'current') receipts[1].sheet_id = 'another-sheet'
      if (reason === 'registration' || reason === 'membership') {
        st.h.services.stockPreparationAuditStore.appendWithin = async trx => {
          assert.equal(trx, st.env.db.lastTransactionHandle)
          if (reason === 'registration') st.registryRow().id = 'replaced'
          else st.h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member: false })
        }
      }
      const res = await request()
      assert.equal(res.statusCode, reason === 'membership' ? 403 : reason === 'registration' ? 409 : 404, JSON.stringify(res.body))
      if (reason === 'prior') assert.deepEqual({ ...res.body.error.details }, { reason: 'receipt_missing', target: 'base' })
      if (reason === 'current') assert.deepEqual({ ...res.body.error.details }, {})
      assert.equal(res.body.data, undefined)
      assert.equal(st.env.db.statements().at(-1)[0], 'rollback')
      assert.doesNotMatch(JSON.stringify(res.body), /SYN-PART|private-position|line-2/)
    } finally { st.restore() }
  }
})

test('current preserves linked-only advice on both pages of a suspended parent and child without any dispatch proof', async () => {
  const reads = []
  const service = createSelectedDispatchService({ readProof(_ctx, hold) { reads.push(hold.id) } })
  const st = await suspendedWorld({ stockPreparationSelectedDispatch: service })
  try {
    st.registryRow().material_change_rules_version = 0
    const writes = clone(st.sheet.writes)
    const linked = []
    for (const recordCursor of [0, 1]) {
      const page = dataOf(await current(st, { recordLimit: 1, recordCursor }))
      const [record] = page.proposal.records
      const hold = st.openHolds().find(row => row.detail.recordId === record.recordId)
      assert.deepEqual(page.selectedDispatch, { holds: [], linkedHoldIds: [hold.id] })
      linked.push(hold.id)
    }
    assert.deepEqual(linked.toSorted(), st.openHolds().map(row => row.id).sort())
    assert.deepEqual(reads, [])
    assert.deepEqual(st.sheet.writes, writes)
    assert.equal(st.plans().length, 0)
    for (const invalid of [
      { holds: [], linkedHoldIds: [] }, { holds: [], linkedHoldIds: ['not-in-plan'] },
      { holds: [], linkedHoldIds: [linked[1]] }, { holds: [{ holdId: linked[0] }], linkedHoldIds: [linked[0]] },
    ]) {
      service.describe = () => invalid
      assert.equal('selectedDispatch' in dataOf(await current(st, { recordLimit: 1 })), false)
    }
  } finally { st.restore() }
})

test('restored quantities expose only bounded review fields on the first current page and never create a proposal record', async () => {
  const item = { snapshotLineId: 'line-5', componentCode: 'PART', model: 'M1', receivedQuantity: 4, comparisonQuantity: 6, designUnit: '件' }
  const offer = { holds: [], restoredQuantityReviews: [{ ...item, holdId: 'private', selection: { demandId: 'private' } }], target: 'private' }
  const service = { execute() { assert.fail('a review cannot dispatch') }, describe() { return offer } }
  const st = await suspendedWorld({ independent: true, stockPreparationSelectedDispatch: service })
  try {
    st.registryRow().material_change_rules_version = 0
    const writes = clone(st.sheet.writes)
    const page = dataOf(await current(st, { recordLimit: 1 }))
    assert.deepEqual(page.selectedDispatch, { holds: [], restoredQuantityReviews: [item] })
    assert.equal(page.proposal.records.length, 1)
    assert.equal(page.proposal.holdIds.length, 2)
    assert.equal('selectedDispatch' in dataOf(await current(st, { recordLimit: 1, recordCursor: 1 })), false)
    offer.holds = [{ holdId: page.proposal.holdIds[0] }]
    for (const invalid of [
      [{ ...item, independentDemand: { snapshotVersion: 8, model: 'M4', quantity: 6 } }],
      [item, item], [null], [], {}, Array.from({ length: 9 }, (_, i) => ({ ...item, snapshotLineId: String(i) })),
      ...[{ model: 'M1\nM2' }, { componentCode: ' PART' }, { designUnit: 'x'.repeat(33) }, { snapshotLineId: '' },
        { comparisonQuantity: 4 }, { receivedQuantity: 0 }, { comparisonQuantity: Number.MAX_SAFE_INTEGER + 1 },
        { receivedQuantity: '4' }].map(damage => [{ ...item, ...damage }]),
    ]) {
      offer.restoredQuantityReviews = invalid
      assert.deepEqual(dataOf(await current(st)).selectedDispatch, { holds: offer.holds })
    }
    assert.deepEqual(st.sheet.writes, writes)
    assert.equal(st.plans().length, 0)
    assert.doesNotMatch(JSON.stringify(st.audits()), /line-5|private|restoredQuantityReviews/)
  } finally { st.restore() }
})

test('dispatch-selected refuses an absent service and rejects untrusted input before invoking the registered service', async () => {
  const path = BASE + '/change-plans/dispatch-selected'
  for (const installed of [false, true]) {
    let calls = 0
    const service = {
      async execute(ctx, input, recheck) {
        calls++
        assert.equal(ctx.actorId, PULLER.id)
        assert.equal(ctx.scope.tenantId, TENANT)
        assert.equal(typeof ctx.lockDecisionRegistrationWithin, 'function')
        await recheck()
        return { state: 'selection_applied', selectedHoldIds: [input.disposition.holdId] }
      },
    }
    const st = await suspendedWorld({ independent: true, stockPreparationSelectedDispatch: installed ? service : undefined })
    try {
      const { page, body } = await boundConfirmBody(st)
      assert.equal('selectedDispatch' in page, false)
      const [selected, deferred] = body.holdIds
      const disposition = { holdId: selected, mode: 'independent' }
      const input = { ...body, confirmProjectNo: PROJECT, decisionVersion: page.refresh.decisionVersion, deferredHoldIds: [deferred], disposition }
      const post = (fields, options = {}) => call(st, 'POST', path, { body: { ...input, ...fields }, ...options })
      const before = st.env.snapshot()
      assert.equal((await post({}, { user: OPERATOR })).statusCode, 403)
      assert.equal((await post({ tenantId: 'another' })).statusCode, 403)
      for (const fields of [{ confirmProjectNo: 'another' }, { rows: [] }, { disposition: { ...disposition, quantity: 7 } },
        { disposition: { ...disposition, mode: 'reduce' } }, { deferredHoldIds: [selected] }, { snapshot: {} }]) {
        assert.equal((await post(fields)).statusCode, 400)
      }
      const comparison = { holdId: selected, mode: 'supplement', comparisonSelection: {
        demandId: 'independent-demand', snapshotBatchId: 'batch', snapshotLineId: 'line', snapshotVersion: 3,
        references: [{ recordId: 'split-record', recordVersion: 1 }], candidateSetFingerprint: 'candidates',
        comparisonFingerprint: 'a'.repeat(64),
      } }
      for (const invalid of ['reject-me', 'A'.repeat(64), 1]) {
        assert.equal((await post({ disposition: { ...comparison, comparisonSelection: {
          ...comparison.comparisonSelection, comparisonFingerprint: invalid,
        } } })).statusCode, 400)
      }
      assert.equal(calls, 0)
      const response = await post({ disposition: comparison })
      assert.equal(response.statusCode, installed ? 200 : 501, JSON.stringify(response.body))
      assert.equal(calls, installed ? 1 : 0)
      if (installed) {
        service.execute = async () => { throw new Error('private-dispatch-db-error') }
        const failed = await post({})
        assert.ok(failed.statusCode >= 500)
        assert.doesNotMatch(JSON.stringify(failed.body), /private-dispatch-db-error/)
      }
      assert.equal(st.env.snapshot(), before)
    } finally { st.restore() }
  }
})

test('a complete held sandbox pull passes a private raw receipt only for the authorized registered project', async () => {
  const captured = []
  const st = await suspendedWorld({ independent: true, stockPreparationSelectedDispatch: {
    async capture(receipt) { captured.push(receipt) },
  } })
  try {
    assert.equal(captured.length, 1)
    const [receipt] = captured
    assert.deepEqual(receipt.scope, { ...st.scope, registrationId: st.registryRow().id })
    assert.equal(receipt.actorId, PULLER.id)
    assert.equal(receipt.expansion.status, 'expanded')
    assert.equal(receipt.holdSetFingerprint, dataOf(await current(st)).proposal.holdSetFingerprint)
    const readOnly = await harness.call(st.h.routes, 'POST', DRY_RUN_PATH, {
      user: LEGACY_READER, params: { actionId: tableActions.PLM_STOCK_PREPARATION_ACTION_ID },
      body: { parameters: { projectNo: PROJECT } },
    })
    assert.equal(dataOf(readOnly).status, 'suspended')
    assert.equal(Object.hasOwn(dataOf(readOnly), 'receivedArchive'), false)
    assert.equal(captured.length, 1)
    st.h.context.config.stockPrepApplySandbox.enabled = false
    const skipped = dataOf(await st.dryRun())
    assert.equal(skipped.status, 'suspended')
    assert.equal(Object.hasOwn(skipped, 'receivedArchive'), false)
    assert.equal(captured.length, 1)
  } finally {
    st.restore()
  }
})

function capturedPreviewBundle({ action, scope, sourceContentDigest, expansion }) {
  const snapshotBatchId = 'private-batch'
  const snapshotVersion = 2
  const snapshotLines = []
  const sourcesByKey = new Map(), sourcesByLineId = new Map()
  for (const row of expansion.rows) {
    const snapshotLineId = 'private-line-' + snapshotLines.length
    const line = { snapshotBatchId, snapshotLineId }
    const source = { ...scope, snapshotBatchId, snapshotVersion, snapshotLineId, line, matchCount: 1 }
    sourcesByKey.set(row.idempotencyKey, source)
    sourcesByLineId.set(snapshotLineId, source)
    snapshotLines.push(line)
  }
  return {
    snapshotBatch: { snapshotBatchId, snapshotVersion, sourceSystem: action.source.kind,
      snapshotStatus: 'draft', syncRunId: 'private-run' },
    syncRun: { runId: 'private-run', status: 'succeeded' }, parameters: { projectNo: scope.projectNo },
    sourceContentDigest, snapshotLines, sourcesByKey, sourcesByLineId,
  }
}

// Run the ordinary apply and MVP committer. The project-sheet harness keeps
// registration and receipt tables separate from its refresh journal.
async function withOriginalArchive(run) {
  const { PLM_STOCK_PREPARATION_BOM_READ_PLAN: base } = require('../lib/stock-preparation-bom-expansion.cjs')
  const { __internals: { MVP_PERSIST_TARGET_TEMPLATES } } = require('../lib/stock-preparation-sync-run-persist.cjs')
  const flag = 'MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED'
  const previous = process.env[flag]
  const dispatch = { sandboxOnly: true, async execute() { assert.fail('unexpected dispatch') } }
  const readPlan = { ...base, part: { ...base.part, designUnitField: 'Unit' } }
  const st = mount({ stockPreparationSelectedDispatch: dispatch, readPlan })
  try {
    process.env[flag] = 'true'
    const { context, db, records, provisioning, staging, routes } = st.h
    const policy = context.config.stockPrepApplySandbox
    policy.captureSelectedDispatchPreviews = true
    const parts = st.source.data.DN_PDM_PartLibraryInfo
    st.source.data.DN_PDM_PartLibraryInfo = parts.map(row => ({ ...row, Unit: 'pc' }))
    const preview = dataOf(await st.dryRun())
    const { sourceScopeDigest, sourceContentDigest } = dataOf(await st.apply(preview.dryRunToken))
    for (const { objectId, fields } of MVP_PERSIST_TARGET_TEMPLATES) {
      await provisioning.ensureObject({ projectId: staging, descriptor: { id: objectId, fields } })
    }
    records.runStockPreparationPersistUnitOfWork = (_input, work) => work(records)
    const receipts = db.rowsOf('integration_stock_prep_selected_source')
    const host = {
      transaction: work => st.env.db.transaction(trx => {
        for (const method of ['selectOneForUpdate', 'selectOne', 'insertOne']) {
          const original = trx[method]
          trx[method] = (table, ...args) => table === harness.PROJECT_TARGET_TABLE || table === 'integration_stock_prep_selected_source'
            ? db[method](table, ...args) : original(table, ...args)
        }
        return work(trx)
      }),
      readProjectWithin: (_trx, _scope, read) => read(records),
      runArchiveWithin: (_trx, _scope, work) => work(records),
    }
    dispatch.originalArchive = host
    const user = clone(TENANT_ADMIN)
    const persist = () => harness.call(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
      user, params: { actionId: tableActions.PLM_STOCK_PREPARATION_ACTION_ID },
      body: { parameters: { projectNo: PROJECT }, sourceScopeDigest, sourceContentDigest },
    })
    await run({ st, policy, host, dispatch, user, receipts, persist })
  } finally {
    st.restore()
    if (previous === undefined) delete process.env[flag]
    else process.env[flag] = previous
  }
}

function checkMvpReceipt(response, persisted, available) {
  const result = dataOf(response)
  assert.equal(response.statusCode, persisted ? 201 : 200)
  assert.equal(result.status, persisted ? 'created' : 'skipped_existing')
  assert.equal(result.persisted, persisted)
  assert.deepEqual(result.created, persisted ? { batch: 1, lines: 4, run: 1 } : { batch: 0, lines: 0, run: 0 })
  assert.equal(result.evidence.runStatus, 'succeeded')
  assert.equal(Object.hasOwn(result, 'registeredIntakeAvailable'), available)
  if (available) assert.equal(result.registeredIntakeAvailable, true)
  assert.doesNotMatch(JSON.stringify(response.body), /private-|ORIGINAL_ARCHIVE_UNVERIFIED|executionId|registrationId|"snapshotBatchId":|sourceContentDigest/)
}

test('MVP persistence reports only a freshly verified registration, including a repaired same-run replay', async () => {
  await withOriginalArchive(async ({ receipts, persist }) => {
    checkMvpReceipt(await persist(), true, true)
    checkMvpReceipt(await persist(), false, false)
    assert.equal(receipts.length, 1)
  })
  await withOriginalArchive(async ({ host, receipts, persist }) => {
    const transaction = host.transaction
    host.transaction = async () => true // No private verification ran.
    checkMvpReceipt(await persist(), true, false)
    assert.equal(receipts.length, 0)
    host.transaction = transaction
    checkMvpReceipt(await persist(), false, true)
    assert.equal(receipts.length, 1)
  })
})

test('MVP persistence leaves the ordinary result unchanged on stale authority or an untrusted transaction result', async () => {
  for (const afterCommit of [
    () => 'true', () => ({ ok: true }), () => false, () => { throw new Error('private-host-error') },
    ({ user }) => { user.id = 'other'; return true },
    ({ user }) => { Object.assign(user, PULLER, { id: user.id, roles: [] }); return true },
    ({ policy }) => { policy.captureSelectedDispatchPreviews = false; return true },
    ({ st }) => { st.h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member: false }); return true },
    ({ st }) => {
      st.h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => {
        st.registryRow().id = 'recreated'
        return { member: true }
      }
      return true
    },
    ({ st, user }) => {
      const registry = st.h.projectTargetStore
      const read = registry.getActiveRegistrationId
      registry.getActiveRegistrationId = async scope => {
        const id = await read(scope)
        user.id = 'other'
        return id
      }
      return true
    },
  ]) {
    await withOriginalArchive(async world => {
      const { host, receipts, persist } = world
      const transaction = host.transaction
      let committed
      host.transaction = async work => {
        committed = await transaction(work)
        return afterCommit(world)
      }
      checkMvpReceipt(await persist(), true, false)
      assert.equal(committed, true)
      assert.equal(receipts.length, 1)
    })
  }
  await withOriginalArchive(async ({ dispatch, policy, receipts, persist }) => {
    dispatch.sandboxOnly = false
    checkMvpReceipt(await persist(), true, false)
    dispatch.sandboxOnly = true
    policy.captureSelectedDispatchPreviews = false
    checkMvpReceipt(await persist(), false, false)
    assert.equal(receipts.length, 0)
  })
})

test('only a committed, scoped receipt reports available on a suspended preview, without granting apply or exposing details', async () => {
  const flag = 'MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED'
  const previous = process.env[flag]
  process.env[flag] = 'true'
  let respond = bundle => bundle
  let captures = 0
  const st = mount({ stockPreparationSelectedDispatch: {
    sandboxOnly: true,
    async capture(input) {
      captures += 1
      return respond(capturedPreviewBundle(input))
    },
  } })
  try {
    const policy = st.h.context.config.stockPrepApplySandbox
    policy.captureSelectedDispatchPreviews = true
    await firstPull(st)
    assert.equal(captures, 0)
    st.source.data = changedSource({ partBUsage: 4, partCUsage: 4 })
    const before = { writes: st.sheet.writes.length, executions: st.executions().length }
    const check = async (expected, user = PULLER) => {
      const preview = dataOf(await harness.call(st.h.routes, 'POST', DRY_RUN_PATH, {
        user, params: { actionId: tableActions.PLM_STOCK_PREPARATION_ACTION_ID }, body: { parameters: { projectNo: PROJECT } },
      }))
      assert.equal(preview.status, 'suspended')
      assert.equal(preview.canApply, false)
      assert.equal(preview.dryRunToken, null)
      assert.equal(preview.receivedArchive, expected)
      assert.equal(Object.hasOwn(preview, 'receivedArchive'), expected !== undefined)
      assert.equal(Object.hasOwn(preview.evidence, 'receivedArchive'), false)
      assert.doesNotMatch(JSON.stringify(preview), /private-|sourcesByKey|snapshotLines|registrationId|sourceContentDigest/)
    }
    await check('available')
    const jobs = DRY_RUN_PATH + '-jobs'
    const params = { actionId: tableActions.PLM_STOCK_PREPARATION_ACTION_ID }
    const started = await harness.call(st.h.routes, 'POST', jobs, {
      user: PULLER, params, query: { tenantId: TENANT }, body: { parameters: { projectNo: PROJECT } },
    })
    assert.equal(started.statusCode, 202)
    await require('../lib/stock-preparation-dry-run-jobs.cjs').settleDryRunJobsForTest(st.h.context.storage)
    const poll = async user => dataOf(await harness.call(st.h.routes, 'GET', jobs, {
      user, params, query: { tenantId: TENANT, projectNo: PROJECT },
    })).result
    const stored = await poll(PULLER)
    assert.equal(stored.receivedArchive, 'available')
    assert.equal(stored.status, 'suspended')
    assert.equal(stored.dryRunToken, null)
    const { receivedArchive: _archive, ...ordinary } = stored
    assert.deepEqual(await poll({ ...LEGACY_READER, id: PULLER.id }), ordinary, 'a downgraded caller sees only the ordinary result')
    assert.deepEqual(await poll(PULLER), stored, 'a restricted poll never rewrites the stored job')
    for (const invalid of [
      () => null, () => ({ ok: true }), () => { throw new Error('private-rollback') },
      bundle => ({ ...bundle, sourceContentDigest: 'stale' }),
      bundle => { bundle.syncRun.status = 'partial'; return bundle },
      bundle => { bundle.sourcesByLineId.clear(); return bundle },
      bundle => { bundle.snapshotLines[0] = bundle.snapshotLines[1]; return bundle },
      ...['tenantId', 'projectNo', 'sheetId', 'registrationId', 'snapshotBatchId', 'snapshotVersion'].map(
        key => bundle => { [...bundle.sourcesByKey.values()].at(-1)[key] = 'stale'; return bundle }),
    ]) {
      respond = invalid
      await check('unavailable')
    }
    const attempted = captures
    await check(undefined, LEGACY_READER)
    policy.captureSelectedDispatchPreviews = false
    await check(undefined)
    assert.equal(captures, attempted, 'no archive attempt without the pull gate and the sandbox switch')
    policy.captureSelectedDispatchPreviews = true
    respond = bundle => { st.registryRow().id = 'replaced'; return bundle }
    await check(undefined)
    respond = bundle => {
      st.h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member: false })
      return bundle
    }
    await check(undefined)
    assert.equal(captures, attempted + 2, 'a permission or registration change during capture suppresses the signal')
    assert.deepEqual({ writes: st.sheet.writes.length, executions: st.executions().length }, before)
    assert.doesNotMatch(JSON.stringify(st.audits()), /receivedArchive|private-/)
  } finally {
    if (previous === undefined) delete process.env[flag]
    else process.env[flag] = previous
    st.restore()
  }
})

test('a repeated selected dispatch reports only verified complete coverage and removes it from a revoked job', async () => {
  const flag = 'MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED'
  const previous = process.env[flag]
  process.env[flag] = 'true'
  const split = 'split:v1:' + 'a'.repeat(64)
  let verified = true
  let checking = 0
  const service = {
    sandboxOnly: true, execute() { assert.fail('re-observation cannot write') },
    projectReview: input => ({ ok: true, canApply: false,
      comparisonRows: input.existingRows.filter(row => row.idempotencyKey !== split),
      projectHolds: ({ holds }) => ({ processed: [...holds], pending: [] }),
    }),
    readRestoredQuantityReviews: () => [],
    captureRestoredPreview(ctx, intake) {
      assert.equal(ctx.consult.state.version, intake.result.version)
      assert.equal(intake.result.holds.open, 0)
      if (!intake.coveredByDispatch) return null
      checking++
      return verified ? { alreadyCoveredByDispatch: true, private: 'not-public' } : null
    },
  }
  const st = await suspendedWorld({ independent: true, stockPreparationSelectedDispatch: service })
  try {
    st.h.context.config.stockPrepApplySandbox.captureSelectedDispatchPreviews = true
    st.registryRow().material_change_rules_version = 0
    const state = st.env.db.tables.get(T.state).get(st.state().id)
    state.decision_version = 2
    state.hold_set_fingerprint = null
    for (const row of st.env.db.tables.get(T.hold).values()) {
      Object.assign(row, { status: 'resolved', resolution: 'selected_append_applied', resolved_by: PULLER.id, resolved_at: new Date() })
    }
    const base = st.sheet.byComponent('PART-A')
    st.sheet.rows.push({ ...base, id: 'split-row', data: { ...base.data, [physicalPrefixOf(base) + 'idempotencyKey']: split } })
    const writes = clone(st.sheet.writes)
    const repeated = dataOf(await st.dryRun())
    assert.equal(repeated.alreadyCoveredByDispatch, true)
    assert.equal(repeated.status, 'suspended')
    assert.equal(repeated.refreshHold.holdCount, 0)
    assert.equal(repeated.canApply, false)
    assert.equal(repeated.dryRunToken, null)
    assert.equal(repeated.receivedArchive, undefined)
    assert.match(repeated.restoredQuantityReviewContext, /^[a-f0-9]{64}$/)
    assert.doesNotMatch(JSON.stringify(repeated), /split-row|not-public/)
    const jobs = DRY_RUN_PATH + '-jobs'
    const params = { actionId: tableActions.PLM_STOCK_PREPARATION_ACTION_ID }
    const started = await harness.call(st.h.routes, 'POST', jobs, {
      user: PULLER, params, query: { tenantId: TENANT }, body: { parameters: { projectNo: PROJECT } },
    })
    assert.equal(started.statusCode, 202)
    await require('../lib/stock-preparation-dry-run-jobs.cjs').settleDryRunJobsForTest(st.h.context.storage)
    const poll = async user => dataOf(await harness.call(st.h.routes, 'GET', jobs, {
      user, params, query: { tenantId: TENANT, projectNo: PROJECT },
    })).result
    assert.equal((await poll(PULLER)).alreadyCoveredByDispatch, true)
    const revoked = await poll({ ...LEGACY_READER, id: PULLER.id })
    assert.equal(revoked.alreadyCoveredByDispatch, undefined)
    assert.equal(revoked.restoredQuantityReviewContext, undefined)
    assert.equal((await poll(PULLER)).alreadyCoveredByDispatch, true)
    verified = false
    assert.equal(dataOf(await st.dryRun()).alreadyCoveredByDispatch, undefined)
    assert.equal(checking, 3)
    assert.deepEqual(st.sheet.writes, writes)
    assert.deepEqual(st.receipts(), [])
    assert.doesNotMatch(JSON.stringify(st.audits()), /alreadyCoveredByDispatch|not-public/)
  } finally {
    if (previous === undefined) delete process.env[flag]
    else process.env[flag] = previous
    st.restore()
  }
})

test('a zero-hold preview shares only a fresh correlation digest with its private current plan', async () => {
  const flag = 'MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED'
  const previous = process.env[flag]
  process.env[flag] = 'true'
  const split = 'split:v1:' + 'a'.repeat(64)
  const item = { snapshotLineId: 'archived-line', componentCode: 'ORIGINAL', model: 'M1', receivedQuantity: 4, comparisonQuantity: 6, designUnit: '件' }
  const service = {
    sandboxOnly: true, execute() { assert.fail('review cannot write') },
    projectReview: input => ({ ok: true, canApply: false, comparisonRows: input.existingRows.filter(row => row.idempotencyKey !== split) }),
    readRestoredQuantityReviews: () => [{ ...item, selection: 'private' }],
  }
  const st = await suspendedWorld({ independent: true, stockPreparationSelectedDispatch: service })
  try {
    st.h.context.config.stockPrepApplySandbox.captureSelectedDispatchPreviews = true
    st.registryRow().material_change_rules_version = 0
    st.env.db.tables.get(T.state).get(st.state().id).decision_version = 1
    const base = st.sheet.byComponent('PART-A')
    st.sheet.rows.push({ ...base, id: 'split-row', data: { ...base.data, [physicalPrefixOf(base) + 'idempotencyKey']: split } })
    st.source.data = F.firstPullSource()
    const writes = clone(st.sheet.writes)
    const first = dataOf(await st.dryRun())
    assert.equal(first.refreshHold.holdCount, 0)
    assert.match(first.restoredQuantityReviewContext, /^[a-f0-9]{64}$/)
    assert.equal(first.canApply, false)
    assert.equal(first.dryRunToken, null)
    assert.equal(first.receivedArchive, undefined)
    assert.equal(first.alreadyCoveredByDispatch, undefined)
    assert.equal(first.restoredQuantityReviews, undefined)
    const page = dataOf(await current(st))
    assert.equal(page.proposal.blocked, 'no_content_hold')
    assert.deepEqual(page.proposal.records, [])
    assert.equal(page.selectedDispatch, undefined)
    assert.equal(page.readReceipt, null)
    assert.equal(page.restoredQuantityReviewContext, first.restoredQuantityReviewContext)
    assert.deepEqual(page.restoredQuantityReviews, [item])
    const expected = { registeredTarget: { projectNo: PROJECT, sheetId: st.sheetId, registrationId: st.registryRow().id }, rows: [item] }
    const before = { audit: st.audits().length, store: st.env.snapshot(), storage: [...st.h.context.storage.entries()] }
    const latest = await latestQuantity(st)
    assert.equal(latest.headers['Cache-Control'], 'private, no-store')
    assert.deepEqual(dataOf(latest), expected)
    assert.equal(st.audits().length, before.audit + 1)
    assert.equal(st.audits().at(-1).mode, REFRESH_DECISION_AUDIT.modes.changePlanRead)
    assert.equal(st.audits().at(-1).detail.operation, 'latest_quantity_review_read')
    assert.equal(st.env.snapshot(), before.store)
    assert.deepEqual([...st.h.context.storage.entries()], before.storage)
    const originalRead = service.readRestoredQuantityReviews
    const independentDemand = { snapshotVersion: 8, model: 'M4', quantity: 7 }
    const nested = { ...item, comparisonQuantity: 7, independentDemand }
    service.readRestoredQuantityReviews = () => [{ ...nested, independentDemand: { ...independentDemand, recordId: 'private' } }]
    assert.deepEqual(dataOf(await current(st)).restoredQuantityReviews, [nested])
    assert.deepEqual(dataOf(await latestQuantity(st)), { ...expected, rows: [nested] })
    for (const invalid of [
      [nested, { ...item, snapshotLineId: 'other' }], [{ ...nested, independentDemand: null }],
      ...[{ model: 'M1' }, { model: 'M4\n' }, { quantity: 14 }, { snapshotVersion: 1 }, { snapshotVersion: '8' }]
        .map(damage => [{ ...nested, independentDemand: { ...independentDemand, ...damage } }]),
    ]) {
      service.readRestoredQuantityReviews = () => invalid
      assert.equal(dataOf(await current(st)).restoredQuantityReviews, undefined)
      assert.deepEqual(dataOf(await latestQuantity(st)), { rows: [] })
    }
    assert.doesNotMatch(JSON.stringify(st.audits()), /independentDemand|private|archived-line|ORIGINAL/)
    service.readRestoredQuantityReviews = originalRead
    const jobs = DRY_RUN_PATH + '-jobs'
    const params = { actionId: tableActions.PLM_STOCK_PREPARATION_ACTION_ID }
    const started = await harness.call(st.h.routes, 'POST', jobs, {
      user: PULLER, params, query: { tenantId: TENANT }, body: { parameters: { projectNo: PROJECT } },
    })
    assert.equal(started.statusCode, 202)
    await require('../lib/stock-preparation-dry-run-jobs.cjs').settleDryRunJobsForTest(st.h.context.storage)
    const poll = async user => dataOf(await harness.call(st.h.routes, 'GET', jobs, {
      user, params, query: { tenantId: TENANT, projectNo: PROJECT },
    })).result
    const second = await poll(PULLER)
    assert.match(second.restoredQuantityReviewContext, /^[a-f0-9]{64}$/)
    assert.notEqual(second.restoredQuantityReviewContext, first.restoredQuantityReviewContext)
    assert.equal(dataOf(await current(st)).restoredQuantityReviewContext, second.restoredQuantityReviewContext)
    assert.deepEqual(dataOf(await current(st, { quantityReview: 'latest' })), expected)
    assert.equal((await poll({ ...LEGACY_READER, id: PULLER.id })).restoredQuantityReviewContext, undefined)
    assert.doesNotMatch(JSON.stringify([first, second, st.audits()]), /restoredQuantityReviews|archived-line|ORIGINAL/)
    let attempted = 0
    service.captureRestoredPreview = async (ctx, intake) => {
      assert.equal(ctx.actorId, PULLER.id)
      assert.equal(ctx.registrationId, expected.registeredTarget.registrationId)
      assert.equal(ctx.consult.state.version, intake.previous.state.version + 1)
      assert.equal(ctx.consult.state.version, intake.result.version)
      assert.equal(intake.result.holds.open, 0)
      assert.equal(intake.expansion.status, 'expanded')
      assert.ok(intake.existingRows.length)
      attempted++
      intake.onArchiveAttempt()
      throw new Error('private archive failed during commit')
    }
    assert.deepEqual(dataOf(await latestQuantity(st)), expected)
    assert.deepEqual(dataOf(await current(st)).restoredQuantityReviews, [item])
    assert.equal(attempted, 0)
    const failedArchive = dataOf(await st.dryRun())
    assert.equal(attempted, 1)
    assert.equal(failedArchive.receivedArchive, 'unavailable')
    assert.equal(failedArchive.canApply, false)
    assert.equal(failedArchive.dryRunToken, null)
    assert.match(failedArchive.restoredQuantityReviewContext, /^[a-f0-9]{64}$/)
    assert.doesNotMatch(JSON.stringify(failedArchive), /private archive|restoredQuantityReviews|archived-line|ORIGINAL/)
    delete service.captureRestoredPreview
    for (const bad of [() => [], () => [{ ...item, comparisonQuantity: 4 }], () => { throw new Error('unavailable') },
      () => { st.registryRow().material_change_rules_version++; return [item] }]) {
      service.readRestoredQuantityReviews = bad
      const hidden = dataOf(await current(st))
      assert.equal(hidden.restoredQuantityReviews, undefined)
      assert.equal(hidden.restoredQuantityReviewContext, undefined)
      assert.deepEqual(dataOf(await latestQuantity(st)), { rows: [] })
    }
    service.readRestoredQuantityReviews = () => { st.registryRow().id = 'replaced'; return [item] }
    assert.deepEqual(dataOf(await latestQuantity(st)), { rows: [] })
    st.registryRow().id = expected.registeredTarget.registrationId
    const directory = st.h.services.tenantPrincipalDirectory
    const verify = directory.verifyTenantMembership
    service.readRestoredQuantityReviews = () => {
      directory.verifyTenantMembership = async () => {
        st.registryRow().id = 'recreated-during-membership-check'
        return { member: true }
      }
      return [item]
    }
    assert.deepEqual(dataOf(await latestQuantity(st)), { rows: [] })
    st.registryRow().id = expected.registeredTarget.registrationId
    directory.verifyTenantMembership = verify
    service.readRestoredQuantityReviews = () => {
      st.h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member: false })
      return [item]
    }
    const denied = await latestQuantity(st)
    expectRefusal(denied, { status: 403, code: 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED' })
    assert.equal(denied.body.data, undefined)
    assert.deepEqual(st.sheet.writes, writes)
    assert.deepEqual(st.receipts(), [])
  } finally {
    if (previous === undefined) delete process.env[flag]
    else process.env[flag] = previous
    st.restore()
  }
})

test('the latest quantity query is closed, scoped and cannot issue written-plan coverage', async () => {
  const { st } = await writtenWorld()
  try {
    const partial = dataOf(await current(st, { recordLimit: 1 }))
    assert.equal(partial.readReceipt.holds[partial.current.written.id].complete, false)
    const before = JSON.stringify([...st.h.context.storage.entries()])
    const auditCount = st.audits().length
    for (const extra of [{ recordCursor: 0 }, { recordLimit: 1 }, { receipt: '' }, { receipt: partial.readReceipt.id },
      { quantityReview: '' }, { quantityReview: ' latest' }, { quantityReview: ['latest'] }, { quantityReview: true },
      { quantityReview: 'other' }, { tenantId: [TENANT, OTHER_TENANT] }, { tenantId: '' }, { sheetId: st.sheetId },
      { projectNo: PROJECT }, { registrationId: st.registryRow().id }]) {
      expectRefusal(await current(st, { quantityReview: 'latest', ...extra }),
        { status: 400, code: 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID' })
    }
    expectRefusal(await latestQuantity(st, { body: { quantity: 1 } }), { status: 400, code: 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID' })
    expectRefusal(await latestQuantity(st, { user: OPERATOR }), { status: 403, code: 'FORBIDDEN' })
    assert.equal((await current(st, { tenantId: OTHER_TENANT, quantityReview: 'latest' })).statusCode, 403)
    assert.equal(st.audits().length, auditCount)
    const beforeState = st.env.snapshot()
    assert.deepEqual(dataOf(await latestQuantity(st)), { rows: [] })
    assert.equal(st.env.snapshot(), beforeState)
    assert.equal(st.audits().length, auditCount + 1)
    assert.equal(st.audits().at(-1).detail.operation, 'latest_quantity_review_read')
    const audit = st.h.services.stockPreparationAuditStore
    audit.append = async () => { throw new Error('audit unavailable') }
    const failed = await latestQuantity(st)
    assert.ok(failed.statusCode >= 500)
    assert.equal(failed.body.data, undefined)
    assert.equal(JSON.stringify([...st.h.context.storage.entries()]), before)
  } finally { st.restore() }
})

test('latest review stays empty on ordinary proposals, pending confirmations and ungoverned projects', async () => {
  for (const open of [() => suspendedWorld(), async () => (await confirmedWorld()).st, () => mount({ pilot: false })]) {
    const st = await open()
    try {
      const audit = st.h.services.stockPreparationAuditStore
      const append = audit.append.bind(audit)
      const before = JSON.stringify([...st.h.context.storage.entries()])
      assert.deepEqual(dataOf(await latestQuantity(st)), { rows: [] })
      const user = { ...PULLER }
      audit.append = async entry => { await append(entry); user.id = 'changed' }
      const response = await latestQuantity(st, { user })
      expectRefusal(response, { status: 403, code: 'OPERATOR_SCOPE_PRINCIPAL_UNKNOWN' })
      assert.equal(response.body.data, undefined)
      assert.equal(JSON.stringify([...st.h.context.storage.entries()]), before)
    } finally { st.restore() }
  }
})

test('a registered split may be re-previewed only inside the authorized sandbox and cannot yield an apply token', async () => {
  const flag = 'MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED'
  const previous = process.env[flag]
  process.env[flag] = 'true'
  const reviews = []
  const splitKey = 'split:v1:' + 'a'.repeat(64)
  const st = await suspendedWorld({ independent: true, stockPreparationSelectedDispatch: {
    sandboxOnly: true,
    async projectReview(input) {
      reviews.push(input)
      return { ok: true, canApply: false, comparisonRows: input.existingRows.filter(row => row.idempotencyKey !== splitKey) }
    },
  } })
  try {
    st.h.context.config.stockPrepApplySandbox.captureSelectedDispatchPreviews = true
    const base = st.sheet.byComponent('PART-A')
    st.sheet.rows.push({ ...base, id: 'rec_cr_split', data: {
      ...base.data, [physicalPrefixOf(base) + 'idempotencyKey']: splitKey,
    } })
    st.source.data = changedSource({ partBUsage: 5, partCUsage: 4 })
    const before = st.sheet.writes.length
    const preview = dataOf(await st.dryRun())
    assert.equal(preview.status, 'suspended')
    assert.equal(preview.canApply, false)
    assert.equal(preview.dryRunToken, null)
    assert.equal(reviews.length, 1)
    assert.deepEqual(reviews[0].scope, { ...st.scope, registrationId: st.registryRow().id })
    assert.equal(reviews[0].actorId, PULLER.id)
    assert.ok(reviews[0].existingRows.some(row => row.idempotencyKey === splitKey))
    const reader = await harness.call(st.h.routes, 'POST', DRY_RUN_PATH, {
      user: LEGACY_READER, params: { actionId: tableActions.PLM_STOCK_PREPARATION_ACTION_ID },
      body: { parameters: { projectNo: PROJECT } },
    })
    assert.equal(reader.statusCode, 409)
    delete process.env[flag]
    assert.equal((await st.dryRun()).statusCode, 403)
    assert.equal(reviews.length, 1)
    assert.equal(st.sheet.writes.length, before)
  } finally {
    if (previous === undefined) delete process.env[flag]
    else process.env[flag] = previous
    st.restore()
  }
})

test('registered runtime dispatch rechecks the sandbox permit before entering the execution service', async () => {
  const flag = 'MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED'
  const previous = process.env[flag]
  delete process.env[flag]
  let calls = 0
  const st = await suspendedWorld({ independent: true, stockPreparationSelectedDispatch: {
    sandboxOnly: true,
    async execute(_ctx, input, recheck) {
      calls++
      await recheck()
      return { state: 'selection_applied', selectedHoldIds: [input.disposition.holdId] }
    },
  } })
  try {
    const { page, body } = await boundConfirmBody(st)
    const [selected, deferred] = body.holdIds
    const submit = () => call(st, 'POST', BASE + '/change-plans/dispatch-selected', { body: {
      ...body, confirmProjectNo: PROJECT, decisionVersion: page.refresh.decisionVersion, deferredHoldIds: [deferred],
      disposition: { holdId: selected, mode: 'independent' },
    } })
    assert.equal((await submit()).statusCode, 403)
    assert.equal(calls, 0)
    process.env[flag] = 'true'
    st.h.context.config.stockPrepApplySandbox.captureSelectedDispatchPreviews = true
    assert.equal((await submit()).statusCode, 200)
    assert.equal(calls, 1)
    st.h.context.config.stockPrepApplySandbox.enabled = false
    assert.equal((await submit()).statusCode, 403)
    assert.equal(calls, 1)
  } finally {
    st.restore()
    if (previous === undefined) delete process.env[flag]
    else process.env[flag] = previous
  }
})

async function withQuantityPull({ optIn = true, usage = 2, edits = {}, sibling = false }, run) {
  const flag = 'MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED'
  const previous = process.env[flag]
  const st = mount({ stockPreparationSelectedDispatch: { sandboxOnly: true, async execute() { assert.fail('unexpected dispatch') } } })
  try {
    process.env[flag] = 'true'
    st.h.context.config.stockPrepApplySandbox.captureSelectedDispatchPreviews = optIn
    await firstPull(st)
    if (Object.keys(edits).length) st.sheet.personEdits('PART-B', edits)
    st.source.data = changedSource({ material: sibling ? CHANGED_MATERIAL : 'M-STEEL', partBUsage: usage, partCUsage: 4 })
    await run(st, st.sheet.byComponent('PART-B'))
  } finally {
    if (previous === undefined) delete process.env[flag]
    else process.env[flag] = previous
    st.restore()
  }
}

async function withQuantityProposal(options, run) {
  await withQuantityPull(options, async (st, record) => {
    assert.equal(dataOf(await st.dryRun()).status, 'suspended')
    await run(st, record, await boundConfirmBody(st))
  })
}

function expectReductionReview(response) {
  const error = expectRefusal(response, { code: CODES.CHANGE_PLAN_NOT_ALLOWED, reason: 'reduction_requires_review' })
  assert.equal(error.details.partial, false)
}

test('a governed sandbox still fences direct decreases after the pilot marker is cleared', async () => {
  for (const [optIn, usage] of [[true, 2], [false, 2], [true, 4]]) {
    await withQuantityPull({ optIn, usage, edits: { procurementDone: true, warehouseDone: true } }, async (st, record) => {
      setPilot(st.h, false)
      assert.ok(st.state(), 'the first pull still governs this project')
      const preview = dataOf(await st.dryRun())
      assert.equal(preview.status, 'ready')
      assert.equal(st.plans().length, 0)
      const before = [st.executions().length, st.sheet.writes.length]
      const result = await st.apply(preview.dryRunToken)
      if (optIn && usage === 2) {
        expectReductionReview(result)
        assert.deepEqual([st.executions().length, st.sheet.writes.length], before)
        assert.equal(cellOf(record, 'totalQuantity'), 30)
      } else {
        dataOf(result)
        assert.equal(cellOf(record, 'totalQuantity'), usage * 10)
      }
    })
  }
})

test('whole-plan confirm leaves holds selectable when a split appears after preview, even inactive or under a conflicting alias', async () => {
  for (const marker of ['physical', 'inactive', 'conflicting']) {
    await withQuantityProposal({ optIn: marker !== 'inactive', usage: 4, sibling: true }, async (st, record, { page, body }) => {
      const split = clone(record)
      split.id = 'synthetic-split'
      const prefix = physicalPrefixOf(split)
      split.data[marker === 'conflicting' ? 'idempotencyKey' : prefix + 'idempotencyKey'] = 'split:v1:' + 'a'.repeat(64)
      split.data[prefix + 'active'] = marker !== 'inactive'
      st.sheet.rows.push(split)
      const before = snapshotOf(st)
      const holds = clone(st.openHolds())
      const version = st.state().decision_version
      const writes = st.sheet.writes.length
      st.env.db.log.length = 0
      const error = expectRefusal(await confirm(st, body), {
        code: 'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED', reason: 'selected_append_review_required',
      })
      assert.equal(error.details.partial, false)
      assert.equal(stateRowTaken(st), true)
      assert.deepEqual(snapshotOf(st), before)
      assert.deepEqual(clone(st.openHolds()), holds)
      assert.equal(st.state().decision_version, version)
      const [deferred] = body.holdIds
      const checked = dataOf(await checkSelection(st, { ...body, decisionVersion: page.refresh.decisionVersion, deferredHoldIds: [deferred] }))
      assert.deepEqual(checked.deferredHoldIds, [deferred])
      assert.equal(st.sheet.writes.length, writes)
    })
  }
})

test('whole-plan confirm scans every page on the locked checkout even with capture off and never retries a rejected reader', async () => {
  const st = await suspendedWorld()
  try {
    const { body } = await boundConfirmBody(st)
    const before = snapshotOf(st)
    const row = st.sheet.byComponent('PART-A')
    const split = clone(row)
    split.data[physicalPrefixOf(split) + 'active'] = false
    split.data.idempotencyKey = 'split:v1:' + 'a'.repeat(64)
    let pooledReads = 0
    let mode
    const pages = []
    st.h.records.queryRecords = async () => { pooledReads++; return [] }
    st.h.context.services.stockPreparationSelectedDispatchHost = {
      async readProjectWithin(trx, scope, observe) {
        assert.equal(trx, st.env.db.lastTransactionHandle)
        assert.equal(stateRowTaken(st), true)
        assert.deepEqual(scope, { ...st.scope, registrationId: st.registryRow().id, actorId: PULLER.id })
        if (mode === 'denied') throw Object.assign(new Error('denied'), { status: 403, code: 'STOCK_PREP_SELECTED_APPEND_NOT_ALLOWED' })
        if (mode === 'skipped') return true
        return observe({ async queryRecords({ sheetId, filters, offset, limit }) {
          assert.equal(sheetId, st.sheetId)
          assert.deepEqual(filters, {})
          pages.push(offset)
          if (offset === 0) return Array(limit).fill(row)
          return mode === 'split' ? [split] : []
        } })
      },
    }
    for (mode of ['denied', 'skipped', 'split', 'clean']) {
      st.env.db.log.length = 0
      pages.length = 0
      const result = await confirm(st, body)
      assert.equal(pooledReads, 0)
      if (mode === 'denied') expectRefusal(result, { status: 403, code: 'STOCK_PREP_SELECTED_APPEND_NOT_ALLOWED' })
      if (mode === 'skipped') expectRefusal(result, { status: 503, code: 'STOCK_PREP_REFRESH_STORE_FAILED' })
      if (mode === 'split') expectRefusal(result, { code: 'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED' })
      if (mode === 'clean') assert.equal(result.statusCode, 201, JSON.stringify(result.body))
      else assert.deepEqual(snapshotOf(st), before)
      assert.deepEqual(pages, mode === 'clean' || mode === 'split' ? [0, 1000] : [])
    }
  } finally { st.restore() }
})

test('a registered sheet outside the host reader identity still uses the ordinary physical guard', async () => {
  const st = await suspendedWorld()
  try {
    const { body } = await boundConfirmBody(st)
    st.h.context.api.multitable.provisioning.getObjectSheetId = () => 'a-different-sheet'
    st.h.context.services.stockPreparationSelectedDispatchHost = {
      async readProjectWithin() { assert.fail('not the derived project sheet') },
    }
    const row = st.sheet.byComponent('PART-A')
    const physical = physicalPrefixOf(row) + 'idempotencyKey'
    const previous = row.data[physical]
    row.data[physical] = 'split:synthetic'
    expectRefusal(await confirm(st, body), { code: 'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED' })
    row.data[physical] = previous
    assert.equal((await confirm(st, body)).statusCode, 201)
  } finally { st.restore() }
})

async function withSpecificationProposal(components, run) {
  const flag = 'MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED'
  const previous = process.env[flag]
  const { PLM_STOCK_PREPARATION_BOM_READ_PLAN: base } = require('../lib/stock-preparation-bom-expansion.cjs')
  const st = mount({
    readPlan: { ...base, part: { ...base.part, specField: 'Spec' } },
    stockPreparationSelectedDispatch: { sandboxOnly: true, async execute() { assert.fail('unexpected dispatch') } },
  })
  try {
    process.env[flag] = 'true'
    st.h.context.config.stockPrepApplySandbox.captureSelectedDispatchPreviews = true
    const setSpec = spec => {
      st.source.data.DN_PDM_PartLibraryInfo = st.source.data.DN_PDM_PartLibraryInfo.map(part =>
        components.includes(part.OBJ_ID) ? { ...part, Spec: spec } : part)
    }
    setSpec('M1')
    await firstPull(st)
    setSpec('M2')
    assert.equal(dataOf(await st.dryRun()).status, 'suspended')
    assert.equal(st.openHolds().length, components.length)
    await run(st, setSpec)
  } finally {
    if (previous === undefined) delete process.env[flag]
    else process.env[flag] = previous
    st.restore()
  }
}

test('whole-plan confirmation checks the live original specification under the lock, after split and reduction guards', async () => {
  await withSpecificationProposal(['PART-B'], async (st, setSpec) => {
    const row = st.sheet.byComponent('PART-B')
    const { body, page } = await boundConfirmBody(st)
    assert.deepEqual(page.proposal.records[0].fields, { componentSpec: { before: 'M1', after: 'M2' } })
    const before = snapshotOf(st)
    for (const department of ['procurementDone', 'warehouseDone']) {
      st.sheet.personEdits('PART-B', { [department]: true })
      st.env.db.log.length = 0
      const error = expectRefusal(await confirm(st, body), { code: CODES.CHANGE_PLAN_NOT_ALLOWED, reason: 'protected_spec_change' })
      assert.equal(error.details.partial, false)
      assert.equal(stateRowTaken(st), true)
      assert.deepEqual(snapshotOf(st), before)
      st.sheet.personEdits('PART-B', { [department]: false })
    }
    const expectUnverified = async () => {
      const error = expectRefusal(await confirm(st, body), { code: CODES.CHANGE_PLAN_STALE, reason: 'protected_spec_unverified' })
      assert.equal(error.details.partial, false)
      assert.deepEqual(snapshotOf(st), before)
    }
    const index = st.sheet.rows.indexOf(row)
    st.sheet.rows.splice(index, 1)
    await expectUnverified()
    st.sheet.rows.splice(index, 0, row)
    row.data.procurementDone = true // Conflicts with the physical column's false.
    await expectUnverified()
    delete row.data.procurementDone
    const duplicate = clone(row)
    duplicate.id = 'duplicate-original'
    st.sheet.rows.push(duplicate)
    await expectUnverified()
    duplicate.data[physicalPrefixOf(row) + 'projectNo'] = 'other-project'
    expectRefusal(await confirm(st, body), { code: 'TARGET_SHEET_FOREIGN_PROJECT' })
    duplicate.data[physicalPrefixOf(row) + 'projectNo'] = PROJECT
    duplicate.data[physicalPrefixOf(row) + 'idempotencyKey'] = 'split:synthetic'
    st.sheet.personEdits('PART-B', { procurementDone: true })
    expectRefusal(await confirm(st, body), { code: 'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED' })
    st.sheet.rows.pop()
    st.source.data = changedSource({ material: 'M-STEEL', partBUsage: 2, partCUsage: 4 })
    setSpec('M2')
    assert.equal(dataOf(await st.dryRun()).status, 'suspended')
    expectReductionReview(await confirm(st, (await boundConfirmBody(st)).body))
    assert.equal(st.plans().length, 0)
    assert.equal(cellOf(row, 'componentSpec'), 'M1')
    st.source.data = changedSource({ material: 'M-STEEL', partBUsage: 4, partCUsage: 4 })
    setSpec('M2')
    assert.equal(dataOf(await st.dryRun()).status, 'suspended')
    const increase = (await boundConfirmBody(st)).body
    expectRefusal(await confirm(st, increase), { code: CODES.CHANGE_PLAN_NOT_ALLOWED, reason: 'protected_spec_change' })
    st.h.context.config.stockPrepApplySandbox.captureSelectedDispatchPreviews = false
    assert.equal((await confirm(st, increase)).statusCode, 201)
  })
})

test('a completed original in a confirmed two-spec plan blocks preview before a token or generation bump, without reopening', async () => {
  await withSpecificationProposal(['PART-A', 'PART-B'], async st => {
    assert.equal((await confirm(st, (await boundConfirmBody(st)).body)).statusCode, 201)
    const tokens = () => [...st.h.context.storage.keys()].filter(key => key.startsWith('integration:table-action:dry-run-token:'))
    const snapshot = () => clone({ ...snapshotOf(st), tokens: tokens(), plan: st.plans()[0],
      executions: st.executions().length, writes: st.sheet.writes.length })
    assert.equal(st.plans()[0].status, 'confirmed')
    assert.equal(st.openHolds().length, 0)
    for (const department of ['procurementDone', 'warehouseDone']) {
      st.sheet.personEdits('PART-B', { [department]: true })
      const before = snapshot()
      const refusal = expectRefusal(await st.dryRun(), { code: CODES.CHANGE_PLAN_NOT_ALLOWED, reason: 'protected_spec_change' })
      assert.deepEqual(refusal.details, { reason: 'protected_spec_change', partial: false })
      assert.deepEqual(snapshot(), before)
      st.sheet.personEdits('PART-B', { [department]: false })
    }
    st.sheet.personEdits('PART-C', { warehouseDone: true })
    st.sheet.personEdits('PART-B', { notes: FLOOR_NOTE })
    const ready = dataOf(await st.dryRun())
    assert.equal(ready.status, 'ready')
    assert.ok(ready.dryRunToken)
    dataOf(await st.apply(ready.dryRunToken))
    for (const id of ['PART-A', 'PART-B']) assert.equal(cellOf(st.sheet.byComponent(id), 'componentSpec'), 'M2')
    assert.equal(cellOf(st.sheet.byComponent('PART-B'), 'notes'), FLOOR_NOTE)
  })
})

test('a confirmed specification plan with conflicting completion columns is unverifiable, and opt-in still fences an older token', async () => {
  await withSpecificationProposal(['PART-A', 'PART-B'], async st => {
    assert.equal((await confirm(st, (await boundConfirmBody(st)).body)).statusCode, 201)
    const row = st.sheet.byComponent('PART-B')
    st.sheet.personEdits('PART-B', { procurementDone: true })
    row.data.procurementDone = false
    const before = snapshotOf(st)
    const refusal = expectRefusal(await st.dryRun(), { code: CODES.CHANGE_PLAN_STALE, reason: 'protected_spec_unverified' })
    assert.equal(refusal.details.partial, false)
    assert.deepEqual(snapshotOf(st), before)
    delete row.data.procurementDone
    st.h.context.config.stockPrepApplySandbox.captureSelectedDispatchPreviews = false
    const token = dataOf(await st.dryRun()).dryRunToken
    assert.ok(token)
    st.h.context.config.stockPrepApplySandbox.captureSelectedDispatchPreviews = true
    const counts = [st.executions().length, st.sheet.writes.length]
    expectRefusal(await st.apply(token), { code: CODES.CHANGE_PLAN_NOT_ALLOWED, reason: 'protected_spec_change' })
    assert.deepEqual([st.executions().length, st.sheet.writes.length], counts)
    assert.equal(st.plans()[0].status, 'confirmed')
    for (const id of ['PART-A', 'PART-B']) assert.equal(cellOf(st.sheet.byComponent(id), 'componentSpec'), 'M1')
  })
})

test('selected sandbox refuses a completed decrease under the whole-plan lock and can defer it separately', async () => {
  await withQuantityProposal({ sibling: true, edits: { procurementDone: true, warehouseDone: true } }, async (st, record, { page, body }) => {
    const before = snapshotOf(st)
    const writes = st.sheet.writes.length
    assert.equal((await confirm(st, { ...body, protectSelectedReductions: false })).statusCode, 400)
    st.env.db.log.length = 0
    expectReductionReview(await confirm(st, body))
    assert.equal(stateRowTaken(st), true)
    assert.deepEqual(snapshotOf(st), before)
    assert.equal(st.openHolds().length, 2)
    const deferred = contentHoldFor(dataOf(await listHolds(st)).page.holds, record)
    const checked = dataOf(await checkSelection(st, { ...body, decisionVersion: page.refresh.decisionVersion, deferredHoldIds: [deferred.id] }))
    assert.deepEqual(checked.deferredHoldIds, [deferred.id])
    assert.deepEqual(checked.selectedHoldIds, body.holdIds.filter(id => id !== deferred.id))
    assert.equal(st.sheet.writes.length, writes)
    assert.equal(cellOf(record, 'totalQuantity'), 30)
  })
})

test('selected sandbox refuses a previously confirmed decrease before starting any execution or writing its sibling', async () => {
  for (const edits of [{}, { totalQuantity: '100' }, { totalQuantity: null }, { totalQuantity: 'unknown' }]) {
    await withQuantityProposal({ optIn: false, sibling: true, edits }, async (st, record, { body }) => {
      const quantity = cellOf(record, 'totalQuantity')
      assert.equal((await confirm(st, body)).statusCode, 201)
      const token = dataOf(await st.dryRun()).dryRunToken
      assert.ok(token)
      const before = [st.executions().length, st.sheet.writes.length]
      st.h.context.config.stockPrepApplySandbox.captureSelectedDispatchPreviews = true
      expectReductionReview(await st.apply(token))
      assert.deepEqual([st.executions().length, st.sheet.writes.length], before)
      assert.equal(st.plans()[0].status, 'confirmed')
      assert.equal(cellOf(record, 'totalQuantity'), quantity)
    })
  }
})

test('an apparent increase cannot authorize a sandbox update without a version-bound in-lease baseline', async () => {
  await withQuantityProposal({ optIn: false, usage: 4 }, async (st, record, { body }) => {
    assert.equal((await confirm(st, body)).statusCode, 201)
    const token = dataOf(await st.dryRun()).dryRunToken
    const before = [st.executions().length, st.sheet.writes.length]
    st.h.context.config.stockPrepApplySandbox.captureSelectedDispatchPreviews = true
    // The quantity is still 30, but expectedRecordsOf can no longer bind its version.
    record.version = null
    expectReductionReview(await st.apply(token))
    assert.deepEqual([st.executions().length, st.sheet.writes.length], before)
  })
})

test('unknown completion and a nonnumeric or numeric-text baseline cannot silently reduce a sandbox row', async () => {
  for (const edits of [{}, { procurementDone: false, warehouseDone: false }, { totalQuantity: '100' },
    { totalQuantity: null }, { totalQuantity: 'unknown' }]) {
    await withQuantityProposal({ edits }, async (st, _record, { body }) => {
      expectReductionReview(await confirm(st, body))
      assert.equal(st.plans().length, 0)
      assert.equal(st.openHolds().length, 1)
    })
  }
})

test('disabling capture cannot authorize an archived reduction through confirm or the existing writer', async () => {
  for (const disable of ['capture', 'persist']) {
    for (const alreadyConfirmed of [false, true]) {
      await withQuantityProposal({ optIn: !alreadyConfirmed, edits: { procurementDone: true, warehouseDone: true } },
        async (st, record, { body }) => {
          if (alreadyConfirmed) assert.equal((await confirm(st, body)).statusCode, 201)
          const { id: registration_id, tenant_id, project_no, sheet_id } = st.registryRow()
          st.env.db.tables.get('integration_stock_prep_selected_source').set('snapshot', {
            tenant_id, project_no, sheet_id, registration_id,
          })
          st.h.context.config.stockPrepApplySandbox.captureSelectedDispatchPreviews = disable !== 'capture'
          if (disable === 'persist') process.env.MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED = 'false'
          const before = [st.executions().length, st.sheet.writes.length]
          const result = alreadyConfirmed ? await st.apply(dataOf(await st.dryRun()).dryRunToken) : await confirm(st, body)
          expectReductionReview(result)
          assert.deepEqual([st.executions().length, st.sheet.writes.length], before)
          assert.equal(cellOf(record, 'totalQuantity'), 30)
        })
    }
  }
})

test('whole-plan increases still work in the selected sandbox and the opt-out path retains legacy behavior', async () => {
  for (const [optIn, usage] of [[true, 4], [false, 2]]) {
    await withQuantityProposal({ optIn, usage }, async (st, record, { body }) => {
      assert.equal((await confirm(st, body)).statusCode, 201)
      dataOf(await st.apply(dataOf(await st.dryRun()).dryRunToken))
      assert.equal(cellOf(record, 'totalQuantity'), usage * 10)
    })
  }
})

test('selection check verifies a real proposal and locks the registration without confirming or writing it', async () => {
  const st = await suspendedWorld({ independent: true })
  try {
    const { page, body } = await boundConfirmBody(st)
    const [deferred, selected] = body.holdIds
    const selection = { ...body, decisionVersion: page.refresh.decisionVersion, deferredHoldIds: [deferred] }
    const snapshot = () => clone({ state: st.state(), holds: st.holds(), plans: st.plans(), lock: st.lockRow(), executions: st.executions() })
    const before = snapshot()
    const priorWrites = clone(st.sheet.writes)
    const result = await checkSelection(st, selection)
    assert.equal(result.statusCode, 200, JSON.stringify(result.body))
    assert.deepEqual(dataOf(result), {
      state: 'selection_checked',
      decisionVersion: selection.decisionVersion,
      selectedHoldIds: [selected],
      deferredHoldIds: [deferred],
    })
    assert.deepEqual(snapshot(), before)
    assert.deepEqual(st.sheet.writes, priorWrites)
    assert.ok(st.audits().some(entry => entry.mode === REFRESH_DECISION_AUDIT.modes.changePlanRead
      && entry.detail?.operation === 'selected_change_plan_checked'))
    assert.equal(dataOf(await st.dryRun()).status, 'suspended')
    assert.equal((await confirm(st, selection)).statusCode, 400)
    assert.equal(st.openHolds().length, 2)
  } finally {
    st.restore()
  }
})

test('selection check requires scoped access, a complete receipt and the actual decision version', async () => {
  const st = await suspendedWorld()
  try {
    const { page, body } = await boundConfirmBody(st)
    const selection = { ...body, decisionVersion: page.refresh.decisionVersion, deferredHoldIds: [body.holdIds[0]] }
    assert.equal((await checkSelection(st, selection, { user: OPERATOR })).statusCode, 403)
    assert.equal((await checkSelection(st, { ...selection, decisionVersion: String(selection.decisionVersion) })).statusCode, 400)
    expectRefusal(await checkSelection(st, { ...selection, readReceipt: 'f'.repeat(32) }), { code: CODES.READ_RECEIPT_INCOMPLETE })
    expectRefusal(await checkSelection(st, { ...selection, decisionVersion: selection.decisionVersion + 1 }), { code: storeModule.REFRESH_STORE_ERROR_CODES.STATE_MOVED })
    expectRefusal(await checkSelection(st, { ...selection, holdIds: [body.holdIds[1]] }), { code: CODES.CHANGE_PLAN_STALE, reason: 'hold_set_incomplete' })
    expectRefusal(await checkSelection(st, { ...selection, deferredHoldIds: body.holdIds }), { code: CODES.CHANGE_PLAN_NOT_ALLOWED, reason: 'no_selected_hold' })
    expectRefusal(await checkSelection(st, selection), { code: CODES.CHANGE_PLAN_NOT_ALLOWED, reason: 'dependent_holds' })
    assert.equal(st.plans().length, 0)
    assert.equal(st.openHolds().length, 2)
  } finally {
    st.restore()
  }
})

test('selection check discards the answer and rolls back its audit when membership is lost under the registration lock', async () => {
  const st = await suspendedWorld({ independent: true })
  try {
    const { page, body } = await boundConfirmBody(st)
    const selection = { ...body, decisionVersion: page.refresh.decisionVersion, deferredHoldIds: [body.holdIds[0]] }
    const { audit, db, entries, unchanged } = decisionAccessFixture(st, selection)
    const append = audit.appendWithin
    audit.appendWithin = async (trx, entry) => {
      assert.equal(trx, db.lastTransactionHandle)
      assert.equal(entry.mode, REFRESH_DECISION_AUDIT.modes.changePlanRead)
      assert.equal(entry.detail.operation, 'selected_change_plan_checked')
      assert.equal(stateRowTaken(st), true)
      await append(trx, entry)
      assert.equal(entries().length, 1)
      st.h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member: false })
    }
    const response = await checkSelection(st, selection)
    expectRefusal(response, { status: 403, code: 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED' })
    assert.equal(response.body.data, undefined)
    assert.equal(db.statements().at(-1)[0], 'rollback')
    unchanged()
  } finally {
    st.restore()
  }
})

test('selection check refuses a registration replaced after the initial lookup', async () => {
  let move
  const st = await suspendedWorld({ independent: true, consultHook() { move?.() } })
  try {
    const { page, body } = await boundConfirmBody(st)
    const selection = { ...body, decisionVersion: page.refresh.decisionVersion, deferredHoldIds: [body.holdIds[0]] }
    const priorAudits = st.audits().length
    const before = st.env.snapshot()
    const row = st.registryRow()
    move = () => { row.id = 'selection-replaced-registration' }
    const response = await checkSelection(st, selection)
    expectRegistrationRefusal(response, 409, 'STOCK_PREP_REFRESH_DECISION_STALE')
    assert.equal(st.audits().length, priorAudits)
    assert.equal(st.env.snapshot(), before)
  } finally {
    st.restore()
  }
})

async function writtenWorld(options = {}) {
  const { st, confirmed } = await confirmedWorld(options)
  const replan = dataOf(await st.dryRun())
  assert.equal(replan.status, 'ready')
  dataOf(await st.apply(replan.dryRunToken))
  assert.equal(st.plans().find((row) => row.id === confirmed.changePlanId).status, 'written')
  return { st, confirmed }
}

// The optional advice may disappear, but all values, hold/plan echoes and manual review controls stay intact.
function manualProposal(proposal) {
  return { ...proposal, records: proposal.records.map(record => ({ ...record, dispositionCheck: 'manual' })) }
}

test('only an authorized private proposal can read the registered receipt rules, independently of the current settings', async () => {
  const flag = 'MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED'
  const previous = process.env[flag]
  const plan = { version: 1, active: { preset: 'custom', name: 'private archived name', overrides: {}, manual: { owner: 'reassign' } } }
  let snapshot = plan
  let reads = 0
  const service = { sandboxOnly: true, execute: assert.fail, async readReceiptRules() { reads++; return snapshot } }
  const st = await suspendedWorld({ stockPreparationSelectedDispatch: service })
  try {
    process.env[flag] = 'true'
    st.h.context.config.stockPrepApplySandbox.captureSelectedDispatchPreviews = true
    st.registryRow().material_change_rules_version = 8
    const response = await current(st)
    assert.equal(response.headers['Cache-Control'], 'private, no-store')
    assert.deepEqual(dataOf(response).materialRulesAtReceipt, plan)
    assert.equal(dataOf(response).materialRulesBinding.version, 8)
    assert.equal(reads, 1)
    const holds = dataOf(await listHolds(st))
    assert.doesNotMatch(JSON.stringify(holds), /private archived name|reassign|materialRulesAtReceipt/)
    for (const recordCursor of [0, 1]) {
      const page = dataOf(await current(st, { receipt: holds.readReceipt.id, recordLimit: 1, recordCursor }))
      assert.equal(page.proposal.recordPage.index, recordCursor)
      assert.deepEqual(page.materialRulesAtReceipt, plan)
    }
    for (const user of [READER, OPERATOR]) {
      const denied = await current(st, { receipt: holds.readReceipt.id }, { user })
      assert.equal(denied.statusCode, 403)
      assert.doesNotMatch(JSON.stringify(denied.body), /private archived name|reassign/)
    }
    assert.equal(reads, 3)
    snapshot = { ...plan, saved: [plan.active] }
    assert.equal(dataOf(await current(st)).materialRulesAtReceipt, null)
    st.h.context.config.stockPrepApplySandbox.captureSelectedDispatchPreviews = false
    assert.equal(dataOf(await current(st)).materialRulesAtReceipt, null)
    assert.equal(reads, 4)
    assert.doesNotMatch(JSON.stringify(st.audits()), /private archived name|reassign|materialRulesAtReceipt/)
  } finally {
    if (previous === undefined) delete process.env[flag]
    else process.env[flag] = previous
    st.restore()
  }
})

test('CR-RULES the private plan pins its original registration without exposing any settings or changing review gates', async () => {
  const st = await suspendedWorld()
  try {
    const row = st.h.registryRows()[0]
    const registry = st.h.projectTargetStore
    const readBinding = registry.getMaterialRulesBinding
    Object.assign(row, {
      material_change_rules_version: 3,
      material_change_rules: { active: { name: 'private-plan-name' } },
      material_change_rules_history: [{ version: 2, active: { name: 'private-old-plan' } }],
    })
    const expected = { targetId: row.id, projectNo: PROJECT, sheetId: st.sheetId, version: 3, status: 'active' }
    const result = await current(st)
    assert.equal(result.headers['Cache-Control'], 'private, no-store')
    const page = dataOf(result)
    assert.deepEqual(page.materialRulesBinding, expected)
    assert.ok(page.proposal.records.some(record => record.dispositionCheck === 'verified'))
    assert.doesNotMatch(JSON.stringify(page), /private-plan-name|private-old-plan/)
    assert.equal(Object.hasOwn(dataOf(await listHolds(st)), 'materialRulesBinding'), false)
    assert.doesNotMatch(JSON.stringify(st.audits()), /private-plan-name|private-old-plan|materialRulesBinding/)
    row.id = 'second-registration'
    assert.deepEqual(dataOf(await current(st)).materialRulesBinding, { ...expected, targetId: row.id })
    row.id = expected.targetId
    const manual = manualProposal(page.proposal)
    const malformed = [
      { sheetId: 'other' }, { projectNo: 'other' }, { status: 'archived' }, { status: 'unknown' },
      { targetId: undefined }, { targetId: '   ' }, { targetId: 4 }, { targetId: ' padded ' },
      { version: undefined }, { version: '3' }, { version: -1 }, { version: 2.5 }, { version: Number.MAX_SAFE_INTEGER + 1 },
    ]
    for (const missing of [undefined, async () => null, async () => { throw new Error('private-plan-name') },
      ...malformed.map(change => async () => ({ ...expected, ...change }))]) {
      registry.getMaterialRulesBinding = missing
      const fallback = dataOf(await current(st))
      assert.equal(Object.hasOwn(fallback, 'materialRulesBinding'), false)
      assert.deepEqual(fallback.proposal, manual)
      assert.doesNotMatch(JSON.stringify(fallback), /private-plan-name|private-old-plan/)
    }
    registry.getMaterialRulesBinding = readBinding
    row.status = 'archived'
    row.archived_at = new Date('2026-10-27T00:00:00Z')
    const archived = dataOf(await current(st))
    assert.deepEqual(archived.materialRulesBinding, { ...expected, status: 'archived' })
    assert.deepEqual(archived.proposal, manual)
    assert.equal(st.openHolds().length, 2)
  } finally { st.restore() }
})

test('CR-RULES a registration must stay active and unchanged across the private read to allow advice or a quantity trial', async () => {
  let interrupt
  const st = mount({ consultHook: () => interrupt?.() })
  try {
    await firstPull(st)
    const row = st.registryRow()
    row.material_change_rules_version = 0
    row.material_change_rules = null
    st.source.data = F.project({
      orders: [{ part: 'S-001', qty: 10 }],
      parts: F.PARTS.map(part => part.OBJ_ID === 'PART-B' ? { ...part, SysVer: 'V2' } : part),
      boms: { 'S-001': [{ part: 'PART-A', usage: 2 }, { part: 'PART-B', usage: 3 }], 'PART-A': [{ part: 'PART-C', usage: 5 }] },
    })
    assert.equal(dataOf(await st.dryRun()).status, 'suspended')
    const writes = st.sheet.writes.length
    const ready = dataOf(await current(st))
    assert.equal(ready.materialRulesBinding.version, 0)
    assert.ok(ready.proposal.records.find(record => record.fields.sourceVersion))
    assert.ok(ready.proposal.records.find(record => record.fields.totalQuantity))
    assert.ok(ready.proposal.records.every(record => record.dispositionCheck === 'verified'))
    for (const change of [
      { id: 'new-registration' }, { material_change_rules_version: 1 }, { status: 'archived' }, { sheet_id: 'other-sheet' },
    ]) {
      const original = { ...row }
      interrupt = () => Object.assign(row, change)
      const stale = dataOf(await current(st))
      interrupt = null
      Object.assign(row, original)
      assert.equal(Object.hasOwn(stale, 'materialRulesBinding'), false)
      assert.deepEqual(stale.proposal, manualProposal(ready.proposal))
    }
    assert.deepEqual(dataOf(await current(st)).proposal, ready.proposal)
    assert.equal(st.sheet.writes.length, writes)
    assert.equal(st.openHolds().length, 2)
  } finally { st.restore() }
})

test('CR-DISPOSITION the private read checks current operator entries without changing the hold or plan echoes', async () => {
  const st = await suspendedWorld()
  try {
    st.registryRow().material_change_rules_version = 0
    st.registryRow().material_change_rules = null
    const id = st.sheet.byComponent('PART-C').id
    const writes = st.sheet.writes.length
    const before = dataOf(await current(st)).proposal
    assert.equal(before.records.find(record => record.recordId === id).dispositionCheck, 'verified')
    assert.equal(before.records.find(record => record.recordId !== id).dispositionCheck, 'manual')
    const ledger = st.h.services.stockPreparationPackInstallStore
    const list = ledger.listInstalledFieldIds
    ledger.listInstalledFieldIds = async () => { throw new Error('private-pack-error') }
    const outage = dataOf(await current(st))
    assert.ok(outage.proposal.records.every(record => record.dispositionCheck === 'manual'))
    assert.equal(outage.proposal.planFingerprint, before.planFingerprint)
    assert.doesNotMatch(JSON.stringify([outage, st.audits()]), /private-pack-error/)
    ledger.listInstalledFieldIds = list
    assert.deepEqual(dataOf(await current(st)).proposal, before)
    st.sheet.personEdits('PART-C', { notes: 'private-after-plan' })
    const after = dataOf(await current(st)).proposal
    assert.equal(after.records.find(record => record.recordId === id).dispositionCheck, 'manual')
    for (const field of ['holdIds', 'holdSetFingerprint', 'planFingerprint', 'sourceContentDigest']) {
      assert.deepEqual(after[field], before[field])
    }
    assert.equal(st.sheet.writes.length, writes)
    assert.equal(st.openHolds().length, 2)
    assert.doesNotMatch(JSON.stringify([after, st.audits()]), /private-after-plan/)
    assert.doesNotMatch(JSON.stringify(st.audits()), /dispositionCheck/)
  } finally { st.restore() }
})

// ── CR-KEEP ──────────────────────────────────────────────────────────────────────────────────────

// The source goes through the real BOM walk and reconciliation on every preview. The only
// markers available to GET holds are the audit entries written by POST keep.
function contentHoldFor(holds, record) {
  assert.ok(record, 'expected occurrence in the first pull')
  const matches = holds.filter(hold => hold.kind === 'content_change' && hold.contentChanges[0].recordId === record.id)
  assert.equal(matches.length, 1, 'one content hold for this physical row')
  assert.equal(matches[0].contentChanges[0].key, cellOf(record, 'idempotencyKey'))
  return matches[0]
}

const keepChange = (st, hold) => harness.call(st.h.routes, 'POST', `${BASE}/holds/:holdId/keep`, {
  user: PULLER, params: { projectNo: PROJECT, holdId: hold.id },
  body: { confirmProjectNo: PROJECT, holdFingerprint: hold.fingerprint },
})

const registrationChanges = [
  ['archived', row => { row.status = 'archived' }],
  ['replaced', row => { row.id = 'reused-number-and-sheet' }],
  ['other sheet', row => { row.sheet_id = 'replacement-sheet' }],
  ['missing lock', (_row, target) => { target.getActiveRegistrationIdWithin = undefined }, 501, CODES.STORE_UNAVAILABLE],
  ['lookup failure', (_row, target) => {
    target.getActiveRegistrationIdWithin = async () => { throw new Error('private-registry-error') }
  }, 503, CODES.STORE_FAILED],
]

function expectRegistrationRefusal(response, status = 409, code = 'STOCK_PREP_REFRESH_DECISION_STALE') {
  assert.equal(response.statusCode, status)
  assert.equal(errorOf(response).code, code)
  assert.equal(response.body.data, undefined)
  assert.doesNotMatch(JSON.stringify(response.body), /reused-number|replacement-sheet|private-registry-error|reviewedContentDigest|changePlanId|planFingerprint/)
}

test('CR-KEEP refuses an archived, replaced or unverifiable registration before recording a deferred decision', async () => {
  for (const [, invalidate, status, code] of registrationChanges) {
    let between = null
    const st = await suspendedWorld({ consultHook() { if (between) between() } })
    try {
      const hold = dataOf(await listHolds(st)).page.holds[0]
      const row = st.registryRow()
      const target = st.h.projectTargetStore
      const original = clone(row)
      const before = st.env.snapshot()
      const keepAudits = () => st.audits().filter(item => item.mode === REFRESH_DECISION_AUDIT.modes.kept)
      const lock = target.getActiveRegistrationIdWithin
      between = () => invalidate(row, target)
      expectRegistrationRefusal(await keepChange(st, hold), status, code)
      assert.equal(keepAudits().length, 0)
      assert.equal(st.env.snapshot(), before)
      between = null
      Object.assign(row, original)
      target.getActiveRegistrationIdWithin = lock
      assert.deepEqual(dataOf(await keepChange(st, hold)), { kept: true, holdId: hold.id })
      assert.equal(keepAudits().length, 1)
      assert.equal(st.env.snapshot(), before)
    } finally { st.restore() }
  }
})

// Simulate a host deletion between pulls without relying on the sheet's display order.
function removeHostRecord(st, record) {
  const index = st.sheet.rows.findIndex(row => row.id === record.id)
  assert.notEqual(index, -1)
  st.sheet.rows.splice(index, 1)
}

async function keepAndReread(st, record) {
  const first = contentHoldFor(dataOf(await listHolds(st)).page.holds, record)
  assert.equal(first.previouslyKept, false)
  assert.deepEqual(dataOf(await keepChange(st, first)), { kept: true, holdId: first.id })
  const reread = contentHoldFor(dataOf(await listHolds(st)).page.holds, record)
  assert.deepEqual(reread, { ...first, previouslyKept: true })
  return first
}

async function recomputeChanges(st, source) {
  st.source.data = source
  const preview = dataOf(await st.dryRun())
  assert.equal(preview.status, 'suspended')
  assert.equal(preview.dryRunToken, null)
  const { refresh, page: { holds } } = dataOf(await listHolds(st))
  assert.equal(refresh.status, 'pending_confirmation')
  const { proposal } = dataOf(await current(st))
  assert.deepEqual(proposal.holdIds, holds.map(hold => hold.id).sort(), 'even kept changes remain in the whole plan')
  return holds
}

test('CR-KEEP1 a new source digest and a note leave a kept quantity pending, but the next quantity requires a fresh decision', async () => {
  const st = await suspendedWorld()
  try {
    harness.observeKeptHoldReads(st.h)
    const writes = st.sheet.writes.length
    const partC = st.sheet.byComponent('PART-C')
    const first = await keepAndReread(st, partC)
    const digest = dataOf(await current(st)).proposal.sourceContentDigest
    assert.equal(first.contentChanges[0].humanColumnsPresent.notes, false)

    st.sheet.personEdits('PART-C', { notes: 'synthetic note after keep' })
    const material = 'M-CR-OTHER'
    const next = await recomputeChanges(st, changedSource({ material }))
    assert.notEqual(dataOf(await current(st)).proposal.sourceContentDigest, digest)
    assert.equal(contentHoldFor(next, st.sheet.byComponent('PART-A')).previouslyKept, false)
    const same = contentHoldFor(next, partC)
    assert.equal(same.id, first.id)
    assert.equal(same.fingerprint, first.fingerprint)
    assert.equal(same.previouslyKept, true)
    assert.equal(same.contentChanges[0].recordVersion, partC.version)
    assert.equal(same.contentChanges[0].humanColumnsPresent.notes, true)

    const moved = contentHoldFor(await recomputeChanges(st, changedSource({ material, partCUsage: 6 })), partC)
    assert.deepEqual(first.contentChanges[0].fields.totalQuantity, { before: 80, after: 100 })
    assert.deepEqual(moved.contentChanges[0].fields.totalQuantity, { before: 80, after: 120 })
    assert.notEqual(moved.id, first.id)
    assert.notEqual(moved.fingerprint, first.fingerprint)
    assert.equal(moved.previouslyKept, false)
    expectRefusal(await keepChange(st, first), { code: CODES.CONFIRM_STALE, reason: 'hold_not_open' })
    assert.deepEqual(st.audits().filter(row => row.mode === REFRESH_DECISION_AUDIT.modes.kept).map(row => row.subjectId), [first.id])
    assert.equal(st.sheet.writes.length, writes)
  } finally { st.restore() }
})

test('CR-KEEP2 after a clean preview the identical change cannot reuse the keep, stale plan or read receipt', async () => {
  const st = await suspendedWorld()
  try {
    harness.observeKeptHoldReads(st.h)
    const writes = st.sheet.writes.length
    const partA = st.sheet.byComponent('PART-A')
    const first = await keepAndReread(st, partA)
    const previous = await boundConfirmBody(st)
    st.source.data = F.firstPullSource()
    assert.equal(dataOf(await st.dryRun()).status, 'ready')
    assert.deepEqual(dataOf(await listHolds(st)).page.holds, [])

    const back = contentHoldFor(await recomputeChanges(st, changedSource()), partA)
    assert.equal(back.fingerprint, first.fingerprint)
    assert.notEqual(back.id, first.id)
    assert.equal(back.previouslyKept, false)
    assert.equal((await listHolds(st, { holdId: first.id })).statusCode, 404)
    expectRefusal(await confirm(st, previous.body), { code: CODES.CHANGE_PLAN_STALE, reason: 'hold_set_incomplete' })
    const rebound = await boundConfirmBody(st, { receipt: { id: previous.body.readReceipt } })
    expectRefusal(await confirm(st, rebound.body), { code: CODES.READ_RECEIPT_INCOMPLETE, reason: 'hold_not_in_receipt' })
    assert.equal(st.plans().length, 0)
    assert.equal(st.sheet.writes.length, writes)
  } finally { st.restore() }
})

test('CR-KEEP3 the same part with identical quantity changes under two parents keeps only the chosen occurrence', async () => {
  const source = (underA, underB) => F.project({
    orders: [{ part: 'S-001', qty: 10 }], parts: F.PARTS,
    boms: {
      'S-001': [{ part: 'PART-A', usage: 2 }, { part: 'PART-B', usage: 2 }],
      'PART-A': [{ part: 'PART-C', usage: underA }],
      'PART-B': [{ part: 'PART-C', usage: underB }],
    },
  })
  const st = mount()
  try {
    harness.observeKeptHoldReads(st.h)
    st.source.data = source(4, 4)
    await firstPull(st)
    const writes = st.sheet.writes.length
    const childOf = parent => st.sheet.rows.find(row => cellOf(row, 'componentSourceId') === 'PART-C' && cellOf(row, 'parentSourceId') === parent)
    const a = childOf('PART-A')
    const b = childOf('PART-B')
    assert.equal((await recomputeChanges(st, source(5, 4))).length, 1)
    const first = await keepAndReread(st, a)

    const both = await recomputeChanges(st, source(5, 5))
    assert.equal(both.length, 2)
    const kept = contentHoldFor(both, a)
    const other = contentHoldFor(both, b)
    assert.deepEqual(kept.contentChanges[0].fields, other.contentChanges[0].fields)
    assert.notEqual(kept.contentChanges[0].key, other.contentChanges[0].key)
    assert.equal(kept.id, first.id)
    assert.equal(kept.previouslyKept, true)
    assert.equal(other.previouslyKept, false)
    const remaining = await recomputeChanges(st, source(4, 5))
    assert.equal(remaining.length, 1)
    assert.equal(contentHoldFor(remaining, b).id, other.id)
    assert.equal(remaining[0].previouslyKept, false)
    assert.equal(st.sheet.writes.length, writes)
  } finally { st.restore() }
})

test('CR-KEEP4 a recreated sheet row cannot inherit a keep even when the BOM key, version and field changes match', async () => {
  const st = await suspendedWorld()
  try {
    harness.observeKeptHoldReads(st.h)
    const original = st.sheet.byComponent('PART-C')
    const first = await keepAndReread(st, original)

    // A host-side replacement between two previews, with no intermediate "missing row" computation.
    const replacement = await st.h.records.createRecord({ sheetId: st.sheetId, data: original.data })
    removeHostRecord(st, original)
    assert.notEqual(replacement.id, original.id)
    assert.equal(replacement.version, original.version)
    const writes = st.sheet.writes.length
    const next = contentHoldFor(await recomputeChanges(st, changedSource()), replacement)
    assert.deepEqual(next.contentChanges[0], { ...first.contentChanges[0], recordId: replacement.id })
    assert.notEqual(next.id, first.id)
    assert.equal(next.previouslyKept, false)
    expectRefusal(await keepChange(st, first), { code: CODES.CONFIRM_STALE, reason: 'hold_not_open' })
    assert.equal(st.sheet.writes.length, writes)
  } finally { st.restore() }
})

test('CR-KEEP5 the same proposed quantity after a host-side baseline change is a new decision', async () => {
  const st = await suspendedWorld()
  try {
    harness.observeKeptHoldReads(st.h)
    const writes = st.sheet.writes.length
    const partC = st.sheet.byComponent('PART-C')
    const first = await keepAndReread(st, partC)
    st.sheet.personEdits('PART-C', { rawQuantity: 3, totalQuantity: 60 })
    const next = contentHoldFor(await recomputeChanges(st, changedSource()), partC)
    assert.deepEqual(first.contentChanges[0].fields.totalQuantity, { before: 80, after: 100 })
    assert.deepEqual(next.contentChanges[0].fields.totalQuantity, { before: 60, after: 100 })
    assert.notEqual(next.id, first.id)
    assert.notEqual(next.fingerprint, first.fingerprint)
    assert.equal(next.previouslyKept, false)
    assert.equal(st.sheet.writes.length, writes)
  } finally { st.restore() }
})

test('CR-KEEP6 an absent BOM child or a duplicate sheet key breaks the lifetime of the original quantity change', async () => {
  for (const scenario of ['missing child', 'duplicate key']) {
    const st = await suspendedWorld()
    try {
      harness.observeKeptHoldReads(st.h)
      const partC = st.sheet.byComponent('PART-C')
      const first = await keepAndReread(st, partC)
      let duplicate
      if (scenario === 'missing child') {
        st.source.data = F.project({
          orders: [{ part: 'S-001', qty: 10 }],
          parts: F.PARTS.map(part => part.OBJ_ID === 'PART-A' ? { ...part, Material: CHANGED_MATERIAL } : part),
          boms: { 'S-001': F.S_BOMS['S-001'] },
        })
      } else {
        duplicate = await st.h.records.createRecord({ sheetId: st.sheetId, data: partC.data })
      }
      const writes = st.sheet.writes.length
      const preview = dataOf(await st.dryRun())
      assert.equal(preview.status, 'suspended', scenario)
      assert.equal(preview.dryRunToken, null)
      const during = dataOf(await listHolds(st)).page.holds
      assert.ok(during.every(hold => hold.id !== first.id && hold.previouslyKept === false), scenario)
      assert.ok(during.every(hold => hold.contentChanges.every(change => change.key !== first.contentChanges[0].key)), scenario)
      assert.equal(contentHoldFor(during, st.sheet.byComponent('PART-A')).previouslyKept, false)
      expectRefusal(await keepChange(st, first), { code: CODES.CONFIRM_STALE, reason: 'hold_not_open' })
      if (duplicate) removeHostRecord(st, duplicate)
      const restored = contentHoldFor(await recomputeChanges(st, changedSource()), partC)
      assert.equal(restored.fingerprint, first.fingerprint)
      assert.notEqual(restored.id, first.id)
      assert.equal(restored.previouslyKept, false)
      assert.equal(st.sheet.writes.length, writes)
    } finally { st.restore() }
  }
})

// ── CR-E2E ───────────────────────────────────────────────────────────────────────────────────────

for (const page of ['proposal', 'written', 'written continuation']) {
  test(`CR-PRIVATE ${page} is withheld after an audit-time access change without granting any read coverage`, async () => {
    for (const [change, code] of [
      ['revoked', 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED'],
      ['tenant', 'OPERATOR_SCOPE_TENANT_MISMATCH'],
      ['principal', 'OPERATOR_SCOPE_PRINCIPAL_UNKNOWN'],
      ['tier', 'OPERATOR_SCOPE_TIER_REQUIRED'],
    ]) {
      const st = page === 'proposal' ? await suspendedWorld() : (await writtenWorld()).st
      try {
        if (page === 'proposal') st.registryRow().material_change_rules_version = 0
        const query = { recordLimit: 1 }
        if (page === 'written continuation') {
          const first = dataOf(await current(st, query))
          assert.equal(first.readReceipt.holds[first.current.written.id].complete, false)
          Object.assign(query, { recordCursor: 1, receipt: first.readReceipt.id })
        }
        const before = JSON.stringify([...st.h.context.storage.entries()])
        const auditCount = st.audits().length
        const user = { ...PULLER }
        const audit = st.h.services.stockPreparationAuditStore
        const append = audit.append.bind(audit)
        audit.append = async entry => {
          const result = await append(entry)
          if (change === 'revoked') st.h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member: false })
          if (change === 'tenant') user.tenantId = OTHER_TENANT
          if (change === 'principal') user.id = 'u_cr_other'
          if (change === 'tier') user.permissions = OPERATOR.permissions
          return result
        }
        const response = await current(st, query, { user })
        assert.equal(st.audits().length, auditCount + 1)
        const entry = st.audits()[auditCount]
        assert.deepEqual([entry.mode, entry.actor, entry.tenantId], [REFRESH_DECISION_AUDIT.modes.changePlanRead, PULLER.id, TENANT])
        expectRefusal(response, { status: 403, code })
        assert.equal(response.headers['Cache-Control'], 'private, no-store')
        assert.equal(response.body.data, undefined)
        for (const token of [FLOOR_NOTE, CHANGED_MATERIAL, 'materialRulesBinding', 'readReceipt']) {
          assert.ok(!JSON.stringify(response.body).includes(token))
        }
        assert.equal(JSON.stringify([...st.h.context.storage.entries()]), before, change)
      } finally { st.restore() }
    }
  })
}

test('CR-PRIVATE revocation during the final material rules lookup withdraws the proposal and its binding', async () => {
  const st = await suspendedWorld()
  try {
    st.registryRow().material_change_rules_version = 0
    const registry = st.h.projectTargetStore
    const lookup = registry.getMaterialRulesBinding.bind(registry)
    const before = st.audits().length
    let reads = 0
    registry.getMaterialRulesBinding = async input => {
      const binding = await lookup(input)
      if (++reads === 2) st.h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member: false })
      return binding
    }
    const response = await current(st)
    assert.equal(reads, 2)
    assert.equal(st.audits().length, before + 1)
    expectRefusal(response, { status: 403, code: 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED' })
    assert.equal(response.body.data, undefined)
    assert.equal(response.headers['Cache-Control'], 'private, no-store')
    assert.deepEqual(st.receipts(), [])
  } finally { st.restore() }
})

test('CR-PRIVATE revocation while loading a written-plan receipt cannot complete review coverage', async () => {
  const { st } = await writtenWorld()
  try {
    const first = dataOf(await current(st, { recordLimit: 1 }))
    const receipt = first.readReceipt.id
    assert.deepEqual(first.readReceipt.holds[first.current.written.id].pagesServed, [0])
    const storage = st.h.context.storage
    const before = JSON.stringify([...storage.entries()])
    const get = storage.get.bind(storage)
    let loaded = false
    storage.get = async key => {
      const value = await get(key)
      if (key === READ_RECEIPT_KEY_PREFIX + receipt) {
        loaded = true
        st.h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member: false })
      }
      return value
    }
    const response = await current(st, { recordLimit: 1, recordCursor: 1, receipt })
    assert.ok(loaded)
    expectRefusal(response, { status: 403, code: 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED' })
    assert.equal(response.body.data, undefined)
    assert.equal(response.headers['Cache-Control'], 'private, no-store')
    assert.equal(JSON.stringify([...storage.entries()]), before)
  } finally { st.restore() }
})

test('CR-PRIVATE an apply between the consult and the private read requires a fresh page, then review removes the plan', async () => {
  let interrupt
  const { st, confirmed } = await confirmedWorld({ consultHook: () => interrupt?.() })
  try {
    const before = dataOf(await current(st))
    assert.equal(before.current.confirmed.id, confirmed.changePlanId)
    const preview = dataOf(await st.dryRun())
    const receipts = st.receipts()
    interrupt = async () => {
      interrupt = null
      dataOf(await st.apply(preview.dryRunToken))
    }
    const moved = await current(st)
    expectRefusal(moved, { code: CODES.CHANGE_PLAN_STALE, reason: 'plan_moved' })
    assert.equal(moved.body.data, undefined)
    assert.deepEqual(st.receipts(), receipts)
    const written = dataOf(await current(st))
    assert.equal(written.current.confirmed, null)
    assert.equal(written.current.written.id, confirmed.changePlanId)
    assert.equal(written.current.written.confirmedAt, before.current.confirmed.confirmedAt)
    interrupt = async () => {
      interrupt = null
      dataOf(await review(st, {
        changePlanId: confirmed.changePlanId, readReceipt: written.readReceipt.id,
        contentDigest: written.current.written.writtenContentDigest, conclusion: 'handled',
      }))
    }
    expectRefusal(await current(st), { code: CODES.CHANGE_PLAN_STALE, reason: 'plan_moved' })
    assert.deepEqual(dataOf(await current(st)).current, { confirmed: null, written: null })
  } finally { st.restore() }
})

async function recoverConfirmation(st, result, finishFirst) {
  const w = executionWorld({ scope: st.scope, db: st.env.db, store: st.env.store })
  const original = dataOf(await current(st)).current.confirmed
  assert.equal(Object.hasOwn(original, 'reviewOrigin'), false)
  st.env.clock.advance(1000)
  const execution = await w.begin(original.id)
  if (finishFirst) await w.finish(execution, 'partial')
  st.env.clock.advance(1000)
  const closed = await w.store.closeExecution({
    ...st.scope, executionId: execution.id, closedBy: 'private-recovery',
    ...(result === 'unknown' ? { mode: 'runbook', runbookRef: 'TICKET-1' } : { mode: 'puller_verified' }),
    lease: { leaseId: 'lease-recovery', leaseRunId: 'run-recovery', fencingEpoch: 2 },
    classification: {
      result, intentDigest: execution.intentDigest, landedAddCount: 0, verifiedCreatedRows: 0,
      landedRecordIds: result === 'mixed' ? [original.records[0].recordId] : [],
    },
  }, { holderWithin: async () => {}, auditWithin: async () => {} })
  return { original, execution, closed }
}

test('CR-PRIVATE a verified close distinguishes P1 from separately registered reviews and preserves the original confirmation', async () => {
  for (const [result, cell, finishFirst, count] of [
    ['landed', 'P1', false, 2], ['mixed', 'P2', false, 1], ['unknown', 'P5', false, 2],
    ['landed', 'P6', true, 2], ['mixed', 'P7', true, 1], ['unknown', 'P9', true, 2],
  ]) {
    const { st } = await confirmedWorld()
    try {
      const { original, execution, closed } = await recoverConfirmation(st, result, finishFirst)
      assert.equal(closed.changePlan.cell, cell)
      const auditCount = st.audits().length
      const response = await current(st)
      assert.equal(response.headers['Cache-Control'], 'private, no-store')
      const { current: plans, readReceipt, ...rest } = dataOf(response)
      assert.equal(plans.confirmed, null)
      assert.equal(plans.written.id, closed.changePlan.recoveredPlanId || original.id)
      assert.equal(plans.written.confirmedAt, original.confirmedAt)
      assert.equal(plans.written.writtenAt, st.env.clock.now().toISOString())
      assert.equal(plans.written.recordCount, count)
      assert.equal(st.audits().length, auditCount + 1)
      assert.equal(st.audits()[auditCount].mode, REFRESH_DECISION_AUDIT.modes.changePlanRead)
      assert.deepEqual(plans.written.reviewOrigin, {
        kind: cell === 'P1' ? 'original' : 'recovery', result, executionId: execution.id,
        planFingerprint: original.planFingerprint, confirmedRecordCount: original.writeRecordCount,
      }, cell)
      assert.equal(plans.written.planFingerprint === original.planFingerprint, cell === 'P1')
      assert.deepEqual(Object.keys(readReceipt.holds), [plans.written.id])
      for (const value of [execution.id, 'reviewOrigin', 'private-recovery', 'TICKET-1', ...(cell === 'P1' ? [] : [original.id, original.planFingerprint])]) {
        assert.ok(!JSON.stringify([rest, readReceipt, st.audits()[auditCount]]).includes(value))
      }
      if (result === 'mixed') assert.ok(!JSON.stringify(plans.written).includes(original.records[1].key))
      const beforeHistory = JSON.stringify([...st.h.context.storage.entries()])
      const history = dataOf(await harness.call(st.h.routes, 'GET', `${BASE}/executions/:executionId/confirmed-changes`, {
        user: PULLER, params: { projectNo: PROJECT, executionId: plans.written.reviewOrigin.executionId },
      }))
      assert.equal(history.planFingerprint, original.planFingerprint)
      assert.equal(history.recordCount, original.writeRecordCount)
      assert.deepEqual(history.records, original.records.map(({ key, fields }) => ({
        key, fields: Object.fromEntries(Object.entries(fields).map(([id, { before, after }]) => [id, { before, after }])),
      })))
      assert.equal(st.audits().at(-1).mode, REFRESH_DECISION_AUDIT.modes.executionConfirmationRead)
      assert.equal(JSON.stringify([...st.h.context.storage.entries()]), beforeHistory)
    } finally { st.restore() }
  }
})

async function exerciseAbsorbedReview(kind, result, writeCount) {
  const st = mount()
  try {
    const w = executionWorld({ scope: st.scope, db: st.env.db, store: st.env.store })
    const record = (index, fields) => ({ recordId: 'r_' + index, key: 'position-' + index, fields })
    const material = { material: { before: 'old', after: 'earlier-review' } }
    const quantity = { totalQuantity: { before: 2, after: 5 } }
    await w.execute([record(1, material), record(3, material), record(4, material)])
    await w.confirm([record(1, quantity), record(2, quantity)])
    let original, execution
    if (result === 'succeeded') {
      original = dataOf(await current(st)).current.confirmed
      execution = await w.begin(original.id)
      await w.finish(execution, 'succeeded', writeCount)
    } else {
      ({ original, execution } = await recoverConfirmation(st, result, kind === 'recovery'))
    }
    const first = dataOf(await current(st, { recordLimit: 1 }))
    const review = first.current.written
    assert.deepEqual([review.recordCount, review.writeRecordCount], [2 + writeCount, writeCount])
    assert.equal(review.records[0].fields.material.reviewOnly, true)
    assert.equal(review.records[0].fields.totalQuantity.reviewOnly, false)
    assert.deepEqual(review.reviewOrigin, {
      kind, result, executionId: execution.id, planFingerprint: original.planFingerprint, confirmedRecordCount: 2,
    })
    const second = dataOf(await current(st, { recordCursor: writeCount, recordLimit: 1, receipt: first.readReceipt.id }))
    assert.deepEqual(second.current.written.reviewOrigin, review.reviewOrigin)
    assert.equal(second.current.written.records[0].fields.material.reviewOnly, true)
    assert.equal(second.readReceipt.holds[review.id].complete, false)
    const saved = JSON.stringify([...st.h.context.storage.entries()])
    const history = dataOf(await harness.call(st.h.routes, 'GET', `${BASE}/executions/:executionId/confirmed-changes`, {
      user: PULLER, params: { projectNo: PROJECT, executionId: execution.id },
    }))
    assert.deepEqual(history.records, [1, 2].map(i => ({ key: 'position-' + i, fields: quantity })))
    assert.doesNotMatch(JSON.stringify(history), /earlier-review|material|position-[34]/)
    assert.equal(JSON.stringify([...st.h.context.storage.entries()]), saved)
  } finally { st.restore() }
}

test('CR-PRIVATE absorbed fields and earlier review-only rows stay out of the write count and original confirmation', async () => {
  await exerciseAbsorbedReview('recovery', 'mixed', 1)
  await exerciseAbsorbedReview('original', 'landed', 2)
  await exerciseAbsorbedReview('original', 'succeeded', 2)
})

test('CR-PRIVATE original reviews require an exact successful execution or a verified P1 on the same snapshot', async () => {
  for (const result of ['succeeded', 'landed']) {
    const { st, confirmed } = result === 'succeeded' ? await writtenWorld() : await confirmedWorld()
    try {
      if (result === 'landed') await recoverConfirmation(st, result, false)
      const { db, store } = st.env
      const plan = db.tables.get(T.changePlan).get(confirmed.changePlanId)
      const run = db.tables.get(T.execution).get(plan.execution_id)
      const input = { ...st.scope, changePlanId: plan.id }
      const read = () => store.readChangePlan({ ...input, includeReviewOrigin: true })
      db.log.length = 0
      const ordinary = await store.readChangePlan(input)
      assert.equal(Object.hasOwn(ordinary, 'reviewOrigin'), false)
      assert.deepEqual(db.log.map(([op]) => op), ['selectOne'])
      db.log.length = 0
      const { reviewOrigin, ...rest } = await read()
      assert.deepEqual(rest, ordinary)
      assert.deepEqual(reviewOrigin, {
        kind: 'original', result, executionId: run.id, planFingerprint: plan.plan_fingerprint, confirmedRecordCount: plan.write_record_count,
      })
      assert.deepEqual(db.log.map(([op]) => op), [
        'selectOne', 'transaction', 'trx.setTransactionIsolationLevel', 'trx.selectOne', 'trx.selectOne', 'commit',
      ])
      assert.equal(db.log[2][1].level, 'repeatable read')
      assert.deepEqual(db.log.slice(3, 5).map(([, { table, where }]) => [table, where.id]), [
        [T.changePlan, plan.id], [T.execution, run.id],
      ])
      for (const [, { where }] of db.log.slice(3, 5)) {
        assert.deepEqual([where.tenant_id, where.sheet_id, where.project_no, where.write_scope_key], [TENANT, st.sheetId, PROJECT, st.scopeKey])
      }
      const records = clone(plan.record_set)
      records[1].key = 'wrong-position'
      for (const [target, changes] of [
        [run, {
          tenant_id: OTHER_TENANT, sheet_id: 'different', project_no: 'different', write_scope_key: 'different',
          status: 'partial', started_at: null, finished_at: null, refresh_binding: { changePlanId: 'another' },
          closed_mode: 'self_verified', verified_result: 'mixed', pre_close_status: 'partial',
          verify_summary: { result: 'landed', changePlanCell: 'P6' }, verified_at: result === 'succeeded' ? plan.written_at : null,
        }],
        [plan, {
          execution_id: 'different', recovered_from_change_plan_id: undefined, confirmed_by: null, confirmed_at: null, written_at: null,
          source_content_digest: 'different', plan_fingerprint: '0'.repeat(64), record_count: 1, write_record_count: 1,
          planned_content_digest: 'different', written_content_digest: 'different', record_set: records,
        }],
      ]) {
        for (const [field, value] of Object.entries(changes)) {
          const saved = target[field]
          target[field] = value
          try { assert.equal(Object.hasOwn(await read(), 'reviewOrigin'), false, field) } finally { target[field] = saved }
        }
      }
      assert.deepEqual((await read()).reviewOrigin, reviewOrigin)
      const previous = st.audits().length
      for (const user of [READER, OPERATOR]) expectRefusal(await current(st, {}, { user }), { status: 403, code: 'FORBIDDEN' })
      assert.equal(st.audits().length, previous)
      const page = dataOf(await current(st))
      assert.deepEqual(page.current.written.reviewOrigin, reviewOrigin)
      assert.ok(!JSON.stringify([page.refresh, page.readReceipt, st.audits().at(-1)]).includes(run.id))
      assert.doesNotMatch(JSON.stringify([page.refresh, page.readReceipt, st.audits().at(-1)]), /reviewOrigin/)
      const { reviewOrigin: _, ...expected } = page.current.written
      db.faults.selectOne = ({ table, where }) => table === T.execution && where.id === run.id ? new Error('private-history') : null
      assert.deepEqual(dataOf(await current(st)).current.written, expected)
    } finally { st.restore() }
  }
})

test('CR-PRIVATE the optional recovery link uses one scoped snapshot and fails closed independently of the ordinary review', async () => {
  const { st } = await confirmedWorld()
  try {
    const { original, execution, closed } = await recoverConfirmation(st, 'mixed', true)
    const { db, store } = st.env
    const id = closed.changePlan.recoveredPlanId
    const input = { ...st.scope, changePlanId: id }
    const read = () => store.readChangePlan({ ...input, includeReviewOrigin: true })
    db.log.length = 0
    const ordinary = await store.readChangePlan(input)
    assert.equal(Object.hasOwn(ordinary, 'reviewOrigin'), false)
    assert.deepEqual(db.log.map(([op]) => op), ['selectOne'])
    db.log.length = 0
    const { reviewOrigin, ...rest } = await read()
    assert.equal(reviewOrigin.planFingerprint, original.planFingerprint)
    assert.deepEqual(rest, ordinary)
    assert.deepEqual(db.log.map(([op]) => op), [
      'selectOne', 'transaction', 'trx.setTransactionIsolationLevel', 'trx.selectOne', 'trx.selectOne', 'trx.selectOne', 'commit',
    ])
    assert.equal(db.log[2][1].level, 'repeatable read')
    assert.deepEqual(db.log.slice(3, 6).map(([, { table, where }]) => [table, where.id]), [
      [T.changePlan, id], [T.execution, execution.id], [T.changePlan, original.id],
    ])
    for (const [, { where }] of db.log.slice(3, 6)) {
      assert.deepEqual([where.tenant_id, where.sheet_id, where.project_no, where.write_scope_key], [TENANT, st.sheetId, PROJECT, st.scopeKey])
    }
    const consult = await st.env.governance.consult(st.scope)
    assert.equal(Object.hasOwn(consult.changePlans[0], 'reviewOrigin'), false)
    const project = async origin => (await readChangePlanCurrent({
      scope: st.scope, actorId: PULLER.id, consult, readSheetRows: async () => [],
      store: { ...store, readChangePlan: async () => ({ ...ordinary, reviewOrigin: origin }) },
      audit: { append: async () => {} }, receipts: { record: async () => null },
    })).current.written
    assert.deepEqual((await project({ ...reviewOrigin, actor: 'private', originalRecords: original.records })).reviewOrigin, reviewOrigin)
    for (const patch of [
      { kind: 'other' }, { result: 'nothing_landed' }, { result: 'unknown' }, { executionId: 'different' },
      { planFingerprint: ordinary.planFingerprint }, { planFingerprint: 'not-a-fingerprint' },
      { confirmedRecordCount: 0 }, { confirmedRecordCount: '2' }, { confirmedRecordCount: 5001 },
    ]) {
      assert.equal(Object.hasOwn(await project({ ...reviewOrigin, ...patch }), 'reviewOrigin'), false)
    }
    const recovered = db.tables.get(T.changePlan).get(id)
    const cp = db.tables.get(T.changePlan).get(original.id)
    const run = db.tables.get(T.execution).get(execution.id)
    const changedRecords = clone(cp.record_set)
    changedRecords[1].key = 'private-substitute'
    const mismatch = { tenant_id: OTHER_TENANT, sheet_id: 'private-sheet', project_no: 'private-project', write_scope_key: 'other' }
    for (const [target, patch] of [
      [run, {
        ...mismatch, status: 'partial', refresh_binding: { changePlanId: id }, pre_close_status: 'running',
        verified_result: 'nothing_landed', closed_mode: 'runbook', verified_at: null,
        verified_by: null, settlement_subject: false, runbook_ref: 'unexpected-ticket',
        verify_summary: { result: 'mixed', changePlanCell: 'P6' },
      }],
      [cp, {
        ...mismatch, status: 'confirmed', execution_id: 'different', recovered_from_change_plan_id: 'other',
        invalidated_reason: 'source_changed', confirmed_by: 'different', confirmed_at: null, source_content_digest: 'different',
        confirmed_generation: 9999, hold_ids: [], record_count: 1, write_record_count: 1,
        plan_fingerprint: '0'.repeat(64), record_set: changedRecords,
      }],
      [recovered, {
        execution_id: 'different', recovered_from_change_plan_id: id, written_at: null,
        plan_fingerprint: cp.plan_fingerprint, written_content_digest: 'different', write_record_count: 2,
      }],
    ]) {
      for (const [field, value] of Object.entries(patch)) {
        const saved = target[field]
        target[field] = value
        try { assert.equal(Object.hasOwn(await read(), 'reviewOrigin'), false, field) } finally { target[field] = saved }
      }
    }
    // A subset is admissible only for mixed. A full-close status and matching cell cannot bless a partial review.
    const previousRun = { verified_result: run.verified_result, verify_summary: run.verify_summary }
    Object.assign(run, { verified_result: 'landed', verify_summary: { ...run.verify_summary, result: 'landed', changePlanCell: 'P6' } })
    assert.equal(Object.hasOwn(await read(), 'reviewOrigin'), false)
    Object.assign(run, previousRun)
    // A different source position still fails when the recovered fingerprint itself is internally consistent.
    const changed = clone(recovered.record_set)
    changed[0].key = 'private-other-position'
    const base = pairing.changePlanFingerprintOf({ projectNo: PROJECT, records: changed, sourceContentDigest: cp.source_content_digest })
    const otherFingerprint = require('node:crypto').createHash('sha256').update(pairing.__internals.canonicalJson({
      scheme: 'stock-preparation/change-plan-recovered/v1', base,
    })).digest('hex')
    const saved = { record_set: recovered.record_set, plan_fingerprint: recovered.plan_fingerprint }
    Object.assign(recovered, { record_set: changed, plan_fingerprint: otherFingerprint })
    assert.equal(Object.hasOwn(await read(), 'reviewOrigin'), false)
    Object.assign(recovered, saved)
    assert.deepEqual((await read()).reviewOrigin, reviewOrigin)
    // The initial by-id read and the later snapshot must describe exactly the same pending review.
    const select = db.selectOne.bind(db)
    db.selectOne = async (...args) => ({ ...await select(...args), record_set: changed })
    assert.equal(Object.hasOwn(await read(), 'reviewOrigin'), false)
    db.selectOne = select
    for (const method of ['setTransactionIsolationLevel', 'commit']) {
      db.faults[method] = new Error('private-snapshot-failure')
      assert.deepEqual(await read(), ordinary)
    }
    const before = dataOf(await current(st)).current.written
    const { reviewOrigin: link, ...expected } = before
    assert.deepEqual(link, reviewOrigin)
    db.faults.selectOne = ({ table, where }) => table === T.changePlan && where.id === original.id ? new Error('private-storage') : null
    const page = dataOf(await current(st))
    assert.deepEqual(page.current.written, expected)
    assert.deepEqual(Object.keys(page.readReceipt.holds), [id])
    assert.doesNotMatch(JSON.stringify(page), /private-storage|private-recovery|reviewOrigin/)
  } finally { st.restore() }
})

test('CR-PRIVATE access revocation with a proven recovery link discloses no data and issues no receipt', async () => {
  const { st } = await confirmedWorld()
  try {
    const { execution, original } = await recoverConfirmation(st, 'unknown', false)
    for (const user of [READER, OPERATOR]) expectRefusal(await current(st, {}, { user }), { status: 403, code: 'FORBIDDEN' })
    expectRefusal(await current(st, { includeReviewOrigin: 'true' }), { status: 400, code: CODES.REQUEST_INVALID })
    const before = JSON.stringify([...st.h.context.storage.entries()])
    const audit = st.h.services.stockPreparationAuditStore
    const append = audit.append.bind(audit)
    audit.append = async entry => {
      const result = await append(entry)
      st.h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member: false })
      return result
    }
    const response = await current(st)
    expectRefusal(response, { status: 403, code: 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED' })
    assert.equal(response.body.data, undefined)
    assert.equal(JSON.stringify([...st.h.context.storage.entries()]), before)
    for (const value of [execution.id, original.id, original.planFingerprint, 'reviewOrigin', 'TICKET-1', CHANGED_MATERIAL]) {
      assert.ok(!JSON.stringify([response.body, st.audits().at(-1)]).includes(value))
    }
  } finally { st.restore() }
})

test('CR-PRIVATE a missing, replaced or inconsistent second read cannot extend written-plan coverage', async () => {
  const { st } = await writtenWorld()
  try {
    const first = dataOf(await current(st, { recordLimit: 1 }))
    const { id } = first.current.written
    const storedPlan = st.plans().find(row => row.id === id)
    assert.deepEqual(first.current.written.reviewOrigin, {
      kind: 'original', result: 'succeeded', executionId: storedPlan.execution_id,
      planFingerprint: storedPlan.plan_fingerprint, confirmedRecordCount: storedPlan.write_record_count,
    })
    const query = { recordLimit: 1, recordCursor: 1, receipt: first.readReceipt.id }
    const { db } = st.env
    const stored = st.plans().find(row => row.id === id)
    const select = db.selectOne.bind(db)
    const before = JSON.stringify([...st.h.context.storage.entries()])
    const audits = st.audits().length
    // The governance transaction still reads the real summary. Only the later by-id read changes.
    for (const [patch, status = 409] of [
      [null, 404], [{ id: 'private-other-plan' }, 404], [{ tenant_id: OTHER_TENANT }, 404],
      [{ project_no: 'private-other-project' }, 404], [{ sheet_id: 'private-other-sheet' }, 404],
      [{ status: 'superseded' }], [{ status: 'invalidated' }], [{ status: 'confirmed' }],
      [{ plan_fingerprint: 'private-changed' }], [{ written_content_digest: 'private-changed' }],
      [{ confirmed_at: new Date(0) }], [{ written_at: new Date(0) }], [{ execution_id: 'private-other' }],
      [{ record_count: 1 }], [{ write_record_count: 1 }], [{ record_set: stored.record_set.slice(0, 1) }],
      [{ record_set: stored.record_set.map(row => ({ ...row, recordId: 'private-' + row.recordId })) }],
      [{ record_set: [stored.record_set[0], stored.record_set[0]] }],
    ]) {
      db.selectOne = async (table, where) => {
        const row = await select(table, where)
        if (table !== T.changePlan || where.id !== id) return row
        return patch ? { ...row, ...patch } : null
      }
      const response = await current(st, query)
      expectRefusal(response, status === 404
        ? { status, code: CODES.CHANGE_PLAN_NOT_FOUND }
        : { code: CODES.CHANGE_PLAN_STALE, reason: 'plan_moved' })
      assert.equal(response.headers['Cache-Control'], 'private, no-store')
      assert.equal(response.body.data, undefined)
      assert.doesNotMatch(JSON.stringify(response.body), /private-|readReceipt|M-ALU-CR/)
      assert.equal(st.audits().length, audits)
      assert.equal(JSON.stringify([...st.h.context.storage.entries()]), before)
    }
    // The server's fingerprints are order-independent. Reordered storage still owes us the second record.
    db.selectOne = async (table, where) => {
      const row = await select(table, where)
      return table === T.changePlan && where.id === id ? { ...row, record_set: row.record_set.slice().reverse() } : row
    }
    const second = dataOf(await current(st, query))
    assert.notEqual(second.current.written.records[0].recordId, first.current.written.records[0].recordId)
    assert.deepEqual(second.readReceipt.holds[id].pagesServed, [0, 1])
  } finally { st.restore() }
})

test('CR-PRIVATE the consult cannot name two plans in one slot or reuse one id for both slots', async () => {
  const { st } = await writtenWorld()
  try {
    const consult = await st.env.governance.consult(st.scope)
    const [written] = consult.changePlans
    const confirmed = { ...written, status: 'confirmed' }
    for (const changePlans of [
      null, [null], [{ ...written, status: 'reviewed' }], [{ ...written, id: ' ' }],
      [written, { ...written, id: 'other' }], [confirmed, { ...confirmed, id: 'other' }], [written, confirmed],
    ]) {
      await assert.rejects(() => readChangePlanCurrent({
        scope: st.scope, actorId: PULLER.id, consult: { ...consult, changePlans },
        store: { readHold: assert.fail, readContinuation: assert.fail, readChangePlan: assert.fail },
        readSheetRows: assert.fail, audit: { append: assert.fail }, receipts: { record: assert.fail },
      }), error => error.code === CODES.CHANGE_PLAN_STALE && error.details.reason === 'plan_moved')
    }
  } finally { st.restore() }
})

async function reviewAccessFixture(st, options = {}) {
  const page = dataOf(await current(st, {}, options))
  const view = page.current.written
  const body = { changePlanId: view.id, contentDigest: view.writtenContentDigest, conclusion: 'handled', readReceipt: page.readReceipt.id }
  return decisionAccessFixture(st, body)
}

// The route harness normally records audit calls in an array outside the refresh transaction.
// Give the real audit writer a table in the same rollback snapshot as the plan, cells and state.
function decisionAccessFixture(st, body) {
  const { AUDIT_TABLE, createStockPreparationAuditStore } = require('../lib/stock-preparation-audit-store.cjs')
  const { db } = st.env
  const columns = ['id', 'tenant_id', 'workspace_id', 'project_id', 'action', 'subject_id', 'mode', 'actor', 'detail']
  db.schema[AUDIT_TABLE] = { columns: Object.fromEntries(columns.map(name => [name, {}])), enums: [] }
  db.tables.set(AUDIT_TABLE, new Map())
  const audit = st.h.services.stockPreparationAuditStore
  audit.appendWithin = createStockPreparationAuditStore({ db }).appendWithin
  const snapshot = () => clone([
    st.plans(), st.state(), st.holds(), st.continuations(), st.env.rows('member'), st.env.rows('reviewedCell'),
    st.executions(), st.lockRow(), db.rows(AUDIT_TABLE), st.audits(), st.registryRow(),
    st.sheet.rows, st.sheet.writes, [...st.h.context.storage.entries()],
  ])
  const before = snapshot()
  db.log.length = 0
  return { body, audit, db, entries: () => db.rows(AUDIT_TABLE), unchanged: () => assert.deepEqual(snapshot(), before) }
}

function afterFinalReceiptRead(st, body, invalidate) {
  const storage = st.h.context.storage
  const get = storage.get.bind(storage)
  let remaining = body.holdIds?.length ?? 1
  storage.get = async key => {
    const value = await get(key)
    if (key === READ_RECEIPT_KEY_PREFIX + body.readReceipt && --remaining === 0) invalidate()
    return value
  }
}

for (const action of [confirm, review]) {
  const isConfirm = action === confirm
  const mode = isConfirm ? REFRESH_DECISION_AUDIT.modes.changePlanConfirmed : REFRESH_DECISION_AUDIT.modes.changeReviewCompleted
  test(`CR-ACCESS ${isConfirm ? 'confirm' : 'review'} requires fresh statement snapshots before any lock`, async () => {
    const st = isConfirm ? await suspendedWorld() : (await writtenWorld()).st
    try {
      const { body, db, unchanged, entries } = isConfirm
        ? decisionAccessFixture(st, (await boundConfirmBody(st)).body)
        : await reviewAccessFixture(st)
      afterFinalReceiptRead(st, body, () => {
        db.faults.setTransactionIsolationLevel = new Error('private-registry-error')
      })
      const denied = await action(st, body)
      expectRegistrationRefusal(denied, 503, CODES.STORE_FAILED)
      assert.equal(errorOf(denied).details.operation, 'decision_isolation')
      unchanged()
      const operations = () => db.log.slice(db.log.findLastIndex(([method]) => method === 'transaction') + 1)
      const isolation = ['trx.setTransactionIsolationLevel', { level: 'read committed' }]
      assert.deepEqual(operations(), [isolation, ['rollback', {}]])
      dataOf(await action(st, body))
      assert.deepEqual(operations()[0], isolation)
      assert.equal(operations()[1][0], 'trx.setLocalLockTimeout')
      assert.equal(operations()[2][0], 'trx.selectOneForUpdate')
      assert.deepEqual(entries().map(entry => entry.mode), [mode])
    } finally { st.restore() }
  })
  for (const [change, invalidate, status, code] of registrationChanges) {
    test(`CR-REGISTRATION ${isConfirm ? 'confirm' : 'review'} refuses ${change} after receipt read and retries exactly once`, async () => {
      const st = isConfirm ? await suspendedWorld() : (await writtenWorld()).st
      try {
        const { body, entries, unchanged } = isConfirm
          ? decisionAccessFixture(st, (await boundConfirmBody(st)).body)
          : await reviewAccessFixture(st)
        const row = st.registryRow()
        const target = st.h.projectTargetStore
        const original = { ...row }
        const lock = target.getActiveRegistrationIdWithin
        const version = st.state().decision_version
        let changed
        afterFinalReceiptRead(st, body, () => {
          invalidate(row, target)
          changed = clone(row)
        })
        expectRegistrationRefusal(await action(st, body), status, code)
        assert.deepEqual(clone(st.registryRow()), changed)
        // Restore only the concurrent registration change before comparing the entire decision snapshot.
        Object.assign(row, original)
        target.getActiveRegistrationIdWithin = lock
        unchanged()
        const retry = dataOf(await action(st, body))
        assert.equal(retry.decisionVersion, version + 1)
        assert.equal(st.state().decision_version, version + 1)
        assert.deepEqual(entries().map(entry => entry.mode), [mode])
        assert.equal(st.openHolds().length, 0)
        assert.equal(st.plans()[0].status, isConfirm ? 'confirmed' : 'reviewed')
        if (!isConfirm) assert.ok(st.env.rows('reviewedCell').length > 0)
      } finally { st.restore() }
    })
  }
}

function writtenReviewBody(page) {
  const { id, writtenContentDigest } = page.current.written
  return { changePlanId: id, contentDigest: writtenContentDigest, conclusion: 'handled', readReceipt: page.readReceipt.id }
}

for (const action of [confirm, review]) {
  const isConfirm = action === confirm
  test(`CR-RECEIPT ${isConfirm ? 'confirm' : 'review'} requires a fresh read after the same project and sheet are re-registered`, async () => {
    const st = isConfirm ? await suspendedWorld() : (await writtenWorld()).st
    try {
      const body = isConfirm ? (await boundConfirmBody(st)).body : writtenReviewBody(dataOf(await current(st)))
      st.registryRow().id = 'reused-number-and-sheet'
      const { entries, unchanged } = decisionAccessFixture(st, body)
      const version = st.state().decision_version
      expectRegistrationRefusal(await action(st, body))
      unchanged()
      const read = isConfirm ? listHolds : current
      const fresh = dataOf(await read(st, { receipt: body.readReceipt })).readReceipt
      assert.ok(fresh.id !== body.readReceipt, 're-registration must start a new receipt')
      const result = dataOf(await action(st, { ...body, readReceipt: fresh.id }))
      assert.equal(result.decisionVersion, version + 1)
      const mode = isConfirm ? REFRESH_DECISION_AUDIT.modes.changePlanConfirmed : REFRESH_DECISION_AUDIT.modes.changeReviewCompleted
      assert.deepEqual(entries().map(entry => entry.mode), [mode])
    } finally { st.restore() }
  })
}

test('CR-RECEIPT pages read under two registrations cannot jointly complete a written review', async () => {
  const { st } = await writtenWorld()
  try {
    const first = dataOf(await current(st, { recordLimit: 1 }))
    const body = writtenReviewBody(first)
    const id = body.changePlanId
    assert.deepEqual(first.readReceipt.holds[id], { pageCount: 2, pagesServed: [0], complete: false })
    st.registryRow().id = 'reused-number-and-sheet'
    const second = dataOf(await current(st, { recordLimit: 1, recordCursor: 1, receipt: body.readReceipt })).readReceipt
    assert.ok(second.id !== body.readReceipt, 'page one must start a new receipt after re-registration')
    assert.deepEqual(second.holds[id], { pageCount: 2, pagesServed: [1], complete: false })
    const { entries, unchanged } = decisionAccessFixture(st, body)
    expectRegistrationRefusal(await review(st, body))
    unchanged()
    const retry = { ...body, readReceipt: second.id }
    expectRefusal(await review(st, retry), { code: CODES.CHANGE_REVIEW_READ_RECEIPT_INCOMPLETE, reason: 'pages_missing' })
    unchanged()
    const complete = dataOf(await current(st, { recordLimit: 1, recordCursor: 0, receipt: second.id })).readReceipt
    assert.equal(complete.id, second.id)
    assert.deepEqual(complete.holds[id], { pageCount: 2, pagesServed: [0, 1], complete: true })
    assert.equal(dataOf(await review(st, retry)).status, 'reviewed')
    assert.deepEqual(entries().map(entry => entry.mode), [REFRESH_DECISION_AUDIT.modes.changeReviewCompleted])
  } finally { st.restore() }
})

for (const [action, stage] of [[review, 'receipt read'], [review, 'audit append'], [confirm, 'receipt read'], [confirm, 'audit append']]) {
  const isConfirm = action === confirm
  const mode = isConfirm ? REFRESH_DECISION_AUDIT.modes.changePlanConfirmed : REFRESH_DECISION_AUDIT.modes.changeReviewCompleted
  const label = isConfirm ? 'CR-CONFIRM-ACCESS' : 'CR-RV-ACCESS'
  test(`${label} changed access during the ${stage} cannot ${isConfirm ? 'confirm a plan' : 'settle a review'}`, async () => {
    for (const [change, code, status = 403] of [
      ['revoked', 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED'],
      ['tenant', 'OPERATOR_SCOPE_TENANT_MISMATCH'],
      ['principal', 'OPERATOR_SCOPE_PRINCIPAL_UNKNOWN'],
      ['tier', 'OPERATOR_SCOPE_TIER_REQUIRED'],
      ['unavailable', 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE', 503],
    ]) {
      const st = isConfirm ? await suspendedWorld() : (await writtenWorld()).st
      try {
        const { body, audit, db, entries, unchanged } = isConfirm
          ? decisionAccessFixture(st, (await boundConfirmBody(st)).body)
          : await reviewAccessFixture(st)
        const user = { ...PULLER }
        let changed = false
        const invalidate = () => {
          changed = true
          const directory = st.h.services.tenantPrincipalDirectory
          if (change === 'revoked') directory.verifyTenantMembership = async () => ({ member: false })
          if (change === 'tenant') user.tenantId = OTHER_TENANT
          if (change === 'principal') user.id = 'u_cr_other'
          if (change === 'tier') user.permissions = OPERATOR.permissions
          if (change === 'unavailable') directory.verifyTenantMembership = async () => { throw new Error('private-directory-failure') }
        }
        if (stage === 'receipt read') {
          afterFinalReceiptRead(st, body, invalidate)
        } else {
          const append = audit.appendWithin
          audit.appendWithin = async (trx, entry) => {
            assert.equal(trx, db.lastTransactionHandle)
            await append(trx, entry)
            assert.equal(entries()[0].mode, mode)
            invalidate()
          }
        }
        const response = await action(st, body, { user })
        assert.equal(changed, true, change)
        expectRefusal(response, { status, code })
        assert.equal(response.body.data, undefined)
        assert.doesNotMatch(JSON.stringify(response.body), /private-directory-failure|reviewedContentDigest|changePlanId|planFingerprint/)
        assert.equal(stateRowTaken(st), stage === 'audit append', change)
        if (stage === 'audit append') assert.equal(db.log.at(-1)[0], 'rollback')
        unchanged()
      } finally { st.restore() }
    }
  })
}

test('CR-CONFIRM-ACCESS a combined confirmation rolls back on revocation and the same authorized retry commits once', async () => {
  const st = mount()
  try {
    await firstPull(st)
    st.source.data = F.secondPullSource({ edge: 3 })
    assert.equal(dataOf(await st.dryRun()).status, 'suspended')
    Object.assign(st.registryRow(), {
      material_change_rules_version: 3,
      material_change_rules: { active: { name: 'private-confirm-settings' } },
    })
    const settings = clone(st.registryRow())
    const { page, body } = await boundConfirmBody(st)
    const { holdId, candidateId } = page.proposal.candidates[0]
    body.candidates = [{ holdId, candidateId, basis: { kind: 'puller_confirmed_same_demand' }, acknowledge: { historyUnknown: true } }]
    const { db, entries, unchanged } = decisionAccessFixture(st, body)
    const generation = st.lockRow().generation
    const version = st.state().decision_version
    const directory = st.h.services.tenantPrincipalDirectory
    const verify = directory.verifyTenantMembership
    let pending
    directory.verifyTenantMembership = async input => {
      if (!entries().length) return verify(input)
      pending = {
        continuations: st.continuations().length, hasMembers: st.env.rows('member').length > 0,
        plans: st.plans().length, openHolds: st.openHolds().length,
        generation: st.lockRow().generation, version: st.state().decision_version,
      }
      return { member: false }
    }
    expectRefusal(await confirm(st, body), { status: 403, code: 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED' })
    assert.deepEqual(pending, { continuations: 1, hasMembers: true, plans: 1, openHolds: 0, generation: generation + 1, version: version + 1 })
    assert.equal(db.log.at(-1)[0], 'rollback')
    unchanged()
    directory.verifyTenantMembership = verify
    const retry = await confirm(st, body)
    assert.equal(retry.statusCode, 201)
    const result = dataOf(retry)
    assert.equal(result.generation, generation + 1)
    assert.equal(result.decisionVersion, version + 1)
    assert.equal(result.continuationIds.length, 1)
    assert.deepEqual(result.continuationIds, st.continuations().map(row => row.id))
    assert.deepEqual(clone(st.registryRow()), settings)
    assert.doesNotMatch(JSON.stringify([result, entries()]), /private-confirm-settings/)
    assert.deepEqual(entries().map(row => [row.actor, row.tenant_id, row.mode, row.subject_id]),
      [[PULLER.id, TENANT, REFRESH_DECISION_AUDIT.modes.changePlanConfirmed, result.changePlanId]])
  } finally { st.restore() }
})

test('CR-RV-ACCESS the final directory verdict cannot authorize a different principal, tenant or tier', async () => {
  for (const [patch, code, authenticatedTenantId] of [
    [{ id: 'u_cr_other' }, 'OPERATOR_SCOPE_PRINCIPAL_UNKNOWN'],
    [{ tenantId: OTHER_TENANT }, 'OPERATOR_SCOPE_TENANT_MISMATCH'],
    [{ tenantId: OTHER_TENANT }, 'OPERATOR_SCOPE_TENANT_CONTRADICTED', TENANT],
    [{ tenantId: null }, 'OPERATOR_SCOPE_TENANT_REQUIRED'],
    [{ permissions: OPERATOR.permissions }, 'OPERATOR_SCOPE_TIER_REQUIRED'],
  ]) {
    const { st } = await writtenWorld()
    try {
      const { body, entries, unchanged } = await reviewAccessFixture(st)
      const user = { ...PULLER }
      const directory = st.h.services.tenantPrincipalDirectory
      const verify = directory.verifyTenantMembership
      directory.verifyTenantMembership = async input => {
        const verdict = await verify(input)
        if (entries().length) Object.assign(user, patch)
        return verdict
      }
      expectRefusal(await review(st, body, { user, authenticatedTenantId }), { status: 403, code })
      unchanged()
    } finally { st.restore() }
  }
})

test('CR-RV-ACCESS the decision refuses an unwired recheck before inspecting the plan', async () => {
  const { completeChangeReview } = require('../lib/stock-preparation-refresh-decisions.cjs')
  await assert.rejects(() => completeChangeReview({
    scope: { tenantId: TENANT, projectNo: PROJECT, sheetId: 'sheet_cr' }, actorId: PULLER.id, consult: { ok: true },
    store: { readHold: assert.fail, readContinuation: assert.fail, readChangePlan: assert.fail, completeChangeReview: assert.fail },
    audit: { append: assert.fail, appendWithin: assert.fail }, receipts: { verify: assert.fail },
    projectWriteLock: { assertNoLiveWriter: assert.fail }, readSheetRows: assert.fail,
  }, {}), error => error.status === 501 && error.code === CODES.STORE_UNAVAILABLE && error.details.reason === 'review_access')
})

test('CR-RV-ACCESS a stable email principal with a verified tenant claim retains the existing pull gate', async () => {
  const { st } = await writtenWorld()
  try {
    const user = { email: 'reviewer@example.invalid', permissions: PULLER.permissions }
    const options = { user, authenticatedTenantId: TENANT }
    const { body, entries } = await reviewAccessFixture(st, options)
    assert.equal(dataOf(await review(st, body, options)).status, 'reviewed')
    assert.deepEqual(entries().map(row => [row.actor, row.tenant_id]), [[user.email, TENANT]])
  } finally { st.restore() }
})

test('CR-RV-ACCESS a stalled final check rolls back the review and audit, then only an authorized retry settles it', async () => {
  const { st } = await writtenWorld()
  try {
    const { body, db, entries, unchanged } = await reviewAccessFixture(st)
    const directory = st.h.services.tenantPrincipalDirectory
    const verify = directory.verifyTenantMembership
    let approve
    directory.verifyTenantMembership = async input => {
      if (entries().length) return new Promise(resolve => { approve = resolve })
      return verify(input)
    }
    expectRefusal(await review(st, body), { status: 503, code: 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE' })
    assert.equal(db.log.at(-1)[0], 'rollback')
    unchanged()
    approve({ member: true })
    await new Promise(resolve => setImmediate(resolve))
    unchanged()
    directory.verifyTenantMembership = verify
    st.h.tenantDirectoryCalls.length = 0
    assert.equal(dataOf(await review(st, body)).status, 'reviewed')
    assert.deepEqual(st.h.tenantDirectoryCalls, Array(3).fill({ tenantId: TENANT, userId: PULLER.id }))
    assert.deepEqual(entries().map(row => [row.actor, row.tenant_id, row.mode, row.subject_id]),
      [[PULLER.id, TENANT, REFRESH_DECISION_AUDIT.modes.changeReviewCompleted, body.changePlanId]])
  } finally { st.restore() }
})

test('CR-RV-PAGE written-plan coverage binds the actual record size and a partial review cannot settle the batch', async () => {
  const { st, confirmed } = await writtenWorld()
  try {
    const first = dataOf(await current(st, { recordLimit: 1 }))
    const view = first.current.written
    assert.equal(view.id, confirmed.changePlanId)
    const receipt = first.readReceipt.id
    const body = { changePlanId: view.id, contentDigest: view.writtenContentDigest, conclusion: 'handled', readReceipt: receipt }
    assert.deepEqual(first.readReceipt.holds[view.id], { pageCount: 2, pagesServed: [0], complete: false })
    assert.equal(st.h.context.storage.get(READ_RECEIPT_KEY_PREFIX + receipt).holds[view.id].pairPageSize, 1)
    expectRefusal(await review(st, body), { code: CODES.CHANGE_REVIEW_READ_RECEIPT_INCOMPLETE, reason: 'pages_missing' })
    assert.equal(st.plans().find(row => row.id === view.id).status, 'written')
    const second = dataOf(await current(st, { recordLimit: 1, recordCursor: 1, receipt }))
    assert.deepEqual(second.readReceipt.holds[view.id], { pageCount: 2, pagesServed: [0, 1], complete: true })
    assert.equal((await review(st, body)).statusCode, 200)
  } finally { st.restore() }
})

test('CR-E2E the whole loop through the routes: page -> receipt -> confirm (201, bump, audit) -> bound preview -> apply (plan fields + RUN, versioned) -> review_pending -> written page + receipt -> review (200) -> the next preview mints', async () => {
  const st = await suspendedWorld()
  try {
    const contentIds = st.openHolds().map((row) => row.id).sort()
    const partA = st.sheet.byComponent('PART-A')
    const partC = st.sheet.byComponent('PART-C')

    // GET current: the proposal (private page), ONE audit row, no receipt (nothing written to review yet).
    const auditsBefore = st.audits().length
    const receiptsBefore = st.receipts().length
    const page = dataOf(await current(st))
    assert.equal(page.refresh.governed, 'pilot')
    assert.equal(page.refresh.pilot, true)
    // A legacy registry without the optional settings migration still supports the complete manual loop.
    assert.equal(Object.hasOwn(page, 'materialRulesBinding'), false)
    assert.ok(page.proposal.records.every(record => record.dispositionCheck === 'manual'))
    assert.equal(page.proposal.blocked, null)
    assert.deepEqual(page.proposal.holdIds, contentIds)
    assert.equal(page.proposal.recordCount, 2)
    assert.equal(page.proposal.holdSetFingerprint, st.state().hold_set_fingerprint)
    assert.equal(page.proposal.sourceContentDigest, st.state().last_computation_source_content_digest)
    assert.match(page.proposal.planFingerprint, /^[0-9a-f]{64}$/)
    assert.equal(page.proposal.structureHoldOpen, false)
    assert.equal(page.proposal.runbookHoldOpen, false)
    assert.deepEqual(page.proposal.candidates, [])
    assert.deepEqual(page.proposal.recordPage, { index: 0, count: 1, size: 100, next: null })
    assert.deepEqual(page.current, { confirmed: null, written: null })
    assert.equal(page.readReceipt, null, 'no written plan => no receipt row')
    assert.equal(st.receipts().length, receiptsBefore)
    const recordA = page.proposal.records.find((record) => record.recordId === partA.id)
    assert.ok(recordA, 'the page names PART-A\'s record')
    assert.equal(recordA.present, true)
    assert.equal(recordA.humanColumnsPresent.notes, true, 'C01: the human cell is shown as FILLED')
    assert.equal(JSON.stringify(page).includes(FLOOR_NOTE), false, 'presence only — the human value never leaves')
    assert.ok(JSON.stringify(recordA.fields).includes(CHANGED_MATERIAL), 'the private page shows the change itself')
    const reads = st.audits().slice(auditsBefore)
    assert.equal(reads.length, 1)
    assert.equal(reads[0].action, REFRESH_DECISION_AUDIT.readAction)
    assert.equal(reads[0].mode, REFRESH_DECISION_AUDIT.modes.changePlanRead)
    assert.deepEqual(reads[0].detail, { operation: 'change_plan_read', page: 0, proposalRecords: 2, proposalHolds: 2, pendingPlans: 0, writtenPlan: false, tenantClaimVerified: false })

    // GET holds: the receipt; POST confirm.
    const holdPage = dataOf(await listHolds(st))
    const generationBefore = st.lockRow().generation
    const decisionBefore = st.state().decision_version
    const auditsBeforeConfirm = st.audits().length
    const res = await confirm(st, {
      holdIds: page.proposal.holdIds,
      holdSetFingerprint: page.proposal.holdSetFingerprint,
      planFingerprint: page.proposal.planFingerprint,
      sourceContentDigest: page.proposal.sourceContentDigest,
      readReceipt: holdPage.readReceipt.id,
    })
    assert.equal(res.statusCode, 201, JSON.stringify(res.body))
    const confirmed = res.body.data
    assert.deepEqual(Object.keys(confirmed).sort(), ['changePlanId', 'continuationIds', 'decisionVersion', 'generation', 'holdCount', 'nextStep', 'recordCount', 'state'])
    assert.equal(confirmed.state, 'confirmed_pending_execution')
    assert.equal(confirmed.nextStep, 'preview_again')
    assert.equal(confirmed.recordCount, 2)
    assert.equal(confirmed.holdCount, 2)
    assert.deepEqual(confirmed.continuationIds, [])
    assert.equal(confirmed.decisionVersion, decisionBefore + 1)
    const lockRow = st.lockRow()
    assert.equal(lockRow.generation, generationBefore + 1)
    assert.equal(lockRow.generation_reason, 'change_plan_confirm', 'the in-transaction bump (register ③)')
    assert.equal(confirmed.generation, lockRow.generation)
    const plan = st.plans().find((row) => row.id === confirmed.changePlanId)
    assert.equal(plan.status, 'confirmed')
    assert.equal(plan.confirmed_by, PULLER.id)
    assert.equal(plan.confirmed_generation_token, lockRow.generation_token)
    assert.equal(plan.plan_fingerprint, page.proposal.planFingerprint)
    assert.deepEqual(plan.hold_ids.slice().sort(), contentIds)
    for (const id of contentIds) assert.equal(st.holds().find((row) => row.id === id).status, 'resolved')
    const confirmAudits = st.audits().slice(auditsBeforeConfirm).filter((entry) => entry.action === REFRESH_DECISION_AUDIT.decisionAction)
    assert.equal(confirmAudits.length, 1)
    assert.equal(confirmAudits[0].mode, REFRESH_DECISION_AUDIT.modes.changePlanConfirmed)
    assert.equal(confirmAudits[0].subjectId, plan.id)
    assert.equal(confirmAudits[0].actor, PULLER.id)
    assert.equal(confirmAudits[0].detail.recordCount, 2)
    assert.equal(confirmAudits[0].detail.holdCount, 2)
    assert.equal(JSON.stringify(res.body).includes(CHANGED_MATERIAL), false, 'the confirm answer is values-free')

    // The page now shows the confirmed plan; the proposal is empty.
    const afterConfirm = dataOf(await current(st))
    assert.equal(afterConfirm.proposal.blocked, 'no_content_hold')
    assert.equal(afterConfirm.current.confirmed.id, plan.id)
    assert.equal(afterConfirm.current.confirmed.confirmedBySelf, true)
    assert.equal(afterConfirm.current.written, null)
    assert.equal(afterConfirm.refresh.status, 'confirmed_pending_execution')

    // The re-preview mints a token bound to the plan; the apply writes ONLY the plan's fields + RUN, versioned.
    const replan = dataOf(await st.dryRun())
    assert.equal(replan.status, 'ready')
    assert.ok(replan.dryRunToken)
    const writesBefore = st.sheet.writes.length
    const versions = new Map(st.sheet.rows.map((row) => [row.id, row.version]))
    dataOf(await st.apply(replan.dryRunToken))
    const writes = st.sheet.writes.slice(writesBefore)
    const planFields = new Map(storeModule.__internals.rowToChangePlan(st.plans().find((row) => row.id === plan.id)).recordSet.map((record) => [record.recordId, Object.keys(record.fields)]))
    assert.deepEqual(writes.map(([op, recordId]) => [op, recordId]).sort(), [['patchRecord', partA.id], ['patchRecord', partC.id]].sort(), 'one patch per plan record, no create, nothing else')
    for (const [, recordId, expectedVersion, fields] of writes) {
      assert.equal(expectedVersion, versions.get(recordId), 'register ①: the patch carries the version the in-lease read saw')
      const allowed = new Set([...planFields.get(recordId), ...RUN_FIELD_IDS])
      assert.deepEqual(fields.filter((field) => !allowed.has(field)), [], `only the plan's fields + RUN on ${recordId}`)
      assert.equal(fields.includes('active'), false)
    }
    assert.equal(st.sheet.cellOf(st.sheet.byComponent('PART-A'), 'notes'), FLOOR_NOTE, 'the person\'s note survives the write')
    const written = st.plans().find((row) => row.id === plan.id)
    assert.equal(written.status, 'written')
    const execution = st.executions().find((row) => row.id === written.execution_id)
    assert.ok(execution, 'the plan names the execution that wrote it')
    assert.equal(execution.status, 'succeeded')
    assert.equal(execution.refresh_binding.changePlanId, plan.id)

    // The preview while the written change awaits review: no token, stamped REVIEW_PENDING.
    const pending = dataOf(await st.dryRun())
    assert.equal(pending.status, 'review_pending')
    assert.equal(pending.dryRunToken, null)
    assert.equal(pending.canApply, false)
    assert.deepEqual(pending.refreshReview, { pending: true, pendingReviews: 1, blocksMint: true })
    assert.equal(st.registryRow().last_pull_outcome, 'previewed')
    assert.equal(st.registryRow().last_pull_code, 'STOCK_PREP_REFRESH_REVIEW_PENDING')

    // GET current: the written plan, the values the sheet holds now, the digest the review binds, a receipt.
    const reviewPage = dataOf(await current(st))
    assert.equal(reviewPage.refresh.status, 'change_pending_review')
    const view = reviewPage.current.written
    assert.equal(view.id, plan.id)
    assert.equal(view.contentMatchesWrite, true)
    assert.equal(view.currentContentDigest, written.written_content_digest)
    assert.equal(view.writtenContentDigest, written.written_content_digest)
    const viewA = view.records.find((record) => record.recordId === partA.id)
    assert.ok(Object.values(viewA.fields).some((cell) => cell.after === CHANGED_MATERIAL && cell.current === CHANGED_MATERIAL), 'baseline / before / after / current per field')
    assert.ok(reviewPage.readReceipt, 'a written plan => a receipt over its current diff')
    assert.deepEqual(reviewPage.readReceipt.holds[plan.id], { pageCount: 1, pagesServed: [0], complete: true })
    assert.equal(reviewPage.current.confirmed, null)

    // POST review: 200, reviewed, ONE audit row (no bump).
    const generationBeforeReview = st.lockRow().generation
    const auditsBeforeReview = st.audits().length
    const done = await review(st, { changePlanId: plan.id, contentDigest: view.writtenContentDigest, conclusion: 'handled', readReceipt: reviewPage.readReceipt.id })
    assert.equal(done.statusCode, 200, JSON.stringify(done.body))
    assert.deepEqual(Object.keys(done.body.data).sort(), ['changePlanId', 'decisionVersion', 'nextStep', 'recordCount', 'reviewedContentDigest', 'status'])
    assert.equal(done.body.data.status, 'reviewed')
    assert.equal(done.body.data.reviewedContentDigest, written.written_content_digest)
    const reviewed = st.plans().find((row) => row.id === plan.id)
    assert.equal(reviewed.status, 'reviewed')
    assert.equal(reviewed.reviewed_by, PULLER.id)
    assert.equal(reviewed.review_conclusion, 'handled')
    assert.equal(st.lockRow().generation, generationBeforeReview, 'a review never bumps')
    const reviewAudits = st.audits().slice(auditsBeforeReview).filter((entry) => entry.action === REFRESH_DECISION_AUDIT.decisionAction)
    assert.equal(reviewAudits.length, 1)
    assert.equal(reviewAudits[0].mode, REFRESH_DECISION_AUDIT.modes.changeReviewCompleted)
    assert.equal(reviewAudits[0].subjectId, plan.id)
    assert.equal(reviewAudits[0].detail.sameActorAsConfirm, true, 'C11: the same person may confirm and review — recorded, two rows')
    assert.equal(reviewAudits[0].detail.notesPresent, false)

    // The next preview mints again; the project reads as settled.
    const settled = dataOf(await st.dryRun())
    assert.equal(settled.status, 'ready')
    assert.ok(settled.dryRunToken)
    assert.equal(dataOf(await current(st)).refresh.status === 'change_pending_review', false)
    for (const entry of st.audits()) assert.equal(JSON.stringify(entry).includes(CHANGED_MATERIAL), false, 'every audit row is values-free')
  } finally { st.restore() }
})

// ── CR-G ─────────────────────────────────────────────────────────────────────────────────────────

async function everyRoute(st, options = {}) {
  return [
    ['current', await current(st, {}, options)],
    ['confirm', await confirm(st, { holdIds: ['hold_cr_absent'], holdSetFingerprint: 'a'.repeat(64), planFingerprint: 'b'.repeat(64), sourceContentDigest: 'c'.repeat(64), readReceipt: 'e'.repeat(32) }, options)],
    ['review', await review(st, { changePlanId: 'chp_cr_absent', contentDigest: 'd'.repeat(64), conclusion: 'handled', readReceipt: 'e'.repeat(32) }, options)],
  ]
}

test('CR-G the gate: unwired governance 501 after the gate; read / operate / legacy 403, anonymous 401, a tenantless platform admin 403 with zero audit, host work or receipts; the allow-lists and the typed project number', async () => {
  const unwired = mount({ unwired: true })
  try {
    for (const [route, res] of await everyRoute(unwired)) {
      assert.equal(res.statusCode, 501, `${route}: ${JSON.stringify(res.body)}`)
      assert.equal(errorOf(res).code, CODES.STORE_UNAVAILABLE, route)
      assert.equal(errorOf(res).details.reason, 'governance_service', route)
    }
    assert.deepEqual(unwired.audits(), [])
    for (const [route, res] of await everyRoute(unwired, { user: OPERATOR })) assert.equal(errorOf(res).code, 'FORBIDDEN', `${route}: the gate still comes first`)
  } finally { unwired.restore() }
  const st = mount()
  try {
    for (const [who, user, code, status] of [['reader', READER, 'FORBIDDEN', 403], ['operator', OPERATOR, 'FORBIDDEN', 403], ['legacy', LEGACY_READER, 'FORBIDDEN', 403], ['anonymous', null, 'UNAUTHENTICATED', 401]]) {
      for (const [route, res] of await everyRoute(st, { user })) {
        assert.equal(res.statusCode, status, `${who} ${route}: ${JSON.stringify(res.body)}`)
        assert.equal(errorOf(res).code, code, `${who} ${route}`)
      }
    }
    const hostCalls = st.h.provisioning.calls.length + st.sheet.writes.length
    for (const [route, res] of await everyRoute(st, { user: TENANTLESS_ADMIN })) {
      assert.equal(res.statusCode, 403, `${route}: ${JSON.stringify(res.body)}`)
      assert.equal(errorOf(res).code, 'OPERATOR_SCOPE_TENANT_REQUIRED', route)
    }
    assert.deepEqual(st.audits(), [], 'a refused caller writes no audit row')
    assert.equal(st.receipts().length, 0, 'a refused caller gets no receipt')
    assert.equal(st.h.provisioning.calls.length + st.sheet.writes.length, hostCalls, 'zero host work')
    for (const [route, res] of await everyRoute(st, { user: TENANT_ADMIN })) assert.notEqual(errorOf(res).code, 'FORBIDDEN', `${route}: the tenant admin passes the gate`)
    // The closed allow-lists (an unknown key is 400 before the context) and the typed project number.
    const query = await current(st, { holdId: 'hold_x' })
    expectRefusal(query, { status: 400, code: 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID' })
    const extra = await confirm(st, { holdIds: ['h'], holdSetFingerprint: 'a', planFingerprint: 'b', sourceContentDigest: 'c', readReceipt: 'e'.repeat(32), recordIds: ['rec_1'] })
    expectRefusal(extra, { status: 400, code: 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID' })
    const reviewExtra = await review(st, { changePlanId: 'chp_1', contentDigest: 'd', conclusion: 'handled', readReceipt: 'e'.repeat(32), status: 'reviewed' })
    expectRefusal(reviewExtra, { status: 400, code: 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID' })
    const typed = await call(st, 'POST', PATHS.confirm, { body: { confirmProjectNo: 'PRJ-OTHER', holdIds: ['h'], holdSetFingerprint: 'a', planFingerprint: 'b', sourceContentDigest: 'c', readReceipt: 'e'.repeat(32) } })
    assert.equal(expectRefusal(typed, { status: 400, code: 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID' }).details.field, 'confirmProjectNo')
    const typedReview = await call(st, 'POST', PATHS.review, { body: { changePlanId: 'chp_1', contentDigest: 'd', conclusion: 'handled', readReceipt: 'e'.repeat(32) } })
    assert.equal(expectRefusal(typedReview, { status: 400, code: 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID' }).details.field, 'confirmProjectNo')
    // Body normalizers (field named, before any store read).
    for (const [body, field] of [
      [{ holdIds: [], holdSetFingerprint: 'a', planFingerprint: 'b', sourceContentDigest: 'c', readReceipt: 'e'.repeat(32) }, 'holdIds'],
      [{ holdIds: ['h', 'h'], holdSetFingerprint: 'a', planFingerprint: 'b', sourceContentDigest: 'c', readReceipt: 'e'.repeat(32) }, 'holdIds'],
      [{ holdIds: ['h'], planFingerprint: 'b', sourceContentDigest: 'c', readReceipt: 'e'.repeat(32) }, 'holdSetFingerprint'],
      [{ holdIds: ['h'], holdSetFingerprint: 'a', sourceContentDigest: 'c', readReceipt: 'e'.repeat(32) }, 'planFingerprint'],
      [{ holdIds: ['h'], holdSetFingerprint: 'a', planFingerprint: 'b', readReceipt: 'e'.repeat(32) }, 'sourceContentDigest'],
      [{ holdIds: ['h'], holdSetFingerprint: 'a', planFingerprint: 'b', sourceContentDigest: 'c' }, 'readReceipt'],
      [{ holdIds: ['h'], holdSetFingerprint: 'a', planFingerprint: 'b', sourceContentDigest: 'c', readReceipt: 'e'.repeat(32), candidates: [{ holdId: 'h' }] }, 'candidates[0]'],
      [{ holdIds: ['h'], holdSetFingerprint: 'a', planFingerprint: 'b', sourceContentDigest: 'c', readReceipt: 'e'.repeat(32), candidates: [{ holdId: 'h', candidateId: 'c', basis: { kind: 'other' } }] }, 'candidates[0].basis.kind'],
    ]) {
      assert.equal(expectRefusal(await confirm(st, body), { status: 400, code: CODES.REQUEST_INVALID }).details.field, field, JSON.stringify(body))
    }
    for (const [body, field] of [
      [{ contentDigest: 'd', conclusion: 'handled', readReceipt: 'e'.repeat(32) }, 'changePlanId'],
      [{ changePlanId: 'chp_1', conclusion: 'handled', readReceipt: 'e'.repeat(32) }, 'contentDigest'],
      [{ changePlanId: 'chp_1', contentDigest: 'd', conclusion: 'approved', readReceipt: 'e'.repeat(32) }, 'conclusion'],
      [{ changePlanId: 'chp_1', contentDigest: 'd', conclusion: 'handled', notes: 7, readReceipt: 'e'.repeat(32) }, 'notes'],
      [{ changePlanId: 'chp_1', contentDigest: 'd', conclusion: 'handled' }, 'readReceipt'],
    ]) {
      assert.equal(expectRefusal(await review(st, body), { status: 400, code: CODES.REQUEST_INVALID }).details.field, field, JSON.stringify(body))
    }
    for (const [query, field] of [[{ recordLimit: '0' }, 'recordLimit'], [{ recordLimit: '201' }, 'recordLimit'], [{ recordCursor: '-1' }, 'recordCursor'], [{ receipt: 'not-a-receipt' }, 'receipt'], [{ recordCursor: '1' }, 'recordCursor']]) {
      assert.equal(expectRefusal(await current(st, query), { status: 400, code: CODES.REQUEST_INVALID }).details.field, field, JSON.stringify(query))
    }
  } finally { st.restore() }
})

test('CR-W2 a continuation store WITHOUT the change-plan transactions (an older store build): all three routes 501 STOCK_PREP_REFRESH_STORE_UNAVAILABLE decision_store after the gate and the scope, zero audit rows', async () => {
  const wiring = require('./support/stock-preparation-refresh-governance-wiring.cjs')
  const env = wiring.createRefreshGovernanceEnv({ lock: lockKit.createInMemoryProjectWriteLock({ timers: 'real' }).lock })
  for (const missing of ['readChangePlan', 'confirmChangePlan', 'completeChangeReview']) {
    const older = { ...env.store }
    delete older[missing]
    const h = harness.mountProjectSheetRoutes({
      tenantId: TENANT,
      projectNo: PROJECT,
      switchOn: true,
      serviceExtras: { stockPreparationConfirmationDecisionLease: LEASE, stockPreparationRefreshGovernance: env.governance, stockPreparationContinuationStore: older },
    })
    try {
      h.seedRegistryRow(PROJECT)
      const st = { h }
      for (const [route, res] of await everyRoute(st)) {
        assert.equal(res.statusCode, 501, `${missing} ${route}: ${JSON.stringify(res.body)}`)
        assert.equal(errorOf(res).code, CODES.STORE_UNAVAILABLE, `${missing} ${route}`)
        assert.equal(errorOf(res).details.reason, 'decision_store', `${missing} ${route}`)
      }
      assert.deepEqual(h.auditAppends, [], `${missing}: no audit row`)
      for (const [route, res] of await everyRoute(st, { user: OPERATOR })) assert.equal(errorOf(res).code, 'FORBIDDEN', `${missing} ${route}: the gate still comes first`)
    } finally { h.restore() }
  }
})

// ── CR-404 ───────────────────────────────────────────────────────────────────────────────────────

test('CR-404 the review by id is never an existence oracle: another tenant\'s plan, another project\'s plan and an unknown id answer the SAME bytes (404 STOCK_PREP_CHANGE_PLAN_NOT_FOUND), with no decision audit row', async () => {
  const { st, confirmed } = await writtenWorld()
  try {
    const own = st.plans().find((row) => row.id === confirmed.changePlanId)
    const table = st.env.db.tables.get(T.changePlan)
    table.set('chp_cr_foreign_tenant', { ...clone(own), id: 'chp_cr_foreign_tenant', tenant_id: OTHER_TENANT, sheet_id: 'sheet_cr_other', project_no: 'PRJ-CR-OTHER', written_at: own.written_at, confirmed_at: own.confirmed_at, created_at: own.created_at, updated_at: own.updated_at })
    table.set('chp_cr_other_project', { ...clone(own), id: 'chp_cr_other_project', project_no: 'PRJ-CR-OTHER', written_at: own.written_at, confirmed_at: own.confirmed_at, created_at: own.created_at, updated_at: own.updated_at })
    const page = dataOf(await current(st))
    const bodyFor = (changePlanId) => ({ changePlanId, contentDigest: page.current.written.writtenContentDigest, conclusion: 'handled', readReceipt: page.readReceipt.id })
    const auditsBefore = st.audits().length
    const answers = []
    for (const id of ['chp_cr_unknown', 'chp_cr_foreign_tenant', 'chp_cr_other_project']) {
      const res = await review(st, bodyFor(id))
      expectRefusal(res, { status: 404, code: CODES.CHANGE_PLAN_NOT_FOUND })
      answers.push(JSON.stringify(res.body))
    }
    assert.equal(new Set(answers).size, 1, 'byte-identical answers')
    assert.equal(st.audits().slice(auditsBefore).filter((entry) => entry.action === REFRESH_DECISION_AUDIT.decisionAction).length, 0)
    assert.equal(st.plans().find((row) => row.id === own.id).status, 'written', 'the own plan is untouched')
  } finally { st.restore() }
})

// ── CR-FP ────────────────────────────────────────────────────────────────────────────────────────

function assertNothingDecided(st, before, label) {
  assert.equal(stateRowTaken(st), false, `${label}: decided from the consult, the state row never taken`)
  assert.equal(st.plans().length, before.plans, `${label}: no plan row`)
  assert.equal(st.openHolds().length, before.openHolds, `${label}: the holds stay open`)
  assert.equal(st.audits().filter((entry) => entry.action === REFRESH_DECISION_AUDIT.decisionAction).length, before.decisionAudits, `${label}: no decision audit row`)
  assert.equal(st.lockRow().generation, before.generation, `${label}: no bump`)
}

function snapshotOf(st) {
  return { plans: st.plans().length, openHolds: st.openHolds().length, decisionAudits: st.audits().filter((entry) => entry.action === REFRESH_DECISION_AUDIT.decisionAction).length, generation: st.lockRow().generation }
}

// A computation's reconcile through the store (the digest is the one the suspended preview computed: a seed helper's
// own reconcile records none).
async function reconcileWith(st, holds, { sourceContentDigest, ...extra } = {}) {
  const state = st.state()
  return st.env.store.reconcileHolds({
    ...st.scope,
    decisionVersionObserved: state.decision_version,
    holds,
    computation: { lane: 'small_preview', suspended: holds.length > 0, generationToken: null, sourceContentDigest },
    ...extra,
  }, { auditWithin: async () => {} })
}

test('CR-FP the confirm\'s fast path decides from the consult and never takes the state row: an incomplete set, each echo moved, a short receipt, a structure hold (C07), a runbook-only hold (S25), an unfinished execution — nothing persisted, no bump, no decision audit row; the page names each as proposal.blocked', async () => {
  const st = await suspendedWorld()
  try {
    const { page, body } = await boundConfirmBody(st)
    const [first, second] = page.proposal.holdIds
    const digest = page.proposal.sourceContentDigest
    const before = snapshotOf(st)
    const cases = [
      ['one hold of two', { ...body, holdIds: [first] }, CODES.CHANGE_PLAN_STALE, 'hold_set_incomplete'],
      ['an unknown hold', { ...body, holdIds: [first, 'hold_cr_bogus'] }, CODES.CHANGE_PLAN_STALE, 'hold_set_incomplete'],
      ['the hold set moved', { ...body, holdSetFingerprint: 'f'.repeat(64) }, CODES.CHANGE_PLAN_STALE, 'hold_set_moved'],
      ['the source moved', { ...body, sourceContentDigest: 'f'.repeat(64) }, CODES.CHANGE_PLAN_STALE, 'source_moved'],
      ['the plan moved', { ...body, planFingerprint: 'f'.repeat(64) }, CODES.CHANGE_PLAN_STALE, 'plan_fingerprint'],
      ['a candidate on a plain set', { ...body, candidates: [{ holdId: first, candidateId: 'x'.repeat(64), basis: { kind: 'puller_confirmed_same_demand' } }] }, CODES.CHANGE_PLAN_STALE, 'candidate_set'],
      ['an unknown receipt', { ...body, readReceipt: 'f'.repeat(32) }, CODES.READ_RECEIPT_INCOMPLETE, 'receipt_absent'],
    ]
    for (const [label, input, code, reason] of cases) {
      st.env.db.log.length = 0
      expectRefusal(await confirm(st, input), { code, reason })
      assertNothingDecided(st, before, label)
    }
    // A receipt over ONE of the two holds (GET holds?holdId=…): the other is not in it.
    const half = dataOf(await listHolds(st, { holdId: first })).readReceipt
    st.env.db.log.length = 0
    const short = expectRefusal(await confirm(st, { ...body, readReceipt: half.id }), { code: CODES.READ_RECEIPT_INCOMPLETE, reason: 'hold_not_in_receipt' })
    assert.equal(short.details.holdId, second)
    assertNothingDecided(st, before, 'a half receipt')

    // C07: a STRUCTURE hold beside the content holds (a legacy lineage mismatch on a governed project).
    const contentHolds = st.openHolds().map(storeModule.__internals.rowToHold)
    const structure = { kind: 'structure_change', confirmable: false, notConfirmableReason: 'phase_2', subject: { keyDigest: 's'.repeat(64) }, detail: { recordId: st.sheet.byComponent('PART-B').id, key: 'k_cr_structure', changedFields: ['componentSourceId'] } }
    structure.fingerprint = pairing.holdFingerprint(structure)
    await reconcileWith(st, [...contentHolds, structure], { sourceContentDigest: digest })
    const structured = dataOf(await current(st))
    assert.equal(structured.proposal.blocked, 'structure_change_present')
    assert.equal(structured.proposal.structureHoldOpen, true)
    const withStructure = await boundConfirmBody(st)
    const beforeStructure = snapshotOf(st)
    st.env.db.log.length = 0
    assert.equal(expectRefusal(await confirm(st, withStructure.body), { code: CODES.CHANGE_PLAN_STRUCTURE_CHANGE_PRESENT }).details.holdCount, 1)
    assertNothingDecided(st, beforeStructure, 'C07')
    await reconcileWith(st, contentHolds, { sourceContentDigest: digest })
    assert.equal(st.openHolds().length, 2)

    // S25: a relationship escalated to specialist repair keeps a runbook-only hold open.
    const fixture = await refreshKit.candidateHoldFixture()
    await st.env.seedEscalatedContinuation(st.scope, fixture.hold, { sourceIdentity: fixture.sourceIdentity })
    const runbookRow = st.openHolds().find((row) => row.runbook_only === true)
    assert.ok(runbookRow, 'the escalation left a runbook-only hold open')
    await reconcileWith(st, [...contentHolds, storeModule.__internals.rowToHold(runbookRow)], { sourceContentDigest: digest })
    const runbookPage = dataOf(await current(st))
    assert.equal(runbookPage.proposal.blocked, 'runbook_only_hold_open')
    assert.equal(runbookPage.proposal.runbookHoldOpen, true)
    const withRunbook = await boundConfirmBody(st)
    const beforeRunbook = snapshotOf(st)
    st.env.db.log.length = 0
    expectRefusal(await confirm(st, withRunbook.body), { code: CODES.CHANGE_PLAN_NOT_ALLOWED, reason: 'runbook_only_hold_open' })
    assertNothingDecided(st, beforeRunbook, 'S25')
  } finally { st.restore() }
  // RECOVERY_PENDING: an execution that did not finish cleanly.
  const rp = await suspendedWorld()
  try {
    const { body } = await boundConfirmBody(rp)
    await rp.env.seedExecution(rp.scope, { status: 'failed' })
    assert.equal(dataOf(await current(rp)).proposal.blocked, 'recovery_pending')
    const before = snapshotOf(rp)
    rp.env.db.log.length = 0
    const error = expectRefusal(await confirm(rp, body), { code: CODES.RECOVERY_PENDING })
    assert.equal(error.details.openExecutions, 1)
    assertNothingDecided(rp, before, 'RECOVERY_PENDING')
  } finally { rp.restore() }
})

// ── CR-CMB ───────────────────────────────────────────────────────────────────────────────────────

test('CR-CMB the combined confirm (candidate_content_differs): the unknown history must be acknowledged (400); NOT_PILOT without the pilot marker, before the state row; with it 201 — the relationship, its members and the plan in ONE transaction with ONE bump', async () => {
  const st = mount()
  try {
    await firstPull(st)
    st.source.data = F.secondPullSource({ edge: 3 })
    const suspended = dataOf(await st.dryRun())
    assert.equal(suspended.status, 'suspended')
    const candidateRows = st.openHolds().filter((row) => row.kind === 'candidate_content_differs')
    assert.equal(candidateRows.length, 1, JSON.stringify(st.openHolds().map((row) => row.kind)))
    const { page, body } = await boundConfirmBody(st)
    assert.equal(page.proposal.blocked, null, JSON.stringify(page.proposal.blocked))
    assert.deepEqual(page.proposal.candidates.map((entry) => entry.holdId), [candidateRows[0].id])
    const candidate = page.proposal.candidates[0]
    assert.equal(candidate.candidateId, candidateRows[0].pairing_fingerprint)
    assert.equal(candidate.history, 'history_unknown')
    const decision = { holdId: candidate.holdId, candidateId: candidate.candidateId, basis: { kind: 'puller_confirmed_same_demand', note: 'synthetic basis' } }
    const before = snapshotOf(st)
    const missing = await confirm(st, { ...body })
    expectRefusal(missing, { code: CODES.CHANGE_PLAN_STALE, reason: 'candidate_set' })
    const unacknowledged = await confirm(st, { ...body, candidates: [decision] })
    assert.equal(expectRefusal(unacknowledged, { status: 400, code: CODES.REQUEST_INVALID }).details.field, 'candidates.acknowledge.historyUnknown')
    const wrongCandidate = await confirm(st, { ...body, candidates: [{ ...decision, candidateId: 'x'.repeat(64), acknowledge: { historyUnknown: true } }] })
    expectRefusal(wrongCandidate, { code: CODES.CHANGE_PLAN_STALE, reason: 'candidate' })
    setPilot(st.h, false)
    st.env.db.log.length = 0
    const notPilot = await confirm(st, { ...body, candidates: [{ ...decision, acknowledge: { historyUnknown: true } }] })
    expectRefusal(notPilot, { code: CODES.NOT_PILOT })
    assertNothingDecided(st, before, 'NOT_PILOT')
    setPilot(st.h, true)
    const generationBefore = st.lockRow().generation
    const done = await confirm(st, { ...body, candidates: [{ ...decision, acknowledge: { historyUnknown: true } }] })
    assert.equal(done.statusCode, 201, JSON.stringify(done.body))
    assert.equal(done.body.data.continuationIds.length, 1)
    assert.equal(st.lockRow().generation, generationBefore + 1, 'ONE bump for the relationship and the plan')
    assert.equal(st.lockRow().generation_reason, 'change_plan_confirm')
    const relationship = st.continuations().find((row) => row.id === done.body.data.continuationIds[0])
    assert.equal(relationship.status, 'active')
    assert.equal(relationship.confirmed_by, PULLER.id)
    assert.equal(relationship.basis_note, 'synthetic basis')
    const plan = st.plans().find((row) => row.id === done.body.data.changePlanId)
    assert.deepEqual(plan.continuation_ids, done.body.data.continuationIds)
    assert.equal(plan.confirmed_generation_token, relationship.confirmed_generation_token, 'the same transaction\'s bump')
    // The re-preview binds the combined plan.
    const replan = dataOf(await st.dryRun())
    assert.equal(replan.status, 'ready')
    assert.ok(replan.dryRunToken)
  } finally { st.restore() }
})

// ── CR-N1 (review fix N1) ────────────────────────────────────────────────────────────────────────

test('CR-N1 the combined confirm: the pilot marker cleared AFTER the route\'s consult (fast path passed) is refused 409 NOT_PILOT by the store under the lock — nothing decided; the marker back => 201', async () => {
  const ctl = { armed: false, h: null }
  const st = mount({ consultHook: async () => { if (ctl.armed) { ctl.armed = false; setPilot(ctl.h, false) } } })
  ctl.h = st.h
  try {
    await firstPull(st)
    st.source.data = F.secondPullSource({ edge: 3 })
    assert.equal(dataOf(await st.dryRun()).status, 'suspended')
    const { page, body } = await boundConfirmBody(st)
    assert.equal(page.proposal.candidates.length, 1)
    const candidate = page.proposal.candidates[0]
    const decision = { holdId: candidate.holdId, candidateId: candidate.candidateId, basis: { kind: 'puller_confirmed_same_demand' }, acknowledge: { historyUnknown: true } }
    const before = snapshotOf(st)
    const continuationsBefore = st.continuations().length
    st.env.db.log.length = 0
    ctl.armed = true
    const refused = await confirm(st, { ...body, candidates: [decision] })
    assert.equal(ctl.armed, false, 'the hook cleared the marker after the confirm route\'s consult')
    const error = expectRefusal(refused, { status: 409, code: CODES.NOT_PILOT })
    assert.equal(error.details.decidedUnderLock, true, 'refused by the STORE under the lock (the consult said pilot)')
    assert.equal(stateRowTaken(st), true, 'the store transaction took the state row, then rolled back')
    assert.equal(st.plans().length, before.plans, 'no plan row')
    assert.equal(st.continuations().length, continuationsBefore, 'no relationship')
    assert.equal(st.openHolds().length, before.openHolds, 'the holds stay open')
    assert.equal(st.audits().filter((entry) => entry.action === REFRESH_DECISION_AUDIT.decisionAction).length, before.decisionAudits, 'no decision audit row')
    assert.equal(st.lockRow().generation, before.generation, 'no bump')
    setPilot(st.h, true)
    const done = await confirm(st, { ...body, candidates: [decision] })
    assert.equal(done.statusCode, 201, JSON.stringify(done.body))
    assert.equal(done.body.data.continuationIds.length, 1)
  } finally {
    st.restore()
  }
})

// ── CR-N1b (review fix N1-b, round 2) ────────────────────────────────────────────────────────────

test('CR-N1b the PLAIN continuation confirm (POST …/continuations/confirm, a continuation_candidate hold): the pilot marker cleared AFTER the route\'s consult (its NOT_PILOT passed) is refused 409 NOT_PILOT by the store under the lock — no relationship, no bump, no decision audit, the hold open; the marker back => 201', async () => {
  const ctl = { armed: false, h: null }
  const st = mount({ consultHook: async () => { if (ctl.armed) { ctl.armed = false; setPilot(ctl.h, false) } } })
  ctl.h = st.h
  try {
    await firstPull(st)
    st.source.data = F.secondPullSource()
    assert.equal(dataOf(await st.dryRun()).status, 'suspended')
    const row = st.openHolds().find((entry) => entry.kind === 'continuation_candidate')
    assert.ok(row && row.confirmable === true, 'one open confirmable candidate')
    // Read the hold through the page (every pair page), then the confirm body bound to it.
    const first = dataOf(await listHolds(st, { holdId: row.id }))
    const entry = first.page.holds.find((item) => item.id === row.id)
    let receipt = first.readReceipt
    for (let index = 1; index < (entry.pairPage ? entry.pairPage.count : 1); index += 1) {
      receipt = dataOf(await listHolds(st, { holdId: row.id, pairCursor: String(index), receipt: receipt.id })).readReceipt
    }
    const body = {
      confirmProjectNo: PROJECT,
      holdId: row.id,
      holdFingerprint: row.fingerprint,
      comparisonFingerprint: row.comparison_fingerprint,
      evidenceFingerprint: row.evidence_fingerprint,
      candidateId: entry.pairingFingerprint,
      readReceipt: receipt.id,
      basis: { kind: 'puller_confirmed_same_demand' },
      acknowledge: { historyUnknown: true },
    }
    const continuationsBefore = st.continuations().length
    const generationBefore = st.lockRow().generation
    const auditsBefore = st.audits().filter((item) => item.action === REFRESH_DECISION_AUDIT.decisionAction).length
    st.env.db.log.length = 0
    ctl.armed = true
    const refused = await call(st, 'POST', `${BASE}/continuations/confirm`, { body })
    assert.equal(ctl.armed, false, 'the hook cleared the marker after the confirm route\'s consult')
    const error = expectRefusal(refused, { status: 409, code: CODES.NOT_PILOT })
    assert.equal(error.details.decidedUnderLock, true, 'refused by the STORE under the lock (the consult said pilot)')
    assert.equal(stateRowTaken(st), true, 'the store transaction took the state row, then rolled back')
    assert.equal(st.continuations().length, continuationsBefore, 'no relationship')
    assert.equal(st.openHolds().some((item) => item.id === row.id), true, 'the hold stays open')
    assert.equal(st.lockRow().generation, generationBefore, 'no bump')
    assert.equal(st.audits().filter((item) => item.action === REFRESH_DECISION_AUDIT.decisionAction).length, auditsBefore, 'no decision audit row')
    setPilot(st.h, true)
    const done = await call(st, 'POST', `${BASE}/continuations/confirm`, { body })
    assert.equal(done.statusCode, 201, JSON.stringify(done.body))
    assert.equal(st.continuations().length, continuationsBefore + 1)
  } finally {
    st.restore()
  }
})

// ── CR-N3 (review fix N3) ────────────────────────────────────────────────────────────────────────

test('CR-N3 (C06) after a review the source moves AND a host-side write puts exactly that value into the reviewed cell (V8PG-15): the next preview is SUSPENDED on a reviewed_content_moved hold (formal surfaces refused); confirm -> controlled update -> review closes it with the reviewed digest as baseline', async () => {
  const { st } = await writtenWorld()
  try {
    const page = dataOf(await current(st))
    const view = page.current.written
    const reviewed = await review(st, { changePlanId: view.id, contentDigest: view.writtenContentDigest, conclusion: 'handled', readReceipt: page.readReceipt.id })
    assert.equal(reviewed.statusCode, 200, JSON.stringify(reviewed.body))
    assert.equal(dataOf(await st.dryRun()).status, 'ready')
    const derived = async () => readProjectRefreshState(await st.env.governance.consult(st.scope))
    const complete = await derived()
    assert.equal(complete.status, 'complete')
    assert.equal(formalSurfaceVerdict(complete).allowed, true)
    const reviewedDigest = st.state().reviewed_content_digest
    // The source moves PART-A's material and a host-side write puts exactly that value into the sheet first.
    st.source.data = changedSource({ material: 'M-CR-N3-NEW' })
    st.sheet.personEdits('PART-A', { material: 'M-CR-N3-NEW' })
    const preview = dataOf(await st.dryRun())
    assert.equal(preview.status, 'suspended', JSON.stringify(preview.status))
    assert.equal(preview.dryRunToken, null)
    const holds = st.openHolds()
    assert.equal(holds.length, 1, JSON.stringify(holds.map((row) => row.kind)))
    assert.equal(holds[0].kind, 'content_change')
    assert.equal(holds[0].detail.reason, pairing.REVIEWED_CONTENT_MOVED_REASON)
    assert.deepEqual(Object.keys(holds[0].detail.fields), ['material'])
    assert.equal(holds[0].detail.fields.material.before, CHANGED_MATERIAL, 'before = the REVIEWED value (the C06 baseline)')
    assert.equal(holds[0].detail.fields.material.after, 'M-CR-N3-NEW')
    const suspended = await derived()
    assert.equal(suspended.status, 'pending_confirmation')
    assert.deepEqual(formalSurfaceVerdict(suspended), { allowed: false, reason: 'state' })
    // The five steps close it: the plan's review baseline is the REVIEWED digest; the controlled update rewrites the value.
    const next = await boundConfirmBody(st)
    const confirmedY = await confirm(st, next.body)
    assert.equal(confirmedY.statusCode, 201, JSON.stringify(confirmedY.body))
    const planY = st.plans().find((row) => row.id === confirmedY.body.data.changePlanId)
    assert.equal(planY.review_baseline_digest, reviewedDigest)
    const replan = dataOf(await st.dryRun())
    assert.equal(replan.status, 'ready')
    assert.ok(replan.dryRunToken)
    dataOf(await st.apply(replan.dryRunToken))
    assert.equal(st.plans().find((row) => row.id === planY.id).status, 'written')
    assert.equal(st.sheet.cellOf(st.sheet.byComponent('PART-A'), 'material'), 'M-CR-N3-NEW')
    const page2 = dataOf(await current(st))
    const view2 = page2.current.written
    assert.equal(view2.id, planY.id)
    const reviewed2 = await review(st, { changePlanId: view2.id, contentDigest: view2.writtenContentDigest, conclusion: 'handled', readReceipt: page2.readReceipt.id })
    assert.equal(reviewed2.statusCode, 200, JSON.stringify(reviewed2.body))
    assert.equal(dataOf(await st.dryRun()).status, 'ready')
    assert.equal(st.openHolds().length, 0)
    const done = await derived()
    assert.equal(done.status, 'complete')
    assert.equal(formalSurfaceVerdict(done).allowed, true)
  } finally {
    st.restore()
  }
})

// ── CR-RV ────────────────────────────────────────────────────────────────────────────────────────

test('CR-RV the review: a confirmed plan is not reviewable (not_written); a live writer WRITE_LOCKED; a moved echo; a person\'s edit after the page => the receipt fingerprint_moved, then content_moved; an open hold BLOCKED; a confirmed plan BLOCKED change_plan_pending; its write absorbs the written plan (STALE plan_replaced) and its own review completes', async () => {
  const { st, confirmed } = await confirmedWorld()
  try {
    // Not written yet.
    const early = await review(st, { changePlanId: confirmed.changePlanId, contentDigest: 'd'.repeat(64), conclusion: 'handled', readReceipt: 'e'.repeat(32) })
    assert.equal(expectRefusal(early, { code: CODES.CHANGE_REVIEW_STALE, reason: 'not_written' }).details.status, 'confirmed')
    const replan = dataOf(await st.dryRun())
    dataOf(await st.apply(replan.dryRunToken))
    const page = dataOf(await current(st))
    const view = page.current.written
    const bodyOf = (overrides = {}) => ({ changePlanId: view.id, contentDigest: view.writtenContentDigest, conclusion: 'handled', readReceipt: page.readReceipt.id, ...overrides })

    // A live writer holds the sheet: the review does not read it.
    const lock = st.env.lock()
    const grant = await lock.acquire(st.scopeKey, { purpose: 'small_apply', runId: 'cr-rv', tenantId: TENANT })
    expectRefusal(await review(st, bodyOf()), { code: PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED })
    await lock.createGuard(grant).release()

    // A moved echo.
    expectRefusal(await review(st, bodyOf({ contentDigest: 'f'.repeat(64) })), { code: CODES.CHANGE_REVIEW_STALE, reason: 'echo_moved' })

    // A person edits a written field after the page: the receipt no longer vouches for what the sheet shows.
    st.sheet.personEdits('PART-A', { material: 'M-PERSON-CR' })
    const moved = await review(st, bodyOf())
    expectRefusal(moved, { code: CODES.CHANGE_REVIEW_READ_RECEIPT_INCOMPLETE, reason: 'fingerprint_moved' })
    const reread = dataOf(await current(st))
    assert.equal(reread.current.written.contentMatchesWrite, false)
    assert.notEqual(reread.current.written.currentContentDigest, view.writtenContentDigest)
    expectRefusal(await review(st, bodyOf({ readReceipt: reread.readReceipt.id })), { code: CODES.CHANGE_REVIEW_STALE, reason: 'content_moved' })
    assert.equal(st.plans().find((row) => row.id === view.id).status, 'written', 'the obligation stays')

    // The next read opens a hold (the person's value differs from the source): the review is BLOCKED.
    const suspended = dataOf(await st.dryRun())
    assert.equal(suspended.status, 'suspended')
    expectRefusal(await review(st, bodyOf({ readReceipt: reread.readReceipt.id })), { code: CODES.CHANGE_REVIEW_BLOCKED, reason: 'hold_open' })

    // A new plan B over that hold: the written plan W is BLOCKED change_plan_pending while B is confirmed.
    const next = await boundConfirmBody(st)
    const confirmedB = await confirm(st, next.body)
    assert.equal(confirmedB.statusCode, 201, JSON.stringify(confirmedB.body))
    const both = dataOf(await current(st, { recordLimit: 1, recordCursor: 1 }))
    assert.equal(both.current.confirmed.id, confirmedB.body.data.changePlanId)
    assert.equal(both.current.confirmed.records.length, 0, 'the shorter confirmed plan has no second page')
    assert.equal(both.current.written.id, view.id)
    assert.equal(both.current.written.records.length, 1)
    expectRefusal(await review(st, bodyOf({ readReceipt: reread.readReceipt.id })), { code: CODES.CHANGE_REVIEW_BLOCKED, reason: 'change_plan_pending' })

    // B1 (no deadlock): B's preview mints although W awaits review; B's write absorbs W.
    const replanB = dataOf(await st.dryRun())
    assert.equal(replanB.status, 'ready')
    assert.ok(replanB.dryRunToken)
    dataOf(await st.apply(replanB.dryRunToken))
    const w = st.plans().find((row) => row.id === view.id)
    const b = st.plans().find((row) => row.id === confirmedB.body.data.changePlanId)
    assert.equal(w.status, 'superseded')
    assert.equal(w.superseded_by, b.id)
    assert.equal(b.status, 'written')
    assert.ok(b.absorbed_change_plan_ids.includes(w.id))
    expectRefusal(await review(st, bodyOf({ readReceipt: reread.readReceipt.id })), { code: CODES.CHANGE_REVIEW_STALE, reason: 'plan_replaced' })
    const pageB = dataOf(await current(st))
    assert.equal(pageB.current.written.id, b.id)
    assert.deepEqual(pageB.current.written.absorbedChangePlanIds, [w.id])
    const viewC = pageB.current.written.records.find((record) => record.recordId === st.sheet.byComponent('PART-C').id)
    assert.ok(viewC && Object.keys(viewC.fields).length > 0 && Object.values(viewC.fields).every((cell) => cell.reviewOnly === true), 'the written plan\'s unreviewed PART-C change rides B as review-only (B1: nothing written escapes review)')
    assert.equal(pageB.current.written.contentMatchesWrite, true)
    const doneB = await review(st, { changePlanId: b.id, contentDigest: pageB.current.written.writtenContentDigest, conclusion: 'handled_with_notes', notes: 'synthetic review note', readReceipt: pageB.readReceipt.id })
    assert.equal(doneB.statusCode, 200, JSON.stringify(doneB.body))
    assert.equal(st.plans().find((row) => row.id === b.id).review_notes, 'synthetic review note')
    const audit = st.audits().filter((entry) => entry.mode === REFRESH_DECISION_AUDIT.modes.changeReviewCompleted)
    assert.equal(audit.length, 1)
    assert.equal(audit[0].detail.notesPresent, true)
    assert.equal(JSON.stringify(audit).includes('synthetic review note'), false, 'the notes stay on the private row')
    assert.equal(dataOf(await st.dryRun()).status, 'ready')
  } finally { st.restore() }
})

// ── CR-AU ────────────────────────────────────────────────────────────────────────────────────────

test('CR-AU the read order: an audit failure on the page serves no receipt and no body; a not-governed project\'s page is audited with no receipt, and its confirm / review refuse', async () => {
  const { st } = await writtenWorld()
  try {
    const first = dataOf(await current(st, { recordLimit: 1 }))
    const before = JSON.stringify([...st.h.context.storage.entries()])
    const store = st.h.services.stockPreparationAuditStore
    const realAppend = store.append
    store.append = async (entry) => {
      if (entry.mode === REFRESH_DECISION_AUDIT.modes.changePlanRead) throw Object.assign(new Error('audit store down'), { code: 'AUDIT_DOWN' })
      return realAppend(entry)
    }
    const receiptsBefore = st.receipts().length
    const res = await current(st)
    assert.ok(res.statusCode >= 500, JSON.stringify(res.body))
    assert.equal(res.body.data, undefined, 'no body')
    assert.equal(st.receipts().length, receiptsBefore, 'the receipt is recorded only AFTER the audit row')
    const next = await current(st, { recordLimit: 1, recordCursor: 1, receipt: first.readReceipt.id })
    assert.ok(next.statusCode >= 500)
    assert.equal(next.body.data, undefined)
    assert.equal(JSON.stringify([...st.h.context.storage.entries()]), before, 'a rejected audit cannot extend an existing receipt')
    store.append = realAppend
    const ok = dataOf(await current(st))
    assert.ok(ok.readReceipt)
    assert.equal(st.receipts().length, receiptsBefore + 1)
  } finally { st.restore() }
  // A registered project that is NOT governed (no pilot, no row): audited, no receipt, nothing to confirm or review.
  const ng = mount({ pilot: false })
  try {
    const auditsBefore = ng.audits().length
    const page = dataOf(await current(ng))
    assert.equal(page.refresh.status, 'not_governed')
    assert.equal(page.proposal.blocked, 'no_content_hold')
    assert.equal(page.readReceipt, null)
    assert.equal(ng.receipts().length, 0)
    assert.equal(ng.audits().length, auditsBefore + 1)
    assert.equal(ng.sheet.writes.length, 0)
    expectRefusal(await confirm(ng, { holdIds: ['hold_cr_x'], holdSetFingerprint: 'a', planFingerprint: 'b', sourceContentDigest: 'c', readReceipt: 'e'.repeat(32) }), { code: CODES.CHANGE_PLAN_STALE, reason: 'no_content_hold' })
    expectRefusal(await review(ng, { changePlanId: 'chp_cr_x', contentDigest: 'd', conclusion: 'handled', readReceipt: 'e'.repeat(32) }), { status: 404, code: CODES.CHANGE_PLAN_NOT_FOUND })
    assert.equal(ng.env.stepFourRowCount(), 0, 'no read wrote a step-4 row')
  } finally { ng.restore() }
})

function competingReplicas() {
  const { lockProjectActivity } = require('../lib/stock-preparation-project-delete-activity.cjs')
  const active = new Set()
  const writerActivity = {
    withConnection: work => work({ async query(sql, [, key]) {
      if (sql.includes('try_advisory_lock_shared')) {
        active.add(key)
        return [{ locked: true }]
      }
      assert.match(sql, /pg_advisory_unlock_shared/)
      return [{ released: active.delete(key) }]
    } }),
  }
  return {
    active, writerActivity,
    deleteProject: scope => lockProjectActivity({ query: async (_sql, [, key]) => [{ locked: !active.has(key) }] }, scope),
  }
}

test('a pull already reading its source on an OFF replica excludes cleanup on an ON replica', async () => {
  const previous = process.env.STOCK_PREPARATION_PROJECT_DELETE_ENABLED
  process.env.STOCK_PREPARATION_PROJECT_DELETE_ENABLED = 'false'
  const replicas = competingReplicas()
  const st = mount({ writerActivity: replicas.writerActivity })
  let resume
  const sourceWait = new Promise(resolve => { resume = resolve })
  let started
  const entered = new Promise(resolve => { started = resolve })
  st.source.beforeRead = async () => { started(); await sourceWait }
  const pull = st.dryRun()
  try {
    await Promise.race([entered, pull.then(res => { throw Error('pull ended before its source read: ' + res.statusCode) })])
    process.env.STOCK_PREPARATION_PROJECT_DELETE_ENABLED = 'true'
    await assert.rejects(replicas.deleteProject(st.scope), { code: 'STOCK_PREPARATION_PROJECT_DELETE_BUSY' })
    resume()
    assert.equal((await pull).statusCode, 200)
    await replicas.deleteProject(st.scope)
  } finally {
    resume()
    await pull
    st.h.restore()
    if (previous === undefined) delete process.env.STOCK_PREPARATION_PROJECT_DELETE_ENABLED
    else process.env.STOCK_PREPARATION_PROJECT_DELETE_ENABLED = previous
  }
})

test('a flag-off replica holds project activity until a written-plan GET has stored its last receipt', async () => {
  const previous = process.env.STOCK_PREPARATION_PROJECT_DELETE_ENABLED
  delete process.env.STOCK_PREPARATION_PROJECT_DELETE_ENABLED
  const { active, writerActivity, deleteProject } = competingReplicas()
  let st
  let allowReceipt
  let inFlight
  try {
    const world = await writtenWorld({ writerActivity })
    st = world.st
    const storage = st.h.context.storage
    const write = storage.set.bind(storage)
    let receiptStarted
    const started = new Promise(resolve => { receiptStarted = resolve })
    const releaseReceipt = new Promise(resolve => { allowReceipt = resolve })
    storage.set = async (key, value) => {
      if (key.startsWith(READ_RECEIPT_KEY_PREFIX)) {
        receiptStarted()
        await releaseReceipt
      }
      return write(key, value)
    }
    inFlight = current(st)
    await Promise.race([started, inFlight.then(() => { throw Error('expected a written-plan receipt') })])
    // The other replica enables cleanup and attempts the exclusive scope lock while the GET is suspended.
    process.env.STOCK_PREPARATION_PROJECT_DELETE_ENABLED = 'true'
    await assert.rejects(deleteProject(st.scope), { code: 'STOCK_PREPARATION_PROJECT_DELETE_BUSY' })
    allowReceipt()
    assert.equal((await inFlight).statusCode, 200)
    await deleteProject(st.scope)
    assert.equal(active.size, 0)
    for (const key of st.receipts()) storage.delete(key)
    assert.deepEqual(st.receipts(), [])
  } finally {
    allowReceipt?.()
    if (inFlight) await inFlight
    st?.h.restore()
    if (previous === undefined) delete process.env.STOCK_PREPARATION_PROJECT_DELETE_ENABLED
    else process.env.STOCK_PREPARATION_PROJECT_DELETE_ENABLED = previous
  }
})

test('an archived quantity accepts only the reproducible correction, with or without pilot review', async () => {
  for (const pilot of [true, false]) {
    const st = mount()
    try {
      const read = partBUsage => {
        st.source.data = changedSource({ partBUsage })
        st.source.data.DN_PDM_OrderDetailInfo[0].quantity = 3
      }
      read(0.1)
      await firstPull(st)
      st.sheet.personEdits('PART-B', { totalQuantity: 3 * 0.1 })
      const { id: registration_id, tenant_id, project_no, sheet_id } = st.registryRow()
      st.env.db.tables.get('integration_stock_prep_selected_source').set('snapshot', {
        tenant_id, project_no, sheet_id, registration_id,
      })
      setPilot(st.h, pilot)
      // Even the same pair of stored totals can mean a real reduction.
      read(0.09999999999999999)
      const changed = dataOf(await st.dryRun())
      expectReductionReview(pilot ? await confirm(st, (await boundConfirmBody(st)).body) : await st.apply(changed.dryRunToken))
      read(0.1)
      const dry = dataOf(await st.dryRun())
      assert.equal(dry.status, 'ready')
      dataOf(await st.apply(dry.dryRunToken))
      assert.equal(cellOf(st.sheet.byComponent('PART-B'), 'totalQuantity'), 0.3)
      assert.equal(st.openHolds().length, 0)

      read(0.09999999999999998)
      const less = dataOf(await st.dryRun())
      assert.equal(less.status, pilot ? 'suspended' : 'ready')
      expectReductionReview(pilot ? await confirm(st, (await boundConfirmBody(st)).body) : await st.apply(less.dryRunToken))
      assert.equal(cellOf(st.sheet.byComponent('PART-B'), 'totalQuantity'), 0.3)
    } finally { st.restore() }
  }
})

test('confirming a pre-upgrade quantity hold checks the old factors on the bound sheet', async () => {
  const st = mount()
  try {
    st.source.data = changedSource({ partBUsage: 0.1 })
    st.source.data.DN_PDM_OrderDetailInfo[0].quantity = 3
    await firstPull(st)
    const { id: registration_id, tenant_id, project_no, sheet_id } = st.registryRow()
    st.env.db.tables.get('integration_stock_prep_selected_source').set('snapshot', {
      tenant_id, project_no, sheet_id, registration_id,
    })
    st.sheet.personEdits('PART-B', { totalQuantity: 3 * 0.1 })
    const row = st.sheet.byComponent('PART-B')
    const hold = {
      kind: 'content_change', confirmable: false, notConfirmableReason: 'needs_step5',
      subject: { keyDigest: 'a'.repeat(64) },
      detail: { key: cellOf(row, 'idempotencyKey'), recordId: row.id, recordVersion: row.version,
        reason: 'plm_system_refresh', fields: { totalQuantity: { before: 3 * 0.1, after: 0.3 } } },
    }
    hold.fingerprint = pairing.holdFingerprint(hold)
    await reconcileWith(st, [hold], { sourceContentDigest: 'b'.repeat(64) })
    const { body } = await boundConfirmBody(st)
    st.sheet.personEdits('PART-B', { rawQuantity: 0.10000000000000002 })
    expectReductionReview(await confirm(st, body))
    st.sheet.personEdits('PART-B', { rawQuantity: 0.1 })
    assert.equal((await confirm(st, body)).statusCode, 201)
  } finally { st.restore() }
})

require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('stock-preparation-change-plan-routes.test.cjs', tests)
