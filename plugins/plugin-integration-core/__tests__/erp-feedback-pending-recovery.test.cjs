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
//         runner's next run (no new source rows) re-sends the feedback only and closes it; the target saw ONE upsert
//   P-03  the same with failOnError ON (the writer throws; the rows travel on the error's details)
//   P-04  a partial batch: three rows, one exhausted — two written in the run, one registered, re-sent next run
//   P-05  still conflicted at the re-send: the registration stays open (no duplicate), and is re-sent by the run after
//   P-06  newest wins: two open registrations of one row — the older is closed unsent; a fresh feedback written for a
//         row closes its older registration, so a stale update never lands over a newer one
//   P-07  replayDeadLetter refuses a pending-feedback registration (it is not a source record: no target write)
//   P-08  re-sent only to the target it was registered against, only while feedback is enabled; never on a dry run
//   P-09  the machine column is never re-sent: the re-send goes through the same strip
// Values-free: every id below is synthetic.

const assert = require('node:assert/strict')
const path = require('node:path')

const LIB = path.join(__dirname, '..', 'lib')
const { createAdapterRegistry, createReadResult, createUpsertResult } = require(path.join(LIB, 'contracts.cjs'))
const { createPipelineRunner, ERP_FEEDBACK_PENDING_ERROR_CODE } = require(path.join(LIB, 'pipeline-runner.cjs'))
const { createDeadLetterStore } = require(path.join(LIB, 'dead-letter.cjs'))
const { createWatermarkStore } = require(path.join(LIB, 'watermark.cjs'))
const { createRunLogger } = require(path.join(LIB, 'run-log.cjs'))
const { createErpFeedbackWriter, FEEDBACK_FENCED_ATTEMPTS } = require(path.join(LIB, 'erp-feedback.cjs'))
const { MACHINE_WRITEBACK_FIELD_IDS } = require(path.join(LIB, 'stock-preparation-templates.cjs'))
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

assert.equal(FEEDBACK_FENCED_ATTEMPTS, 3, 'the scenarios below are written for three fenced attempts')
assert.equal(ERP_FEEDBACK_PENDING_ERROR_CODE, 'ERP_FEEDBACK_PENDING')

// ── an in-memory scoped db (the subset the stores use) ───────────────────────────────────────────────────────────
function createMockDb() {
  const tables = new Map()
  let tick = 0
  const rows = (table) => {
    if (!tables.has(table)) tables.set(table, [])
    return tables.get(table)
  }
  const matches = (row, where) => Object.entries(where || {}).every(([key, value]) => (
    value === null || value === undefined ? row[key] === null || row[key] === undefined : row[key] === value
  ))
  return {
    tables,
    rows,
    async selectOne(table, where) { return rows(table).find((row) => matches(row, where)) || null },
    async insertOne(table, row) {
      tick += 1
      const at = new Date(Date.UTC(2026, 11, 4, 0, 0, tick)).toISOString()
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
        out = out.slice().sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
      }
      if (Number.isInteger(options.limit)) out = out.slice(0, options.limit)
      return out
    },
  }
}

function createPipelineRegistry(getPipeline, db) {
  let nextRun = db.rows('integration_runs').length + 1
  return {
    async getPipeline() { return getPipeline() },
    async createPipelineRun(input) {
      const id = `run_${nextRun++}`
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
// `raceByKey[key] = n`: the next n fenced patches of that row each lose to a concurrent write-back (it stamps the machine
// column and bumps the version right before the patch is applied).
function createStagingSheet(keys) {
  const store = keys.map((key, index) => ({ id: `rec_${index + 1}`, sheetId: SHEET, version: 1, data: { [phys('FNumber')]: key, [phys(MACHINE)]: null } }))
  const raceByKey = {}
  const patches = []
  const records = {
    async queryRecords(input) {
      return store
        .filter((row) => row.sheetId === input.sheetId && Object.entries(input.filters || {}).every(([field, value]) => row.data[field] === value))
        .slice(0, input.limit || 1000)
        .map((row) => ({ id: row.id, version: row.version, data: { ...row.data } }))
    },
    async createRecord(input) {
      const row = { id: `rec_${store.length + 1}`, sheetId: input.sheetId, version: 1, data: { ...input.data } }
      store.push(row)
      return { id: row.id, version: row.version, data: { ...row.data } }
    },
    async patchRecord(input) {
      const row = store.find((item) => item.id === input.recordId && item.sheetId === input.sheetId)
      if (!row) throw new Error('record not found')
      patches.push(JSON.parse(JSON.stringify(input)))
      const key = row.data[phys('FNumber')]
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
    async findObjectSheet({ projectId, objectId }) { return projectId === PROJECT_ID && objectId === OBJECT ? { id: SHEET } : null },
    async resolveFieldIds(input) { return Object.fromEntries(input.fieldIds.map((id) => [id, `fld_${input.objectId}_${id}`])) },
  }
  const rowOf = (key) => {
    const row = store.find((item) => item.data[phys('FNumber')] === key)
    return row ? { ...row.data } : null
  }
  return { context: { api: { multitable: { provisioning, records } } }, store, raceByKey, patches, rowOf }
}

// The stock-prep namespace object is a machine-column target; the probe answers "not registered, not governed".
const NOT_REGISTERED = Object.freeze({ ok: true, governed: false, reason: null, registry: Object.freeze({ present: false }), marks: Object.freeze({ continuation: 0, openHold: 0, state: 0, execution: 0 }) })
const probe = Object.freeze({
  async probe() { return NOT_REGISTERED },
  async assertSheetWritable() { return NOT_REGISTERED },
  async registryBindingBySheet() { return null },
})

// ── one deployment: db + sheet + source + target persist across "restarts"; each boot builds a fresh runner ─────────
function createDeployment({ keys, failOnError = false, erpFeedback = {} }) {
  const db = createMockDb()
  const sheet = createStagingSheet(keys)
  const source = keys.map((key, index) => ({ code: key, revision: 'r1', qty: '2', name: `Part ${key}`, updatedAt: `2026-12-04T0${index}:00:00.000Z` }))
  const upserts = []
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
  function boot() {
    const adapterRegistry = createAdapterRegistry()
      .registerAdapter('mock-source', () => ({
        async testConnection() { return { ok: true } },
        async listObjects() { return [] },
        async getSchema() { return { fields: [] } },
        async read(input) {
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
    let tick = 0
    return createPipelineRunner({
      pipelineRegistry,
      externalSystemRegistry: {
        async getExternalSystem(input) { return systems[input.id] },
        async getExternalSystemForAdapter(input) { return systems[input.id] ? { ...systems[input.id], credentials: {} } : null },
      },
      adapterRegistry,
      deadLetterStore: createDeadLetterStore({ db, idGenerator: () => `dl_${db.rows('integration_dead_letters').length + 1}` }),
      watermarkStore: createWatermarkStore({ db }),
      runLogger: createRunLogger({ pipelineRegistry }),
      erpFeedbackWriter: createErpFeedbackWriter({ context: sheet.context, governedSheetProbe: probe, clock: () => '2026-12-04T08:00:00.000Z' }),
      clock: () => tick++ * 10,
    })
  }
  const letters = (where = {}) => db.rows('integration_dead_letters').filter((row) => Object.entries(where).every(([key, value]) => row[key] === value))
  const pending = (status) => letters({ error_code: ERP_FEEDBACK_PENDING_ERROR_CODE, ...(status ? { status } : {}) })
  const watermark = () => (db.rows('integration_watermarks')[0] || {}).watermark_value
  const run = (runner, extra = {}) => runner.runPipeline({ tenantId: TENANT, pipelineId: 'pipe_t77', mode: 'incremental', triggeredBy: 'schedule', ...extra })
  return {
    db, sheet, source, upserts, boot, letters, pending, watermark, run,
    setPipeline(next) { pipeline = next(pipeline) },
    get pipeline() { return pipeline },
  }
}

const statusOf = (dep, key) => (dep.sheet.rowOf(key) || {})[phys('erpSyncStatus')] ?? null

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
    assert.deepEqual(JSON.parse(JSON.stringify(letter.source_payload)), {
      erpFeedbackPending: true,
      projectId: PROJECT_ID,
      objectId: OBJECT,
      keyField: 'FNumber',
      update: {
        key: 'M-1',
        status: 'synced',
        source: 'result',
        fields: { erpSyncStatus: 'synced', erpExternalId: 'k3_M-1', erpBillNo: 'BILL-M-1', erpResponseCode: 'OK', erpResponseMessage: 'ERP write succeeded', lastSyncedAt: '2026-12-04T08:00:00.000Z' },
      },
    })
    assert.equal(dep.letters({ error_code: 'TARGET_WRITE_FAILED' }).length, 0, 'no target dead letter: the target write succeeded')

    // Restart: a fresh runner over the same db / sheet / target. No new source rows (the watermark moved past M-1).
    const second = await dep.run(dep.boot())
    assert.equal(second.run.status, 'succeeded')
    assert.equal(second.metrics.rowsRead, 0, 'the row was not read again')
    assert.deepEqual(second.run.details.erpFeedbackPending, { resent: 1 })
    assert.equal(statusOf(dep, 'M-1'), 'synced', 'the feedback landed')
    assert.equal(dep.sheet.rowOf('M-1')[phys('erpExternalId')], 'k3_M-1')
    assert.equal(dep.sheet.rowOf('M-1')[phys(MACHINE)], RACED_DATE, 'the write-back date stands')
    assert.equal(dep.pending('open').length, 0)
    const [closed] = dep.pending('replayed')
    assert.equal(closed.last_replay_run_id, second.run.id)
    assert.equal(closed.retry_count, 1)
    assert.deepEqual(dep.upserts, ['M-1'], 'the target write happened exactly once')

    // A third run has nothing left to re-send.
    const third = await dep.run(dep.boot())
    assert.equal(third.run.details.erpFeedbackPending, undefined)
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

test('P-06 newest wins: of two open registrations of a row only the newer is re-sent (the older is closed unsent); a fresh feedback written for a row closes its older registration', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  const store = createDeadLetterStore({ db: dep.db, idGenerator: () => `dl_manual_${dep.db.rows('integration_dead_letters').length + 1}` })
  const register = (fields) => store.createDeadLetter({
    tenantId: TENANT, runId: 'run_old', pipelineId: 'pipe_t77', idempotencyKey: 'M-1', errorCode: ERP_FEEDBACK_PENDING_ERROR_CODE, errorMessage: 'pending',
    sourcePayload: { erpFeedbackPending: true, projectId: PROJECT_ID, objectId: OBJECT, keyField: 'FNumber', update: { key: 'M-1', fields } },
  })
  const older = await register({ erpSyncStatus: 'failed', erpResponseMessage: 'old' })
  const newer = await register({ erpSyncStatus: 'synced', erpResponseMessage: 'new' })
  // The source has M-1 too, but its feedback for this run is "failed" in the newest registration's place: make the
  // source empty so only the re-send writes.
  dep.source.length = 0
  const out = await dep.run(dep.boot())
  assert.deepEqual(out.run.details.erpFeedbackPending, { resent: 1, superseded: 1 })
  assert.equal(dep.sheet.rowOf('M-1')[phys('erpResponseMessage')], 'new', 'the newer update landed')
  assert.equal(dep.sheet.patches.filter((patch) => patch.changes[phys('erpResponseMessage')] === 'old').length, 0, 'the older update was never sent')
  assert.deepEqual(dep.pending('open'), [])
  assert.deepEqual(dep.pending('replayed').map((row) => row.id).sort(), [older.id, newer.id].sort())

  // A fresh feedback written for a row closes its (still open, still conflicting) older registration.
  const dep2 = createDeployment({ keys: ['M-1'] })
  dep2.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS
  await dep2.run(dep2.boot()) // registers M-1
  dep2.sheet.raceByKey['M-1'] = FEEDBACK_FENCED_ATTEMPTS // the re-send in the next run conflicts again ...
  dep2.source[0].updatedAt = '2026-12-04T09:00:00.000Z' // ... and the same row comes again from the source
  dep2.source[0].name = 'Part M-1 v2'
  const out2 = await dep2.run(dep2.boot())
  assert.deepEqual(out2.run.details.erpFeedbackPending, { stillPending: 1, superseded: 1, reasons: ['ERP_FEEDBACK_VERSION_CONFLICT'] })
  assert.equal(statusOf(dep2, 'M-1'), 'synced', 'the fresh feedback landed')
  assert.equal(dep2.pending('open').length, 0, 'the stale registration is closed, not left to land later')
  const out3 = await dep2.run(dep2.boot())
  assert.equal(out3.run.details.erpFeedbackPending, undefined, 'nothing left to re-send')
  assert.deepEqual(dep2.upserts, ['M-1', 'M-1'], 'the second upsert is the source row that changed, not a re-send')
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
  dep.setPipeline((p) => ({ ...p, options: { ...p.options, erpFeedback: { ...p.options.erpFeedback, enabled: false } } }))
  const disabled = await dep.run(dep.boot())
  assert.deepEqual(disabled.run.details.erpFeedbackPending, { skipped: 1, reasons: ['ERP_FEEDBACK_DISABLED'] })
  dep.setPipeline((p) => ({ ...p, options: { ...p.options, erpFeedback: { ...p.options.erpFeedback, enabled: true, keyField: 'FName' } } }))
  const moved = await dep.run(dep.boot())
  assert.deepEqual(moved.run.details.erpFeedbackPending, { skipped: 1, reasons: ['ERP_FEEDBACK_PENDING_TARGET_CHANGED'] })
  assert.equal(statusOf(dep, 'M-1'), null, 'nothing re-sent to a target the pipeline no longer names')
  assert.equal(dep.pending('open').length, 1, 'kept open')

  dep.setPipeline(() => original)
  const back = await dep.run(dep.boot())
  assert.deepEqual(back.run.details.erpFeedbackPending, { resent: 1 })
  assert.equal(statusOf(dep, 'M-1'), 'synced')
})

test('P-09 the machine column is never re-sent: a registration whose update names it is stripped like a first send', async () => {
  const dep = createDeployment({ keys: ['M-1'] })
  const store = createDeadLetterStore({ db: dep.db, idGenerator: () => 'dl_machine' })
  await store.createDeadLetter({
    tenantId: TENANT, runId: 'run_old', pipelineId: 'pipe_t77', idempotencyKey: 'M-1', errorCode: ERP_FEEDBACK_PENDING_ERROR_CODE, errorMessage: 'pending',
    sourcePayload: { erpFeedbackPending: true, projectId: PROJECT_ID, objectId: OBJECT, keyField: 'FNumber', update: { key: 'M-1', fields: { erpSyncStatus: 'synced', [MACHINE]: '1999-01-01', [phys(MACHINE)]: '1999-01-01' } } },
  })
  dep.source.length = 0
  const out = await dep.run(dep.boot())
  assert.deepEqual(out.run.details.erpFeedbackPending, { resent: 1 })
  assert.equal(statusOf(dep, 'M-1'), 'synced')
  assert.equal(dep.sheet.rowOf('M-1')[phys(MACHINE)], null, 'no date planted')
  for (const patch of dep.sheet.patches) {
    assert.equal(Object.prototype.hasOwnProperty.call(patch.changes, phys(MACHINE)), false)
    assert.equal(Object.prototype.hasOwnProperty.call(patch.changes, MACHINE), false)
    assert.equal(typeof patch.expectedVersion, 'number', 'the re-send is fenced')
  }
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
