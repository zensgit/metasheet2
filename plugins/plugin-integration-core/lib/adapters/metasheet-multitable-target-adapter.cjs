'use strict'

// ---------------------------------------------------------------------------
// MetaSheet multitable target adapter - plugin-integration-core
//
// Writes cleaned pipeline records into plugin-scoped MetaSheet multitables.
// This is intentionally target-only: another adapter may read staging sheets,
// while this one lets Data Factory materialize cleansed outputs into a second
// table without calling an external ERP/CRM/PLM endpoint.
// ---------------------------------------------------------------------------

const {
  AdapterValidationError,
  createUpsertResult,
  normalizeExternalSystemForAdapter,
  normalizeUpsertRequest,
  unsupportedAdapterOperation,
} = require('../contracts.cjs')
const {
  MultitableOwnershipGuardError,
  OWNERSHIP_GUARD_PROTECTED_KEY_FIELD,
  createMultitableOwnershipGuard,
} = require('./multitable-ownership-guard.cjs')
const {
  GOVERNED_SHEET_WRITE_CODES,
  GOVERNED_SHEET_WRITE_SURFACES,
  StockPreparationGovernedSheetWriteError,
  assertProbeWiredFor,
  isStockPreparationNamespaceObjectId,
  refuseIfGoverned,
} = require('../stock-preparation-governed-sheet-probe.cjs')
const { assertSystemSheetsOfTenant } = require('../multitable-sheet-org.cjs')
const { authorizeTargetLookup, createTargetLookupCheck, sheetReadRefusal } = require('../multitable-sheet-read-authority.cjs')
const { MACHINE_WRITEBACK_FIELD_IDS } = require('../stock-preparation-templates.cjs')
const {
  MACHINE_COLUMN_WRITE_CODES,
  MultitableVersionConflictError,
  MultitableVersionUnreadableError,
  assertNoMachineKeyField,
  fenceVersionOf,
  isHostVersionConflict,
  machineColumnKeySet,
  omitMachineColumns,
  resolveRegisteredSheetMachineColumns,
} = require('../generic-writer-machine-columns.cjs')

const INTERNAL_FIELD_PREFIX = '_integration_'

// D2 (switch-on precondition for the YiDa issue-confirm write-back, register R-96). A REGISTERED stock-prep project
// sheet that is not GOVERNED stays writable by the generic writers (GV-1, stock-preparation-refresh-governance.cjs),
// and its machine write-back columns (MACHINE_WRITEBACK_FIELD_IDS, today `issueConfirmDate`) are filled by the
// write-back, the only date-producing writer (#6928's carry-confirm only copies an existing value into an empty
// successor cell). On a STOCK-PREP TARGET — an object key in the stock-prep namespace, or a sheet the governed-sheet
// probe reports as registered (`registry.present`, the answer already cached by the pre-write assertion) — this file
//   (b) strips the machine columns from EVERY payload it sends, update and create alike (round 2, F1: a planted value
//       on a create would be kept forever by the write-back's D8 rule). The strip set is read from THE SHEET (round
//       2, F0; lib/generic-writer-machine-columns.cjs): the logical ids, the physical ids the sheet's registry binding
//       resolves to, and every alias the object's field map sends to one of them — never from the config alone. A
//       registered sheet whose machine columns cannot be resolved is refused before any records IO;
//   (a) fences each UPDATE with `expectedVersion` (the version it read); a conflict is a RETRYABLE row failure, an
//       unreadable version its own NOT retryable code (round 2, F5). Since #6932 (platform 1b, 57a53c2c2) the host's
//       plugin patchRecord reads the row `FOR UPDATE` in the UPDATE's own transaction and merges only `changes`, so a
//       stripped patch can no longer put back a date a concurrent write-back committed after this writer's read (the
//       lost write this fence was first added for; packages/core-backend/src/multitable/records.ts, lockForUpdate).
//       The fence stays for what the row lock cannot see: every decision this writer took FROM ITS READ (the planned
//       update, the C6 machine-only skip, the key match) is re-checked against the row as it is when the UPDATE runs,
//       and a row that moved is an explicit, retryable conflict instead of a silent last-writer-wins.
// Every other target is byte-identical to before (no strip, no `expectedVersion` key).
const METASHEET_MULTITABLE_VERSION_CONFLICT = MACHINE_COLUMN_WRITE_CODES.VERSION_CONFLICT
const METASHEET_MULTITABLE_VERSION_UNREADABLE = MACHINE_COLUMN_WRITE_CODES.VERSION_UNREADABLE

/** Is this object a stock-prep target (namespace key, or a sheet the cached probe answer says is registered)? */
function isStockPreparationMachineColumnTarget(objectConfig, governedSheetCache) {
  if (isStockPreparationNamespaceObjectId(objectConfig.objectId)) return true
  return isRegisteredSheet(objectConfig, governedSheetCache)
}

function isRegisteredSheet(objectConfig, governedSheetCache) {
  const answer = governedSheetCache.get(objectConfig.objectId)
  return Boolean(answer && answer.registry && answer.registry.present === true)
}

/**
 * The payload keys that name a machine write-back column on this object. On a REGISTERED sheet: the physical ids its
 * registry binding resolves to (fail closed), plus every alias. On an unregistered namespace object (no write-back
 * writes it): the config-derived ids, as round 1 did. The lookup key is checked by the resolver below.
 */
async function machineColumnKeysFor({ context, objectConfig, logicalToPhysical, registered, governance }) {
  const physicalIds = []
  // The provisioned physical id under the config's own projectId (round 1; a raw key the field list does not name).
  const provisioned = await resolveProvisionedFieldIdMap(context, {
    ...objectConfig,
    fields: MACHINE_WRITEBACK_FIELD_IDS.map((name) => ({ name })),
    keyFields: [],
  })
  for (const physical of Object.values(provisioned || {})) physicalIds.push(physical)
  if (registered) {
    physicalIds.push(...await resolveRegisteredSheetMachineColumns({
      governedSheetProbe: governance.probe,
      provisioning: getProvisioningApi(context),
      sheetId: objectConfig.sheetId,
      objectId: objectConfig.objectId,
      candidateTenantIds: [governance.tenantId],
      candidateProjectIds: [objectConfig.projectId],
    }))
  }
  return machineColumnKeySet({ physicalIds, logicalToPhysical })
}

/**
 * THE fenced update of a stock-prep target: strip, then patch with the version read. An unreadable version is
 * METASHEET_MULTITABLE_VERSION_UNREADABLE (not retryable); the host's VERSION_CONFLICT is the retryable conflict
 * (fail closed: never an unfenced patch). Returns null when the strip leaves nothing to write but the lookup key
 * (`keyFields`, physical): the caller skips the row, because a key-only patch is a no-op that would still bump the
 * version (and push the write-back into a retry).
 */
// A stripped payload that carried a machine column and has nothing left but key fields (physical): writing it would be
// a key-only patch (a no-op that bumps the version) or a key-only create (a row with nothing but its key). Every
// write path of a stock-prep target skips such a row: the update (patchMachineColumnTarget), the pipeline create, the
// C6 insertRows and the ERP feedback create (lib/erp-feedback.cjs keeps the same rule).
function isMachineOnlyAfterStrip(shielded, keyFields = []) {
  const remaining = Object.keys(shielded.data)
  if (remaining.length === 0) return true
  return shielded.stripped > 0 && remaining.every((field) => keyFields.includes(field))
}

// T-77 incremental review P2: THE write projection of one C6 write-source row, shared by insertRows, updateRows and the
// dry-run preview (previewWriteSkip) so the preview's add/update/skip and the apply's write/skip cannot drift apart. In
// the order the write applies it: the ownership guard strips the human-owned (manually kept) columns (`guard` is
// `shield.strip` on a write, the counter-free `shield.project` in a preview — one projection), then, on a stock-prep
// target, the machine write-back columns are stripped and a row left with nothing but its key is skipped
// (isMachineOnlyAfterStrip). `changes` is the payload after the ownership strip only (what updateRows hands the fenced
// patch, which applies the same machine strip and the same rule); `data` is the payload after both strips (what
// insertRows creates). `skip` is null or the reason the write path reports.
function projectWriteSourceRow({ row, objectConfig, guard, logicalToPhysical, objectMachineKeys, physicalKeyFields }) {
  const logicalRow = projectRecordForWrite(row, objectConfig)
  const projected = guard(logicalRow)
  if (projected.skip) return { logicalRow, changes: null, data: null, skip: 'ownership_guard_empty_payload' }
  const changes = mapRecordFieldsForWrite(projected.data, logicalToPhysical)
  if (!objectMachineKeys) return { logicalRow, changes, data: changes, skip: null }
  const shielded = omitMachineColumns(changes, objectMachineKeys)
  if (isMachineOnlyAfterStrip(shielded, physicalKeyFields)) {
    return { logicalRow, changes, data: null, skip: 'machine_writeback_columns_only' }
  }
  return { logicalRow, changes, data: shielded.data, skip: null }
}

async function patchMachineColumnTarget({ recordsApi, objectConfig, existing, changes, machineKeys, keyFields = [] }) {
  const shielded = omitMachineColumns(changes, machineKeys)
  if (isMachineOnlyAfterStrip(shielded, keyFields)) return null
  const expectedVersion = fenceVersionOf(existing)
  if (expectedVersion === null) throw new MultitableVersionUnreadableError(objectConfig.objectId)
  try {
    const updated = await recordsApi.patchRecord({
      sheetId: objectConfig.sheetId,
      recordId: existing.id,
      changes: shielded.data,
      expectedVersion,
    })
    return { updated, stripped: shielded.stripped }
  } catch (error) {
    if (isHostVersionConflict(error)) throw new MultitableVersionConflictError(objectConfig.objectId)
    throw error
  }
}

/**
 * Per writer instance: the machine-column keys of each object (null = not a stock-prep target), resolved ONCE per
 * object and only after the pre-write assertion cached the probe answer. A refusal (unresolvable binding) is thrown
 * every time and never cached. The lookup key is checked on every call (each caller names its own key fields).
 */
function createMachineKeyResolver({ context, caches, governance }) {
  const cache = new Map()
  async function forObject(objectConfig, logicalToPhysical, keyFields = []) {
    if (!cache.has(objectConfig.objectId)) {
      const keys = isStockPreparationMachineColumnTarget(objectConfig, caches.governedSheet)
        ? await machineColumnKeysFor({ context, objectConfig, logicalToPhysical, registered: isRegisteredSheet(objectConfig, caches.governedSheet), governance })
        : null
      cache.set(objectConfig.objectId, keys)
    }
    const keys = cache.get(objectConfig.objectId)
    if (keys) assertNoMachineKeyField(keys, keyFields, logicalToPhysical, objectConfig.objectId)
    return keys
  }
  // The keys already resolved for an object (undefined when none were) — no probe, no provisioning call.
  function resolved(objectConfig) {
    return cache.get(objectConfig.objectId)
  }
  return { forObject, resolved }
}

// S3 fix round 2 (F3; register R-37): the typed refusal of a write to a READ-ONLY SYSTEM SHEET (today: the
// stock-preparation project overview, written only by its own plugin port). DEFENSE IN DEPTH: the host's
// plugin-scope wrapper already refuses a generic record write to such a sheet for every plugin; this adapter asks
// the host's read-only probe (`records.isReadOnlySystemSheet`, absent on an older host) once per object per
// run, BEFORE any write, so a pipeline whose external-system config names such a sheet fails as one typed
// refusal instead of one host error per row. Values-free: the configured object key only, never a sheet id.
const METASHEET_MULTITABLE_SYSTEM_SHEET_READ_ONLY = 'METASHEET_MULTITABLE_SYSTEM_SHEET_READ_ONLY'

class MultitableSystemSheetWriteError extends AdapterValidationError {
  constructor(objectId) {
    super('MetaSheet multitable target cannot write a read-only system sheet; choose an ordinary sheet for this object', {
      object: objectId,
      code: METASHEET_MULTITABLE_SYSTEM_SHEET_READ_ONLY,
    })
    this.name = 'MultitableSystemSheetWriteError'
    this.code = METASHEET_MULTITABLE_SYSTEM_SHEET_READ_ONLY
  }
}

/**
 * Refuse BEFORE any write when the host says the configured sheet is a read-only system sheet. `cache` is the
 * adapter instance's per-object verdict (one probe per object per run). A host without the probe: no verdict,
 * the host's own refusal still stands behind every write.
 */
async function assertNotReadOnlySystemSheet(recordsApi, objectConfig, cache) {
  if (!recordsApi || typeof recordsApi.isReadOnlySystemSheet !== 'function') return
  if (!cache.has(objectConfig.objectId)) {
    cache.set(objectConfig.objectId, (await recordsApi.isReadOnlySystemSheet({ sheetId: objectConfig.sheetId })) === true)
  }
  if (cache.get(objectConfig.objectId) === true) throw new MultitableSystemSheetWriteError(objectConfig.objectId)
}

// Batch-refresh step 4 PR-6 (design §7.1 row 17, D-21; F-6): a sheet GOVERNED by the stock-preparation batch refresh
// (a pilot registry row, or any persisted continuation / open hold / refresh-state / execution row on it) is refused
// BEFORE any records IO — one typed 409 METASHEET_MULTITABLE_STOCK_PREP_GOVERNED_SHEET for the whole batch, not a
// write. The config names the sheet, so a pipeline or a C6 write configured after a project was enabled would
// otherwise write its machine columns unrefused (the ownership guard strips HUMAN columns only). `governance.probe`
// is the plugin's governed-sheet probe (lib/stock-preparation-governed-sheet-probe.cjs), injected by index.cjs (the
// adapter factory) and lib/http-routes.cjs (the C6 write-source) — never request-supplied. `cache` is the instance's
// per-object ANSWER (one probe per object per run / per request); a probe that throws (503 unreadable, 501 not
// wired) is never an answer, so it is never cached and the next call probes again. A writer built WITHOUT the probe
// refuses an object in the stock-prep namespace (501 STOCK_PREP_GOVERNED_SHEET_PROBE_UNWIRED) and passes any other
// object exactly as before PR-6.
async function assertSheetNotGoverned({ governance, objectConfig, cache, surface }) {
  if (!assertProbeWiredFor({ governedSheetProbe: governance.probe, surface, objectId: objectConfig.objectId })) return
  if (!cache.has(objectConfig.objectId)) {
    cache.set(objectConfig.objectId, await governance.probe.probe({ sheetId: objectConfig.sheetId, tenantId: governance.tenantId }))
  }
  refuseIfGoverned({ answer: cache.get(objectConfig.objectId), surface, objectId: objectConfig.objectId })
}

// The ONE pre-write assertion of every write seam of this file (upsert, insertRows, updateRows): the host's
// read-only system-sheet refusal first (S3 F3, unchanged, keeps its precedence), then the governed-sheet refusal.
// Called before the field map, the ownership read and any records call.
async function assertTargetSheetWritable({ recordsApi, objectConfig, caches, governance, surface }) {
  await assertNotReadOnlySystemSheet(recordsApi, objectConfig, caches.systemSheet)
  await assertSheetNotGoverned({ governance, objectConfig, cache: caches.governedSheet, surface })
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function requiredString(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AdapterValidationError(`${field} is required`, { field })
  }
  return value.trim()
}

function optionalString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function normalizeStringArray(value, field) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new AdapterValidationError(`${field} must be an array`, { field })
  }
  return value.map((item, index) => requiredString(item, `${field}[${index}]`))
}

function normalizeFieldIdMap(value, field) {
  if (value === undefined || value === null) return {}
  if (!isPlainObject(value)) {
    throw new AdapterValidationError(`${field} must be an object`, { field })
  }
  const normalized = {}
  for (const [logicalField, physicalField] of Object.entries(value)) {
    const logical = optionalString(logicalField)
    const physical = optionalString(physicalField)
    if (logical && physical) normalized[logical] = physical
  }
  return normalized
}

function normalizeField(field) {
  if (typeof field === 'string') {
    return { name: field, label: field, type: 'string' }
  }
  if (!isPlainObject(field)) {
    throw new AdapterValidationError('multitable target field must be a string or object', {
      field: 'config.objects[].fields[]',
    })
  }
  const name = requiredString(field.id || field.name, 'field.name')
  return {
    name,
    label: optionalString(field.name) || optionalString(field.label) || name,
    type: optionalString(field.type) || 'string',
    ...(Array.isArray(field.options) ? { options: field.options.map(String) } : {}),
  }
}

function normalizeFields(config = {}) {
  const detailed = Array.isArray(config.fieldDetails) ? config.fieldDetails : null
  const fields = detailed || (Array.isArray(config.fields) ? config.fields : [])
  return fields.map(normalizeField)
}

function normalizeWriteMode(value, field) {
  const normalized = optionalString(value) || 'upsert'
  if (!['append', 'upsert'].includes(normalized)) {
    throw new AdapterValidationError(`${field} must be append or upsert`, { field })
  }
  return normalized
}

function normalizeObjects(config = {}) {
  const rawObjects = isPlainObject(config.objects) ? config.objects : {}
  const objects = {}
  const configProjectId = optionalString(config.projectId)
  for (const [objectId, objectConfig] of Object.entries(rawObjects)) {
    if (!isPlainObject(objectConfig)) {
      throw new AdapterValidationError(`config.objects.${objectId} must be an object`, {
        field: `config.objects.${objectId}`,
      })
    }
    const fields = normalizeFields(objectConfig)
    const keyFields = [
      ...normalizeStringArray(objectConfig.keyFields, `config.objects.${objectId}.keyFields`),
      ...(optionalString(objectConfig.keyField) ? [optionalString(objectConfig.keyField)] : []),
    ]
    const name = optionalString(objectConfig.name) || optionalString(objectConfig.label) || objectId
    objects[objectId] = {
      objectId,
      name,
      label: optionalString(objectConfig.label) || name,
      sheetId: requiredString(objectConfig.sheetId, `config.objects.${objectId}.sheetId`),
      viewId: optionalString(objectConfig.viewId),
      baseId: optionalString(objectConfig.baseId),
      openLink: optionalString(objectConfig.openLink),
      projectId: optionalString(objectConfig.projectId) || configProjectId,
      fields,
      fieldNames: new Set(fields.map((field) => field.name)),
      fieldIdMap: normalizeFieldIdMap(objectConfig.fieldIdMap, `config.objects.${objectId}.fieldIdMap`),
      keyFields: Array.from(new Set(keyFields)),
      includeInternalFields: objectConfig.includeInternalFields === true,
      mode: normalizeWriteMode(objectConfig.mode, `config.objects.${objectId}.mode`),
    }
  }
  return objects
}

function getProvisioningApi(context) {
  return context && context.api && context.api.multitable && context.api.multitable.provisioning
    ? context.api.multitable.provisioning
    : null
}

function getRecordsApi(context) {
  const recordsApi = context && context.api && context.api.multitable && context.api.multitable.records
  if (!recordsApi || typeof recordsApi.createRecord !== 'function') {
    throw new AdapterValidationError('MetaSheet multitable target requires context.api.multitable.records.createRecord()', {
      field: 'context.api.multitable.records.createRecord',
    })
  }
  return recordsApi
}

function getObjectConfig(objects, object) {
  const objectConfig = objects[object]
  if (!objectConfig) {
    throw new AdapterValidationError(`MetaSheet multitable target object is not configured: ${object}`, { object })
  }
  return objectConfig
}

function shouldWriteField(field, objectConfig) {
  if (!objectConfig.includeInternalFields && field.startsWith(INTERNAL_FIELD_PREFIX)) return false
  if (objectConfig.fieldNames.size === 0) return true
  return objectConfig.fieldNames.has(field)
}

function projectRecordForWrite(record, objectConfig) {
  const data = {}
  for (const [field, value] of Object.entries(record)) {
    if (shouldWriteField(field, objectConfig)) data[field] = value
  }
  return data
}

// The LOGICAL field names a batch is about to write. That is the only set the ownership
// guard needs metadata for, and computing it for the whole batch up front is what lets one
// reader call cover an entire run instead of one call per row.
function candidateWriteFields(records, objectConfig) {
  const fields = new Set()
  for (const record of Array.isArray(records) ? records : []) {
    if (!isPlainObject(record)) continue
    for (const field of Object.keys(record)) {
      if (shouldWriteField(field, objectConfig)) fields.add(field)
    }
  }
  return Array.from(fields)
}

function logicalFieldNames(objectConfig) {
  const fields = new Set()
  for (const field of objectConfig.fields || []) {
    const name = optionalString(field && field.name)
    if (name) fields.add(name)
  }
  for (const keyField of objectConfig.keyFields || []) {
    const name = optionalString(keyField)
    if (name) fields.add(name)
  }
  return Array.from(fields)
}

async function resolveProvisionedFieldIdMap(context, objectConfig) {
  const projectId = optionalString(objectConfig.projectId)
  const fieldIds = logicalFieldNames(objectConfig)
  if (!projectId || fieldIds.length === 0) return {}
  const provisioning = getProvisioningApi(context)
  if (!provisioning) return {}

  if (typeof provisioning.resolveFieldIds === 'function') {
    return provisioning.resolveFieldIds({
      projectId,
      objectId: objectConfig.objectId,
      fieldIds,
    })
  }

  if (typeof provisioning.getFieldId === 'function') {
    const resolved = {}
    for (const fieldId of fieldIds) {
      const physical = provisioning.getFieldId(projectId, objectConfig.objectId, fieldId)
      if (physical) resolved[fieldId] = physical
    }
    return resolved
  }

  return {}
}

function mapLogicalFieldName(field, logicalToPhysical = {}) {
  return logicalToPhysical[field] || field
}

function mapRecordFieldsForWrite(record, logicalToPhysical = {}) {
  const mapped = {}
  for (const [field, value] of Object.entries(record)) {
    mapped[mapLogicalFieldName(field, logicalToPhysical)] = value
  }
  return mapped
}

function resolvedKeyFields(request, objectConfig) {
  const configured = objectConfig.keyFields.filter((field) => shouldWriteField(field, objectConfig))
  if (configured.length > 0) return configured
  return request.keyFields.filter((field) => shouldWriteField(field, objectConfig))
}

// The C6 raw write-source is driven by a planner POLICY rather than an upsert request, so it
// resolves its key fields from the policy first. Shared by insertRows and updateRows so both
// hand the ownership guard the SAME key set - a create path guarding a different key set than
// the update path would be a hole the guard cannot see.
function writeSourceKeyFields(policy, objectConfig) {
  return policy && Array.isArray(policy.keyFields) && policy.keyFields.length > 0
    ? policy.keyFields
    : objectConfig.keyFields
}

function keyForRecord(record, keyFields) {
  if (keyFields.length === 0) return null
  return keyFields.map((field) => `${field}=${String(record[field] ?? '')}`).join('|')
}

function assertKeyValues(record, keyFields, index) {
  for (const field of keyFields) {
    if (record[field] === undefined || record[field] === null || record[field] === '') {
      throw new AdapterValidationError(`records[${index}].${field} is required for multitable upsert`, {
        field,
        index,
      })
    }
  }
}

async function findExistingRecord(recordsApi, objectConfig, data, keyFields) {
  if (keyFields.length === 0 || typeof recordsApi.queryRecords !== 'function') return null
  const filters = {}
  for (const field of keyFields) filters[field] = data[field]
  const records = await recordsApi.queryRecords({
    sheetId: objectConfig.sheetId,
    filters,
    limit: 1,
    offset: 0,
  })
  return Array.isArray(records) && records.length > 0 ? records[0] : null
}

async function writeOne({ recordsApi, objectConfig, request, record, index, logicalToPhysical, shield, machineKeys = null }) {
  const logicalData = projectRecordForWrite(record, objectConfig)
  const keyFields = resolvedKeyFields(request, objectConfig)
  const mode = objectConfig.mode === 'append' || keyFields.length === 0 ? 'append' : 'upsert'
  const key = keyForRecord(logicalData, keyFields) || keyForRecord(record, request.keyFields) || String(index)

  if (mode === 'upsert') assertKeyValues(logicalData, keyFields, index)
  const data = mapRecordFieldsForWrite(logicalData, logicalToPhysical)
  const physicalKeyFields = keyFields.map((field) => mapLogicalFieldName(field, logicalToPhysical))
  // The ownership guard removes human-owned columns from what is WRITTEN, never from what is
  // LOOKED UP: reading a row by a protected key is harmless, and keeping the lookup payload
  // whole means the guard can never turn an update into an accidental duplicate insert.
  // Stripping happens on the LOGICAL payload because ownership metadata is keyed by logical
  // field id; with nothing protected the stripped payload is the very same object.
  const projected = shield ? shield.strip(logicalData) : { data: logicalData, stripped: 0, skip: false }
  if (projected.skip) {
    return { index, status: 'skipped', key, reason: 'ownership_guard_empty_payload' }
  }
  const writeData = projected.stripped > 0 ? mapRecordFieldsForWrite(projected.data, logicalToPhysical) : data

  if (mode === 'upsert') {
    if (typeof recordsApi.queryRecords !== 'function' || typeof recordsApi.patchRecord !== 'function') {
      throw new AdapterValidationError('MetaSheet multitable keyed upsert requires queryRecords() and patchRecord()', {
        field: 'context.api.multitable.records',
      })
    }
    const existing = await findExistingRecord(recordsApi, objectConfig, data, physicalKeyFields)
    if (existing && existing.id && machineKeys) {
      // D2: a stock-prep target — machine columns stripped, the version read fences the update.
      const fenced = await patchMachineColumnTarget({ recordsApi, objectConfig, existing, changes: writeData, machineKeys, keyFields: physicalKeyFields })
      if (!fenced) return { index, status: 'skipped', key, reason: 'machine_writeback_columns_only' }
      return {
        index,
        status: 'updated',
        key,
        externalId: fenced.updated.id,
        recordId: fenced.updated.id,
        version: fenced.updated.version,
        ...(fenced.stripped > 0 ? { machineColumnsStripped: fenced.stripped } : {}),
      }
    }
    if (existing && existing.id) {
      const updated = await recordsApi.patchRecord({
        sheetId: objectConfig.sheetId,
        recordId: existing.id,
        changes: writeData,
      })
      return {
        index,
        status: 'updated',
        key,
        externalId: updated.id,
        recordId: updated.id,
        version: updated.version,
      }
    }
  }

  // D2 round 2 (F1): a CREATE on a stock-prep target carries no machine column either — a value planted here would be
  // kept by the write-back's D8 rule (only an empty cell is written), so the real date would never land.
  let createData = writeData
  let createStripped = 0
  if (machineKeys) {
    const shielded = omitMachineColumns(writeData, machineKeys)
    // T-77 review P2: the same rule as the update path (patchMachineColumnTarget) — a row that named a machine column
    // and has nothing left but its key would create a key-only row; skipped instead.
    if (isMachineOnlyAfterStrip(shielded, physicalKeyFields)) return { index, status: 'skipped', key, reason: 'machine_writeback_columns_only' }
    createData = shielded.data
    createStripped = shielded.stripped
  }
  const created = await recordsApi.createRecord({
    sheetId: objectConfig.sheetId,
    data: createData,
  })
  return {
    index,
    status: 'created',
    key,
    externalId: created.id,
    recordId: created.id,
    version: created.version,
    ...(createStripped > 0 ? { machineColumnsStripped: createStripped } : {}),
  }
}

function createMetaSheetMultitableTargetAdapter({ system, context, governedSheetProbe, operatorId } = {}) {
  const normalizedSystem = normalizeExternalSystemForAdapter(system)
  const objects = normalizeObjects(normalizedSystem.config)
  const fieldMapCache = new Map()
  // S3 fix round 2 (F3): per object, is the configured sheet a read-only system sheet (host probe, once per run).
  // PR-6: per object, the governed-sheet probe's answer (once per run; failures never cached).
  const caches = { systemSheet: new Map(), governedSheet: new Map() }
  const governance = { probe: governedSheetProbe === undefined ? null : governedSheetProbe, tenantId: normalizedSystem.tenantId }
  const assertOwnSheets = () => assertSystemSheetsOfTenant(context, normalizedSystem)
  // One guard per adapter instance = one per run, the same scope fieldMapCache already uses.
  const ownershipGuard = createMultitableOwnershipGuard({ context })

  async function fieldMapForObject(objectConfig) {
    if (fieldMapCache.has(objectConfig.objectId)) return fieldMapCache.get(objectConfig.objectId)
    const resolved = {
      ...objectConfig.fieldIdMap,
      ...await resolveProvisionedFieldIdMap(context, objectConfig),
    }
    fieldMapCache.set(objectConfig.objectId, resolved)
    return resolved
  }

  // D2: the machine-column keys of a stock-prep target (null for every other target), resolved once per object AFTER
  // the pre-write assertion (the probe answer it consults is the one that assertion cached); a failure is never cached.
  const machineKeys = createMachineKeyResolver({ context, caches, governance })

  return {
    async testConnection() {
      await assertOwnSheets()
      const recordsApi = getRecordsApi(context)
      const objectCount = Object.keys(objects).length
      const supportsPatch = typeof recordsApi.patchRecord === 'function'
      const supportsQuery = typeof recordsApi.queryRecords === 'function'
      return {
        ok: objectCount > 0,
        status: objectCount > 0 ? 'connected' : 'misconfigured',
        connected: objectCount > 0,
        message: objectCount > 0
          ? `MetaSheet multitable target ready (${objectCount} object${objectCount === 1 ? '' : 's'})`
          : 'MetaSheet multitable target has no configured objects',
        capabilities: {
          createRecord: true,
          patchRecord: supportsPatch,
          queryRecords: supportsQuery,
        },
      }
    },

    async listObjects() {
      await assertOwnSheets()
      return Object.values(objects).map((objectConfig) => ({
        name: objectConfig.objectId,
        label: objectConfig.label,
        operations: ['upsert'],
        target: 'metasheet:multitable',
        schema: objectConfig.fields,
        openLink: objectConfig.openLink || undefined,
      }))
    },

    async getSchema(input = {}) {
      await assertOwnSheets()
      const object = requiredString(input.object, 'object')
      const objectConfig = getObjectConfig(objects, object)
      return {
        object,
        fields: objectConfig.fields,
        raw: {
          sheetId: objectConfig.sheetId,
          viewId: objectConfig.viewId,
          baseId: objectConfig.baseId,
          openLink: objectConfig.openLink,
          keyFields: objectConfig.keyFields,
          mode: objectConfig.mode,
        },
      }
    },

    read: unsupportedAdapterOperation(normalizedSystem.kind, 'read'),

    // REVIEW: the dry-run preview used to skip the ownership guard entirely so a read-only
    // call could never hit the fail-closed refusal. The cost was a preview that showed
    // human-owned columns apply would strip - the operator approved a payload that was never
    // going to be written. It now applies the SAME projection apply does (one shared
    // `shield.project`) and ANNOTATES instead of throwing:
    //   - a row apply would REFUSE (protected key)  -> wouldRefuse[], payload still shown
    //   - a row apply would SKIP (empty after strip) -> wouldSkip[], mirroring apply's own
    //     'ownership_guard_empty_payload' skip reason
    //   - the metadata read FAILING                  -> ownershipGuard.guardActive:false plus a
    //     values-free reason, NOT a throw: refusing a preview would deny the operator the one
    //     view that shows why apply is about to refuse.
    // Reader absent stays passthrough + the same once-per-run warn as apply's legacy posture.
    // Preview books no run counters (project, not strip) so a dry run cannot inflate the
    // apply summary when both run on one adapter instance.
    async previewUpsert(input = {}) {
      await assertOwnSheets()
      const request = normalizeUpsertRequest(input)
      const objectConfig = getObjectConfig(objects, request.object)
      const keyFields = resolvedKeyFields(request, objectConfig)

      let shield = null
      let unverifiedReason = null
      try {
        shield = await ownershipGuard.forObject(objectConfig, candidateWriteFields(request.records, objectConfig))
      } catch (error) {
        if (!(error instanceof MultitableOwnershipGuardError)) throw error
        shield = null
        unverifiedReason = (error.details && error.details.reason) || 'fields_read_failed'
      }

      const blockedKeys = shield ? ownershipGuard.blockedKeyFields(shield, keyFields) : []
      const wouldRefuse = []
      const wouldSkip = []
      let protectedFieldsStripped = 0

      const records = request.records.map((record, index) => {
        const logicalBody = projectRecordForWrite(record, objectConfig)
        const projected = shield ? shield.project(logicalBody) : { data: logicalBody, stripped: 0, skip: false }
        protectedFieldsStripped += projected.stripped
        if (blockedKeys.length > 0) {
          wouldRefuse.push({ rowIndex: index, code: OWNERSHIP_GUARD_PROTECTED_KEY_FIELD, fields: blockedKeys })
        } else if (projected.skip) {
          wouldSkip.push({ rowIndex: index, reason: 'ownership_guard_empty_payload' })
        }
        return {
          index,
          operation: objectConfig.mode === 'append' || keyFields.length === 0 ? 'create' : 'upsert',
          method: 'MULTITABLE',
          path: `/multitable/${objectConfig.sheetId}`,
          body: projected.data,
          query: {},
        }
      })

      return {
        records,
        // Values-free preview annotation: counts, one boolean, logical field NAMES, and a
        // fixed reason vocabulary. Never a cell value or a host detail.
        ownershipGuard: {
          guardActive: Boolean(shield && shield.active === true),
          protectedFieldsStripped,
          ...(unverifiedReason ? { unverified: true, reason: unverifiedReason } : {}),
        },
        wouldRefuse,
        wouldSkip,
      }
    },

    async upsert(input = {}) {
      const request = normalizeUpsertRequest(input)
      const objectConfig = getObjectConfig(objects, request.object)
      const recordsApi = getRecordsApi(context)
      await assertOwnSheets()
      const keyFields = resolvedKeyFields(request, objectConfig)
      const checkLookup = objectConfig.mode !== 'append' && keyFields.length > 0
        ? createTargetLookupCheck({ context, operatorId, sheetId: objectConfig.sheetId })
        : null
      if (checkLookup) await checkLookup()
      // S3 fix round 2 (F3): a read-only system sheet is refused for the WHOLE batch, before any write.
      // PR-6: so is a sheet governed by the stock-preparation batch refresh (one probe per object per run).
      await assertTargetSheetWritable({ recordsApi, objectConfig, caches, governance, surface: 'pipeline_upsert' })
      const logicalToPhysical = await fieldMapForObject(objectConfig)
      // Resolved ONCE for the whole batch, BEFORE the row loop: a metadata read that fails
      // must refuse the entire write (fail closed), not degrade into per-row errors that a
      // caller could mistake for a partial success.
      const shield = await ownershipGuard.forObject(
        objectConfig,
        candidateWriteFields(request.records, objectConfig),
      )
      ownershipGuard.assertKeyFieldsWritable(shield, objectConfig.objectId, keyFields)
      const objectMachineKeys = await machineKeys.forObject(objectConfig, logicalToPhysical, keyFields)
      const lookupFields = keyFields.map(field => mapLogicalFieldName(field, logicalToPhysical))
      const results = []
      const errors = []
      let skipped = 0

      for (let index = 0; index < request.records.length; index += 1) {
        if (checkLookup) {
          try {
            await checkLookup(lookupFields)
          } catch (error) {
            if (index === 0) throw error
            for (let i = index; i < request.records.length; i += 1) {
              errors.push({
                index: i, code: error.code, message: error.message,
                record: projectRecordForWrite(request.records[i], objectConfig),
              })
            }
            break
          }
        }
        try {
          const outcome = await writeOne({
            recordsApi,
            objectConfig,
            request,
            record: request.records[index],
            index,
            logicalToPhysical,
            shield,
            machineKeys: objectMachineKeys,
          })
          if (outcome.status === 'skipped') skipped += 1
          results.push(outcome)
        } catch (error) {
          // D2: a version conflict on a stock-prep target is its own closed, RETRYABLE code (the runner dead-letters
          // the row under it; a replay re-reads the row); an unreadable version its own, NOT retryable one (F5).
          const conflict = error instanceof MultitableVersionConflictError
          const unreadable = error instanceof MultitableVersionUnreadableError
          errors.push({
            index,
            code: conflict
              ? METASHEET_MULTITABLE_VERSION_CONFLICT
              : unreadable
                ? METASHEET_MULTITABLE_VERSION_UNREADABLE
                : error && error.name === 'AdapterValidationError'
                  ? 'METASHEET_MULTITABLE_VALIDATION_FAILED'
                  : 'METASHEET_MULTITABLE_WRITE_FAILED',
            ...(conflict ? { retryable: true } : {}),
            message: error && error.message ? error.message : String(error),
            record: projectRecordForWrite(request.records[index], objectConfig),
          })
        }
      }

      return createUpsertResult({
        // A guard-skipped row is NOT written. The runner reconciles written+skipped+failed
        // against the row count, so counting a skip as written would report as inconsistent.
        written: results.length - skipped,
        skipped,
        failed: errors.length,
        results,
        errors,
        metadata: {
          object: request.object,
          sheetId: objectConfig.sheetId,
          mode: objectConfig.mode,
          ownershipGuard: ownershipGuard.summary(),
        },
      })
    },
  }
}

// PR-6: `governedSheetProbe` is the plugin's governed-sheet probe, built once at activation (index.cjs) and handed
// to every adapter instance; absent => the not-wired rule (namespace objects 501, everything else as before).
function createMetaSheetMultitableTargetAdapterFactory({ context, governedSheetProbe } = {}) {
  return ({ system, operatorId }) => createMetaSheetMultitableTargetAdapter({ system, context, governedSheetProbe, operatorId })
}

// ---------------------------------------------------------------------------
// S1b-2: raw inward write-source + profile for the C6 safe-write lifecycle
//
// The C6 planner (external-write-dry-run.cjs) drives the FULL dry-run -> apply ->
// token -> revision-fence -> per-row -> dead-letter lifecycle and consumes a raw
// write-source (test/lookupByKey/insertRows/updateRows) + a target-write profile
// (the S1b-1 seam). This lets the OWN metasheet:multitable target ride the SAME
// safe lifecycle as data-source:sql-write-gated, writing ONLY to own plugin-scoped
// sheets (zero external write).
//
// NOTE: this write-source + profile ARE S1a's write contract. The earlier adapter-level
// `targetWriteLifecycle` (lookup/apply) method surface was RETIRED (S1a-retire) as
// orphaned — the C6 planner consumes the profile + raw source and produces its own
// values-free evidence, never an adapter `targetWriteLifecycle`. This file intentionally
// does NOT expose one: a write-performing apply outside the C6 lifecycle would be an
// ungated bypass of the token/revision gate.
// ---------------------------------------------------------------------------
const MULTITABLE_WRITE_TARGET_KIND = 'metasheet:multitable'

const MULTITABLE_WRITE_PROFILE = {
  kind: MULTITABLE_WRITE_TARGET_KIND,
  normalizeCapabilityState(result) {
    const state = result && result.capabilityState
    if (
      !state || typeof state !== 'object' ||
      typeof state.ownSheetTarget !== 'boolean' ||
      typeof state.externalWrite !== 'boolean'
    ) {
      throw new AdapterValidationError('metasheet:multitable write target capability state is unavailable', {
        field: 'capabilityState',
      })
    }
    return {
      success: result.success === true,
      ownSheetTarget: state.ownSheetTarget,
      externalWrite: state.externalWrite,
    }
  },
  assertSafeCapabilityState(state) {
    // Real safety property (not a rubber stamp): writes are scoped to OWN plugin sheets and
    // never reach an external system. A misconfigured target fails closed.
    if (state.ownSheetTarget !== true || state.externalWrite !== false) {
      throw new AdapterValidationError('metasheet:multitable write target is not own-sheet scoped', {
        field: 'capabilityState',
      })
    }
  },
}

function invertFieldMap(logicalToPhysical) {
  const out = {}
  for (const [logical, physical] of Object.entries(logicalToPhysical || {})) out[physical] = logical
  return out
}

function mapRecordFieldsToLogical(data, physicalToLogical) {
  const mapped = {}
  for (const [field, value] of Object.entries(data || {})) {
    mapped[physicalToLogical[field] || field] = value
  }
  return mapped
}

// Builds the raw inward write-source the C6 planner consumes (same shape as the host
// context.api.dataSourceWrites facade), backed by context.api.multitable.records over our
// own plugin sheets. Field names are mapped logical<->physical so the planner's value-diff
// classifier (logical) and the record store (physical) agree.
//
// The plan compares source rows with stored rows, so building it reads the target sheet: `operatorId` is the user who
// asked for it, `targetObject` the one object the plan writes and `targetFields` its mapped non-key fields.
function createMetaSheetMultitableWriteSource({ system, context, governedSheetProbe, operatorId, targetObject, targetFields } = {}) {
  const normalizedSystem = normalizeExternalSystemForAdapter(system)
  const objects = normalizeObjects(normalizedSystem.config)
  const fieldMapCache = new Map()
  // S3 fix round 2 (F3): per object, is the configured sheet a read-only system sheet (host probe, once per run).
  // PR-6: per object, the governed-sheet probe's answer — SHARED by `test()` and the row writes, so a C6 request
  // probes each object once (failures never cached).
  const caches = { systemSheet: new Map(), governedSheet: new Map() }
  const governance = { probe: governedSheetProbe === undefined ? null : governedSheetProbe, tenantId: normalizedSystem.tenantId }
  // One write source serves one request, and the planner hands it one row at a time: the question whose sheets these are
  // is asked once before the first read and once more before the first write, not once a row. A refusal is not kept.
  const confirmed = { read: false, write: false }
  const assertOwnSheets = async (use) => {
    if (confirmed[use]) return
    await assertSystemSheetsOfTenant(context, normalizedSystem)
    confirmed[use] = true
  }
  // The C6 planner drives insertRows/updateRows one row at a time, so the guard's per-object
  // cache is what keeps the ownership read to ONE call for the whole apply.
  const ownershipGuard = createMultitableOwnershipGuard({ context })

  async function fieldMapForObject(objectConfig) {
    if (fieldMapCache.has(objectConfig.objectId)) return fieldMapCache.get(objectConfig.objectId)
    const resolved = {
      ...objectConfig.fieldIdMap,
      ...await resolveProvisionedFieldIdMap(context, objectConfig),
    }
    fieldMapCache.set(objectConfig.objectId, resolved)
    return resolved
  }

  // D2: the machine-column keys of a stock-prep target (null for every other target), resolved once per object AFTER
  // the pre-write assertion (the probe answer it consults is the one that assertion cached); a failure is never cached.
  const machineKeys = createMachineKeyResolver({ context, caches, governance })

  // T-77 incremental review P2 (round 2): THE per-object preparation of a C6 write, shared by insertRows, updateRows and
  // the dry-run preview (previewWriteSkip), so the preview runs every check the write runs, in the same order: the
  // field map, the ownership guard's shield for the rows' candidate fields, the refusal of a human-owned (protected)
  // KEY field (METASHEET_MULTITABLE_OWNERSHIP_PROTECTED_KEY_FIELD — a target misconfiguration, never a skip), then the
  // machine write-back keys of a stock-prep target with their own key refusal. Throws what the write would throw.
  async function prepareWriteSourceObject(objectConfig, rows, policy) {
    const logicalToPhysical = await fieldMapForObject(objectConfig)
    const keyFields = writeSourceKeyFields(policy, objectConfig)
    const shield = await ownershipGuard.forObject(objectConfig, candidateWriteFields(rows, objectConfig))
    // REVIEW (C6): the CREATE path needs this refusal even more than the update path does.
    // Stripping a protected KEY here would insert a row with no key; the next refresh's
    // lookupByKey would miss it and insert a duplicate, and the divergence compounds every
    // run. Same predicate, same typed refusal, same key resolution on every C6 entry.
    ownershipGuard.assertKeyFieldsWritable(shield, objectConfig.objectId, keyFields)
    const objectMachineKeys = await machineKeys.forObject(objectConfig, logicalToPhysical, keyFields)
    const physicalKeyFields = keyFields.map((field) => mapLogicalFieldName(field, logicalToPhysical))
    return { logicalToPhysical, keyFields, physicalKeyFields, shield, objectMachineKeys }
  }

  function isMachineColumn(objectConfig, logicalToPhysical, field) {
    const keys = machineKeys.resolved(objectConfig)
    return keys && (keys.has(field) || keys.has(mapLogicalFieldName(field, logicalToPhysical)))
  }

  function planColumnIds(objectConfig, logicalToPhysical) {
    if (!Array.isArray(targetFields)) throw sheetReadRefusal()
    const ids = objectConfig.keyFields.map(field => mapLogicalFieldName(field, logicalToPhysical))
    for (const field of targetFields) {
      if (objectConfig.keyFields.includes(field) || isMachineColumn(objectConfig, logicalToPhysical, field)) continue
      const root = field.split('.').find(Boolean)?.replace(/\[\]$/, '')
      ids.push(mapLogicalFieldName(root, logicalToPhysical))
    }
    return ids
  }

  // The planner creates one policy per plan and passes it to each single-row call.
  const planChecks = new WeakMap()

  function targetColumns(objectConfig, logicalToPhysical, physicalKeyFields, check) {
    if (objectConfig.objectId !== targetObject) throw sheetReadRefusal()
    const requiredFieldIds = [...physicalKeyFields, ...planColumnIds(objectConfig, logicalToPhysical)]
    return check(requiredFieldIds)
  }

  return {
    beginLookupPage(policy) {
      const { sheetId } = getObjectConfig(objects, targetObject)
      const input = { context, operatorId, sheetId }
      planChecks.set(policy, { compare: createTargetLookupCheck(input), update: createTargetLookupCheck(input) })
    },
    async test() {
      await assertOwnSheets('read')
      const recordsApi = context && context.api && context.api.multitable && context.api.multitable.records
      const ready = Boolean(
        recordsApi &&
        typeof recordsApi.createRecord === 'function' &&
        typeof recordsApi.queryRecords === 'function' &&
        typeof recordsApi.patchRecord === 'function' &&
        Object.keys(objects).length > 0,
      )
      // fail closed: a missing/partial records API or no configured objects -> success:false
      // -> the planner raises C6_WRITE_TARGET_TEST_FAILED before any write.
      //
      // PR-6: the C6 planner calls `test()` FIRST in both phases (dry-run: before the source read and the token
      // mint; apply: right after the token is consumed, before any row), and nothing catches it — so a governed
      // sheet is refused HERE as one typed 409 (no token minted; at apply no row written). A refusal thrown from
      // insertRows / updateRows would instead be caught per row and become dead letters. `test()` probes
      // EVERY configured object, not only the one the plan writes (fail closed). Throwing, not
      // `success: false`, keeps the code (success:false would collapse into 422 C6_WRITE_TARGET_TEST_FAILED).
      if (ready) {
        const target = getObjectConfig(objects, targetObject)
        const { hidden } = await authorizeTargetLookup({ context, operatorId, sheetId: target.sheetId })
        for (const objectConfig of Object.values(objects)) {
          await assertSheetNotGoverned({ governance, objectConfig, cache: caches.governedSheet, surface: 'c6_target_test' })
          // D2 round 2: a stock-prep object resolves its machine columns HERE, so an unresolvable registered sheet is
          // refused as one typed error before any row, and the planner can leave them out of its value diff (F3).
          // Every other object makes no call here at all (its test() call trace is byte-identical to before).
          if (isStockPreparationMachineColumnTarget(objectConfig, caches.governedSheet)) {
            await machineKeys.forObject(objectConfig, await fieldMapForObject(objectConfig), objectConfig.keyFields)
          }
        }
        const storedIds = hidden.size > 0 ? await fieldMapForObject(target) : {}
        if (planColumnIds(target, storedIds).some(field => hidden.has(field))) throw sheetReadRefusal()
      }
      return {
        success: ready,
        capabilityState: { ownSheetTarget: true, externalWrite: false },
      }
    },
    async lookupByKey(dataSourceId, object, key, policy, principal) {
      await assertOwnSheets('read')
      if (object !== targetObject) throw sheetReadRefusal()
      const recordsApi = getRecordsApi(context)
      const objectConfig = getObjectConfig(objects, object)
      const logicalToPhysical = await fieldMapForObject(objectConfig)
      const physicalToLogical = invertFieldMap(logicalToPhysical)
      const physicalKeyData = mapRecordFieldsForWrite(key || {}, logicalToPhysical)
      const physicalKeyFields = Object.keys(key || {}).map((field) => mapLogicalFieldName(field, logicalToPhysical))
      if (physicalKeyFields.length === 0 || typeof recordsApi.queryRecords !== 'function') {
        return { data: [], metadata: {} }
      }
      const check = planChecks.get(policy)?.compare || createTargetLookupCheck({ context, operatorId, sheetId: objectConfig.sheetId })
      const { readable } = await targetColumns(objectConfig, logicalToPhysical, physicalKeyFields, check)
      // IMPORTANT: fetch >1 (NOT the upsert helper's limit:1 findExistingRecord). MetaSheet
      // sheets do NOT enforce uniqueness on a logical key, so duplicate-key rows must surface
      // as multiple rows — that is what lets the C6 planner's ambiguity guard
      // (existingRows.length > 1 -> 'held'/ambiguous_target_key) fire instead of silently
      // updating one. Mirrors the SQL facade's deliberate limit:2.
      const filters = {}
      for (const field of physicalKeyFields) filters[field] = physicalKeyData[field]
      const matches = await recordsApi.queryRecords({ sheetId: objectConfig.sheetId, filters, limit: 2, offset: 0 })
      const list = Array.isArray(matches) ? matches : []
      const shown = (data) => Object.fromEntries(Object.entries(data || {}).filter(([field]) => readable.has(field)))
      // map each stored physical record back to logical so the planner's writableFields
      // value-diff compares like-for-like.
      return { data: list.map((record) => mapRecordFieldsToLogical(shown(record.data), physicalToLogical)), metadata: {} }
    },
    async insertRows(dataSourceId, object, rows, policy, principal) {
      await assertOwnSheets('write')
      const recordsApi = getRecordsApi(context)
      const objectConfig = getObjectConfig(objects, object)
      await assertTargetSheetWritable({ recordsApi, objectConfig, caches, governance, surface: 'c6_insert_rows' })
      const { logicalToPhysical, physicalKeyFields: physicalInsertKeys, shield, objectMachineKeys } = await prepareWriteSourceObject(objectConfig, rows, policy)
      const created = []
      let machineColumnsOnlySkipped = 0
      for (const row of rows) {
        // D2 round 2 (F1): a create on a stock-prep target carries no machine column; T-77 review P2: and a row left with
        // nothing but its key after the ownership and machine strips is not created at all (projectWriteSourceRow).
        const projected = projectWriteSourceRow({
          row, objectConfig, guard: shield.strip, logicalToPhysical, objectMachineKeys, physicalKeyFields: physicalInsertKeys,
        })
        if (projected.skip === 'ownership_guard_empty_payload') continue
        if (projected.skip === 'machine_writeback_columns_only') {
          // Reported (as updateRows reports it), so the C6 apply loop counts this row as a skip, never as written.
          machineColumnsOnlySkipped += 1
          continue
        }
        created.push(await recordsApi.createRecord({ sheetId: objectConfig.sheetId, data: projected.data }))
      }
      return { data: created, metadata: {}, ...(machineColumnsOnlySkipped > 0 ? { machineColumnsOnlySkipped } : {}) }
    },
    async updateRows(dataSourceId, object, rows, policy, principal) {
      await assertOwnSheets('write')
      if (object !== targetObject) throw sheetReadRefusal()
      const recordsApi = getRecordsApi(context)
      const objectConfig = getObjectConfig(objects, object)
      const check = planChecks.get(policy)?.update || createTargetLookupCheck({ context, operatorId, sheetId: objectConfig.sheetId })
      await check()
      await assertTargetSheetWritable({ recordsApi, objectConfig, caches, governance, surface: 'c6_update_rows' })
      const { logicalToPhysical, physicalKeyFields, shield, objectMachineKeys } = await prepareWriteSourceObject(objectConfig, rows, policy)
      let rowCount = 0
      let machineColumnsOnlySkipped = 0
      for (const row of rows) {
        // Guard-skipped rows never reach the lookup: an empty patch is a no-op write, and
        // skipping before findExistingRecord keeps a stripped row from raising the
        // "update target row not found" failure for a write it was never going to perform.
        const projected = projectWriteSourceRow({
          row, objectConfig, guard: shield.strip, logicalToPhysical, objectMachineKeys, physicalKeyFields,
        })
        if (projected.skip === 'ownership_guard_empty_payload') continue
        // Lookup uses the FULL row (a protected key is safe to read by); only the patch is stripped.
        const physicalRow = mapRecordFieldsForWrite(projected.logicalRow, logicalToPhysical)
        await targetColumns(objectConfig, logicalToPhysical, physicalKeyFields, check)
        const existing = await findExistingRecord(recordsApi, objectConfig, physicalRow, physicalKeyFields)
        if (!existing || !existing.id) {
          throw new AdapterValidationError('metasheet:multitable update target row not found for key', { object })
        }
        const changes = projected.changes
        if (objectMachineKeys) {
          // D2: a stock-prep target — machine columns stripped, the version read fences the update; a conflict
          // throws the closed retryable code, which the C6 row loop dead-letters under that code.
          const fenced = await patchMachineColumnTarget({ recordsApi, objectConfig, existing, changes, machineKeys: objectMachineKeys, keyFields: physicalKeyFields })
          if (!fenced) {
            // Round 2 (F3): reported, so the C6 apply loop counts this row as a skip, never as written.
            machineColumnsOnlySkipped += 1
            continue
          }
          rowCount += 1
          continue
        }
        await recordsApi.patchRecord({ sheetId: objectConfig.sheetId, recordId: existing.id, changes })
        rowCount += 1
      }
      return { rowCount, results: [], ...(machineColumnsOnlySkipped > 0 ? { machineColumnsOnlySkipped } : {}) }
    },
    // D2 round 2 (F3): the planner leaves these writable fields out of its value diff — the ones that name a machine
    // write-back column of a stock-prep target (logical id, alias or physical id). Read from the keys `test()` already
    // resolved (the planner calls `test()` first in both phases): no probe and no provisioning call here. Every other
    // target answers [] (the planner is then byte-identical). Optional: the planner checks for the method.
    async machineColumnDiffExclusions(dataSourceId, object, writableFields) {
      const objectConfig = getObjectConfig(objects, object)
      if (!machineKeys.resolved(objectConfig)) return []
      const logicalToPhysical = await fieldMapForObject(objectConfig)
      return (Array.isArray(writableFields) ? writableFields : []).filter(field => isMachineColumn(objectConfig, logicalToPhysical, field))
    },
    // T-77 incremental review P2: what the write path would do with this planned row WITHOUT writing — null when it
    // writes it, else the reason it skips ('machine_writeback_columns_only'). The SAME projection insertRows and
    // updateRows apply (projectWriteSourceRow: the ownership guard's human-owned columns, then the machine write-back
    // columns, then the key-only rule), with the guard's counter-free `project`, so a preview books no run counters.
    // Before it, the SAME per-object preparation the write runs (prepareWriteSourceObject), so a refusal the write would
    // throw — a human-owned KEY field above all (round 2) — is thrown here too and is never previewed as a skip.
    // Answers only for a stock-prep object whose machine keys `test()` already resolved (no probe, no provisioning);
    // every other target answers null with no call at all. Optional: the planner checks for the method.
    async previewWriteSkip(dataSourceId, object, row, policy) {
      const objectConfig = getObjectConfig(objects, object)
      if (!machineKeys.resolved(objectConfig)) return null
      const { logicalToPhysical, physicalKeyFields, shield, objectMachineKeys } = await prepareWriteSourceObject(objectConfig, [row], policy)
      const projected = projectWriteSourceRow({
        row, objectConfig, guard: shield.project, logicalToPhysical, objectMachineKeys, physicalKeyFields,
      })
      return projected.skip
    },
    // Diagnostic only - values-free counts for the run. NOT part of the C6 raw write-source
    // seam (test/lookupByKey/insertRows/updateRows), which the planner validates by presence.
    ownershipGuardSummary() {
      return ownershipGuard.summary()
    },
  }
}

// S1b-3: derive the FLAT planner target config (what the C6 planner's normalizeTargetConfig
// expects) from the multitable object config + the pipeline's field mappings. object/keyFields
// come from the object config; writableFields are the MAPPED non-key targetFields (the fields
// actually present in the transformed record), intersected with the object's fields — so the
// planner's value-diff classify is idempotent. (Deriving writableFields from ALL object fields
// would compare an unmapped field as undefined-vs-stored and force perpetual 'update'.)
function deriveMultitablePlannerTargetConfig({ system, object, fieldMappings = [] } = {}) {
  const normalizedSystem = normalizeExternalSystemForAdapter(system)
  const objects = normalizeObjects(normalizedSystem.config)
  const objectId = requiredString(object, 'object')
  const objectConfig = getObjectConfig(objects, objectId)
  const keyFields = objectConfig.keyFields
  if (keyFields.length === 0) {
    throw new AdapterValidationError('metasheet:multitable C6 write requires keyFields on the target object', { object: objectId })
  }
  const keySet = new Set(keyFields)
  const fieldNameSet = objectConfig.fieldNames
  const seen = new Set()
  const writableFields = []
  for (const mapping of Array.isArray(fieldMappings) ? fieldMappings : []) {
    const target = mapping && (mapping.targetField || mapping.target)
    if (typeof target !== 'string' || target.length === 0) continue
    if (keySet.has(target) || seen.has(target)) continue
    if (fieldNameSet.size > 0 && !fieldNameSet.has(target)) continue // only real sheet fields
    seen.add(target)
    writableFields.push(target)
  }
  if (writableFields.length === 0) {
    throw new AdapterValidationError('metasheet:multitable C6 write requires at least one mapped non-key writable field', { object: objectId })
  }
  return {
    dataSourceId: normalizedSystem.id || objectId, // opaque to the multitable write-source (it resolves object -> sheetId)
    object: objectId,
    keyFields,
    writableFields,
  }
}

const METASHEET_MULTITABLE_ADAPTER_METADATA = {
  label: 'MetaSheet multitable',
  roles: ['target'],
  supports: ['testConnection', 'listObjects', 'getSchema', 'upsert'],
  advanced: false,
  guardrails: {
    read: {
      supported: false,
    },
    write: {
      hostOwned: true,
      pluginScopedSheetsOnly: true,
      supportsAppend: true,
      supportsUpsertByKey: true,
    },
    ui: {
      recommendedForCleansedOutput: true,
    },
  },
}

module.exports = {
  METASHEET_MULTITABLE_ADAPTER_METADATA,
  MULTITABLE_WRITE_TARGET_KIND,
  MULTITABLE_WRITE_PROFILE,
  // Re-exported so a caller can catch the ownership refusal by type - and match a preview's
  // wouldRefuse[].code against the same constant - without reaching into the guard module.
  MultitableOwnershipGuardError,
  OWNERSHIP_GUARD_PROTECTED_KEY_FIELD,
  // S3 fix round 2 (F3): the read-only system-sheet refusal, catchable by type / code.
  MultitableSystemSheetWriteError,
  METASHEET_MULTITABLE_SYSTEM_SHEET_READ_ONLY,
  // D2: the retryable version conflict of a stock-prep target's fenced update, catchable by type / code.
  MultitableVersionConflictError,
  METASHEET_MULTITABLE_VERSION_CONFLICT,
  // Round 2: the unreadable-version code (F5) and the machine-column refusal codes (F0).
  MultitableVersionUnreadableError,
  METASHEET_MULTITABLE_VERSION_UNREADABLE,
  MACHINE_COLUMN_WRITE_CODES,
  // Batch-refresh step 4 PR-6: the governed-sheet refusal (409) and the not-wired refusal (501), catchable by type /
  // code, and the closed list of seams that raise them.
  StockPreparationGovernedSheetWriteError,
  GOVERNED_SHEET_WRITE_CODES,
  GOVERNED_SHEET_WRITE_SURFACES,
  createMetaSheetMultitableWriteSource,
  deriveMultitablePlannerTargetConfig,
  createMetaSheetMultitableTargetAdapter,
  createMetaSheetMultitableTargetAdapterFactory,
  __internals: {
    normalizeObjects,
    normalizeFields,
    normalizeFieldIdMap,
    projectRecordForWrite,
    candidateWriteFields,
    mapRecordFieldsForWrite,
    resolveProvisionedFieldIdMap,
    resolvedKeyFields,
    writeSourceKeyFields,
    isStockPreparationMachineColumnTarget,
    isRegisteredSheet,
    machineColumnKeysFor,
    omitMachineColumns,
    createMachineKeyResolver,
  },
}
