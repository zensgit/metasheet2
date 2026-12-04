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
//   P-03  the same with failOnError ON (the writer throws; the rows travel on the error's details)
//   P-04  a partial batch: three rows, one exhausted — two written in the run, one registered, re-sent next run
//   P-05  still conflicted at the re-send: the registration stays open (no duplicate), and is re-sent by the run after
//   P-06  newest wins: of two open registrations of a row only the newer is re-sent, the older is DISCARDED unsent; a
//         fresh feedback for a row discards its older registration BEFORE it is written
//   P-07  replayDeadLetter refuses a pending-feedback registration (it is not a source record: no target write)
//   P-08  re-sent only to the target it was registered against (projectId / objectId / keyField), only while feedback
//         is enabled; never on a dry run
//   P-09  the machine column, and any field outside the current feedback field map, is never re-sent
//   P-10  created_at as node-postgres returns it (a Date) across days: the newest registration still wins
//   P-11  bookkeeping failures never fail the run (register / discard / list): the watermark still advances; a stale
//         registration left open by a failed discard is NOT written over the newer feedback (the re-send guard)
//   P-12  a full listing window: the older registration of a resolved row beyond the window is discarded by key
//   P-13  a registered row that is gone is never re-created: the registration is discarded
//   P-14  the stored payload went through the sanitizer: a key that differs from the letter's idempotency_key column is
//         invalid (discarded, nothing written); a field rewritten to a redaction marker is dropped, never written
//   P-15  a target adapter error that names the reserved code is recorded as TARGET_WRITE_FAILED, never re-sent
//   P-16  a re-send refused by governance (or by an unreadable version) writes nothing and keeps the registration open
//   P-17  a governed abort that fires while the drain writes stops the run before its source read and target write
//   P-18  a batch stopped by a non-version error still registers the rows it had left conflicted (failOnError both ways)
//   P-19  a failed run still reports what its ledger did
// Values-free: every id below is synthetic.

const assert = require('node:assert/strict')
const path = require('node:path')

const LIB = path.join(__dirname, '..', 'lib')
const { createAdapterRegistry, createReadResult, createUpsertResult } = require(path.join(LIB, 'contracts.cjs'))
const { createPipelineRunner, ERP_FEEDBACK_PENDING_ERROR_CODE, MAX_PENDING_ERP_FEEDBACK_PER_RUN } = require(path.join(LIB, 'pipeline-runner.cjs'))
const { createDeadLetterStore } = require(path.join(LIB, 'dead-letter.cjs'))
const { createWatermarkStore } = require(path.join(LIB, 'watermark.cjs'))
const { createRunLogger } = require(path.join(LIB, 'run-log.cjs'))
const { createErpFeedbackWriter, FEEDBACK_FENCED_ATTEMPTS } = require(path.join(LIB, 'erp-feedback.cjs'))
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

assert.equal(FEEDBACK_FENCED_ATTEMPTS, 3, 'the scenarios below are written for three fenced attempts')
assert.equal(ERP_FEEDBACK_PENDING_ERROR_CODE, 'ERP_FEEDBACK_PENDING')
assert.equal(MAX_PENDING_ERP_FEEDBACK_PER_RUN, 200)

// ── an in-memory scoped db (the subset the stores use) ───────────────────────────────────────────────────────────
// `dateTimestamps`: created_at comes back as a JS Date, as node-postgres returns TIMESTAMPTZ.
function createMockDb({ dateTimestamps = false } = {}) {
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
      if (Array.isArray(options.orderBy) && options.orderBy[0] === 'created_at' && options.orderBy[1] === 'DESC') {
        out = out.slice().sort((a, b) => ms(b.created_at) - ms(a.created_at))
      }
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
        const message = throwByKey[key]
        delete throwByKey[key]
        throw new Error(message)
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
function createDeployment({ keys, failOnError = false, erpFeedback = {}, dateTimestamps = false }) {
  const db = createMockDb({ dateTimestamps })
  const sheet = createStagingSheet(keys)
  const source = keys.map((key, index) => ({ code: key, revision: 'r1', qty: '2', name: `Part ${key}`, updatedAt: `2026-12-04T0${index}:00:00.000Z` }))
  const upserts = []
  const target = { upsert: null }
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
      { sourceField: 'code', targetField: 'FNumber', transform: ['trim'], validation: [{ type: 'required' }] },
      { sourceField: 'name', targetField: 'FName', transform: { fn: 'trim' }, validation: [{ type: 'required' }] },
    ],
  }
  const rawStore = () => createDeadLetterStore({ db, idGenerator: () => `dl_${db.rows('integration_dead_letters').length + 1}` })
  // boot({ at, probe, storeWrap, sourceThrows }): a fresh runner (a restart). `at` is the feedback writer's clock (the
  // feedback's lastSyncedAt); `storeWrap(store)` may replace dead-letter store methods to inject faults.
  function boot({ at = '2026-12-04T08:00:00.000Z', probe = openProbe, storeWrap = null, sourceThrows = false } = {}) {
    const adapterRegistry = createAdapterRegistry()
      .registerAdapter('mock-source', () => ({
        async testConnection() { return { ok: true } },
        async listObjects() { return [] },
        async getSchema() { return { fields: [] } },
        async read(input) {
          if (sourceThrows) throw new Error('source unavailable')
          const watermark = input.watermark && input.watermark.updatedAt
          return createReadResult({ records: watermark ? source.filter((row) => Date.parse(row.updatedAt) > Date.parse(watermark)) : source.slice() })
        },
        async upsert() { throw new Error('source upsert must not be called') },
      }))
      .registerAdapter('mock-target', () => ({
        async testConnection() { return { ok: true } },
        async listObjects() { return [] },
        async getSchema() { return { fields: [] } },
        async read() { return createReadResult({ records: [] }) },
        async upsert(input) {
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
      erpFeedbackWriter: createErpFeedbackWriter({ context: sheet.context, governedSheetProbe: probe, clock: () => at }),
      clock: () => tick++ * 10,
    })
  }
  const letters = (where = {}) => db.rows('integration_dead_letters').filter((row) => Object.entries(where).every(([key, value]) => row[key] === value))
  const pending = (status) => letters({ error_code: ERP_FEEDBACK_PENDING_ERROR_CODE, ...(status ? { status } : {}) })
  const watermark = () => (db.rows('integration_watermarks')[0] || {}).watermark_value
  const run = (runner, extra = {}, governed) => runner.runPipeline({ tenantId: TENANT, pipelineId: 'pipe_t77', mode: 'incremental', triggeredBy: 'schedule', ...extra }, governed)
  // A registration written straight through the store (as an earlier run would have), with an explicit created_at.
  async function register(key, fields, { at, projectId = PROJECT_ID, objectId = OBJECT, keyField = 'FNumber', payloadKey = key } = {}) {
    const letter = await rawStore().createDeadLetter({
      tenantId: TENANT, runId: 'run_old', pipelineId: 'pipe_t77', idempotencyKey: key, errorCode: ERP_FEEDBACK_PENDING_ERROR_CODE, errorMessage: 'pending',
      sourcePayload: { erpFeedbackPending: true, projectId, objectId, keyField, update: { key: payloadKey, fields } },
    })
    if (at) db.rows('integration_dead_letters').find((row) => row.id === letter.id).created_at = db.stamp(at)
    return letter
  }
  return {
    db, sheet, source, upserts, target, boot, letters, pending, watermark, run, register, rawStore,
    setPipeline(next) { pipeline = next(pipeline) },
    get pipeline() { return pipeline },
  }
}

const fieldOf = (dep, key, field) => (dep.sheet.rowOf(key) || {})[phys(field)] ?? null
const statusOf = (dep, key) => fieldOf(dep, key, 'erpSyncStatus')

// ── scenarios ────────────────────────────────────────────────────────────────────────────────────────────────────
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
    assert.deepEqual(plain(letter.source_payload), {
      erpFeedbackPending: true,
      projectId: PROJECT_ID,
      objectId: OBJECT,
      keyField: 'FNumber',
      update: {
        key: 'M-1',
        fields: { erpSyncStatus: 'synced', erpExternalId: 'k3_M-1', erpBillNo: 'BILL-M-1', erpResponseCode: 'OK', erpResponseMessage: 'ERP write succeeded', lastSyncedAt: '2026-12-04T08:00:00.000Z' },
      },
    })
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

test('P-06 newest wins: of two open registrations of a row only the newer is re-sent and the older is discarded unsent; a fresh feedback for a row discards its older registration before it is written', async () => {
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

  // A fresh feedback for a row discards its (still open, still conflicting) older registration BEFORE it is sent.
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
  assert.equal(open3[0].source_payload.update.fields.lastSyncedAt, '2026-12-04T10:00:00.000Z', 'the newer feedback is the one kept')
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
  await dep.register('M-1', { erpSyncStatus: 'synced', [MACHINE]: '1999-01-01', [phys(MACHINE)]: '1999-01-01', FName: 'planted', qty: 99 })
  dep.source.length = 0
  const out = await dep.run(dep.boot())
  assert.deepEqual(out.run.details.erpFeedbackPending, { resent: 1 })
  assert.equal(statusOf(dep, 'M-1'), 'synced')
  assert.equal(dep.sheet.rowOf('M-1')[phys(MACHINE)], null, 'no date planted')
  assert.equal(dep.patchCount = dep.sheet.patches.length, 1)
  const [patch] = dep.sheet.patches
  assert.deepEqual(Object.keys(patch.changes), [phys('erpSyncStatus')], 'only the feedback column')
  assert.equal(typeof patch.expectedVersion, 'number', 'the re-send is fenced')
})

test('P-10 created_at as node-postgres returns it (a Date), across days and months: the newest registration still wins', async () => {
  for (const [olderAt, newerAt] of [
    ['2026-12-03T10:00:00.000Z', '2026-12-04T10:00:00.000Z'], // Thu -> Fri
    ['2026-12-02T10:00:00.000Z', '2026-12-03T10:00:00.000Z'], // Wed -> Thu
    ['2026-12-06T10:00:00.000Z', '2026-12-07T10:00:00.000Z'], // Sun -> Mon
    ['2026-11-30T10:00:00.000Z', '2026-12-01T10:00:00.000Z'], // Nov -> Dec
  ]) {
    const dep = createDeployment({ keys: ['M-1'], dateTimestamps: true })
    // Insert the NEWER one first, so neither insertion order nor a string sort of the Dates can pass by accident.
    await dep.register('M-1', { erpSyncStatus: 'synced', erpResponseMessage: 'NEW' }, { at: newerAt })
    await dep.register('M-1', { erpSyncStatus: 'failed', erpResponseMessage: 'OLD' }, { at: olderAt })
    assert.ok(dep.db.rows('integration_dead_letters').every((row) => row.created_at instanceof Date))
    dep.source.length = 0
    const out = await dep.run(dep.boot())
    assert.deepEqual(out.run.details.erpFeedbackPending, { resent: 1, superseded: 1 }, `${olderAt} -> ${newerAt}`)
    assert.equal(fieldOf(dep, 'M-1', 'erpResponseMessage'), 'NEW', `${olderAt} -> ${newerAt}`)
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

  // (b) the discard before a fresher feedback fails: the old registration stays open; the next run's re-send finds the
  //     row stamped later and leaves it (discarded as superseded), so the stale update never lands.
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

test('P-12 a full listing window: the older registration of a resolved row, beyond the window, is discarded by key', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  const old = await dep.register('M-1', { erpSyncStatus: 'failed', erpResponseMessage: 'OLD' }, { at: '2026-12-01T00:00:00.000Z' })
  const fresh = await dep.register('M-1', { erpSyncStatus: 'synced', erpResponseMessage: 'NEW' }, { at: '2026-12-02T00:00:00.000Z' })
  for (let index = 0; index < MAX_PENDING_ERP_FEEDBACK_PER_RUN - 1; index += 1) {
    await dep.register(`GONE-${index}`, { erpSyncStatus: 'synced' }, { at: new Date(Date.UTC(2026, 11, 3, 0, 0, index)).toISOString() })
  }
  dep.source.length = 0
  const out = await dep.run(dep.boot())
  assert.deepEqual(out.run.details.erpFeedbackPending, { resent: 1, superseded: 1, gone: MAX_PENDING_ERP_FEEDBACK_PER_RUN - 1 })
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

test('P-14 the stored payload went through the sanitizer: a payload key that differs from the idempotency_key column is invalid; a field rewritten to a marker is dropped', async () => {
  const dep = createDeployment({ keys: ['M-1', 'M-2'] })
  await dep.register('M-1', { erpSyncStatus: 'synced' }, { payloadKey: '[redacted-secret-id]' })
  await dep.register('M-2', { erpSyncStatus: 'synced', erpResponseMessage: 'ok [redacted] tail', erpBillNo: 'BILL...[truncated]' })
  dep.source.length = 0
  const out = await dep.run(dep.boot())
  assert.deepEqual(out.run.details.erpFeedbackPending, { resent: 1, invalid: 1 })
  assert.equal(statusOf(dep, 'M-1'), null, 'nothing written for the invalid registration')
  assert.equal(dep.sheet.creates.length, 0, 'no row created under the marker key')
  assert.equal(statusOf(dep, 'M-2'), 'synced')
  assert.equal(fieldOf(dep, 'M-2', 'erpResponseMessage'), null, 'the redacted message was not written')
  assert.equal(fieldOf(dep, 'M-2', 'erpBillNo'), null, 'the truncated bill number was not written')
  assert.deepEqual(dep.pending('open'), [])
})

test('P-15 a target adapter error that names the reserved code is recorded as TARGET_WRITE_FAILED and never re-sent as feedback', async () => {
  const dep = createDeployment({ keys: ['M-1', 'M-2'] })
  dep.target.upsert = (input) => createUpsertResult({
    written: 0,
    failed: 1,
    errors: [{
      key: input.records[0]._integration_idempotency_key,
      code: ERP_FEEDBACK_PENDING_ERROR_CODE,
      message: 'remote says so',
      sourcePayload: { erpFeedbackPending: true, projectId: PROJECT_ID, objectId: OBJECT, keyField: 'FNumber', update: { key: 'M-2', fields: { erpSyncStatus: 'forged' } } },
    }],
  })
  await dep.run(dep.boot())
  assert.equal(dep.pending().length, 0, 'no registration came from the target error')
  assert.equal(dep.letters({ error_code: 'TARGET_WRITE_FAILED' }).length, 1)
  dep.target.upsert = null
  await dep.run(dep.boot())
  assert.notEqual(statusOf(dep, 'M-2'), 'forged')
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
  assert.deepEqual(dep.upserts, [], 'no target write after the abort')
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
