'use strict'

// T-77 (D2 feedback recovery, #6940): an ERP feedback row whose version keeps moving through the bounded fenced re-read
// (ERP_FEEDBACK_VERSION_CONFLICT after FEEDBACK_FENCED_ATTEMPTS) is no longer lost when an incremental run advances its
// watermark past it. The runner registers the row's feedback update as an open dead letter (ERP_FEEDBACK_PENDING, the
// existing integration_dead_letters table) and the NEXT run of the pipeline — a fresh runner instance here, i.e. after a
// restart — re-sends it FEEDBACK ONLY: the target write of that row happened once and is never repeated.
//
// Everything below is real except the edges: the real pipeline runner, dead-letter store, watermark store, run logger,
// ERP feedback writer and multitable feedback writer (machine-column strip + fenced re-read), over an in-memory db, a
// counting target adapter and a records API that honours `expectedVersion` like the host's plugin SDK.
//
//   P-01  one conflict, then the re-read succeeds: written in the same run, nothing registered
//   P-02  three conflicts (exhausted), failOnError off: run succeeded, watermark advanced, one registration; a restarted
//         runner's next run (no new source rows) re-sends the feedback ONLY and closes it; the target saw ONE upsert
//   P-03  the same with failOnError ON
//   P-04  a partial batch (failOnError both ways): two written, one registered, re-sent next run
//   P-05  still conflicted at the re-send: the registration stays open (no duplicate), and is re-sent by the run after
//   P-06  newest wins; a fresh feedback that LANDS discards the older registration; one that conflicts is registered
//         first, then the older discarded
//   P-07  replayDeadLetter refuses a pending-feedback registration
//   P-08  re-sent only to the registered target, only while feedback is enabled; never on a dry run
//   P-09  only the current field map's whole feedback set is re-sent (never the machine column); custom maps too
//   P-10  created_at as a Date across days and months, from a store that ignores ORDER BY: the newest still wins
//   P-11  bookkeeping failures (register / re-register / discard / list / close in the drain) never fail the run; a
//         stale registration a failed discard left open is not written over the newer feedback
//   P-12  a full listing window: the older registration of a resolved row beyond it is discarded by key
//   P-13  a registered row that is gone is never re-created
//   P-14  keys the store trims or the sanitizer rewrites still re-send; a bad key is invalid; a rewritten value never
//         lands as a partial mix
//   P-15  a target error naming the reserved code (any spacing / case) is recorded as TARGET_WRITE_FAILED
//   P-16  a re-send refused by governance, or reading no version, writes nothing and stays open
//   P-17  an abort during the drain stops the run before its source read; a first-checkpoint refusal re-sends nothing
//   P-18  a batch stopped by a non-version error still registers the rows it had left conflicted
//   P-19  a failed run still reports what its ledger did
//   P-20  a fresh send that does not land closes no registration
//   P-21  a re-send isolates a failing row
//   P-22  registrations are re-sent per target; a by-key lookup closes only the same target
//   P-23  the re-send guard: equal stamp re-sends, a newer one seen on the re-read is left, zone-less proves nothing,
//         a custom map's timestamp column is the one read
//   P-24  unreadable rows are not registered; a fresh send closes only the rows it wrote
//   P-25  malformed registrations are invalid and discarded
//   P-26  the store closes a letter at most once, tenant-scoped; the code filter
//   P-27  a changed field map skips the registration (kept), never a partial set
//   P-28  a registration missing a column is skipped on its own; the rest of its group re-sends
//   P-29  a block of failing registrations does not hide older healthy ones (multi-page drain)
//   P-30  an identifier echoing a secret-shaped key, and a target whose readable copy was rewritten, survive
//   P-31  an untrimmed padded key end to end
//   P-32  listing failed + a fresh conflict: the NEW registration is kept, the older closed
//   P-33  a multi-page run drains once; the same row landing on a later page closes its registration
//   P-34  only this pipeline's registrations are touched; ordinary dead letters are not
//   P-35  a first send stopped by a host error behaves as on main
//   P-36  a custom staging writer's conflicted rows are still registered
// Values-free: every id below is synthetic.

const assert = require('node:assert/strict')
const path = require('node:path')

const LIB = path.join(__dirname, '..', 'lib')
const { createAdapterRegistry, createReadResult, createUpsertResult } = require(path.join(LIB, 'contracts.cjs'))
const { createPipelineRunner, ERP_FEEDBACK_PENDING_ERROR_CODE, MAX_PENDING_ERP_FEEDBACK_PER_RUN, MAX_PENDING_ERP_FEEDBACK_PAGES } = require(path.join(LIB, 'pipeline-runner.cjs'))
const DRAIN_WINDOW = MAX_PENDING_ERP_FEEDBACK_PER_RUN * MAX_PENDING_ERP_FEEDBACK_PAGES
const { createDeadLetterStore } = require(path.join(LIB, 'dead-letter.cjs'))
const { createWatermarkStore } = require(path.join(LIB, 'watermark.cjs'))
const { createRunLogger } = require(path.join(LIB, 'run-log.cjs'))
const { createErpFeedbackWriter, FEEDBACK_FENCED_ATTEMPTS } = require(path.join(LIB, 'erp-feedback.cjs'))
const { OPERATOR_ID, sheetReadPort, withSheetReadPort, withElapsedTime } = require('./support/sheet-read-authority-kit.cjs')
const { MACHINE_WRITEBACK_FIELD_IDS } = require(path.join(LIB, 'stock-preparation-templates.cjs'))
const { GOVERNED_SHEET_WRITE_CODES, StockPreparationGovernedSheetWriteError } = require(path.join(LIB, 'stock-preparation-governed-sheet-probe.cjs'))
const ownBase = require(path.join(LIB, 'stock-preparation-own-base.cjs'))

const tests = []
const test = (name, fn) => tests.push([name, fn])

const TENANT = 'tenant_t77'
const PROJECT_ID = `${TENANT}:integration-core`
const SHEET = 'sheet_t77_staging'
const OBJECT = ownBase.deriveStockPreparationProjectSheetObjectId(TENANT, 'PRJ-T77')
const MACHINE = MACHINE_WRITEBACK_FIELD_IDS[0]
const RACED_DATE = '2026-12-02'
const phys = (fieldId) => `fld_${OBJECT}_${fieldId}`
const plain = (value) => JSON.parse(JSON.stringify(value))
const hex = (key) => Buffer.from(String(key), 'utf8').toString('hex')
const targetHex = (projectId, objectId, keyField) => hex(JSON.stringify([projectId, objectId, keyField]))
const unhexJson = (value) => JSON.parse(Buffer.from(value, 'hex').toString('utf8'))
// The full feedback set a first send writes (buildFeedbackFields under the default field map), with overrides.
const feedbackSet = (overrides = {}) => ({
  erpSyncStatus: 'synced',
  erpExternalId: 'k3_x',
  erpBillNo: 'BILL-x',
  erpResponseCode: 'OK',
  erpResponseMessage: 'ERP write succeeded',
  lastSyncedAt: '2026-12-04T07:00:00.000Z',
  ...overrides,
})

assert.equal(FEEDBACK_FENCED_ATTEMPTS, 3, 'the scenarios below are written for three fenced attempts')
assert.equal(ERP_FEEDBACK_PENDING_ERROR_CODE, 'ERP_FEEDBACK_PENDING')
assert.equal(MAX_PENDING_ERP_FEEDBACK_PER_RUN, 200)
assert.equal(MAX_PENDING_ERP_FEEDBACK_PAGES, 5)

// ── an in-memory scoped db (the subset the stores use) ───────────────────────────────────────────────────────────
// `dateTimestamps`: created_at comes back as a JS Date, as node-postgres returns TIMESTAMPTZ.
// `unsortedList`: the store ignores ORDER BY (returns insertion order), so only the runner's own ordering can be right.
function createMockDb({ dateTimestamps = false, unsortedList = false } = {}) {
  const tables = new Map()
  let tick = 0
  const rows = (table) => {
    if (!tables.has(table)) tables.set(table, [])
    return tables.get(table)
  }
  const ms = (value) => (value instanceof Date ? value.getTime() : Date.parse(value))
  const matches = (row, where) => Object.entries(where || {}).every(([key, value]) => (
    value === null || value === undefined ? row[key] === null || row[key] === undefined : row[key] === value
  ))
  return {
    tables,
    rows,
    stamp(value) { return dateTimestamps ? new Date(value) : value },
    async selectOne(table, where) { return rows(table).find((row) => matches(row, where)) || null },
    async insertOne(table, row) {
      tick += 1
      const iso = new Date(Date.UTC(2026, 11, 4, 0, 0, tick)).toISOString()
      const at = dateTimestamps ? new Date(iso) : iso
      const stored = { ...row, created_at: row.created_at || at, updated_at: row.updated_at || at }
      rows(table).push(stored)
      return [stored]
    },
    async updateRow(table, set, where) {
      const row = rows(table).find((candidate) => matches(candidate, where))
      if (!row) return []
      Object.assign(row, set)
      return [row]
    },
    async select(table, options = {}) {
      let out = rows(table).filter((row) => matches(row, options.where || {}))
      if (!unsortedList && Array.isArray(options.orderBy) && options.orderBy[0] === 'created_at' && options.orderBy[1] === 'DESC') {
        out = out.slice().sort((a, b) => ms(b.created_at) - ms(a.created_at))
      }
      if (Number.isInteger(options.offset)) out = out.slice(options.offset)
      if (Number.isInteger(options.limit)) out = out.slice(0, options.limit)
      return out
    },
  }
}

function createPipelineRegistry(getPipeline, db) {
  return {
    async getPipeline() { return getPipeline() },
    async createPipelineRun(input) {
      const id = `run_${db.rows('integration_runs').length + 1}`
      await db.insertOne('integration_runs', { id, tenant_id: input.tenantId, workspace_id: input.workspaceId ?? null, pipeline_id: input.pipelineId, status: input.status, details: input.details || {} })
      return { id, tenantId: input.tenantId, workspaceId: input.workspaceId ?? null, pipelineId: input.pipelineId, mode: input.mode, triggeredBy: input.triggeredBy, status: input.status, details: input.details || {} }
    },
    async updatePipelineRun(input) {
      const [row] = await db.updateRow('integration_runs', { status: input.status, rows_written: input.rowsWritten, rows_failed: input.rowsFailed, details: input.details || {} }, { tenant_id: input.tenantId, workspace_id: input.workspaceId ?? null, id: input.id })
      return { id: row.id, tenantId: row.tenant_id, workspaceId: row.workspace_id, pipelineId: row.pipeline_id, status: row.status, rowsWritten: row.rows_written, rowsFailed: row.rows_failed, details: row.details }
    },
  }
}

// ── the staging sheet: a records API that honours expectedVersion (the host's VERSION_CONFLICT) ────────────────────
//   raceByKey[key] = n     the next n patches of that row each lose to a concurrent write-back (it stamps the machine
//                          column and bumps the version right before the patch is applied)
//   throwByKey[key] = msg  the next patch of that row fails with a NON-version error
//   unversioned.add(key)   that row reads back without a version
//   onPatch(input)         runs before each patch
function createStagingSheet(keys) {
  const store = keys.map((key, index) => ({ id: `rec_${index + 1}`, sheetId: SHEET, version: 1, data: { [phys('FNumber')]: key, [phys(MACHINE)]: null } }))
  const raceByKey = {}
  const throwByKey = {}
  const unversioned = new Set()
  const patches = []
  const creates = []
  const hooks = { onPatch: null }
  const records = {
    async queryRecords(input) {
      return store
        .filter((row) => row.sheetId === input.sheetId && Object.entries(input.filters || {}).every(([field, value]) => row.data[field] === value))
        .slice(0, input.limit || 1000)
        .map((row) => ({ id: row.id, ...(unversioned.has(row.data[phys('FNumber')]) ? {} : { version: row.version }), data: { ...row.data } }))
    },
    async createRecord(input) {
      creates.push(plain(input))
      const row = { id: `rec_${store.length + 1}`, sheetId: input.sheetId, version: 1, data: { ...input.data } }
      store.push(row)
      return { id: row.id, version: row.version, data: { ...row.data } }
    },
    async patchRecord(input) {
      const row = store.find((item) => item.id === input.recordId && item.sheetId === input.sheetId)
      if (!row) throw new Error('record not found')
      patches.push(plain(input))
      if (hooks.onPatch) hooks.onPatch(input)
      const key = row.data[phys('FNumber')]
      if (throwByKey[key]) {
        // a string throws once; { message, times } throws that many times
        const spec = typeof throwByKey[key] === 'string' ? { message: throwByKey[key], times: 1 } : throwByKey[key]
        spec.times -= 1
        if (spec.times <= 0) delete throwByKey[key]
        else throwByKey[key] = spec
        throw new Error(spec.message)
      }
      if (raceByKey[key] > 0) {
        raceByKey[key] -= 1
        row.data = { ...row.data, [phys(MACHINE)]: RACED_DATE }
        row.version += 1
      }
      if (input.expectedVersion !== undefined && row.version !== input.expectedVersion) {
        const conflict = new Error('Record version conflict')
        conflict.name = 'MultitableRecordVersionConflictError'
        conflict.code = 'VERSION_CONFLICT'
        throw conflict
      }
      row.version += 1
      row.data = { ...row.data, ...input.changes }
      return { id: row.id, version: row.version, data: { ...row.data } }
    },
  }
  const provisioning = {
    async findObjectSheet({ projectId, objectId }) { return projectId === PROJECT_ID && objectId === OBJECT ? { id: SHEET } : { id: `sheet_other_${objectId}` } },
    async resolveFieldIds(input) { return Object.fromEntries(input.fieldIds.map((id) => [id, `fld_${input.objectId}_${id}`])) },
  }
  const rowOf = (key) => {
    const row = store.find((item) => item.data[phys('FNumber')] === key)
    return row ? { ...row.data } : null
  }
  return { context: { api: { multitable: { provisioning, records } } }, store, raceByKey, throwByKey, unversioned, patches, creates, hooks, rowOf }
}

// The stock-prep namespace object is a machine-column target; the probe answers "not registered, not governed".
const NOT_REGISTERED = Object.freeze({ ok: true, governed: false, reason: null, registry: Object.freeze({ present: false }), marks: Object.freeze({ continuation: 0, openHold: 0, state: 0, execution: 0 }) })
const openProbe = Object.freeze({
  async probe() { return NOT_REGISTERED },
  async assertSheetWritable() { return NOT_REGISTERED },
  async registryBindingBySheet() { return null },
})
const refusingProbe = Object.freeze({
  async probe() { return NOT_REGISTERED },
  async assertSheetWritable() {
    throw new StockPreparationGovernedSheetWriteError(409, GOVERNED_SHEET_WRITE_CODES.REFUSED, 'governed', { reason: 'pilot' })
  },
  async registryBindingBySheet() { return null },
})

// ── one deployment: db + sheet + source + target persist across "restarts"; each boot builds a fresh runner ─────────
function createDeployment({ keys, failOnError = false, erpFeedback = {}, dateTimestamps = false, unsortedList = false, trimCode = true, pageSize = null }) {
  const db = createMockDb({ dateTimestamps, unsortedList })
  const sheet = createStagingSheet(keys)
  sheet.port = sheetReadPort(({ userId }) => userId === OPERATOR_ID
    ? { readableFieldIds: ['FNumber', 'FName', 'lastSyncedAt', 'myAt'].map(phys) } : null)
  sheet.context = withSheetReadPort(sheet.context, sheet.port)
  const source = keys.map((key, index) => ({ code: key, revision: 'r1', qty: '2', name: `Part ${key}`, updatedAt: `2026-12-04T0${index}:00:00.000Z` }))
  const upserts = []
  const sourceReads = []
  const target = { upsert: null, records: [] }
  let pipeline = {
    id: 'pipe_t77',
    tenantId: TENANT,
    workspaceId: null,
    projectId: PROJECT_ID,
    sourceSystemId: 'source_1',
    sourceObject: 'materials',
    targetSystemId: 'target_1',
    targetObject: 'BD_MATERIAL',
    mode: 'incremental',
    status: 'active',
    idempotencyKeyFields: ['code', 'revision'],
    options: {
      batchSize: 100,
      watermark: { type: 'updated_at', field: 'updatedAt', tiebreaker: 'code' },
      erpFeedback: { objectId: OBJECT, keyField: 'FNumber', failOnError, ...erpFeedback },
    },
    fieldMappings: [
      { sourceField: 'code', targetField: 'FNumber', ...(trimCode ? { transform: ['trim'] } : {}), validation: [{ type: 'required' }] },
      { sourceField: 'name', targetField: 'FName', transform: { fn: 'trim' }, validation: [{ type: 'required' }] },
    ],
  }
  const rawStore = () => createDeadLetterStore({ db, idGenerator: () => `dl_${db.rows('integration_dead_letters').length + 1}` })
  // boot({ at, probe, storeWrap, sourceThrows }): a fresh runner (a restart). `at` is the feedback writer's clock (the
  // feedback's lastSyncedAt); `storeWrap(store)` may replace dead-letter store methods to inject faults.
  function boot({ at = '2026-12-04T08:00:00.000Z', probe = openProbe, storeWrap = null, sourceThrows = false, stagingWriter = null } = {}) {
    const adapterRegistry = createAdapterRegistry()
      .registerAdapter('mock-source', () => ({
        async testConnection() { return { ok: true } },
        async listObjects() { return [] },
        async getSchema() { return { fields: [] } },
        async read(input) {
          sourceReads.push(1)
          if (sourceThrows) throw new Error('source unavailable')
          const watermark = input.watermark && input.watermark.updatedAt
          const rows = watermark ? source.filter((row) => Date.parse(row.updatedAt) > Date.parse(watermark)) : source.slice()
          if (!pageSize) return createReadResult({ records: rows })
          const start = input.cursor ? Number(input.cursor) : 0
          const next = start + pageSize
          return createReadResult({ records: rows.slice(start, next), nextCursor: next < rows.length ? String(next) : null })
        },
        async upsert() { throw new Error('source upsert must not be called') },
      }))
      .registerAdapter('mock-target', () => ({
        async testConnection() { return { ok: true } },
        async listObjects() { return [] },
        async getSchema() { return { fields: [] } },
        async read() { return createReadResult({ records: [] }) },
        async upsert(input) {
          target.records.push(...input.records)
          upserts.push(...input.records.map((record) => record.FNumber))
          if (target.upsert) return target.upsert(input)
          return createUpsertResult({
            written: input.records.length,
            results: input.records.map((record) => ({ key: record._integration_idempotency_key, externalId: `k3_${record.FNumber}`, billNo: `BILL-${record.FNumber}` })),
          })
        },
      }))
    const systems = {
      source_1: { id: 'source_1', name: 'src', kind: 'mock-source', role: 'source', status: 'active', config: {} },
      target_1: { id: 'target_1', name: 'tgt', kind: 'mock-target', role: 'target', status: 'active', config: {} },
    }
    const pipelineRegistry = createPipelineRegistry(() => pipeline, db)
    const store = rawStore()
    let tick = 0
    return createPipelineRunner({
      pipelineRegistry,
      externalSystemRegistry: {
        async getExternalSystem(input) { return systems[input.id] },
        async getExternalSystemForAdapter(input) { return systems[input.id] ? { ...systems[input.id], credentials: {} } : null },
      },
      adapterRegistry,
      deadLetterStore: storeWrap ? storeWrap(store) : store,
      watermarkStore: createWatermarkStore({ db }),
      runLogger: createRunLogger({ pipelineRegistry }),
      erpFeedbackWriter: createErpFeedbackWriter({ context: sheet.context, governedSheetProbe: probe, clock: () => at, ...(stagingWriter ? { stagingWriter } : {}) }),
      clock: () => tick++ * 10,
    })
  }
  const letters = (where = {}) => db.rows('integration_dead_letters').filter((row) => Object.entries(where).every(([key, value]) => row[key] === value))
  const pending = (status) => letters({ error_code: ERP_FEEDBACK_PENDING_ERROR_CODE, ...(status ? { status } : {}) })
  const watermark = () => (db.rows('integration_watermarks')[0] || {}).watermark_value
  const run = (runner, extra = {}, governed) => runner.runPipeline({ tenantId: TENANT, pipelineId: 'pipe_t77', mode: 'incremental', triggeredBy: 'schedule', runAs: 'user', operatorId: OPERATOR_ID, ...extra }, governed)
  // A registration written straight through the store (as an earlier run would have), with an explicit created_at.
  // `fields` override a full default feedback set (the six columns of the default field map), as the runner stores it.
  // Stored the way the runner stores one (all fields in the clear here — the sanitizer leaves these values alone);
  // `pipelineId` lets a registration belong to another pipeline.
  async function register(key, fields = {}, { at, projectId = PROJECT_ID, objectId = OBJECT, keyField = 'FNumber', keyHex = hex(key), full = true, pipelineId = 'pipe_t77', target = targetHex(projectId, objectId, keyField) } = {}) {
    const letter = await rawStore().createDeadLetter({
      tenantId: TENANT, runId: 'run_old', pipelineId, idempotencyKey: key, errorCode: ERP_FEEDBACK_PENDING_ERROR_CODE, errorMessage: 'pending',
      sourcePayload: { erpFeedbackPending: true, targetHex: target, projectId, objectId, keyField, update: { keyHex, fields: full ? feedbackSet(fields) : fields } },
    })
    if (at) db.rows('integration_dead_letters').find((row) => row.id === letter.id).created_at = db.stamp(at)
    return letter
  }
  return {
    db, sheet, source, upserts, sourceReads, target, boot, letters, pending, watermark, run, register, rawStore,
    setPipeline(next) { pipeline = next(pipeline) },
    get pipeline() { return pipeline },
  }
}

const fieldOf = (dep, key, field) => (dep.sheet.rowOf(key) || {})[phys(field)] ?? null
const statusOf = (dep, key) => fieldOf(dep, key, 'erpSyncStatus')

function defaultFeedbackDeployment() {
  const dep = createDeployment({ keys: ['M-1'] })
  delete dep.pipeline.options.erpFeedback
  return dep
}

async function assertFeedbackOnlyFailure(dep, reason, { probe, runAs = 'user' } = {}) {
  const { run } = await dep.run(dep.boot({ probe }), { runAs })
  assert.equal(run.status, 'succeeded')
  assert.equal(run.details.watermarkAdvanced, true)
  assert.equal(dep.watermark(), dep.source[0].updatedAt)
  assert.equal(run.details.erpFeedback[0].reason, reason)
  assert.equal(run.details.erpFeedback[0].ok, reason === 'ERP_FEEDBACK_WRITER_MISSING')
  assert.deepEqual(dep.upserts, ['M-1'])
  assert.deepEqual(dep.pending(), [])
  assert.deepEqual(dep.sheet.patches, [])
  assert.deepEqual(dep.sheet.creates, [])
}

for (const runAs of ['user', 'service']) {
  test(`default feedback without a provisioned sheet, ${runAs}`, async () => {
    const dep = defaultFeedbackDeployment()
    const { provisioning } = dep.sheet.context.api.multitable
    provisioning.findObjectSheet = async () => null
    provisioning.getObjectSheetId = () => SHEET
    await assertFeedbackOnlyFailure(dep, 'ERP_FEEDBACK_WRITE_FAILED', { runAs })
    assert.deepEqual(dep.sheet.port.calls, [])
  })
}

test('default feedback without a sheet resolver or records API', async () => {
  for (const missing of ['findObjectSheet', 'provisioning', 'records']) {
    const dep = defaultFeedbackDeployment()
    const api = dep.sheet.context.api.multitable
    if (missing === 'findObjectSheet') delete api.provisioning.findObjectSheet
    else delete api[missing]
    await assertFeedbackOnlyFailure(dep, missing === 'findObjectSheet' ? 'ERP_FEEDBACK_WRITE_FAILED' : 'ERP_FEEDBACK_WRITER_MISSING')
  }
})

test('a missing feedback key column leaves the target write intact', async () => {
  for (const missing of ['absent from sheet', 'absent from schema', 'unresolved']) {
    const dep = defaultFeedbackDeployment()
    const { provisioning } = dep.sheet.context.api.multitable
    if (missing === 'absent from schema') provisioning.resolveExistingObjectFieldIds = async () => ({})
    if (missing === 'unresolved') provisioning.resolveFieldIds = async () => ({})
    if (missing !== 'absent from sheet') dep.sheet.port.authorize = async () => null
    await assertFeedbackOnlyFailure(dep, 'ERP_FEEDBACK_WRITE_FAILED')
  }
})

test('a governed feedback refusal is reported before any feedback lookup', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  dep.sheet.port.authorize = async input => { dep.sheet.port.calls.push(input); return null }
  await assertFeedbackOnlyFailure(dep, 'ERP_FEEDBACK_GOVERNED_SHEET_REFUSED', { probe: refusingProbe })
  assert.deepEqual(dep.sheet.port.calls, [])
})

test('a sheet outside the schema lookup scope still checks the operator', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  dep.sheet.context.api.multitable.provisioning.resolveExistingObjectFieldIds = async () => {
    throw Object.assign(new Error('scope'), { code: 'MULTITABLE_OBJECT_SCOPE_FORBIDDEN' })
  }
  const { authorize } = dep.sheet.port
  dep.sheet.port.authorize = async () => null
  await assert.rejects(dep.run(dep.boot()), error => /反馈表/.test(error.details.cause))
  assert.deepEqual(dep.upserts, [])
  dep.sheet.port.authorize = authorize
  const next = await dep.run(dep.boot())
  assert.equal(next.run.details.watermarkAdvanced, true)
  assert.equal(statusOf(dep, 'M-1'), 'synced')
  assert.deepEqual(dep.upserts, ['M-1'])
})

test('an existing default sheet requires confirmed access before the target write', async () => {
  for (const runAs of ['user', 'service']) {
    const dep = defaultFeedbackDeployment()
    dep.sheet.port.authorize = async () => { throw new Error('authority unavailable') }
    await assert.rejects(dep.run(dep.boot(), { runAs }), error => error.details.run.status === 'failed' && /反馈表/.test(error.details.cause))
    assert.deepEqual(dep.upserts, [])
    assert.equal(dep.watermark(), undefined)
    assert.deepEqual(dep.pending(), [])
  }
})

test('temporary sheet lookup errors stop the page before the ERP write', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  const { provisioning } = dep.sheet.context.api.multitable
  const find = provisioning.findObjectSheet
  for (const failure of [
    new Error('database unavailable'), new Error('query timeout'), { code: 'ETIMEDOUT' },
    { cause: { code: 'ECONNREFUSED' } }, { code: '08006' }, { status: 503 },
  ]) {
    provisioning.findObjectSheet = async () => { throw failure }
    await assert.rejects(dep.run(dep.boot()), error => error.details.run.status === 'failed' && /反馈表/.test(error.details.cause))
    assert.deepEqual(dep.upserts, [])
    assert.equal(dep.watermark(), undefined)
  }
  provisioning.findObjectSheet = find
  assert.equal((await dep.run(dep.boot())).run.status, 'succeeded')
  assert.deepEqual(dep.upserts, ['M-1'])
})

test('a fixed sheet lookup error is reported by feedback after the ERP write', async () => {
  for (const code of ['MULTITABLE_PROJECT_NAMESPACE_FORBIDDEN', 'MULTITABLE_OBJECT_SCOPE_FORBIDDEN', 'MULTITABLE_SHEET_SCOPE_FORBIDDEN']) {
    const dep = createDeployment({ keys: ['M-1'] })
    dep.sheet.context.api.multitable.provisioning.findObjectSheet = async () => {
      throw Object.assign(new Error('project timeout-test outside namespace'), { code, status: 403 })
    }
    await assertFeedbackOnlyFailure(dep, 'ERP_FEEDBACK_WRITE_FAILED')
    assert.deepEqual(dep.sheet.port.calls, [])
  }
})

test('the operator can read the feedback key before the target write', async () => {
  for (const answer of [null, { readableFieldIds: ['FNumber'], hiddenFieldIds: [phys('FNumber')] }]) {
    const dep = createDeployment({ keys: ['M-1'] })
    dep.sheet.port.authorize = async () => answer
    await assert.rejects(dep.run(dep.boot()), error => error.details.run.status === 'failed' && /反馈表/.test(error.details.cause))
    assert.deepEqual(dep.upserts, [])
    assert.equal(dep.watermark(), undefined)
    assert.deepEqual(dep.pending(), [])
  }
})

test('live feedback requires a signed-in operator, previews and disabled feedback keep their usual identity', async () => {
  for (const triggeredBy of ['schedule', 'automation']) {
    const dep = createDeployment({ keys: ['M-1'] })
    dep.setPipeline(pipeline => ({ ...pipeline, createdBy: OPERATOR_ID }))
    const service = { triggeredBy, runAs: 'service', operatorId: OPERATOR_ID }
    const dry = await dep.run(dep.boot(), { ...service, dryRun: true })
    assert.equal(dry.run.status, 'succeeded')
    await assert.rejects(dep.run(dep.boot(), service), error => error.details.run.status === 'failed' && /操作人/.test(error.details.cause))
    assert.deepEqual(dep.upserts, [])
    assert.equal(dep.watermark(), undefined)
    dep.pipeline.options.erpFeedback.enabled = false
    assert.equal((await dep.run(dep.boot(), service)).run.status, 'succeeded')
    assert.deepEqual(dep.upserts, ['M-1'])
    assert.deepEqual(dep.sheet.port.calls, [])
  }
})

test('access loss after upsert leaves feedback pending across restarts and advances the watermark', async () => {
  for (const failOnError of [false, true]) {
    const dep = createDeployment({ keys: ['M-1', 'M-2'], failOnError })
    // ERP results without idempotency keys still resolve to the mapped feedback keys.
    dep.target.upsert = async ({ records }) => createUpsertResult({
      written: records.length,
      results: records.map(row => ({ externalId: `k3_${row.FNumber}` })),
    })
    const { authorize } = dep.sheet.port
    dep.sheet.port.authorize = async input => {
      if (!dep.upserts.length) return authorize(input)
      if (failOnError) throw new Error('authority unavailable')
      return null
    }
    const first = await dep.run(dep.boot())
    assert.equal(first.run.status, 'succeeded')
    assert.equal(first.run.details.watermarkAdvanced, true)
    assert.equal(first.run.details.erpFeedback[0].ok, false)
    assert.equal(first.run.details.erpFeedback[0].reason, failOnError ? 'ERP_FEEDBACK_THROWN' : 'ERP_FEEDBACK_WRITE_FAILED')
    assert.equal(dep.watermark(), dep.source[1].updatedAt)
    assert.deepEqual(dep.pending('open').map(row => row.idempotency_key), ['M-1', 'M-2'])

    const waiting = await dep.run(dep.boot())
    assert.equal(waiting.run.status, 'succeeded')
    assert.equal(waiting.run.details.erpFeedbackPending.stillPending, 2)
    assert.equal(dep.sheet.patches.length, 0)
    assert.equal(dep.watermark(), dep.source[1].updatedAt)

    dep.sheet.port.authorize = authorize
    dep.sheet.hooks.onPatch = () => assert.equal(dep.sourceReads.length, 2, 'pending feedback precedes the next read')
    const next = await dep.run(dep.boot())
    assert.deepEqual(next.run.details.erpFeedbackPending, { resent: 2 })
    assert.deepEqual(dep.upserts, ['M-1', 'M-2'])
    assert.equal(dep.pending('open').length, 0)
    assert.equal(next.run.details.watermarkAdvanced, false)
    assert.equal(fieldOf(dep, 'M-1', 'erpExternalId'), 'k3_M-1')
    assert.equal(fieldOf(dep, 'M-2', 'erpExternalId'), 'k3_M-2')
  }
})

test('feedback lookup errors after the target write leave the watermark moving', async () => {
  for (const method of ['findObjectSheet', 'resolveFieldIds', 'queryRecords']) {
    const dep = createDeployment({ keys: ['M-1'] })
    const { provisioning, records } = dep.sheet.context.api.multitable
    const api = method === 'queryRecords' ? records : provisioning
    const resolve = api[method]
    api[method] = async input => {
      if (dep.upserts.length) throw new Error('feedback unavailable')
      return resolve(input)
    }
    await assertFeedbackOnlyFailure(dep, 'ERP_FEEDBACK_WRITE_FAILED')
    api[method] = resolve
    await dep.run(dep.boot())
    assert.deepEqual(dep.upserts, ['M-1'])
  }
})

test('a record access refusal registers the failed and remaining feedback rows', async () => {
  for (const [method, refusal] of [
    ['queryRecords', { status: 403 }], ['patchRecord', { code: 'FORBIDDEN' }], ['createRecord', { statusCode: 401 }],
  ]) {
    const dep = createDeployment({ keys: ['M-1', 'M-2', 'M-3'] })
    const { records } = dep.sheet.context.api.multitable
    const original = records[method]
    const missing = method === 'createRecord' && dep.sheet.store.splice(1, 1)[0]
    records[method] = async input => {
      if (dep.sheet.patches.length) throw Object.assign(new Error('refused'), refusal)
      return original(input)
    }
    const first = await dep.run(dep.boot())
    assert.equal(first.run.status, 'succeeded')
    assert.equal(first.run.details.erpFeedback[0].ok, false)
    assert.equal(dep.watermark(), dep.source[2].updatedAt)
    assert.deepEqual(dep.pending('open').map(row => row.idempotency_key), ['M-2', 'M-3'])
    records[method] = original
    if (missing) dep.sheet.store.push(missing)
    assert.deepEqual((await dep.run(dep.boot())).run.details.erpFeedbackPending, { resent: 2 })
    assert.deepEqual(dep.upserts, ['M-1', 'M-2', 'M-3'])
  }
})

test('feedback for a row not known to exist is created on the re-send, a known row deleted since is not', async () => {
  for (const [refusedMethod, missingKey] of [
    ['queryRecords', 'M-1'], ['queryRecords', 'M-2'], ['createRecord', 'M-1'], ['patchRecord', null],
  ]) {
    const dep = createDeployment({ keys: ['M-1', 'M-2'] })
    const { records } = dep.sheet.context.api.multitable
    const rowIndex = key => dep.sheet.store.findIndex(row => row.data[phys('FNumber')] === key)
    if (missingKey) dep.sheet.store.splice(rowIndex(missingKey), 1)
    const original = records[refusedMethod]
    records[refusedMethod] = async input => {
      if (dep.upserts.length) throw Object.assign(new Error('refused'), { status: 403 })
      return original(input)
    }
    await dep.run(dep.boot())
    assert.deepEqual(dep.pending('open').map(row => row.idempotency_key), ['M-1', 'M-2'])
    records[refusedMethod] = original
    if (!missingKey) dep.sheet.store.splice(rowIndex('M-1'), 1)
    const next = await dep.run(dep.boot())
    assert.deepEqual(next.run.details.erpFeedbackPending, missingKey ? { resent: 2 } : { resent: 1, gone: 1 })
    assert.equal(rowIndex('M-1') >= 0, Boolean(missingKey))
    assert.ok(rowIndex('M-2') >= 0)
    if (missingKey) assert.ok(fieldOf(dep, missingKey, 'lastSyncedAt'))
    assert.equal(dep.pending('open').length, 0)
    assert.deepEqual(dep.upserts, ['M-1', 'M-2'])
  }
})

test('a changed row with the same key reaches ERP after a failed feedback check', async () => {
  const dep = createDeployment({ keys: ['M-1', 'M-2'] })
  const { authorize } = dep.sheet.port
  dep.sheet.port.authorize = input => dep.upserts.length ? null : authorize(input)
  await dep.run(dep.boot())
  dep.sheet.port.authorize = authorize
  dep.source[0].updatedAt = '2026-12-04T09:00:00.000Z'
  dep.source[0].name = 'Updated part'
  const next = await dep.run(dep.boot({ at: '2026-12-04T10:00:00.000Z' }))
  assert.deepEqual(next.run.details.erpFeedbackPending, { resent: 2 })
  assert.deepEqual(dep.upserts, ['M-1', 'M-2', 'M-1'])
  assert.equal(dep.target.records[2]._integration_idempotency_key, dep.target.records[0]._integration_idempotency_key)
  assert.equal(dep.target.records[2].FName, 'Updated part')
  assert.equal(fieldOf(dep, 'M-1', 'lastSyncedAt'), '2026-12-04T10:00:00.000Z')
  assert.equal(dep.watermark(), dep.source[0].updatedAt)
})

test('without watermark values every source row is written again, including unchanged rows', async () => {
  const dep = createDeployment({ keys: ['M-1', 'M-2'] })
  for (const row of dep.source) delete row.updatedAt
  const { authorize } = dep.sheet.port
  dep.sheet.port.authorize = input => dep.upserts.length ? null : authorize(input)
  const first = await dep.run(dep.boot())
  assert.equal(first.run.status, 'succeeded')
  assert.equal(first.run.details.watermarkAdvanced, false)
  dep.sheet.port.authorize = authorize
  dep.source[0].name = 'New name'
  const second = await dep.run(dep.boot())
  assert.deepEqual(second.run.details.erpFeedbackPending, { resent: 2 })
  assert.deepEqual(dep.target.records.map(row => row.FName), ['Part M-1', 'Part M-2', 'New name', 'Part M-2'])
  assert.equal(dep.watermark(), undefined)
})

test('pending feedback followed by a partial run leaves all valid rows eligible for the retry', async () => {
  const dep = createDeployment({ keys: ['M-1', 'M-2'] })
  dep.pipeline.idempotencyKeyFields = ['sourceId', 'revision']
  for (const row of dep.source) row.sourceId = row.code
  const { authorize } = dep.sheet.port
  dep.sheet.port.authorize = input => dep.upserts.length ? null : authorize(input)
  await dep.run(dep.boot())
  const before = dep.watermark()
  dep.sheet.port.authorize = async () => ({ readableFieldIds: [phys('FNumber')], hiddenFieldIds: [phys('lastSyncedAt')] })
  delete dep.source[1].sourceId
  for (const row of dep.source) row.updatedAt = '2026-12-04T09:00:00.000Z'
  const partial = await dep.run(dep.boot({ at: '2026-12-04T10:00:00.000Z' }))
  assert.equal(partial.run.status, 'partial')
  assert.equal(partial.run.details.erpFeedbackPending.superseded, 1)
  assert.deepEqual(dep.pending('open').map(row => row.idempotency_key), ['M-2'])
  assert.equal(dep.letters({ error_code: 'IDEMPOTENCY_FAILED' }).length, 1)
  assert.equal(dep.watermark(), before)
  assert.deepEqual(dep.upserts, ['M-1', 'M-2', 'M-1'])

  dep.sheet.port.authorize = authorize
  dep.source[1].sourceId = 'M-2'
  const next = await dep.run(dep.boot({ at: '2026-12-04T11:00:00.000Z' }))
  assert.equal(next.run.status, 'succeeded')
  assert.deepEqual(next.run.details.erpFeedbackPending, { resent: 1 })
  assert.deepEqual(dep.upserts, ['M-1', 'M-2', 'M-1', 'M-1', 'M-2'])
  assert.equal(dep.watermark(), dep.source[1].updatedAt)
})

test('a denied later page fails before its ERP write and the next run rewrites the earlier page', async () => {
  const dep = createDeployment({ keys: ['M-1', 'M-2', 'M-3'], pageSize: 2 })
  const { authorize } = dep.sheet.port
  dep.sheet.port.authorize = input => dep.sourceReads.length === 2 ? null : authorize(input)
  await assert.rejects(dep.run(dep.boot()), error => error.details.run.status === 'failed' && /反馈表/.test(error.details.cause))
  assert.deepEqual(dep.upserts, ['M-1', 'M-2'])
  assert.equal(dep.watermark(), undefined)
  assert.deepEqual(dep.pending(), [])
  dep.sheet.port.authorize = authorize
  const next = await dep.run(dep.boot())
  assert.equal(next.run.details.watermarkAdvanced, true)
  assert.deepEqual(dep.upserts, ['M-1', 'M-2', 'M-1', 'M-2', 'M-3'])
})

test('a failed feedback check leaves later pages running and newer feedback intact', () => withElapsedTime(async advance => {
  const dep = createDeployment({ keys: ['M-1', 'M-2', 'M-3', 'M-4'], pageSize: 3 })
  const { authorize } = dep.sheet.port
  dep.sheet.hooks.onPatch = () => {
    advance(5001)
    dep.sheet.port.authorize = input => dep.sourceReads.length === 1 ? null : authorize(input)
  }
  const first = await dep.run(dep.boot())
  assert.equal(first.run.status, 'succeeded')
  assert.equal(dep.watermark(), dep.source[3].updatedAt)
  assert.deepEqual(dep.pending('open').map(row => row.idempotency_key), ['M-2', 'M-3'])
  assert.deepEqual(dep.upserts, ['M-1', 'M-2', 'M-3', 'M-4'])
  assert.equal(statusOf(dep, 'M-4'), 'synced')
  dep.sheet.hooks.onPatch = null
  dep.sheet.port.authorize = authorize
  dep.sheet.store[1].data[phys('lastSyncedAt')] = '2026-12-04T09:00:00.000Z'
  dep.sheet.store[1].data[phys('erpSyncStatus')] = 'failed'
  const next = await dep.run(dep.boot())
  assert.deepEqual(next.run.details.erpFeedbackPending, { resent: 1, superseded: 1 })
  assert.equal(statusOf(dep, 'M-2'), 'failed')
  assert.equal(statusOf(dep, 'M-3'), 'synced')
  assert.equal(dep.pending('open').length, 0)
}))

test('a version re-read that loses access leaves feedback pending until its timestamp is readable', async () => {
  for (const failOnError of [false, true]) {
    const dep = createDeployment({ keys: ['M-1'], failOnError })
    const { authorize } = dep.sheet.port
    dep.sheet.raceByKey['M-1'] = 1
    const first = await withElapsedTime(async advance => {
      dep.sheet.hooks.onPatch = () => {
        advance(5001)
        dep.sheet.port.authorize = async () => null
      }
      return dep.run(dep.boot())
    })
    assert.equal(dep.sheet.patches.length, 1)
    assert.equal(statusOf(dep, 'M-1'), null)
    assert.deepEqual(dep.sheet.port.calls, Array(2).fill({ userId: OPERATOR_ID, sheetId: SHEET, purpose: 'target-lookup' }))
    assert.equal(first.run.details.watermarkAdvanced, true)
    assert.equal(first.run.status, 'succeeded')
    assert.deepEqual(first.run.details.erpFeedbackPending, { registered: 1 })
    assert.equal(dep.pending('open').length, 1)

    dep.sheet.hooks.onPatch = null
    dep.sheet.port.authorize = async () => ({ readableFieldIds: [phys('FNumber')], hiddenFieldIds: [phys('lastSyncedAt')] })
    const waiting = await dep.run(dep.boot())
    assert.equal(waiting.run.status, 'succeeded')
    assert.equal(waiting.metrics.rowsRead, 0)
    assert.equal(waiting.run.details.watermarkAdvanced, false)
    assert.equal(dep.sheet.patches.length, 1)
    assert.equal(dep.pending('open').length, 1)

    dep.sheet.port.authorize = authorize
    const last = await dep.run(dep.boot({ at: '2026-12-04T09:00:00.000Z' }))
    assert.deepEqual(last.run.details.erpFeedbackPending, { resent: 1 })
    assert.equal(fieldOf(dep, 'M-1', 'lastSyncedAt'), '2026-12-04T08:00:00.000Z')
    assert.equal(fieldOf(dep, 'M-1', 'erpExternalId'), 'k3_M-1')
    assert.equal(dep.pending('open').length, 0)
    assert.deepEqual(dep.upserts, ['M-1'])
  }
})

// ── scenarios ────────────────────────────────────────────────────────────────────────────────────────────────────
test('feedback across rows, retries and pages', () => withElapsedTime(async advance => {
  const dep = createDeployment({ keys: ['M-1', 'M-2', 'M-3'], pageSize: 2 })
  dep.sheet.raceByKey['M-1'] = 1
  dep.sheet.hooks.onPatch = () => { if (dep.sheet.patches.length === 1) advance(5000) }
  await dep.run(dep.boot())
  assert.equal(dep.sheet.patches.length, 4)
  assert.equal(dep.sheet.port.calls.length, 4)
  assert.equal(dep.pending().length, 0)
}))

test('P-01 one conflict, then the re-read succeeds: the feedback is written in the same run and nothing is registered', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  dep.sheet.raceByKey['M-1'] = 1
  const out = await dep.run(dep.boot())
  assert.equal(out.run.status, 'succeeded')
  assert.equal(statusOf(dep, 'M-1'), 'synced')
  assert.equal(dep.sheet.rowOf('M-1')[phys(MACHINE)], RACED_DATE, 'the concurrent write-back stands')
  assert.equal(dep.pending().length, 0)
  assert.equal(out.run.details.erpFeedbackPending, undefined, 'no pending-feedback stanza when nothing was pending')
  assert.deepEqual(dep.upserts, ['M-1'])
})

for (const failOnError of [false, true]) {
  test(`P-0${failOnError ? 3 : 2} three conflicts exhausted (failOnError ${failOnError ? 'ON' : 'off'}): the run succeeds and its watermark advances, the row is registered; after a restart the next run re-sends the feedback ONLY and closes it — the target saw one upsert`, async () => {
    const dep = createDeployment({ keys: ['M-1'], failOnError })
    dep.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS
    const first = await dep.run(dep.boot())
    assert.equal(first.run.status, 'succeeded')
    assert.equal(first.run.details.watermarkAdvanced, true)
    assert.equal(dep.watermark(), '2026-12-04T00:00:00.000Z')
    assert.equal(first.run.details.erpFeedback[0].ok, false)
    assert.equal(first.run.details.erpFeedback[0].reason, failOnError ? 'ERP_FEEDBACK_THROWN' : 'ERP_FEEDBACK_VERSION_CONFLICT')
    assert.deepEqual(first.run.details.erpFeedbackPending, { registered: 1 })
    assert.equal(statusOf(dep, 'M-1'), null, 'the feedback was not written')
    const [letter] = dep.pending('open')
    assert.ok(letter, 'one open registration')
    assert.equal(dep.pending().length, 1)
    assert.equal(letter.pipeline_id, 'pipe_t77')
    assert.equal(letter.run_id, first.run.id)
    assert.equal(letter.idempotency_key, 'M-1')
    assert.equal(letter.transformed_payload, null)
    const stored = plain(letter.source_payload)
    assert.deepEqual(Object.keys(stored).sort(), ['erpFeedbackPending', 'keyField', 'objectId', 'projectId', 'targetHex', 'update'])
    assert.equal(stored.erpFeedbackPending, true)
    assert.equal(stored.targetHex, targetHex(PROJECT_ID, OBJECT, 'FNumber'))
    assert.equal(stored.update.keyHex, hex('M-1'))
    assert.deepEqual(stored.update.fields, { erpResponseMessage: 'ERP write succeeded' }, 'only the message column in the clear')
    assert.deepEqual(Object.fromEntries(Object.entries(stored.update.fieldsHex).map(([column, value]) => [column, unhexJson(value)])),
      { erpSyncStatus: 'synced', erpExternalId: 'k3_M-1', erpBillNo: 'BILL-M-1', erpResponseCode: 'OK', lastSyncedAt: '2026-12-04T08:00:00.000Z' })
    assert.equal(dep.letters({ error_code: 'TARGET_WRITE_FAILED' }).length, 0, 'no target dead letter: the target write succeeded')

    // Restart: a fresh runner over the same db / sheet / target. No new source rows (the watermark moved past M-1).
    const second = await dep.run(dep.boot({ at: '2026-12-04T09:00:00.000Z' }))
    assert.equal(second.run.status, 'succeeded')
    assert.equal(second.metrics.rowsRead, 0, 'the row was not read again')
    assert.deepEqual(second.run.details.erpFeedbackPending, { resent: 1 })
    assert.equal(statusOf(dep, 'M-1'), 'synced', 'the feedback landed')
    assert.equal(fieldOf(dep, 'M-1', 'erpExternalId'), 'k3_M-1')
    assert.equal(fieldOf(dep, 'M-1', 'lastSyncedAt'), '2026-12-04T08:00:00.000Z', 'the registered feedback, as it was')
    assert.equal(dep.sheet.rowOf('M-1')[phys(MACHINE)], RACED_DATE, 'the write-back date stands')
    assert.equal(dep.pending('open').length, 0)
    const [closed] = dep.pending('replayed')
    assert.equal(closed.last_replay_run_id, second.run.id)
    assert.equal(closed.retry_count, 1)
    assert.deepEqual(dep.upserts, ['M-1'], 'the target write happened exactly once')
    assert.equal(dep.sheet.creates.length, 0, 'no row created')

    const third = await dep.run(dep.boot())
    assert.equal(third.run.details.erpFeedbackPending, undefined, 'nothing left to re-send')
    assert.deepEqual(dep.upserts, ['M-1'])
  })
}

test('P-04 a partial batch: of three rows one is exhausted — two are written in the run, one is registered and re-sent by the next run', async () => {
  for (const failOnError of [false, true]) {
    const dep = createDeployment({ keys: ['M-1', 'M-2', 'M-3'], failOnError })
    dep.sheet.raceByKey['M-2'] = FEEDBACK_FENCED_ATTEMPTS
    const first = await dep.run(dep.boot())
    assert.equal(first.run.status, 'succeeded')
    assert.equal(dep.watermark(), '2026-12-04T02:00:00.000Z', 'the watermark moved past all three rows')
    assert.deepEqual([statusOf(dep, 'M-1'), statusOf(dep, 'M-2'), statusOf(dep, 'M-3')], ['synced', null, 'synced'], `failOnError ${failOnError}`)
    assert.deepEqual(dep.pending('open').map((row) => row.idempotency_key), ['M-2'])
    const second = await dep.run(dep.boot())
    assert.deepEqual(second.run.details.erpFeedbackPending, { resent: 1 })
    assert.deepEqual([statusOf(dep, 'M-1'), statusOf(dep, 'M-2'), statusOf(dep, 'M-3')], ['synced', 'synced', 'synced'])
    assert.equal(dep.pending('open').length, 0)
    assert.deepEqual(dep.upserts, ['M-1', 'M-2', 'M-3'], 'each row reached the target once')
  }
})

test('P-05 still conflicted at the re-send: the registration stays open (no second one), and the run after re-sends it', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  dep.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS * 2
  await dep.run(dep.boot())
  const second = await dep.run(dep.boot())
  assert.deepEqual(second.run.details.erpFeedbackPending, { stillPending: 1, reasons: ['ERP_FEEDBACK_VERSION_CONFLICT'] })
  assert.equal(dep.pending().length, 1, 'no duplicate registration')
  assert.equal(dep.pending('open').length, 1)
  assert.equal(statusOf(dep, 'M-1'), null)
  const third = await dep.run(dep.boot())
  assert.deepEqual(third.run.details.erpFeedbackPending, { resent: 1 })
  assert.equal(statusOf(dep, 'M-1'), 'synced')
  assert.equal(dep.pending('open').length, 0)
  assert.deepEqual(dep.upserts, ['M-1'])
})

test('P-06 newest wins: of two open registrations of a row only the newer is re-sent and the older is discarded unsent; a fresh feedback that LANDS for a row discards its older registration; one that conflicts is registered first, then the older discarded', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  // Two registrations of one row already open (as two runs could leave if each conflicted); an empty source, so the
  // only write in this run is the re-send.
  const older = await dep.register('M-1', { erpSyncStatus: 'failed', erpResponseMessage: 'old' })
  const newer = await dep.register('M-1', { erpSyncStatus: 'synced', erpResponseMessage: 'new' })
  dep.source.length = 0
  const out = await dep.run(dep.boot())
  assert.deepEqual(out.run.details.erpFeedbackPending, { resent: 1, superseded: 1 })
  assert.equal(fieldOf(dep, 'M-1', 'erpResponseMessage'), 'new', 'the newer update landed')
  assert.equal(dep.sheet.patches.filter((patch) => patch.changes[phys('erpResponseMessage')] === 'old').length, 0, 'the older update was never sent')
  assert.deepEqual(dep.pending('open'), [])
  assert.deepEqual(dep.pending('replayed').map((row) => row.id), [newer.id])
  assert.deepEqual(dep.pending('discarded').map((row) => row.id), [older.id])

  // A fresh feedback that lands for a row discards its (still open, still conflicting) older registration.
  const dep2 = createDeployment({ keys: ['M-1'] })
  dep2.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS
  await dep2.run(dep2.boot()) // registers M-1
  dep2.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS // the re-send in the next run conflicts again ...
  dep2.source[0].updatedAt = '2026-12-04T09:00:00.000Z' // ... and the same row comes again from the source
  dep2.source[0].name = 'Part M-1 v2'
  const out2 = await dep2.run(dep2.boot({ at: '2026-12-04T10:00:00.000Z' }))
  assert.deepEqual(out2.run.details.erpFeedbackPending, { stillPending: 1, superseded: 1, reasons: ['ERP_FEEDBACK_VERSION_CONFLICT'] })
  assert.equal(statusOf(dep2, 'M-1'), 'synced', 'the fresh feedback landed')
  assert.equal(fieldOf(dep2, 'M-1', 'lastSyncedAt'), '2026-12-04T10:00:00.000Z')
  assert.equal(dep2.pending('open').length, 0, 'the stale registration is closed, not left to land later')
  assert.equal(dep2.pending('discarded').length, 1)
  const out3 = await dep2.run(dep2.boot())
  assert.equal(out3.run.details.erpFeedbackPending, undefined, 'nothing left to re-send')
  assert.equal(fieldOf(dep2, 'M-1', 'lastSyncedAt'), '2026-12-04T10:00:00.000Z')
  assert.deepEqual(dep2.upserts, ['M-1', 'M-1'], 'the second upsert is the source row that changed, not a re-send')

  // ... and when that fresh send conflicts in turn, it is the one registered (the newer data), the older discarded.
  const dep3 = createDeployment({ keys: ['M-1'] })
  dep3.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS
  await dep3.run(dep3.boot())
  dep3.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS * 2 // re-send conflicts, then the fresh send conflicts too
  dep3.source[0].updatedAt = '2026-12-04T09:00:00.000Z'
  await dep3.run(dep3.boot({ at: '2026-12-04T10:00:00.000Z' }))
  const open3 = dep3.pending('open')
  assert.equal(open3.length, 1)
  assert.equal(unhexJson(open3[0].source_payload.update.fieldsHex.lastSyncedAt), '2026-12-04T10:00:00.000Z', 'the newer feedback is the one kept')
})

test('P-07 replayDeadLetter refuses a pending-feedback registration: its payload is a feedback update, never a source record for the target', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  dep.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS
  await dep.run(dep.boot())
  const [letter] = dep.pending('open')
  await assert.rejects(
    () => dep.boot().replayDeadLetter({ tenantId: TENANT, id: letter.id, triggeredBy: 'replay' }),
    (error) => error.name === 'PipelineRunnerError' && /not replayed through the pipeline/.test(error.message) && error.details.errorCode === ERP_FEEDBACK_PENDING_ERROR_CODE,
  )
  assert.deepEqual(dep.upserts, ['M-1'], 'no target write')
  assert.equal(dep.pending('open').length, 1, 'still open for the next run')
})

test('P-08 re-sent only to the target it was registered against and only while feedback is enabled; a dry run re-sends nothing', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  dep.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS
  await dep.run(dep.boot())

  const dry = await dep.run(dep.boot(), { dryRun: true })
  assert.equal(dry.run.details.erpFeedbackPending, undefined)
  assert.equal(statusOf(dep, 'M-1'), null)

  const original = dep.pipeline
  const withFeedback = (patch) => dep.setPipeline(() => ({ ...original, ...(patch.projectId ? { projectId: patch.projectId } : {}), options: { ...original.options, erpFeedback: { ...original.options.erpFeedback, ...patch.erpFeedback } } }))
  for (const [label, patch, reason] of [
    ['disabled', { erpFeedback: { enabled: false } }, 'ERP_FEEDBACK_DISABLED'],
    ['keyField', { erpFeedback: { keyField: 'FName' } }, 'ERP_FEEDBACK_PENDING_TARGET_CHANGED'],
    ['objectId', { erpFeedback: { objectId: `${OBJECT}_other` } }, 'ERP_FEEDBACK_PENDING_TARGET_CHANGED'],
    ['projectId', { projectId: `${PROJECT_ID}_other`, erpFeedback: {} }, 'ERP_FEEDBACK_PENDING_TARGET_CHANGED'],
  ]) {
    withFeedback(patch)
    const out = await dep.run(dep.boot())
    assert.deepEqual(out.run.details.erpFeedbackPending, { skipped: 1, reasons: [reason] }, label)
    assert.equal(statusOf(dep, 'M-1'), null, `${label}: nothing re-sent`)
    assert.equal(dep.pending('open').length, 1, `${label}: kept open`)
  }
  dep.setPipeline(() => original)
  const back = await dep.run(dep.boot())
  assert.deepEqual(back.run.details.erpFeedbackPending, { resent: 1 })
  assert.equal(statusOf(dep, 'M-1'), 'synced')
})

test('P-09 the machine column, and any field outside the current feedback field map, is never re-sent; the re-send is fenced', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  await dep.register('M-1', { [MACHINE]: '1999-01-01', [phys(MACHINE)]: '1999-01-01', FName: 'planted', qty: 99 })
  dep.source.length = 0
  const out = await dep.run(dep.boot())
  assert.deepEqual(out.run.details.erpFeedbackPending, { resent: 1 })
  assert.equal(statusOf(dep, 'M-1'), 'synced')
  assert.equal(dep.sheet.rowOf('M-1')[phys(MACHINE)], null, 'no date planted')
  assert.equal(dep.sheet.rowOf('M-1')[phys('FName')], undefined, 'no non-feedback column written')
  assert.equal(dep.sheet.patches.length, 1)
  const [patch] = dep.sheet.patches
  assert.deepEqual(Object.keys(patch.changes).sort(), ['erpBillNo', 'erpExternalId', 'erpResponseCode', 'erpResponseMessage', 'erpSyncStatus', 'lastSyncedAt'].map(phys).sort(), 'exactly the feedback set')
  assert.equal(typeof patch.expectedVersion, 'number', 'the re-send is fenced')

  // Under a CUSTOM field map, the re-send writes that map's columns (registered under the same map).
  const custom = { status: 'mySync', externalId: 'myId', billNo: 'myBill', responseCode: 'myCode', responseMessage: 'myMsg', syncedAt: 'myAt' }
  const dep2 = createDeployment({ keys: ['M-1'], erpFeedback: { fieldMap: custom } })
  await dep2.register('M-1', { mySync: 'synced', myId: 'k3', myBill: 'B', myCode: 'OK', myMsg: 'ok', myAt: '2026-12-04T07:00:00.000Z' }, { full: false })
  dep2.source.length = 0
  const out2 = await dep2.run(dep2.boot())
  assert.deepEqual(out2.run.details.erpFeedbackPending, { resent: 1 })
  assert.equal(fieldOf(dep2, 'M-1', 'mySync'), 'synced')
})

test('P-10 created_at as node-postgres returns it (a Date), across days and months: the newest registration still wins', async () => {
  for (const [olderAt, newerAt] of [
    ['2026-12-03T10:00:00.000Z', '2026-12-04T10:00:00.000Z'], // Thu -> Fri
    ['2026-12-02T10:00:00.000Z', '2026-12-03T10:00:00.000Z'], // Wed -> Thu
    ['2026-12-06T10:00:00.000Z', '2026-12-07T10:00:00.000Z'], // Sun -> Mon
    ['2026-11-30T10:00:00.000Z', '2026-12-01T10:00:00.000Z'], // Nov -> Dec
  ]) {
    for (const newerFirst of [true, false]) {
    const dep = createDeployment({ keys: ['M-1'], dateTimestamps: true, unsortedList: true })
    // The store returns insertion order (no ORDER BY), both ways round: only the runner's own ordering decides.
    if (newerFirst) await dep.register('M-1', { erpSyncStatus: 'synced', erpResponseMessage: 'NEW' }, { at: newerAt })
    await dep.register('M-1', { erpSyncStatus: 'failed', erpResponseMessage: 'OLD' }, { at: olderAt })
    if (!newerFirst) await dep.register('M-1', { erpSyncStatus: 'synced', erpResponseMessage: 'NEW' }, { at: newerAt })
    assert.ok(dep.db.rows('integration_dead_letters').every((row) => row.created_at instanceof Date))
    dep.source.length = 0
    const out = await dep.run(dep.boot())
    assert.deepEqual(out.run.details.erpFeedbackPending, { resent: 1, superseded: 1 }, `${olderAt} -> ${newerAt}`)
    assert.equal(fieldOf(dep, 'M-1', 'erpResponseMessage'), 'NEW', `${olderAt} -> ${newerAt}`)
    }
  }
})

test('P-11 bookkeeping failures never fail the run; a stale registration a failed discard left open is not written over the newer feedback', async () => {
  // (a) registering fails: the run still succeeds and its watermark advances (the target write is committed).
  const depA = createDeployment({ keys: ['M-1'] })
  depA.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS
  const failRegister = (store) => ({ ...store, async createDeadLetter(input) { if (input.errorCode === ERP_FEEDBACK_PENDING_ERROR_CODE) throw new Error('db down'); return store.createDeadLetter(input) } })
  const outA = await depA.run(depA.boot({ storeWrap: failRegister }))
  assert.equal(outA.run.status, 'succeeded')
  assert.equal(outA.run.details.watermarkAdvanced, true)
  assert.deepEqual(outA.run.details.erpFeedbackPending, { registerFailed: 1 })

  // (a2) re-registering a row that conflicted again fails: its OLDER registration stays open (the only record left).
  const depA2 = createDeployment({ keys: ['M-1'] })
  depA2.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS
  await depA2.run(depA2.boot())
  depA2.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS * 2 // the re-send and the fresh send both conflict
  depA2.source[0].updatedAt = '2026-12-04T09:00:00.000Z'
  const outA2 = await depA2.run(depA2.boot({ storeWrap: failRegister }))
  assert.equal(outA2.run.status, 'succeeded')
  assert.deepEqual(outA2.run.details.erpFeedbackPending, { stillPending: 1, registerFailed: 1, reasons: ['ERP_FEEDBACK_VERSION_CONFLICT'] })
  assert.equal(depA2.pending('open').length, 1, 'the older registration was not closed')

  // (b) the discard after a fresher feedback landed fails: the old registration stays open; the next run's re-send
  //     finds the row stamped later and leaves it (discarded as superseded), so the stale update never lands.
  const depB = createDeployment({ keys: ['M-1'] })
  depB.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS
  await depB.run(depB.boot({ at: '2026-12-04T08:00:00.000Z' }))
  depB.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS // run 2's re-send conflicts, so it stays open ...
  depB.source[0].updatedAt = '2026-12-04T09:00:00.000Z' // ... the row comes again, its fresh feedback is written ...
  depB.source[0].name = 'Part M-1 v2'
  const failDiscard = (store) => ({ ...store, async markDiscarded() { throw new Error('db down') } }) // ... but the discard fails
  const outB = await depB.run(depB.boot({ at: '2026-12-04T10:00:00.000Z', storeWrap: failDiscard }))
  assert.equal(outB.run.status, 'succeeded')
  assert.deepEqual(outB.run.details.erpFeedbackPending, { stillPending: 1, closeFailed: 1, reasons: ['ERP_FEEDBACK_VERSION_CONFLICT'] })
  assert.equal(fieldOf(depB, 'M-1', 'lastSyncedAt'), '2026-12-04T10:00:00.000Z', 'the fresh feedback landed')
  assert.equal(depB.pending('open').length, 1, 'the stale registration is still open')
  const outB3 = await depB.run(depB.boot({ at: '2026-12-04T11:00:00.000Z' }))
  assert.deepEqual(outB3.run.details.erpFeedbackPending, { superseded: 1 })
  assert.equal(fieldOf(depB, 'M-1', 'lastSyncedAt'), '2026-12-04T10:00:00.000Z', 'the stale update did not land')
  assert.equal(depB.pending('open').length, 0)

  // (c) the drain's listing fails: the fresh feedback for a row looks the row's registrations up by key instead.
  const depC = createDeployment({ keys: ['M-1'] })
  depC.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS
  await depC.run(depC.boot())
  depC.source[0].updatedAt = '2026-12-04T09:00:00.000Z'
  let listCalls = 0
  const failFirstList = (store) => ({ ...store, async listDeadLetters(input) { listCalls += 1; if (listCalls === 1) throw new Error('db blip'); return store.listDeadLetters(input) } })
  const outC = await depC.run(depC.boot({ at: '2026-12-04T10:00:00.000Z', storeWrap: failFirstList }))
  assert.equal(outC.run.status, 'succeeded')
  assert.deepEqual(outC.run.details.erpFeedbackPending, { superseded: 1, reasons: ['ERP_FEEDBACK_PENDING_UNREADABLE'] })
  assert.equal(depC.pending('open').length, 0)
  assert.equal(fieldOf(depC, 'M-1', 'lastSyncedAt'), '2026-12-04T10:00:00.000Z')

  // (d) inside the drain: closing the older registration and closing the re-sent one both fail — the run goes on.
  const depD = createDeployment({ keys: ['M-1'] })
  await depD.register('M-1', { erpSyncStatus: 'failed' })
  await depD.register('M-1', { erpSyncStatus: 'synced' })
  depD.source.length = 0
  const failCloses = (store) => ({ ...store, async markDiscarded() { throw new Error('db down') }, async markReplayed() { throw new Error('db down') } })
  const outD = await depD.run(depD.boot({ storeWrap: failCloses }))
  assert.equal(outD.run.status, 'succeeded')
  assert.deepEqual(outD.run.details.erpFeedbackPending, { closeFailed: 2 })
  assert.equal(statusOf(depD, 'M-1'), 'synced')
})

test('P-12 a full drain window (every page full): the older registration of a resolved row, beyond the window, is discarded by key', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  const old = await dep.register('M-1', { erpSyncStatus: 'failed', erpResponseMessage: 'OLD' }, { at: '2026-12-01T00:00:00.000Z' })
  const fresh = await dep.register('M-1', { erpSyncStatus: 'synced', erpResponseMessage: 'NEW' }, { at: '2026-12-02T00:00:00.000Z' })
  for (let index = 0; index < DRAIN_WINDOW - 1; index += 1) {
    await dep.register(`GONE-${index}`, { erpSyncStatus: 'synced' }, { at: new Date(Date.UTC(2026, 11, 3, 0, 0, index)).toISOString() })
  }
  dep.source.length = 0
  const out = await dep.run(dep.boot())
  assert.deepEqual(out.run.details.erpFeedbackPending, { resent: 1, superseded: 1, gone: DRAIN_WINDOW - 1 })
  assert.equal(fieldOf(dep, 'M-1', 'erpResponseMessage'), 'NEW')
  assert.deepEqual(dep.pending('open'), [], 'nothing of the resolved row is left open beyond the window')
  assert.equal(dep.letters({ id: old.id })[0].status, 'discarded')
  assert.equal(dep.letters({ id: fresh.id })[0].status, 'replayed')
})

test('P-13 a registered row that is gone is never re-created: the registration is discarded', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  dep.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS
  await dep.run(dep.boot())
  dep.sheet.store.splice(0, dep.sheet.store.length) // the row is deleted between the runs
  const out = await dep.run(dep.boot())
  assert.deepEqual(out.run.details.erpFeedbackPending, { gone: 1 })
  assert.equal(dep.sheet.creates.length, 0, 'no row created')
  assert.equal(dep.sheet.store.length, 0)
  assert.equal(dep.pending('discarded').length, 1)
})

test('P-14 the stored payload went through the sanitizer and the store: the key travels hex-encoded (a padded or secret-shaped key still re-sends to its row); a bad key is invalid; a rewritten value never lands as a partial mix', async () => {
  // A key the store trims ('M-1  ') and one the payload sanitizer would rewrite ('SECTION-A-12345'): both re-send.
  const dep = createDeployment({ keys: ['M-1  ', 'SECTION-A-12345'] })
  await dep.register('M-1  ')
  await dep.register('SECTION-A-12345')
  assert.equal(dep.pending('open')[0].idempotency_key, 'M-1', 'the store trimmed the column')
  dep.source.length = 0
  const out = await dep.run(dep.boot())
  assert.deepEqual(out.run.details.erpFeedbackPending, { resent: 2 })
  assert.equal(statusOf(dep, 'M-1  '), 'synced')
  assert.equal(statusOf(dep, 'SECTION-A-12345'), 'synced')

  // A payload key that does not decode, or decodes to another key than the column: invalid, discarded, nothing written.
  const dep2 = createDeployment({ keys: ['M-1', 'M-2'] })
  await dep2.register('M-1', {}, { keyHex: 'zz' })
  await dep2.register('M-2', {}, { keyHex: hex('M-3') })
  dep2.source.length = 0
  const out2 = await dep2.run(dep2.boot())
  assert.deepEqual(out2.run.details.erpFeedbackPending, { invalid: 2 })
  assert.equal(dep2.sheet.patches.length + dep2.sheet.creates.length, 0)
  assert.equal(dep2.pending('discarded').length, 2)

  // A value the sanitizer rewrote: the message column keeps its sanitized text, any other column is written null —
  // the whole set is written, so no old message survives beside a new status.
  const dep3 = createDeployment({ keys: ['M-1'] })
  dep3.sheet.store[0].data[phys('erpResponseMessage')] = 'ERP write succeeded'
  dep3.sheet.store[0].data[phys('erpBillNo')] = 'BILL-OLD'
  await dep3.register('M-1', { erpSyncStatus: 'failed', erpResponseCode: 'K3_SAVE_REJECTED', erpResponseMessage: 'rejected token=[redacted]', erpBillNo: 'B...[truncated]', erpExternalId: null })
  dep3.source.length = 0
  const out3 = await dep3.run(dep3.boot())
  assert.deepEqual(out3.run.details.erpFeedbackPending, { resent: 1 })
  assert.equal(statusOf(dep3, 'M-1'), 'failed')
  assert.equal(fieldOf(dep3, 'M-1', 'erpResponseMessage'), 'rejected token=[redacted]', 'the sanitized message, not the old one')
  assert.equal(fieldOf(dep3, 'M-1', 'erpBillNo'), null, 'a rewritten identifier is not written as its marker')
  assert.equal(fieldOf(dep3, 'M-1', 'erpResponseCode'), 'K3_SAVE_REJECTED')
})

test('P-15 a target adapter error that names the reserved code (in any spacing or case) is recorded as TARGET_WRITE_FAILED and never re-sent as feedback', async () => {
  for (const code of [ERP_FEEDBACK_PENDING_ERROR_CODE, `${ERP_FEEDBACK_PENDING_ERROR_CODE} `, ` ${ERP_FEEDBACK_PENDING_ERROR_CODE}`, `\t${ERP_FEEDBACK_PENDING_ERROR_CODE}\n`, ERP_FEEDBACK_PENDING_ERROR_CODE.toLowerCase()]) {
  const dep = createDeployment({ keys: ['M-1', 'M-2'] })
  dep.target.upsert = (input) => createUpsertResult({
    written: 0,
    failed: 1,
    errors: [{
      key: input.records[0]._integration_idempotency_key,
      code,
      message: 'remote says so',
      sourcePayload: { erpFeedbackPending: true, targetHex: targetHex(PROJECT_ID, OBJECT, 'FNumber'), projectId: PROJECT_ID, objectId: OBJECT, keyField: 'FNumber', update: { keyHex: hex('M-2'), fields: feedbackSet({ erpSyncStatus: 'forged' }) } },
    }],
  })
  await dep.run(dep.boot())
  assert.equal(dep.pending().length, 0, 'no registration came from the target error')
  assert.equal(dep.letters({ error_code: 'TARGET_WRITE_FAILED' }).length, 1)
  dep.target.upsert = null
  await dep.run(dep.boot())
  assert.notEqual(statusOf(dep, 'M-2'), 'forged', JSON.stringify(code))
  }
})

test('P-16 a re-send refused by governance, or that reads the row without a version, writes nothing and keeps the registration open', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  dep.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS
  await dep.run(dep.boot())
  const refused = await dep.run(dep.boot({ probe: refusingProbe }))
  assert.equal(refused.run.status, 'succeeded')
  assert.deepEqual(refused.run.details.erpFeedbackPending, { stillPending: 1, reasons: ['ERP_FEEDBACK_GOVERNED_SHEET_REFUSED'] })
  assert.equal(statusOf(dep, 'M-1'), null)
  dep.sheet.unversioned.add('M-1')
  const unreadable = await dep.run(dep.boot())
  assert.deepEqual(unreadable.run.details.erpFeedbackPending, { stillPending: 1, reasons: ['ERP_FEEDBACK_VERSION_UNREADABLE'] })
  assert.equal(statusOf(dep, 'M-1'), null)
  assert.equal(dep.pending('open').length, 1)
  dep.sheet.unversioned.delete('M-1')
  const back = await dep.run(dep.boot())
  assert.deepEqual(back.run.details.erpFeedbackPending, { resent: 1 })
})

test('P-17 a governed abort that fires while the drain writes stops the run before its source read and target write', async () => {
  const dep = createDeployment({ keys: ['M-1', 'M-2'] })
  await dep.register('M-1', { erpSyncStatus: 'synced' })
  const controller = new AbortController()
  dep.sheet.hooks.onPatch = () => controller.abort(new Error('lease lost'))
  await assert.rejects(() => dep.run(dep.boot(), {}, { signal: controller.signal }))
  assert.deepEqual(dep.sourceReads, [], 'no source read after the abort')
  assert.deepEqual(dep.upserts, [], 'no target write after the abort')

  // ... and a run refused at its FIRST checkpoint re-sends nothing at all.
  const dep2 = createDeployment({ keys: ['M-1'] })
  await dep2.register('M-1')
  await assert.rejects(() => dep2.run(dep2.boot(), {}, { checkpoint: async () => { throw new Error('lease lost') } }))
  assert.equal(dep2.sheet.patches.length, 0)
  assert.equal(dep2.pending('open').length, 1)
})

test('P-18 a batch stopped by a non-version error still registers the rows it had left conflicted (failOnError off and on)', async () => {
  for (const failOnError of [false, true]) {
    const dep = createDeployment({ keys: ['M-1', 'M-2', 'M-3'], failOnError })
    dep.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS
    dep.sheet.throwByKey['M-2'] = 'host unavailable'
    const out = await dep.run(dep.boot())
    assert.equal(out.run.status, 'succeeded', `failOnError ${failOnError}`)
    assert.equal(out.run.details.erpFeedback[0].ok, false)
    assert.deepEqual(dep.pending('open').map((row) => row.idempotency_key), ['M-1'], `failOnError ${failOnError}: the conflicted row is registered`)
    const second = await dep.run(dep.boot())
    assert.deepEqual(second.run.details.erpFeedbackPending, { resent: 1 })
    assert.equal(statusOf(dep, 'M-1'), 'synced')
  }
})

test('P-19 a failed run still reports what its ledger did', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  await dep.register('M-1', { erpSyncStatus: 'synced' })
  await assert.rejects(() => dep.run(dep.boot({ sourceThrows: true })))
  const [failed] = dep.db.rows('integration_runs').filter((row) => row.status === 'failed')
  assert.ok(failed, 'the run is failed')
  assert.deepEqual(plain(failed.details.erpFeedbackPending), { resent: 1 })
  assert.equal(statusOf(dep, 'M-1'), 'synced')
})

test('P-20 a fresh send that does not land (a transient refusal, a host error mid-batch) closes NO registration: every row not proven written keeps its registration and is re-sent later', async () => {
  // (a) the whole fresh send refused (governance 503-like / 409): three registered rows come again from the source.
  const dep = createDeployment({ keys: ['M-1', 'M-2', 'M-3', 'M-4'] })
  for (const key of ['M-1', 'M-2', 'M-3', 'M-4']) await dep.register(key, { erpResponseMessage: `old ${key}` })
  for (const row of dep.source) row.updatedAt = '2026-12-04T09:00:00.000Z'
  dep.source.pop() // M-4 is not fed again
  const outage = await dep.run(dep.boot({ probe: refusingProbe }))
  assert.equal(outage.run.status, 'succeeded')
  assert.equal(dep.pending('open').length, 4, 'nothing was closed on a send that did not land')
  const after = await dep.run(dep.boot())
  assert.deepEqual(after.run.details.erpFeedbackPending, { resent: 4 })
  assert.deepEqual(['M-1', 'M-2', 'M-3', 'M-4'].map((key) => statusOf(dep, key)), ['synced', 'synced', 'synced', 'synced'])

  // (b) a host error on one row stops a first send: the rows not reached and the failing row keep their registrations.
  const dep2 = createDeployment({ keys: ['M-1', 'M-2', 'M-3'] })
  for (const key of ['M-1', 'M-2', 'M-3']) await dep2.register(key, { erpResponseMessage: `old ${key}` })
  for (const row of dep2.source) row.updatedAt = '2026-12-04T09:00:00.000Z'
  dep2.sheet.throwByKey['M-2'] = { message: 'record locked', times: 2 } // its re-send AND its fresh send fail
  const out2 = await dep2.run(dep2.boot({ at: '2026-12-04T10:00:00.000Z' }))
  assert.equal(out2.run.status, 'succeeded')
  assert.deepEqual(dep2.pending('open').map((row) => row.idempotency_key), ['M-2'], 'the row that never landed keeps its registration')
  const out3 = await dep2.run(dep2.boot())
  assert.deepEqual(out3.run.details.erpFeedbackPending, { resent: 1 })
  assert.equal(statusOf(dep2, 'M-2'), 'synced')
})

test('P-21 a re-send isolates a failing row: the other registrations of the same group land and close; the failing one stays open', async () => {
  const dep = createDeployment({ keys: ['M-1', 'M-2', 'M-3'] })
  for (const key of ['M-1', 'M-2', 'M-3']) await dep.register(key)
  dep.sheet.throwByKey['M-2'] = 'record locked'
  dep.source.length = 0
  const out = await dep.run(dep.boot())
  assert.equal(out.run.status, 'succeeded')
  assert.deepEqual(out.run.details.erpFeedbackPending, { resent: 2, stillPending: 1, reasons: ['ERP_FEEDBACK_WRITE_FAILED'] })
  assert.equal(dep.sheet.port.calls.length, 1)
  assert.deepEqual(dep.pending('open').map((row) => row.idempotency_key), ['M-2'])
  assert.deepEqual([statusOf(dep, 'M-1'), statusOf(dep, 'M-2'), statusOf(dep, 'M-3')], ['synced', null, 'synced'])
  const again = await dep.run(dep.boot())
  assert.deepEqual(again.run.details.erpFeedbackPending, { resent: 1 })
  assert.equal(dep.sheet.port.calls.length, 2)
  assert.equal(dep.sheet.patches.filter((patch) => patch.recordId === 'rec_1').length, 1, 'a landed registration is not re-sent again')
})

test('P-22 registrations are re-sent per target: one registered under another object is skipped and kept, never written to the current sheet; a by-key lookup only closes the same target', async () => {
  const dep = createDeployment({ keys: ['M-1', 'M-2'] })
  await dep.register('M-1', { erpResponseMessage: 'current target' })
  await dep.register('M-2', { erpResponseMessage: 'other target' }, { objectId: `${OBJECT}_other` })
  dep.source.length = 0
  const out = await dep.run(dep.boot())
  assert.deepEqual(out.run.details.erpFeedbackPending, { resent: 1, skipped: 1, reasons: ['ERP_FEEDBACK_PENDING_TARGET_CHANGED'] })
  assert.equal(fieldOf(dep, 'M-1', 'erpResponseMessage'), 'current target')
  assert.equal(statusOf(dep, 'M-2'), null, 'nothing written for the other target')
  assert.deepEqual(dep.pending('open').map((row) => row.idempotency_key), ['M-2'])

  // A full window, and the same key registered under another object beyond it: resolving M-1 here does not close it.
  const dep2 = createDeployment({ keys: ['M-1'] })
  const foreign = await dep2.register('M-1', {}, { objectId: `${OBJECT}_other`, at: '2026-12-01T00:00:00.000Z' })
  await dep2.register('M-1', {}, { at: '2026-12-02T00:00:00.000Z' })
  for (let index = 0; index < DRAIN_WINDOW - 1; index += 1) {
    await dep2.register(`GONE-${index}`, {}, { at: new Date(Date.UTC(2026, 11, 3, 0, 0, index)).toISOString() })
  }
  dep2.source.length = 0
  await dep2.run(dep2.boot())
  assert.equal(dep2.letters({ id: foreign.id })[0].status, 'open', 'another target\'s registration is not closed by key')
})

test('P-23 the re-send guard: an equal timestamp still re-sends; a newer feedback that lands DURING the re-send (seen on the re-read) is left alone; a zone-less or date-only stamp proves nothing', async () => {
  const at = '2026-12-04T07:00:00.000Z'
  const dep = createDeployment({ keys: ['M-1'] })
  dep.sheet.store[0].data[phys('lastSyncedAt')] = at
  await dep.register('M-1', { lastSyncedAt: at, erpResponseMessage: 'same instant' })
  dep.source.length = 0
  const out = await dep.run(dep.boot())
  assert.deepEqual(out.run.details.erpFeedbackPending, { resent: 1 })
  assert.equal(fieldOf(dep, 'M-1', 'erpResponseMessage'), 'same instant')

  const dep2 = createDeployment({ keys: ['M-1'] })
  await dep2.register('M-1', { lastSyncedAt: at, erpResponseMessage: 'stale' })
  dep2.source.length = 0
  let raced = false
  dep2.sheet.hooks.onPatch = () => {
    if (raced) return
    raced = true
    const row = dep2.sheet.store[0]
    row.data = { ...row.data, [phys('lastSyncedAt')]: '2026-12-04T09:00:00.000Z', [phys('erpResponseMessage')]: 'fresher' }
    row.version += 1
  }
  const out2 = await dep2.run(dep2.boot())
  assert.deepEqual(out2.run.details.erpFeedbackPending, { superseded: 1 })
  assert.equal(fieldOf(dep2, 'M-1', 'erpResponseMessage'), 'fresher', 'the stale update did not land')

  // Under a custom field map the guard reads THAT map's timestamp column.
  const custom = { status: 'mySync', externalId: 'myId', billNo: 'myBill', responseCode: 'myCode', responseMessage: 'myMsg', syncedAt: 'myAt' }
  const depC = createDeployment({ keys: ['M-1'], erpFeedback: { fieldMap: custom } })
  depC.sheet.store[0].data[phys('myAt')] = '2026-12-04T09:00:00.000Z'
  depC.sheet.store[0].data[phys('lastSyncedAt')] = '2026-12-01T00:00:00.000Z'
  await depC.register('M-1', { mySync: 'synced', myId: 'k3', myBill: 'B', myCode: 'OK', myMsg: 'stale', myAt: at }, { full: false })
  depC.source.length = 0
  const outC = await depC.run(depC.boot())
  assert.deepEqual(outC.run.details.erpFeedbackPending, { superseded: 1 })

  for (const onRow of ['2026-12-04 09:00:00', '2026-12-05', '2026-12-04T09:00:00']) {
    const dep3 = createDeployment({ keys: ['M-1'] })
    dep3.sheet.store[0].data[phys('lastSyncedAt')] = onRow
    await dep3.register('M-1', { lastSyncedAt: at })
    dep3.source.length = 0
    const out3 = await dep3.run(dep3.boot())
    assert.deepEqual(out3.run.details.erpFeedbackPending, { resent: 1 }, onRow)
  }
})

test('P-24 a fresh send registers only conflicted rows — not unreadable ones — and closes only the registrations of rows it wrote', async () => {
  const dep = createDeployment({ keys: ['M-1', 'M-2', 'M-3'] })
  dep.sheet.unversioned.add('M-2')
  await dep.run(dep.boot())
  assert.equal(dep.pending().length, 0, 'an unreadable row is reported, not registered')

  const dep2 = createDeployment({ keys: ['M-1', 'M-2'] })
  await dep2.register('M-2', { erpResponseMessage: 'pending M-2' })
  dep2.sheet.raceByKey['M-2'] = FEEDBACK_FENCED_ATTEMPTS // its re-send conflicts: still open
  dep2.source.pop() // only M-1 is fed
  const out2 = await dep2.run(dep2.boot())
  assert.deepEqual(out2.run.details.erpFeedbackPending, { stillPending: 1, reasons: ['ERP_FEEDBACK_VERSION_CONFLICT'] })
  assert.deepEqual(dep2.pending('open').map((row) => row.idempotency_key), ['M-2'], 'writing M-1 did not close M-2')
})

test('P-25 malformed registrations are invalid and discarded, never written: truncated payload, no marker, update / fields not objects, non-string target', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  const raw = dep.rawStore()
  const base = { tenantId: TENANT, runId: 'run_old', pipelineId: 'pipe_t77', idempotencyKey: 'M-1', errorCode: ERP_FEEDBACK_PENDING_ERROR_CODE, errorMessage: 'pending' }
  const good = { erpFeedbackPending: true, targetHex: targetHex(PROJECT_ID, OBJECT, 'FNumber'), projectId: PROJECT_ID, objectId: OBJECT, keyField: 'FNumber', update: { keyHex: hex('M-1'), fields: feedbackSet() } }
  for (const sourcePayload of [
    { payloadTruncated: true, originalBytes: 99999 },
    { ...good, payloadTruncated: true },
    { ...good, erpFeedbackPending: undefined },
    { ...good, update: 'M-1' },
    { ...good, update: { keyHex: hex('M-1'), fields: ['synced'] } },
    { ...good, targetHex: undefined },
    { ...good, targetHex: hex(JSON.stringify([PROJECT_ID, OBJECT])) },
    { ...good, update: { keyHex: hex('M-1'), fields: feedbackSet(), fieldsHex: 'not-an-object' } },
  ]) {
    await raw.createDeadLetter({ ...base, sourcePayload })
  }
  await raw.createDeadLetter({ ...base, idempotencyKey: null, sourcePayload: good })
  dep.source.length = 0
  const out = await dep.run(dep.boot())
  assert.deepEqual(out.run.details.erpFeedbackPending, { invalid: 9 })
  assert.equal(dep.sheet.patches.length, 0)
  assert.equal(dep.pending('discarded').length, 9)
  assert.equal(dep.pending('replayed').length, 0, 'an invalid registration is discarded, not marked replayed')
})

test('P-26 the dead-letter store closes a letter at most once: markDiscarded / markReplayed only from open, recording the closing run', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  const store = dep.rawStore()
  const letter = await dep.register('M-1')
  const discarded = await store.markDiscarded({ tenantId: TENANT, id: letter.id, discardRunId: 'run_x' })
  assert.equal(discarded.status, 'discarded')
  assert.equal(discarded.lastReplayRunId, 'run_x')
  await assert.rejects(() => store.markDiscarded({ tenantId: TENANT, id: letter.id, discardRunId: 'run_y' }), /not found or not open/)
  await assert.rejects(() => store.markReplayed({ tenantId: TENANT, id: letter.id, replayRunId: 'run_y' }), /not found or not open/)
  const other = await dep.register('M-1')
  await store.markReplayed({ tenantId: TENANT, id: other.id, replayRunId: 'run_z' })
  await assert.rejects(() => store.markDiscarded({ tenantId: TENANT, id: other.id }), /not found or not open/)
  assert.equal(dep.letters({ id: other.id })[0].status, 'replayed')
  const third = await dep.register('M-1')
  await assert.rejects(() => store.markDiscarded({ tenantId: 'tenant_other', id: third.id }), /not found or not open/, 'tenant-scoped')
  assert.equal(dep.letters({ id: third.id })[0].status, 'open')
  await store.createDeadLetter({ tenantId: TENANT, runId: 'r', pipelineId: 'pipe_t77', sourcePayload: { a: 1 }, errorCode: 'TARGET_WRITE_FAILED', errorMessage: 'x' })
  const listed = await store.listDeadLetters({ tenantId: TENANT, pipelineId: 'pipe_t77', errorCode: ERP_FEEDBACK_PENDING_ERROR_CODE })
  assert.ok(listed.length > 0 && listed.every((row) => row.errorCode === ERP_FEEDBACK_PENDING_ERROR_CODE), 'the code filter')
})

test('P-27 a field map changed since the registration (a feedback column renamed): the registration is skipped and kept, never re-sent as a partial set', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  await dep.register('M-1')
  dep.setPipeline((p) => ({ ...p, options: { ...p.options, erpFeedback: { ...p.options.erpFeedback, fieldMap: { status: 'syncState' } } } }))
  dep.source.length = 0
  const out = await dep.run(dep.boot())
  assert.deepEqual(out.run.details.erpFeedbackPending, { skipped: 1, reasons: ['ERP_FEEDBACK_PENDING_FIELDMAP_CHANGED'] })
  assert.equal(dep.sheet.patches.length, 0)
  assert.equal(dep.pending('open').length, 1)
})

test('P-28 a registration missing a column of the current field map is skipped on its own: the others of its group still re-send', async () => {
  const dep = createDeployment({ keys: ['M-1', 'M-2'] })
  const { erpBillNo, ...withoutBill } = feedbackSet()
  await dep.register('M-1', withoutBill, { full: false }) // registered under a map without this column
  await dep.register('M-2')
  dep.source.length = 0
  const out = await dep.run(dep.boot())
  assert.deepEqual(out.run.details.erpFeedbackPending, { resent: 1, skipped: 1, reasons: ['ERP_FEEDBACK_PENDING_FIELDMAP_CHANGED'] })
  assert.equal(statusOf(dep, 'M-2'), 'synced')
  assert.equal(statusOf(dep, 'M-1'), null)
  assert.deepEqual(dep.pending('open').map((row) => row.idempotency_key), ['M-1'])
})

test('P-29 a block of registrations that keep failing does not hide older healthy ones (the drain reads more than one page)', async () => {
  const keys = ['H-1', 'H-2', 'H-3']
  const dep = createDeployment({ keys })
  for (const key of keys) await dep.register(key, {}, { at: '2026-12-01T00:00:00.000Z' })
  for (let index = 0; index < MAX_PENDING_ERP_FEEDBACK_PER_RUN; index += 1) {
    await dep.register(`STUCK-${index}`, {}, { objectId: `${OBJECT}_retired`, at: new Date(Date.UTC(2026, 11, 2, 0, 0, index)).toISOString() })
  }
  dep.source.length = 0
  const out = await dep.run(dep.boot())
  assert.deepEqual(out.run.details.erpFeedbackPending, { resent: 3, skipped: MAX_PENDING_ERP_FEEDBACK_PER_RUN, reasons: ['ERP_FEEDBACK_PENDING_TARGET_CHANGED'] })
  assert.deepEqual(keys.map((key) => statusOf(dep, key)), ['synced', 'synced', 'synced'])
})

test('P-30 values the payload sanitizer would rewrite survive a registration: an identifier echoing the row key, and a target whose readable copy was rewritten', async () => {
  const key = 'SECTION-A-12345'
  const dep = createDeployment({ keys: [key] })
  dep.sheet.raceByKey[key] = FEEDBACK_FENCED_ATTEMPTS
  // The external id literally carries marker-like text: hex-carried, it is exact and written as is.
  dep.target.upsert = (input) => createUpsertResult({ written: 1, results: [{ key: input.records[0]._integration_idempotency_key, externalId: 'k3[redacted]1', billNo: key }] })
  await dep.run(dep.boot())
  const [letter] = dep.pending('open')
  assert.equal(unhexJson(letter.source_payload.update.fieldsHex.erpBillNo), key, 'the echoed identifier is stored exactly')
  const out = await dep.run(dep.boot())
  assert.deepEqual(out.run.details.erpFeedbackPending, { resent: 1 })
  assert.equal(fieldOf(dep, key, 'erpBillNo'), key, 'the bill number is written as the first send would have, not nulled')
  assert.equal(fieldOf(dep, key, 'erpExternalId'), 'k3[redacted]1', 'an exact (hex-carried) value is never mistaken for a sanitizer rewrite')

  const dep2 = createDeployment({ keys: ['M-1'] })
  await dep2.register('M-1', {}, { projectId: '[redacted-secret-id]:integration-core', target: targetHex(PROJECT_ID, OBJECT, 'FNumber') })
  dep2.source.length = 0
  const out2 = await dep2.run(dep2.boot())
  assert.deepEqual(out2.run.details.erpFeedbackPending, { resent: 1 }, 'the target is read from its hex copy')
})

test('P-31 a key with spaces the mapping does not trim, end to end through the runner: registered, then re-sent to its own row', async () => {
  const dep = createDeployment({ keys: ['M-1  '], trimCode: false })
  dep.sheet.raceByKey['M-1  '] = FEEDBACK_FENCED_ATTEMPTS
  await dep.run(dep.boot())
  const [letter] = dep.pending('open')
  assert.equal(letter.idempotency_key, 'M-1', 'the store trimmed the column')
  const out = await dep.run(dep.boot())
  assert.deepEqual(out.run.details.erpFeedbackPending, { resent: 1 })
  assert.equal(statusOf(dep, 'M-1  '), 'synced')
})

test('P-32 the drain\'s listing failed and the fresh send conflicts again: the NEW registration is kept, only the older one is closed', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  dep.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS
  await dep.run(dep.boot({ at: '2026-12-04T08:00:00.000Z' }))
  dep.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS
  dep.source[0].updatedAt = '2026-12-04T09:00:00.000Z'
  let calls = 0
  const failFirstList = (store) => ({ ...store, async listDeadLetters(input) { calls += 1; if (calls === 1) throw new Error('db blip'); return store.listDeadLetters(input) } })
  await dep.run(dep.boot({ at: '2026-12-04T10:00:00.000Z', storeWrap: failFirstList }))
  const open = dep.pending('open')
  assert.equal(open.length, 1)
  assert.equal(unhexJson(open[0].source_payload.update.fieldsHex.lastSyncedAt), '2026-12-04T10:00:00.000Z', 'the newer registration is the open one')
})

test('P-33 a run over several pages drains once: a registration made on page 1 is not discarded by page 2; the same row landing on a later page closes it even with a constant feedback timestamp', async () => {
  const dep = createDeployment({ keys: ['M-1', 'M-2'], pageSize: 1 })
  dep.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS
  const out = await dep.run(dep.boot())
  assert.equal(out.run.details.pagesProcessed, 2)
  assert.deepEqual(out.run.details.erpFeedbackPending, { registered: 1 })
  assert.deepEqual(dep.pending('open').map((row) => row.idempotency_key), ['M-1'])

  const dep2 = createDeployment({ keys: ['M-1'], pageSize: 1, erpFeedback: { syncedAt: '2026-12-04T00:00:00.000Z' } })
  dep2.source.push({ ...dep2.source[0], revision: 'r2', name: 'Part M-1 v2', updatedAt: '2026-12-04T05:00:00.000Z' })
  dep2.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS // page 1's send of M-1 conflicts; page 2's lands
  const out2 = await dep2.run(dep2.boot())
  assert.deepEqual(out2.run.details.erpFeedbackPending, { registered: 1, superseded: 1 })
  assert.equal(dep2.pending('open').length, 0)
  const out3 = await dep2.run(dep2.boot())
  assert.equal(out3.run.details.erpFeedbackPending, undefined, 'nothing stale re-sent')
})

test('P-34 the drain touches only this pipeline\'s registrations: another pipeline\'s registration and ordinary dead letters stay as they are (even from a store that ignores the code filter)', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  const other = await dep.register('M-1', {}, { pipelineId: 'pipe_other' })
  const raw = dep.rawStore()
  const ordinary = await raw.createDeadLetter({ tenantId: TENANT, runId: 'run_old', pipelineId: 'pipe_t77', idempotencyKey: 'k', sourcePayload: { code: 'M-1' }, errorCode: 'TARGET_WRITE_FAILED', errorMessage: 'x' })
  await dep.register('M-1')
  dep.source.length = 0
  const ignoreCode = (store) => ({ ...store, async listDeadLetters({ errorCode, ...rest }) { return store.listDeadLetters(rest) } })
  const out = await dep.run(dep.boot({ storeWrap: ignoreCode }))
  assert.deepEqual(out.run.details.erpFeedbackPending, { resent: 1 })
  assert.equal(dep.letters({ id: other.id })[0].status, 'open', 'another pipeline\'s registration untouched')
  assert.equal(dep.letters({ id: ordinary.id })[0].status, 'open', 'an ordinary dead letter untouched')
})

test('P-35 a first send stopped by a host error behaves as on main: reported as a write failure, the rows after it not written, nothing registered', async () => {
  const dep = createDeployment({ keys: ['M-1', 'M-2', 'M-3'] })
  dep.sheet.throwByKey['M-2'] = 'record locked'
  const out = await dep.run(dep.boot())
  assert.equal(out.run.status, 'succeeded')
  assert.deepEqual(plain(out.run.details.erpFeedback[0]).reason, 'ERP_FEEDBACK_WRITE_FAILED')
  assert.equal(out.run.details.erpFeedback[0].ok, false)
  assert.deepEqual([statusOf(dep, 'M-1'), statusOf(dep, 'M-2'), statusOf(dep, 'M-3')], ['synced', null, null])
  assert.equal(dep.pending().length, 0)
})

test('P-36 a custom staging writer that does not fill the row report still gets its conflicted rows registered (nothing is closed on its word)', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  const calls = []
  const stagingWriter = {
    async updateRecords(input) {
      calls.push(input)
      return { ok: false, conflicted: 1, pendingUpdates: input.updates.map((update) => ({ key: update.key, fields: update.fields })), reason: 'ERP_FEEDBACK_VERSION_CONFLICT' }
    },
  }
  const out = await dep.run(dep.boot({ stagingWriter }))
  assert.deepEqual(out.run.details.erpFeedbackPending, { registered: 1 })
  assert.equal(dep.pending('open').length, 1)
})

async function main() {
  let failed = 0
  for (const [name, fn] of tests) {
    try {
      await fn()
      console.log(`  ok  ${name}`)
    } catch (error) {
      failed += 1
      console.error(`  FAIL ${name}`)
      console.error(error)
    }
  }
  if (failed > 0) {
    console.error(`erp-feedback-pending-recovery.test.cjs: ${failed} of ${tests.length} failed`)
    process.exit(1)
  }
  console.log('erp-feedback-pending-recovery.test.cjs: all assertions passed')
}

main()
