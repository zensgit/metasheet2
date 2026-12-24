'use strict'

// Private read for the pull-tier execution history. The route proves the scope first and audits the page
// before sending it. No current sheet, execution intent, review baseline, actor or write result is projected.
const { changePlanFingerprintOf, contentTriggerFieldIds } = require('./stock-preparation-continuation-pairing.cjs')
const { CHANGE_PLAN_RECORD_CEILING, READ_CEILINGS, REFRESH_STORE_ERROR_CODES } = require('./stock-preparation-continuation-store.cjs')
const { REFRESH_DECISION_ERROR_CODES, StockPreparationRefreshDecisionError } = require('./stock-preparation-refresh-decisions.cjs')
const { assertExtensionFieldIdValid } = require('./stock-preparation-extension-namespace.cjs')
const { __internals: { normalizeInstalledFieldProperties } } = require('./stock-preparation-conflict-planner.cjs')
const { STOCK_PREPARATION_MAIN_TABLE_TEMPLATE } = require('./stock-preparation-templates.cjs')

const PAGE_SIZE = 20
const TEMPLATE_FIELD_IDS = STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.fields.map((field) => field.id)

function notFound() {
  return new StockPreparationRefreshDecisionError(404, REFRESH_STORE_ERROR_CODES.EXECUTION_NOT_FOUND, 'no confirmation is available for this execution', { partial: false })
}

function invalidCursor() {
  return new StockPreparationRefreshDecisionError(400, REFRESH_DECISION_ERROR_CODES.REQUEST_INVALID, 'recordCursor is invalid', { field: 'recordCursor' })
}

function pageOffset(value = 0) {
  const offset = typeof value === 'string' && /^(0|[1-9][0-9]{0,3})$/.test(value) ? Number(value) : value
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= CHANGE_PLAN_RECORD_CEILING || offset % PAGE_SIZE !== 0) throw invalidCursor()
  return offset
}

function object(value) {
  if (!value || typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function handle(value) {
  return typeof value === 'string' && value.trim() !== '' && !/[\x00-\x1f\x7f-\x9f]/.test(value)
    && value !== 'prototype' && !Object.hasOwn(Object.prototype, value)
}

function scalar(value) {
  return value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value)
}

// Only the planner's content-trigger band, never all template fields or a blanket ext_* match. Unknown
// ownership fails closed. Template collisions and raw payload names are also barred for installed extensions.
function allowedFields({ action, installedFieldProperties }) {
  const ids = new Set(contentTriggerFieldIds({ installedFieldProperties }))
  // A project-specific template may remove a field from the system band, never widen this history read.
  if (action?.template) {
    const current = new Set(contentTriggerFieldIds({ template: action.template, installedFieldProperties }))
    for (const id of ids) if (!current.has(id)) ids.delete(id)
  }
  // The planner keeps the first definition of duplicate metadata. Private reads require unambiguous ownership.
  const seen = new Set()
  for (const { fieldId } of normalizeInstalledFieldProperties(installedFieldProperties)) {
    if (seen.has(fieldId)) ids.delete(fieldId)
    seen.add(fieldId)
  }
  for (const id of ids) {
    if (!id.startsWith('ext_')) continue
    try {
      assertExtensionFieldIdValid(id, { templateFieldIds: TEMPLATE_FIELD_IDS })
    } catch {
      ids.delete(id)
    }
  }
  return ids
}

function utcTimestamp(value) {
  return typeof value === 'string' && value.length === 24 && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value
}

// The store verifies the original holds. Keep this additional projection closed even if the
// internal shape grows. Queue times represent first openings, never source or execution times.
function projectQueueEvidence(evidence, confirmedAt) {
  if (!object(evidence)) return null
  const { firstOpenedAt, lastOpenedAt, holdCount, directCount, candidateCount, relationshipCount } = evidence
  if (!utcTimestamp(firstOpenedAt) || !utcTimestamp(lastOpenedAt) || firstOpenedAt > lastOpenedAt || lastOpenedAt > confirmedAt
    || !Number.isSafeInteger(holdCount) || holdCount < 1 || holdCount > READ_CEILINGS.hold
    || (holdCount === 1 && firstOpenedAt !== lastOpenedAt)
    || ![directCount, candidateCount, relationshipCount].every((n) => Number.isSafeInteger(n) && n >= 0)
    || directCount + candidateCount + relationshipCount !== holdCount) return null
  return { firstOpenedAt, lastOpenedAt, holdCount, directCount, candidateCount, relationshipCount }
}

// Verify the ENTIRE plan before returning even its first page. Absorbed fields are review-only and outside
// the fingerprint. Drop them before counting and paging, including rows made entirely of such fields.
function confirmedRecords(plan, projectNo, allowed) {
  const { recordSet, recordCount, writeRecordCount, sourceContentDigest, confirmedAt } = plan
  if (!Array.isArray(recordSet) || recordSet.length !== recordCount || recordCount > CHANGE_PLAN_RECORD_CEILING
    || !Number.isSafeInteger(writeRecordCount) || writeRecordCount < 1 || writeRecordCount > recordCount
    || !handle(sourceContentDigest) || !utcTimestamp(confirmedAt)) throw notFound()

  const ids = new Set()
  const keys = new Set()
  const records = []
  for (const record of recordSet) {
    if (!object(record) || !handle(record.recordId) || ids.has(record.recordId) || !handle(record.key) || !object(record.fields)) throw notFound()
    ids.add(record.recordId)
    const entries = Object.entries(record.fields)
    if (!entries.length) throw notFound()
    const fields = {}
    for (const [id, cell] of entries) {
      if (!object(cell) || !handle(id) || (Object.hasOwn(cell, 'reviewOnly') && typeof cell.reviewOnly !== 'boolean')) throw notFound()
      if (cell.reviewOnly === true) continue
      if (!allowed.has(id) || !Object.hasOwn(cell, 'before') || !Object.hasOwn(cell, 'after')
        || !scalar(cell.before) || !scalar(cell.after)) throw notFound()
      fields[id] = { before: cell.before, after: cell.after }
    }
    if (!Object.keys(fields).length) continue
    if (keys.has(record.key)) throw notFound()
    keys.add(record.key)
    records.push({ recordId: record.recordId, key: record.key, fields })
  }
  if (records.length !== writeRecordCount || changePlanFingerprintOf({ projectNo, records, sourceContentDigest }) !== plan.planFingerprint) throw notFound()
  // The fingerprint sorts by record id. Use the same stable ordering even if the JSON array was reordered.
  return records.sort((a, b) => a.recordId < b.recordId ? -1 : (a.recordId > b.recordId ? 1 : 0))
}

async function readExecutionConfirmation(ctx, { executionId, recordCursor } = {}) {
  const start = pageOffset(recordCursor)
  const scope = ctx && ctx.scope
  if (!scope || ![scope.tenantId, scope.sheetId, scope.projectNo].every((s) => typeof s === 'string' && s && s === s.trim())
    || typeof executionId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(executionId)) throw notFound()
  if (typeof ctx.store?.readExecutionConfirmation !== 'function') {
    throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'execution confirmation reads are unavailable')
  }
  let plan
  try {
    plan = await ctx.store.readExecutionConfirmation({ ...scope, executionId })
  } catch (error) {
    if ([REFRESH_STORE_ERROR_CODES.TENANT_MISMATCH, REFRESH_STORE_ERROR_CODES.CONFIRM_STALE, REFRESH_STORE_ERROR_CODES.EXECUTION_NOT_FOUND].includes(error?.code)) throw notFound()
    const unavailable = error?.code === REFRESH_STORE_ERROR_CODES.STORE_UNAVAILABLE
    const code = unavailable ? REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE : REFRESH_DECISION_ERROR_CODES.STORE_FAILED
    throw new StockPreparationRefreshDecisionError(unavailable ? 501 : 503, code, 'execution confirmation read failed', { partial: false })
  }
  if (!object(plan) || plan.executionId !== executionId) throw notFound()
  let records
  try {
    records = confirmedRecords(plan, scope.projectNo, allowedFields(ctx))
  } catch {
    // Malformed storage or extension metadata cannot reveal a field name, record id, digest or value.
    throw notFound()
  }
  if (start >= records.length) throw invalidCursor()
  const queueEvidence = projectQueueEvidence(plan.queueEvidence, plan.confirmedAt)
  return {
    executionId,
    ...(queueEvidence ? { queueEvidence } : {}),
    planFingerprint: plan.planFingerprint,
    confirmedAt: plan.confirmedAt,
    recordCount: records.length,
    recordCursor: start,
    nextCursor: start + PAGE_SIZE < records.length ? start + PAGE_SIZE : null,
    records: records.slice(start, start + PAGE_SIZE).map(({ key, fields }) => ({ key, fields })),
  }
}

module.exports = { readExecutionConfirmation }
