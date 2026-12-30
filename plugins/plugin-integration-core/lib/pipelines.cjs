'use strict'

// ---------------------------------------------------------------------------
// Pipeline registry - plugin-integration-core
//
// Stores pipeline definitions and optional field mappings. This is definition
// state only: no external adapter calls, no run execution, no credential reads.
// ---------------------------------------------------------------------------

const crypto = require('node:crypto')

const { pinLockProtocolIsolation } = require('./external-system-pointer-lock.cjs')
const { assertPipelineSheetsOfTenant, crossOrgReference, requiresOrganization } = require('./multitable-sheet-org.cjs')

const PIPELINES_TABLE = 'integration_pipelines'
const FIELD_MAPPINGS_TABLE = 'integration_field_mappings'
const EXTERNAL_SYSTEMS_TABLE = 'integration_external_systems'
const RUNS_TABLE = 'integration_runs'
// DF-N2-2c: read-only by-row provenance timeline. The view is created by migration 060
// (DF-N2-2a); this layer only SELECTs from it (no write). The entry field list is the
// single source of truth, triple-locked: PROVENANCE_TIMELINE_ENTRY_FIELDS ↔
// rowToProvenanceEntry's keys ↔ OpenAPI ProvenanceTimelineEntry.required (parity test).
const PROVENANCE_VIEW = 'integration_provenance_by_row'
const PROVENANCE_TIMELINE_ENTRY_FIELDS = Object.freeze([
  'runId', 'pipelineId', 'rowId', 'eventType', 'at', 'attrs', 'eventIndex', 'runStatus', 'runMode', 'runCreatedAt',
])
const VALID_MODES = new Set(['incremental', 'full', 'manual'])
const VALID_RUN_MODES = new Set(['incremental', 'full', 'manual', 'replay'])
const VALID_STATUSES = new Set(['draft', 'active', 'paused', 'disabled'])
const VALID_RUN_STATUSES = new Set(['pending', 'running', 'succeeded', 'partial', 'failed', 'cancelled'])
// R-69 1b-i (ADR adr-automation-pipeline-bridge-20261103 §2 ⑧): `'automation'` is a WORD ONLY — the run
// a multitable automation rule starts through the governed entry (1b-ii). No producer exists yet;
// `integration_runs.triggered_by` has no CHECK (057 only comments it), so no migration accompanies it.
const VALID_TRIGGERS = new Set(['cron', 'manual', 'api', 'replay', 'automation'])
const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'partial', 'failed', 'cancelled'])
const SOURCE_ROLES = new Set(['source', 'bidirectional'])
const TARGET_ROLES = new Set(['target', 'bidirectional'])
const RUNNING_RUN_UNIQUE_INDEX = 'uniq_integration_runs_one_running_per_pipeline'
// Q4a: by-run provenance page size. Server-held, not caller-tunable beyond the cap — a single
// run's event array is bounded by what the runner wrote, and an unbounded read would let one
// request materialize the whole view page for a pathological run.
const PROVENANCE_BY_RUN_LIMIT_DEFAULT = 200
const PROVENANCE_BY_RUN_LIMIT_MAX = 1000
// f-prov200: the by-run page cursor is the `eventIndex` of the last event the previous page
// returned, as a decimal string. event_index is the view's WITH ORDINALITY over ONE run's
// provenance_events array, so within (tenant, workspace, run) it is unique and strictly
// increasing — a keyset on it cannot skip or repeat an event the way an offset past a cap can.
const PROVENANCE_BY_RUN_CURSOR_PATTERN = /^[0-9]{1,15}$/

class PipelineValidationError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'PipelineValidationError'
    this.details = details
  }
}

class PipelineNotFoundError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'PipelineNotFoundError'
    this.details = details
  }
}

class PipelineConflictError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'PipelineConflictError'
    this.details = details
  }
}

function requiredString(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new PipelineValidationError(`${field} is required`, { field })
  }
  return value.trim()
}

function optionalString(value, field) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') {
    throw new PipelineValidationError(`${field} must be a string`, { field })
  }
  return value.trim() || null
}

function normalizeWorkspaceId(value) {
  const normalized = optionalString(value, 'workspaceId')
  return normalized === '' ? null : normalized
}

function jsonObject(value, field, fallback = {}) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new PipelineValidationError(`${field} must be an object`, { field })
  }
  return { ...value }
}

function jsonArray(value, field, fallback = []) {
  if (value === undefined || value === null) return fallback.slice()
  if (!Array.isArray(value)) {
    throw new PipelineValidationError(`${field} must be an array`, { field })
  }
  return value.slice()
}

function nonNegativeInteger(value, field, fallback = 0) {
  if (value === undefined || value === null) return fallback
  const numeric = Number(value)
  if (!Number.isInteger(numeric) || numeric < 0) {
    throw new PipelineValidationError(`${field} must be a non-negative integer`, { field })
  }
  return numeric
}

function optionalJson(value, field) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'object') {
    throw new PipelineValidationError(`${field} must be JSON-compatible`, { field })
  }
  return Array.isArray(value) ? value.slice() : { ...value }
}

function jsonbParam(value) {
  return JSON.stringify(value)
}

function parseJsonbValue(value, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

function validateIsoTimestamp(value, field) {
  if (value === undefined || value === null || value === '') return null
  const text = requiredString(value, field)
  if (Number.isNaN(Date.parse(text))) {
    throw new PipelineValidationError(`${field} must be an ISO timestamp`, { field })
  }
  return text
}

function scopeWhere({ tenantId, workspaceId }) {
  return {
    tenant_id: tenantId,
    workspace_id: workspaceId ?? null,
  }
}

function normalizePipelineInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new PipelineValidationError('input must be an object')
  }

  const mode = input.mode === undefined ? 'incremental' : requiredString(input.mode, 'mode')
  if (!VALID_MODES.has(mode)) {
    throw new PipelineValidationError(`mode must be one of ${Array.from(VALID_MODES).join(', ')}`, { field: 'mode' })
  }

  const status = input.status === undefined ? 'draft' : requiredString(input.status, 'status')
  if (!VALID_STATUSES.has(status)) {
    throw new PipelineValidationError(`status must be one of ${Array.from(VALID_STATUSES).join(', ')}`, { field: 'status' })
  }

  const fieldMappings = input.fieldMappings === undefined
    ? undefined
    : normalizeFieldMappings(input.fieldMappings)

  return {
    id: optionalString(input.id, 'id'),
    tenantId: requiredString(input.tenantId, 'tenantId'),
    workspaceId: normalizeWorkspaceId(input.workspaceId),
    projectId: optionalString(input.projectId, 'projectId'),
    name: requiredString(input.name, 'name'),
    description: optionalString(input.description, 'description'),
    sourceSystemId: requiredString(input.sourceSystemId, 'sourceSystemId'),
    sourceObject: requiredString(input.sourceObject, 'sourceObject'),
    targetSystemId: requiredString(input.targetSystemId, 'targetSystemId'),
    targetObject: requiredString(input.targetObject, 'targetObject'),
    stagingSheetId: optionalString(input.stagingSheetId, 'stagingSheetId'),
    mode,
    idempotencyKeyFields: jsonArray(input.idempotencyKeyFields, 'idempotencyKeyFields'),
    options: jsonObject(input.options, 'options'),
    status,
    createdBy: optionalString(input.createdBy, 'createdBy'),
    fieldMappings,
  }
}

function normalizeFieldMappings(value) {
  if (!Array.isArray(value)) {
    throw new PipelineValidationError('fieldMappings must be an array', { field: 'fieldMappings' })
  }
  return value.map((mapping, index) => {
    if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
      throw new PipelineValidationError(`fieldMappings[${index}] must be an object`, { field: 'fieldMappings' })
    }
    const sortOrder = mapping.sortOrder === undefined ? index : Number(mapping.sortOrder)
    if (!Number.isInteger(sortOrder) || sortOrder < 0) {
      throw new PipelineValidationError(`fieldMappings[${index}].sortOrder must be a non-negative integer`, { field: 'sortOrder' })
    }
    return {
      id: optionalString(mapping.id, `fieldMappings[${index}].id`),
      sourceField: requiredString(mapping.sourceField, `fieldMappings[${index}].sourceField`),
      targetField: requiredString(mapping.targetField, `fieldMappings[${index}].targetField`),
      transform: optionalJson(mapping.transform, `fieldMappings[${index}].transform`),
      validation: mapping.validation === undefined || mapping.validation === null
        ? null
        : jsonArray(mapping.validation, `fieldMappings[${index}].validation`),
      defaultValue: mapping.defaultValue === undefined ? null : mapping.defaultValue,
      sortOrder,
    }
  })
}

function normalizeCreateRunInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new PipelineValidationError('input must be an object')
  }

  const mode = input.mode === undefined ? 'manual' : requiredString(input.mode, 'mode')
  if (!VALID_RUN_MODES.has(mode)) {
    throw new PipelineValidationError(`mode must be one of ${Array.from(VALID_RUN_MODES).join(', ')}`, { field: 'mode' })
  }
  const triggeredBy = input.triggeredBy === undefined ? 'manual' : requiredString(input.triggeredBy, 'triggeredBy')
  if (!VALID_TRIGGERS.has(triggeredBy)) {
    throw new PipelineValidationError(`triggeredBy must be one of ${Array.from(VALID_TRIGGERS).join(', ')}`, { field: 'triggeredBy' })
  }
  const status = input.status === undefined ? 'pending' : requiredString(input.status, 'status')
  if (!VALID_RUN_STATUSES.has(status)) {
    throw new PipelineValidationError(`status must be one of ${Array.from(VALID_RUN_STATUSES).join(', ')}`, { field: 'status' })
  }

  return {
    id: optionalString(input.id, 'id'),
    tenantId: requiredString(input.tenantId, 'tenantId'),
    workspaceId: normalizeWorkspaceId(input.workspaceId),
    pipelineId: requiredString(input.pipelineId, 'pipelineId'),
    mode,
    triggeredBy,
    status,
    rowsRead: nonNegativeInteger(input.rowsRead, 'rowsRead'),
    rowsCleaned: nonNegativeInteger(input.rowsCleaned, 'rowsCleaned'),
    rowsWritten: nonNegativeInteger(input.rowsWritten, 'rowsWritten'),
    rowsFailed: nonNegativeInteger(input.rowsFailed, 'rowsFailed'),
    startedAt: validateIsoTimestamp(input.startedAt, 'startedAt'),
    finishedAt: validateIsoTimestamp(input.finishedAt, 'finishedAt'),
    durationMs: input.durationMs === undefined || input.durationMs === null ? null : nonNegativeInteger(input.durationMs, 'durationMs'),
    errorSummary: optionalString(input.errorSummary, 'errorSummary'),
    details: jsonObject(input.details, 'details'),
  }
}

function normalizeUpdateRunInput(input, now) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new PipelineValidationError('input must be an object')
  }
  const status = requiredString(input.status, 'status')
  if (!VALID_RUN_STATUSES.has(status)) {
    throw new PipelineValidationError(`status must be one of ${Array.from(VALID_RUN_STATUSES).join(', ')}`, { field: 'status' })
  }

  const startedAt = validateIsoTimestamp(input.startedAt, 'startedAt')
  const finishedAt = validateIsoTimestamp(input.finishedAt, 'finishedAt') || (TERMINAL_RUN_STATUSES.has(status) ? now() : null)
  const set = {
    status,
    rows_read: nonNegativeInteger(input.rowsRead, 'rowsRead', undefined),
    rows_cleaned: nonNegativeInteger(input.rowsCleaned, 'rowsCleaned', undefined),
    rows_written: nonNegativeInteger(input.rowsWritten, 'rowsWritten', undefined),
    rows_failed: nonNegativeInteger(input.rowsFailed, 'rowsFailed', undefined),
    started_at: startedAt,
    finished_at: finishedAt,
    duration_ms: input.durationMs === undefined || input.durationMs === null ? null : nonNegativeInteger(input.durationMs, 'durationMs'),
    error_summary: optionalString(input.errorSummary, 'errorSummary'),
    details: input.details === undefined ? undefined : jsonbParam(jsonObject(input.details, 'details')),
    // DF-N2-2b: persist per-row provenance to the integration_runs.provenance_events
    // JSONB column (added by migration 060). The array is already normalized + redacted
    // upstream in run-log.finishRun; this layer only serializes it. When absent, the
    // undefined-cleanup below leaves the column at its '[]' default (no overwrite).
    provenance_events: Array.isArray(input.provenanceEvents) ? jsonbParam(input.provenanceEvents) : undefined,
  }
  for (const key of Object.keys(set)) {
    if (set[key] === undefined || set[key] === null) delete set[key]
  }
  return {
    tenantId: requiredString(input.tenantId, 'tenantId'),
    workspaceId: normalizeWorkspaceId(input.workspaceId),
    id: requiredString(input.id, 'id'),
    set,
  }
}

function rowToPipeline(row, fieldMappings) {
  if (!row) return null
  const result = {
    id: row.id,
    tenantId: row.tenant_id,
    workspaceId: row.workspace_id ?? null,
    projectId: row.project_id ?? null,
    name: row.name,
    description: row.description ?? null,
    sourceSystemId: row.source_system_id,
    sourceObject: row.source_object,
    targetSystemId: row.target_system_id,
    targetObject: row.target_object,
    stagingSheetId: row.staging_sheet_id ?? null,
    mode: row.mode,
    idempotencyKeyFields: parseJsonbValue(row.idempotency_key_fields, []),
    options: parseJsonbValue(row.options, {}),
    status: row.status,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
  }
  if (fieldMappings !== undefined) result.fieldMappings = fieldMappings
  return result
}

function rowToFieldMapping(row) {
  return {
    id: row.id,
    pipelineId: row.pipeline_id,
    sourceField: row.source_field,
    targetField: row.target_field,
    transform: parseJsonbValue(row.transform, null),
    validation: parseJsonbValue(row.validation, null),
    defaultValue: parseJsonbValue(row.default_value, null),
    sortOrder: row.sort_order ?? 0,
    createdAt: row.created_at ?? null,
  }
}

function rowToPipelineRun(row) {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    workspaceId: row.workspace_id ?? null,
    pipelineId: row.pipeline_id,
    mode: row.mode,
    triggeredBy: row.triggered_by,
    status: row.status,
    rowsRead: row.rows_read ?? 0,
    rowsCleaned: row.rows_cleaned ?? 0,
    rowsWritten: row.rows_written ?? 0,
    rowsFailed: row.rows_failed ?? 0,
    startedAt: row.started_at ?? null,
    finishedAt: row.finished_at ?? null,
    durationMs: row.duration_ms ?? null,
    errorSummary: row.error_summary ?? null,
    details: parseJsonbValue(row.details, {}),
    createdAt: row.created_at ?? null,
  }
}

// DF-N2-2c: project an integration_provenance_by_row view row → the read-route timeline
// entry. attrs were already redacted at write (DF-N2-2b scrub gate); the read path does
// NOT re-redact (persistence boundary = security boundary). Keys MUST stay in lockstep
// with PROVENANCE_TIMELINE_ENTRY_FIELDS + OpenAPI ProvenanceTimelineEntry.required.
function rowToProvenanceEntry(row) {
  return {
    runId: row.run_id,
    pipelineId: row.pipeline_id,
    rowId: row.row_id,
    eventType: row.event_type,
    at: row.event_at,
    attrs: parseJsonbValue(row.attrs, {}),
    eventIndex: Number(row.event_index),
    runStatus: row.run_status,
    runMode: row.run_mode,
    runCreatedAt: row.run_created_at,
  }
}

function normalizeProvenanceWindowBound(value, field) {
  if (value === undefined || value === null || value === '') return null
  const ms = Date.parse(value)
  if (Number.isNaN(ms)) {
    throw new PipelineValidationError(`${field} must be an ISO date-time`, { field })
  }
  return value
}

// Q4a: a caller-supplied limit is clamped to [1, PROVENANCE_BY_RUN_LIMIT_MAX]; anything that is
// not a positive integer (undefined, 0, -1, '50', NaN) falls back to the default rather than
// being rejected — same "silently ignore a junk page size" convention the list routes use.
function normalizeProvenanceRunLimit(value) {
  if (!Number.isInteger(value) || value <= 0) return PROVENANCE_BY_RUN_LIMIT_DEFAULT
  return Math.min(value, PROVENANCE_BY_RUN_LIMIT_MAX)
}

// f-prov200: absent/empty cursor = first page (null). Anything else must be a non-negative
// integer — as the decimal string the previous page handed out, or a safe integer from an
// in-process caller. Unlike the limit, a junk cursor is REJECTED rather than ignored: silently
// restarting from the first page would hand a "load more" caller events it already has.
function normalizeProvenanceRunCursor(value) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  if (typeof value === 'string' && PROVENANCE_BY_RUN_CURSOR_PATTERN.test(value)) {
    const parsed = Number(value)
    if (Number.isSafeInteger(parsed)) return parsed
  }
  throw new PipelineValidationError('cursor must be a non-negative integer string', { field: 'cursor' })
}

function compareProvenanceEntries(a, b) {
  const am = Date.parse(a.runCreatedAt)
  const bm = Date.parse(b.runCreatedAt)
  if (!Number.isNaN(am) && !Number.isNaN(bm) && am !== bm) return am - bm
  return (a.eventIndex || 0) - (b.eventIndex || 0)
}

function unwrapRows(result) {
  return Array.isArray(result) ? result : result?.rows ?? []
}

function pipelineRunLockKey(input) {
  return `${input.tenantId}\u0000${input.workspaceId || ''}\u0000${input.pipelineId}`
}

function uniqueViolationMetadata(error) {
  let current = error
  while (current && typeof current === 'object') {
    if (current.code === '23505') {
      return {
        constraint: current.constraint,
        message: current.message || '',
        detail: current.detail || '',
      }
    }
    current = current.cause
  }
  return null
}

function isRunningRunUniqueViolation(error) {
  const meta = uniqueViolationMetadata(error)
  if (!meta) return false
  const text = `${meta.constraint || ''}\n${meta.message}\n${meta.detail}`
  return text.includes(RUNNING_RUN_UNIQUE_INDEX)
}

async function selectPipeline(db, input) {
  if (input.id) {
    return db.selectOne(PIPELINES_TABLE, {
      ...scopeWhere(input),
      id: input.id,
    })
  }
  return db.selectOne(PIPELINES_TABLE, {
    ...scopeWhere(input),
    name: input.name,
  })
}

async function conflictFromRunningRun(db, normalized, details = {}) {
  const runningRows = unwrapRows(await db.select(RUNS_TABLE, {
    where: {
      ...scopeWhere(normalized),
      pipeline_id: normalized.pipelineId,
      status: 'running',
    },
    limit: 1,
  }))
  return new PipelineConflictError('pipeline already has a run in progress', {
    pipelineId: normalized.pipelineId,
    runningRunId: runningRows[0]?.id || null,
    ...details,
  })
}

// The endpoint check is also the WRITER'S HALF of the external-system delete lock protocol
// (`external-system-pointer-lock.cjs`): the row is read `FOR KEY SHARE` on the caller's transaction
// handle, so a concurrent `deleteExternalSystem` (which holds FOR UPDATE for its whole
// count-then-delete) makes this read WAIT; when it resumes the row is gone and the pipeline write
// refuses as the SAME values-free PipelineValidationError it always raised for a missing endpoint —
// instead of reaching the INSERT and dying on 057's foreign key as a bare 23503. Conversely a delete
// that arrives while this KEY SHARE is held waits for this transaction to commit, then counts the
// pipeline and refuses 409. Only meaningful because `upsertPipeline` and `instantiateTemplate` run
// this INSIDE `db.transaction`; a helper that cannot lock is refused rather than degraded to the
// unprotected `selectOne` this replaces. LOCK ORDER: source system, target system, pipeline row,
// field mappings — KEY SHARE is compatible with KEY SHARE, so two pipeline writers naming the same
// two systems in opposite orders cannot deadlock. ISOLATION: this check cannot pin the level itself —
// `SET TRANSACTION` must be a transaction's FIRST statement and `instantiateTemplate` reads its
// name clash before calling `writePipelineRow` — so BOTH transaction openers pin READ COMMITTED as
// their first statement (`upsertPipeline` below, `integration-templates.cjs` instantiateTemplate).
async function requireExternalSystem(db, normalized, systemId, expectedRoles, field, sheetAuthority) {
  if (!db || typeof db.selectOneForKeyShare !== 'function') {
    throw new Error('pipelines: transaction handle with selectOneForKeyShare is required to write a pipeline (external-system delete lock protocol)')
  }
  const row = await db.selectOneForKeyShare(EXTERNAL_SYSTEMS_TABLE, {
    ...scopeWhere(normalized),
    id: systemId,
  })
  if (!row) {
    if (requiresOrganization(sheetAuthority)) throw crossOrgReference()
    throw new PipelineValidationError(`${field} does not exist in this tenant/workspace`, { field, systemId })
  }
  if (!expectedRoles.has(row.role)) {
    throw new PipelineValidationError(`${field} role must be one of ${Array.from(expectedRoles).join(', ')}`, {
      field,
      systemId,
      role: row.role,
    })
  }
  return row
}

async function replaceFieldMappings(db, pipelineId, mappings, idGenerator) {
  await db.deleteRows(FIELD_MAPPINGS_TABLE, { pipeline_id: pipelineId })
  if (!mappings || mappings.length === 0) return []

  const rows = mappings.map((mapping) => ({
    id: mapping.id || idGenerator(),
    pipeline_id: pipelineId,
    source_field: mapping.sourceField,
    target_field: mapping.targetField,
    transform: mapping.transform === null ? null : jsonbParam(mapping.transform),
    validation: mapping.validation === null ? null : jsonbParam(mapping.validation),
    default_value: mapping.defaultValue === null ? null : jsonbParam(mapping.defaultValue),
    sort_order: mapping.sortOrder,
  }))
  return unwrapRows(await db.insertMany(FIELD_MAPPINGS_TABLE, rows)).map(rowToFieldMapping)
}

async function loadFieldMappings(db, pipelineId) {
  const rows = unwrapRows(await db.select(FIELD_MAPPINGS_TABLE, {
    where: { pipeline_id: pipelineId },
    orderBy: ['sort_order', 'ASC'],
    limit: 10000,
  }))
  return rows.map(rowToFieldMapping)
}

// S3-2: the tx-aware pipeline write (system check + pipeline insert/update + field-mappings),
// extracted to module level so BOTH upsertPipeline and template instantiation share ONE
// pipeline-write path (no row-builder drift). Runs on the caller's scopedDb, so a caller can
// wrap it in a single db.transaction for all-or-nothing.
async function writePipelineRow(scopedDb, normalized, idGenerator, sheetAuthority) {
  const source = await requireExternalSystem(scopedDb, normalized, normalized.sourceSystemId, SOURCE_ROLES, 'sourceSystemId', sheetAuthority)
  const target = await requireExternalSystem(scopedDb, normalized, normalized.targetSystemId, TARGET_ROLES, 'targetSystemId', sheetAuthority)
  const existing = await selectPipeline(scopedDb, normalized)
  await assertPipelineSheetsOfTenant(sheetAuthority, normalized.tenantId, {
    source, target, stagingSheetId: normalized.stagingSheetId, storedStagingSheetId: existing?.staging_sheet_id,
  })

  const baseRow = {
    tenant_id: normalized.tenantId,
    workspace_id: normalized.workspaceId,
    project_id: normalized.projectId,
    name: normalized.name,
    description: normalized.description,
    source_system_id: normalized.sourceSystemId,
    source_object: normalized.sourceObject,
    target_system_id: normalized.targetSystemId,
    target_object: normalized.targetObject,
    staging_sheet_id: normalized.stagingSheetId,
    mode: normalized.mode,
    idempotency_key_fields: jsonbParam(normalized.idempotencyKeyFields),
    options: jsonbParam(normalized.options),
    status: normalized.status,
  }

  let row
  if (existing) {
    const updateRow = { ...baseRow }
    const rows = unwrapRows(await scopedDb.updateRow(PIPELINES_TABLE, updateRow, {
      ...scopeWhere(normalized),
      id: existing.id,
    }))
    row = rows[0] || { ...existing, ...updateRow }
  } else {
    const insertRow = {
      id: normalized.id || idGenerator(),
      ...baseRow,
      created_by: normalized.createdBy,
    }
    const rows = unwrapRows(await scopedDb.insertOne(PIPELINES_TABLE, insertRow))
    row = rows[0] || insertRow
  }

  let fieldMappings
  if (normalized.fieldMappings !== undefined) {
    fieldMappings = await replaceFieldMappings(scopedDb, row.id, normalized.fieldMappings, idGenerator)
  }
  return rowToPipeline(row, fieldMappings)
}

function createPipelineRegistry({ db, idGenerator = crypto.randomUUID, sheetAuthority } = {}) {
  if (!db || typeof db.selectOne !== 'function' || typeof db.insertOne !== 'function' || typeof db.updateRow !== 'function' || typeof db.select !== 'function') {
    throw new Error('createPipelineRegistry: scoped db helper is required')
  }
  const runLocks = new Map()

  async function withPipelineRunLock(key, task) {
    const previous = runLocks.get(key) || Promise.resolve()
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const tail = previous.catch(() => undefined).then(() => gate)
    runLocks.set(key, tail)

    await previous.catch(() => undefined)
    try {
      return await task()
    } finally {
      release()
      if (runLocks.get(key) === tail) {
        runLocks.delete(key)
      }
    }
  }

  async function upsertPipeline(input) {
    const normalized = normalizePipelineInput(input)

    // READ COMMITTED is pinned as the transaction's FIRST statement (the lock protocol's isolation
    // premise, enforced — see `external-system-pointer-lock.cjs`), then the KEY SHARE endpoint checks.
    const write = async (scopedDb) => {
      await pinLockProtocolIsolation(scopedDb)
      return writePipelineRow(scopedDb, normalized, idGenerator, sheetAuthority)
    }

    // ALWAYS one transaction, not only when field mappings ride along: the endpoint check inside
    // `writePipelineRow` takes KEY SHARE on both external systems, and a lock taken in autocommit is
    // released at statement end — which would leave the INSERT/UPDATE one statement later exactly as
    // unprotected as before. A helper without `transaction` is refused rather than written around.
    if (typeof db.transaction !== 'function') {
      throw new Error('createPipelineRegistry: db.transaction is required to write a pipeline (external-system delete lock protocol)')
    }
    return db.transaction(write)
  }

  async function getPipeline(input) {
    const tenantId = requiredString(input?.tenantId, 'tenantId')
    const workspaceId = normalizeWorkspaceId(input?.workspaceId)
    const id = requiredString(input?.id, 'id')
    const row = await db.selectOne(PIPELINES_TABLE, {
      tenant_id: tenantId,
      workspace_id: workspaceId,
      id,
    })
    if (!row) {
      throw new PipelineNotFoundError('pipeline not found', { id, tenantId, workspaceId })
    }
    const includeFieldMappings = input?.includeFieldMappings !== false
    const fieldMappings = includeFieldMappings ? await loadFieldMappings(db, row.id) : undefined
    return rowToPipeline(row, fieldMappings)
  }

  async function listPipelines(input = {}) {
    const tenantId = requiredString(input.tenantId, 'tenantId')
    const workspaceId = normalizeWorkspaceId(input.workspaceId)
    const where = scopeWhere({ tenantId, workspaceId })
    if (input.status) {
      const status = requiredString(input.status, 'status')
      if (!VALID_STATUSES.has(status)) {
        throw new PipelineValidationError(`status must be one of ${Array.from(VALID_STATUSES).join(', ')}`, { field: 'status' })
      }
      where.status = status
    }
    if (input.sourceSystemId) where.source_system_id = requiredString(input.sourceSystemId, 'sourceSystemId')
    if (input.targetSystemId) where.target_system_id = requiredString(input.targetSystemId, 'targetSystemId')

    const rows = unwrapRows(await db.select(PIPELINES_TABLE, {
      where,
      orderBy: ['created_at', 'DESC'],
      limit: input.limit,
      offset: input.offset,
    }))
    return rows.map(row => rowToPipeline(row))
  }

  async function createPipelineRun(input) {
    const normalized = normalizeCreateRunInput(input)
    return withPipelineRunLock(pipelineRunLockKey(normalized), async () => {
      const pipeline = await db.selectOne(PIPELINES_TABLE, {
        ...scopeWhere(normalized),
        id: normalized.pipelineId,
      })
      if (!pipeline) {
        throw new PipelineNotFoundError('pipeline not found', {
          id: normalized.pipelineId,
          tenantId: normalized.tenantId,
          workspaceId: normalized.workspaceId,
        })
      }
      if (pipeline.status === 'disabled') {
        throw new PipelineValidationError('disabled pipeline cannot create runs', {
          pipelineId: normalized.pipelineId,
          status: pipeline.status,
        })
      }
      // Reject concurrent runs early for a friendly error. The DB partial unique
      // index remains the authoritative cross-process guard for true races.
      const runningRows = unwrapRows(await db.select(RUNS_TABLE, {
        where: {
          ...scopeWhere(normalized),
          pipeline_id: normalized.pipelineId,
          status: 'running',
        },
        limit: 1,
      }))
      if (runningRows.length > 0) {
        throw new PipelineConflictError('pipeline already has a run in progress', {
          pipelineId: normalized.pipelineId,
          runningRunId: runningRows[0].id,
        })
      }
      const insertRow = {
        id: normalized.id || idGenerator(),
        tenant_id: normalized.tenantId,
        workspace_id: normalized.workspaceId,
        pipeline_id: normalized.pipelineId,
        mode: normalized.mode,
        triggered_by: normalized.triggeredBy,
        status: normalized.status,
        rows_read: normalized.rowsRead,
        rows_cleaned: normalized.rowsCleaned,
        rows_written: normalized.rowsWritten,
        rows_failed: normalized.rowsFailed,
        started_at: normalized.startedAt,
        finished_at: normalized.finishedAt,
        duration_ms: normalized.durationMs,
        error_summary: normalized.errorSummary,
        details: jsonbParam(normalized.details),
      }
      try {
        const rows = unwrapRows(await db.insertOne(RUNS_TABLE, insertRow))
        return rowToPipelineRun(rows[0] || insertRow)
      } catch (error) {
        if (isRunningRunUniqueViolation(error)) {
          throw await conflictFromRunningRun(db, normalized, { constraint: RUNNING_RUN_UNIQUE_INDEX })
        }
        throw error
      }
    })
  }

  async function updatePipelineRun(input) {
    const normalized = normalizeUpdateRunInput(input, () => new Date().toISOString())
    const rows = unwrapRows(await db.updateRow(RUNS_TABLE, normalized.set, {
      tenant_id: normalized.tenantId,
      workspace_id: normalized.workspaceId,
      id: normalized.id,
    }))
    const row = rows[0]
    if (!row) {
      throw new PipelineNotFoundError('pipeline run not found', {
        id: normalized.id,
        tenantId: normalized.tenantId,
        workspaceId: normalized.workspaceId,
      })
    }
    return rowToPipelineRun(row)
  }

  async function listPipelineRuns(input = {}) {
    const tenantId = requiredString(input.tenantId, 'tenantId')
    const workspaceId = normalizeWorkspaceId(input.workspaceId)
    const where = scopeWhere({ tenantId, workspaceId })
    if (input.pipelineId) where.pipeline_id = requiredString(input.pipelineId, 'pipelineId')
    if (input.status) {
      const status = requiredString(input.status, 'status')
      if (!VALID_RUN_STATUSES.has(status)) {
        throw new PipelineValidationError(`status must be one of ${Array.from(VALID_RUN_STATUSES).join(', ')}`, { field: 'status' })
      }
      where.status = status
    }
    const rows = unwrapRows(await db.select(RUNS_TABLE, {
      where,
      orderBy: ['created_at', 'DESC'],
      limit: input.limit,
      offset: input.offset,
    }))
    return rows.map(rowToPipelineRun)
  }

  // SC-04: single-run read, the same shape as getPipeline. The WHERE carries all three scope keys
  // (tenant_id, workspace_id, id) so another tenant's run id and a non-existent id take the SAME
  // path: one selectOne miss → PipelineNotFoundError (→ 404 via inferHttpStatus's /NotFound/
  // branch). workspaceId normalizes to null exactly as listPipelineRuns does (scopeWhere), so a
  // run written under the null workspace is read back under the null workspace — no widening.
  // Projection is rowToPipelineRun, identical to the list route; no provenance_events join.
  async function getPipelineRun(input) {
    const tenantId = requiredString(input?.tenantId, 'tenantId')
    const workspaceId = normalizeWorkspaceId(input?.workspaceId)
    const id = requiredString(input?.id, 'id')
    const row = await db.selectOne(RUNS_TABLE, {
      tenant_id: tenantId,
      workspace_id: workspaceId,
      id,
    })
    if (!row) {
      throw new PipelineNotFoundError('pipeline run not found', { id, tenantId, workspaceId })
    }
    return rowToPipelineRun(row)
  }

  // DF-N2-2c: read-only cross-run provenance timeline for one rowId. SELECTs the
  // migration-060 view (no write). The optional run-time window is pushed into
  // the DB range predicate before limit/offset so a page cannot be filled by
  // old rows that are later filtered out in-process. The secondary
  // (run_created_at, event_index) sort remains in-app. attrs already redacted at
  // write (no re-redaction). The route 501s if a host's registry predates this
  // method.
  async function listProvenanceByRow(input = {}) {
    const tenantId = requiredString(input.tenantId, 'tenantId')
    const workspaceId = normalizeWorkspaceId(input.workspaceId)
    const rowId = requiredString(input.rowId, 'rowId')
    const where = { ...scopeWhere({ tenantId, workspaceId }), row_id: rowId }
    if (input.pipelineId !== undefined && input.pipelineId !== null && input.pipelineId !== '') {
      where.pipeline_id = requiredString(input.pipelineId, 'pipelineId')
    }
    const from = normalizeProvenanceWindowBound(input.from, 'from')
    const to = normalizeProvenanceWindowBound(input.to, 'to')
    const runCreatedAtRange = from || to
      ? {
          ...(from ? { gte: from } : {}),
          ...(to ? { lte: to } : {}),
        }
      : undefined
    const rows = unwrapRows(await db.select(PROVENANCE_VIEW, {
      where,
      ...(runCreatedAtRange && { range: { run_created_at: runCreatedAtRange } }),
      orderBy: ['run_created_at', 'ASC'],
      limit: input.limit,
      offset: input.offset,
    }))
    const entries = rows
      .map(rowToProvenanceEntry)
    entries.sort(compareProvenanceEntries)
    return entries
  }

  // Q4a: read-only provenance timeline for ONE run, the run-detail counterpart of
  // listProvenanceByRow. Same view, same projection, same scope discipline — only the extra
  // predicate differs (run_id instead of row_id), so the two reads cannot drift apart in what
  // they expose. The WHERE carries tenant_id + workspace_id + run_id: another tenant's run id
  // and a non-existent one both select zero view rows, so this method is not an existence
  // oracle on its own (the route's 404 comes from getPipelineRun, which has the same property).
  // Ordering is by event_index — within one run that IS the write order (the view's WITH
  // ORDINALITY over the persisted provenance_events array), so no secondary run-time sort is
  // needed here. attrs were redacted at write (DF-N2-2b scrub gate); this path does NOT
  // re-redact, exactly like listProvenanceByRow.
  //
  // f-prov200: returns a PAGE, never a bare array, so a caller cannot mistake the first
  // PROVENANCE_BY_RUN_LIMIT_DEFAULT events for the whole timeline:
  //   items      — at most `limit` events with eventIndex > cursor, eventIndex ASC
  //   total      — every event this run has in the caller's (tenant, workspace) scope,
  //                counted with the SAME three-key WHERE and independent of cursor/limit
  //   truncated  — true iff at least one more event exists after the last returned item
  //                (decided by a one-row look-ahead, not inferred from total)
  //   nextCursor — the last returned item's eventIndex as a string when truncated, else null
  async function listProvenanceByRun(input = {}) {
    const tenantId = requiredString(input.tenantId, 'tenantId')
    const workspaceId = normalizeWorkspaceId(input.workspaceId)
    const runId = requiredString(input.runId, 'runId')
    const afterEventIndex = normalizeProvenanceRunCursor(input.cursor)
    const pageLimit = normalizeProvenanceRunLimit(input.limit)
    const where = { ...scopeWhere({ tenantId, workspaceId }), run_id: runId }
    const rows = unwrapRows(await db.select(PROVENANCE_VIEW, {
      where,
      ...(afterEventIndex !== null && { range: { event_index: { gte: afterEventIndex + 1 } } }),
      orderBy: ['event_index', 'ASC'],
      // One row past the page: the only way to know, from this read alone, that the page is not
      // the end of the timeline.
      limit: pageLimit + 1,
    }))
    const entries = rows.map(rowToProvenanceEntry)
    // Defensive in-app re-sort: the DB ORDER BY above is the contract, but a host db layer that
    // ignores `orderBy` must not be able to hand the operator a shuffled timeline.
    entries.sort((a, b) => (a.eventIndex || 0) - (b.eventIndex || 0))
    const truncated = entries.length > pageLimit
    const items = truncated ? entries.slice(0, pageLimit) : entries
    const total = Number(await db.countRows(PROVENANCE_VIEW, where))
    // A count the db layer could not produce is a server fault, not "0 events": reporting a
    // made-up total would be the very understatement this envelope exists to prevent.
    if (!Number.isSafeInteger(total) || total < 0) {
      throw new Error('provenance count unavailable')
    }
    return {
      items,
      total,
      truncated,
      nextCursor: truncated ? String(items[items.length - 1].eventIndex) : null,
    }
  }

  // Marks 'running' runs that started more than `olderThanMs` milliseconds ago as 'failed'.
  // Called on plugin startup or before creating a new run to recover from crashed runner processes
  // that never called failRun(). Without this, a crash between startRun and finishRun permanently
  // blocks future runs of the same pipeline.
  async function abandonStaleRuns(input = {}) {
    const tenantId = requiredString(input.tenantId, 'tenantId')
    const workspaceId = normalizeWorkspaceId(input.workspaceId)
    const olderThanMs = Number.isInteger(input.olderThanMs) && input.olderThanMs > 0
      ? input.olderThanMs
      : 4 * 60 * 60 * 1000 // 4 hours default
    const nowMs = typeof input.now === 'function' ? input.now() : Date.now()
    const cutoffMs = nowMs - olderThanMs

    const where = { ...scopeWhere({ tenantId, workspaceId }), status: 'running' }
    if (input.pipelineId) where.pipeline_id = requiredString(input.pipelineId, 'pipelineId')
    const runningRows = unwrapRows(await db.select(RUNS_TABLE, { where }))

    const stale = runningRows.filter((row) => {
      const startedMs = row.started_at ? Date.parse(row.started_at) : NaN
      return !Number.isNaN(startedMs) && startedMs < cutoffMs
    })

    const abandoned = []
    for (const row of stale) {
      const finishedAt = new Date(nowMs).toISOString()
      await db.updateRow(
        RUNS_TABLE,
        {
          status: 'failed',
          finished_at: finishedAt,
          error_summary: 'abandoned: run exceeded stale threshold and was automatically failed',
        },
        { tenant_id: row.tenant_id, workspace_id: row.workspace_id, id: row.id }
      )
      abandoned.push(rowToPipelineRun({ ...row, status: 'failed', finished_at: finishedAt }))
    }
    return abandoned
  }

  return {
    upsertPipeline,
    getPipeline,
    listPipelines,
    createPipelineRun,
    updatePipelineRun,
    listPipelineRuns,
    getPipelineRun,
    listProvenanceByRow,
    listProvenanceByRun,
    abandonStaleRuns,
  }
}

module.exports = {
  createPipelineRegistry,
  PipelineValidationError,
  PipelineNotFoundError,
  PipelineConflictError,
  // S3-2: shared tx-aware pipeline write path + input normalizer, reused by template instantiation.
  writePipelineRow,
  normalizePipelineInput,
  __internals: {
    PIPELINES_TABLE,
    FIELD_MAPPINGS_TABLE,
    EXTERNAL_SYSTEMS_TABLE,
    RUNS_TABLE,
    PROVENANCE_VIEW,
    PROVENANCE_TIMELINE_ENTRY_FIELDS,
    PROVENANCE_BY_RUN_LIMIT_DEFAULT,
    PROVENANCE_BY_RUN_LIMIT_MAX,
    normalizeProvenanceRunLimit,
    normalizeProvenanceRunCursor,
    rowToProvenanceEntry,
    VALID_MODES,
    VALID_RUN_MODES,
    VALID_STATUSES,
    VALID_RUN_STATUSES,
    VALID_TRIGGERS,
    RUNNING_RUN_UNIQUE_INDEX,
    normalizePipelineInput,
    normalizeFieldMappings,
    normalizeCreateRunInput,
    normalizeUpdateRunInput,
    jsonbParam,
    parseJsonbValue,
    rowToPipeline,
    rowToFieldMapping,
    rowToPipelineRun,
    pipelineRunLockKey,
    isRunningRunUniqueViolation,
  },
}
