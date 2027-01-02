'use strict'

// ---------------------------------------------------------------------------
// MetaSheet staging source adapter - plugin-integration-core
//
// Reads rows from plugin-owned staging multitable sheets through the host
// multitable records API. This lets Data Factory dry-run `staging -> target`
// pipelines before an external PLM/SQL source is fully connected.
// ---------------------------------------------------------------------------

const {
  AdapterValidationError,
  createReadResult,
  normalizeExternalSystemForAdapter,
  normalizeReadRequest,
  unsupportedAdapterOperation,
} = require('../contracts.cjs')
const { assertSystemSheetsOfTenant } = require('../multitable-sheet-org.cjs')
const { authorizeSheetRead, sheetReadRefusal } = require('../multitable-sheet-read-authority.cjs')
const { listStagingDescriptors } = require('../staging-installer.cjs')
const { bindSourceFieldCheck, checkMappingInputs } = require('../transform-engine.cjs')
const { normalizeWatermarkConfig } = require('../watermark.cjs')
const { SANITIZATION_MARKER_PATTERN } = require('../payload-redaction.cjs')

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

function normalizeField(field) {
  if (typeof field === 'string') {
    return { name: field, label: field, type: 'string' }
  }
  if (!isPlainObject(field)) {
    throw new AdapterValidationError('staging field must be a string or object', { field: 'config.objects[].fields[]' })
  }
  const name = requiredString(field.id || field.name, 'field.name')
  return {
    name,
    label: optionalString(field.name) || optionalString(field.label) || name,
    type: optionalString(field.type) || 'string',
    ...(Array.isArray(field.options) ? { options: field.options.map(String) } : {}),
  }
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

function descriptorFieldsForObject(objectId) {
  const descriptor = listStagingDescriptors().find((item) => item.id === objectId)
  if (!descriptor) return []
  return Array.isArray(descriptor.fieldDetails) && descriptor.fieldDetails.length > 0
    ? descriptor.fieldDetails
    : descriptor.fields || []
}

function normalizeFields(config = {}, objectId = null) {
  const detailed = Array.isArray(config.fieldDetails) ? config.fieldDetails : null
  const fields = detailed || (Array.isArray(config.fields) ? config.fields : [])
  const fallbackFields = fields.length > 0 ? fields : descriptorFieldsForObject(objectId)
  return fallbackFields.map(normalizeField)
}

function targetArrayToObjects(targets) {
  const objects = {}
  for (const target of Array.isArray(targets) ? targets : []) {
    if (!isPlainObject(target)) continue
    const id = optionalString(target.id)
    const sheetId = optionalString(target.sheetId)
    if (!id || !sheetId) continue
    objects[id] = {
      name: optionalString(target.name) || id,
      sheetId,
      viewId: optionalString(target.viewId),
      baseId: optionalString(target.baseId),
      openLink: optionalString(target.openLink),
      fields: Array.isArray(target.fields) ? target.fields : [],
      fieldDetails: Array.isArray(target.fieldDetails) ? target.fieldDetails : undefined,
    }
  }
  return objects
}

function normalizeObjects(config = {}) {
  const rawObjects = isPlainObject(config.objects) ? config.objects : targetArrayToObjects(config.targets)
  const objects = {}
  const configProjectId = optionalString(config.projectId)
  for (const [objectId, objectConfig] of Object.entries(rawObjects)) {
    if (!isPlainObject(objectConfig)) {
      throw new AdapterValidationError(`config.objects.${objectId} must be an object`, {
        field: `config.objects.${objectId}`,
      })
    }
    const sheetId = requiredString(objectConfig.sheetId, `config.objects.${objectId}.sheetId`)
    const name = optionalString(objectConfig.name) || optionalString(objectConfig.label) || objectId
    objects[objectId] = {
      objectId,
      name,
      label: optionalString(objectConfig.label) || name,
      sheetId,
      viewId: optionalString(objectConfig.viewId),
      baseId: optionalString(objectConfig.baseId),
      openLink: optionalString(objectConfig.openLink),
      projectId: optionalString(objectConfig.projectId) || configProjectId,
      fields: normalizeFields(objectConfig, objectId),
      fieldIdMap: normalizeFieldIdMap(objectConfig.fieldIdMap, `config.objects.${objectId}.fieldIdMap`),
    }
  }
  return objects
}

function getRecordsApi(context) {
  const recordsApi = context && context.api && context.api.multitable && context.api.multitable.records
  if (!recordsApi || typeof recordsApi.queryRecords !== 'function') {
    throw new AdapterValidationError('MetaSheet staging source requires context.api.multitable.records.queryRecords()', {
      field: 'context.api.multitable.records.queryRecords',
    })
  }
  return recordsApi
}

function getProvisioningApi(context) {
  return context && context.api && context.api.multitable && context.api.multitable.provisioning
    ? context.api.multitable.provisioning
    : null
}

function logicalFieldNames(objectConfig) {
  return Array.from(new Set((objectConfig.fields || [])
    .map((field) => optionalString(field && field.name))
    .filter(Boolean)))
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

function invertFieldIdMap(fieldIdMap = {}) {
  const aliases = {}
  for (const [logicalField, physicalField] of Object.entries(fieldIdMap)) {
    const logical = optionalString(logicalField)
    const physical = optionalString(physicalField)
    if (logical && physical && logical !== physical) aliases[physical] = logical
  }
  return aliases
}

function applyLogicalFieldAliases(data, physicalToLogical = {}) {
  if (!isPlainObject(data)) return data
  const normalized = { ...data }
  for (const [physicalField, logicalField] of Object.entries(physicalToLogical)) {
    if (
      Object.prototype.hasOwnProperty.call(normalized, physicalField) &&
      !Object.prototype.hasOwnProperty.call(normalized, logicalField)
    ) {
      normalized[logicalField] = normalized[physicalField]
    }
  }
  return normalized
}

function parseOffsetCursor(cursor) {
  if (cursor === null || cursor === undefined || cursor === '') return 0
  const numeric = Number(cursor)
  if (!Number.isInteger(numeric) || numeric < 0) {
    throw new AdapterValidationError('cursor must be a non-negative offset', { field: 'cursor' })
  }
  return numeric
}

function namedColumnRefusal() {
  const error = new AdapterValidationError('Sheet unavailable. Check the source fields and field ID map.')
  error.status = 403
  error.code = 'FORBIDDEN'
  return error
}

function checkPipelineInputs({ fieldMappings, idempotencyKeyFields, watermarkConfig }, check) {
  checkMappingInputs(fieldMappings, check)
  if (Array.isArray(idempotencyKeyFields)) {
    const [id, revision, ...dimensions] = idempotencyKeyFields
    for (const path of [id || 'id', revision || 'revision', ...dimensions]) check(path)
  }
  if (watermarkConfig) {
    check(watermarkConfig.field)
    for (const field of watermarkConfig.fallbackFields || []) check(field)
  }
}

function readableData(data, columns) {
  return Object.fromEntries(Object.entries(isPlainObject(data) ? data : {}).filter(([field]) => columns.readable.has(field)))
}

function recordData(row, sheetId, physicalToLogical, columns) {
  const record = isPlainObject(row) ? row : {}
  return {
    ...applyLogicalFieldAliases(readableData(record.data, columns), physicalToLogical),
    _metaRecordId: record.id || null,
    _metaRecordVersion: Number.isInteger(record.version) ? record.version : null,
    _metaSheetId: record.sheetId || sheetId,
  }
}

function stagingReadPlan({ config, context, operatorId }) {
  const objects = normalizeObjects(config)
  const fieldNamesCache = new Map()

  function getObjectConfig(object) {
    const objectConfig = objects[object]
    if (!objectConfig) {
      throw new AdapterValidationError(`MetaSheet staging object is not configured: ${object}`, { object })
    }
    return objectConfig
  }

  // `aliases`: stored field id -> logical name. `named`: every field the config names, under either id.
  async function fieldNamesForObject(objectConfig) {
    if (fieldNamesCache.has(objectConfig.objectId)) return fieldNamesCache.get(objectConfig.objectId)
    const resolved = {
      ...objectConfig.fieldIdMap,
      ...await resolveProvisionedFieldIdMap(context, objectConfig),
    }
    const names = {
      aliases: invertFieldIdMap(resolved),
      named: new Set([...Object.values(resolved), ...logicalFieldNames(objectConfig)]),
    }
    fieldNamesCache.set(objectConfig.objectId, names)
    return names
  }

  async function prepareRead(input) {
    const request = normalizeReadRequest(input)
    const objectConfig = getObjectConfig(request.object)
    const { aliases, named } = await fieldNamesForObject(objectConfig)
    const columns = await authorizeSheetRead({ context, operatorId, sheetId: objectConfig.sheetId })
    if ([...named].some(field => columns.hidden.has(field))) throw namedColumnRefusal()
    const checkField = path => {
      const field = String(path || '').split('.').find(Boolean)?.replace(/\[\]$/, '')
      if (columns.hidden.has(field)) throw namedColumnRefusal()
    }
    if (columns.hidden.size) checkPipelineInputs(input, checkField)
    for (const field of Object.keys(request.filters)) {
      if (columns.hidden.has(field)) throw sheetReadRefusal()
      if (!columns.readable.has(field)) throw new AdapterValidationError('Unknown filter field', { field: 'filters' })
    }
    return { request, objectConfig, aliases, columns, checkField }
  }

  return { objects, getObjectConfig, prepareRead }
}

async function checkStoredStagingRow({ config, context, operatorId, pipeline, record, transformed }) {
  const metadata = ['_metaSheetId', '_metaRecordId', '_metaRecordVersion']
  if (!metadata.some(field => Object.hasOwn(record, field) || (transformed && Object.hasOwn(transformed, field)))) return
  const sheetId = record._metaSheetId
  if (!optionalString(sheetId) || sheetId.trim() !== sheetId || SANITIZATION_MARKER_PATTERN.test(sheetId)) {
    throw sheetReadRefusal('无法确认来源表，不能重放。')
  }
  // Only a mapping for the stored sheet can explain the row's logical aliases.
  const object = pipeline.sourceObject
  const mapping = config?.objects?.[object]
  const rowConfig = mapping?.sheetId === sheetId
    ? { projectId: config.projectId, objects: { [object]: mapping } }
    : { objects: { [object]: { sheetId } } }
  const { prepareRead } = stagingReadPlan({ config: rowConfig, context, operatorId })
  const { aliases, columns } = await prepareRead({
    object, fieldMappings: pipeline.fieldMappings,
    idempotencyKeyFields: pipeline.idempotencyKeyFields || [], watermarkConfig: normalizeWatermarkConfig(pipeline.options?.watermark || {}),
  })
  const fields = new Set([...columns.readable, ...metadata])
  for (const [physical, logical] of Object.entries(aliases)) {
    if (columns.readable.has(physical) && Object.hasOwn(record, physical)) fields.add(logical)
  }
  if (Object.keys(record).some(field => !fields.has(field) || columns.hidden.has(field))) throw sheetReadRefusal()
}

function createMetaSheetStagingSourceAdapter({ system, context, operatorId } = {}) {
  const normalizedSystem = normalizeExternalSystemForAdapter(system)
  const { objects, getObjectConfig, prepareRead } = stagingReadPlan({ config: normalizedSystem.config, context, operatorId })
  const assertOwnSheets = () => assertSystemSheetsOfTenant(context, normalizedSystem)
  return {
    async testConnection() {
      await assertOwnSheets()
      getRecordsApi(context)
      const objectCount = Object.keys(objects).length
      return {
        ok: objectCount > 0,
        status: objectCount > 0 ? 'connected' : 'misconfigured',
        connected: objectCount > 0,
        message: objectCount > 0
          ? `MetaSheet staging source ready (${objectCount} object${objectCount === 1 ? '' : 's'})`
          : 'MetaSheet staging source has no configured objects',
      }
    },

    async listObjects() {
      await assertOwnSheets()
      return Object.values(objects).map((objectConfig) => ({
        name: objectConfig.objectId,
        label: objectConfig.label,
        operations: ['read'],
        source: 'metasheet:staging',
        schema: objectConfig.fields,
        openLink: objectConfig.openLink || undefined,
      }))
    },

    async getSchema(input = {}) {
      await assertOwnSheets()
      const object = requiredString(input.object, 'object')
      const objectConfig = getObjectConfig(object)
      return {
        object,
        fields: objectConfig.fields,
        raw: {
          sheetId: objectConfig.sheetId,
          viewId: objectConfig.viewId,
          baseId: objectConfig.baseId,
          openLink: objectConfig.openLink,
        },
      }
    },

    async read(input = {}) {
      // Asked for every page: a sheet moved during a run ends the run at the next page. Before the sheet is read at all.
      await assertOwnSheets()
      const { request, objectConfig, aliases, columns, checkField } = await prepareRead(input)
      const recordsApi = getRecordsApi(context)
      const offset = parseOffsetCursor(request.cursor)
      const rows = await recordsApi.queryRecords({
        sheetId: objectConfig.sheetId,
        filters: request.filters,
        limit: request.limit,
        offset,
      })
      const records = Array.isArray(rows) ? rows.map((row) => recordData(row, objectConfig.sheetId, aliases, columns)) : []
      if (columns.hidden.size) bindSourceFieldCheck(records, checkField)
      const nextOffset = offset + records.length
      return createReadResult({
        records,
        nextCursor: records.length >= request.limit ? String(nextOffset) : null,
        done: records.length < request.limit,
        metadata: {
          object: request.object,
          sheetId: objectConfig.sheetId,
          offset,
          count: records.length,
        },
      })
    },

    upsert: unsupportedAdapterOperation(normalizedSystem.kind, 'upsert'),
  }
}

function createMetaSheetStagingSourceAdapterFactory({ context } = {}) {
  return ({ system, operatorId }) => createMetaSheetStagingSourceAdapter({ system, context, operatorId })
}

const METASHEET_STAGING_ADAPTER_METADATA = {
  label: 'MetaSheet staging multitable',
  roles: ['source'],
  supports: ['testConnection', 'listObjects', 'getSchema', 'read'],
  advanced: false,
  guardrails: {
    read: {
      hostOwned: true,
      dryRunFriendly: true,
      noExternalNetwork: true,
    },
    write: {
      supported: false,
    },
    ui: {
      recommendedForPreSourceDryRun: true,
    },
  },
}

module.exports = {
  METASHEET_STAGING_ADAPTER_METADATA,
  checkStoredStagingRow,
  createMetaSheetStagingSourceAdapter,
  createMetaSheetStagingSourceAdapterFactory,
  __internals: {
    normalizeObjects,
    normalizeFields,
    descriptorFieldsForObject,
    normalizeFieldIdMap,
    invertFieldIdMap,
    applyLogicalFieldAliases,
    parseOffsetCursor,
    recordData,
  },
}
