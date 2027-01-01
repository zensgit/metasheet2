'use strict'

// Private materialization, no I/O or authority. Only decision can come from a request. The
// caller supplies locked server evidence as for planSelectedDispatch, a registered target,
// and a server operation id / timestamp (stable across retries). The transaction must verify
// the live registration, columns, permissions, prior records and single-use source receipt.
// Do not enable a route until subsequent refreshes protect both the split and its predecessor.
const { createHash } = require('node:crypto')
const { isPlainObject } = require('./stock-preparation-common.cjs')
const { deriveStockPreparationProjectSheetObjectId } = require('./stock-preparation-own-base.cjs')
const { planSelectedDispatch } = require('./stock-preparation-selected-dispatch-plan.cjs')
const { pathTokensOf, recordRefOf } = require('./stock-preparation-continuation-pairing.cjs')
const { DECISIONS, planStockPreparationConflicts } = require('./stock-preparation-conflict-planner.cjs')
const { __internals: { mapRecordFields, assertNoHumanFields, assertNoMachineWritebackFields } } = require('./stock-preparation-apply-writer.cjs')
const {
  STOCK_PREPARATION_MAIN_TABLE_TEMPLATE: template, STOCK_PREPARATION_PULL_BATCH_FIELD_IDS,
} = require('./stock-preparation-templates.cjs')

const inputKeys = ['scope', 'source', 'rows', 'decision', 'target', 'registrationId', 'operationId', 'actorId', 'plannedAt']
const operationPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const present = value => typeof value === 'string' && value.length > 0 && value === value.trim() && !value.includes('\0')
const receiptText = value => present(value) && Buffer.byteLength(value) <= 255
const refuse = code => ({ ok: false, code })
const fields = new Map(template.fields.map(field => [field.id, field]))

// Never apply the generic writer's logical-id fallback to a registered sheet. Inspect the
// WHOLE binding before projecting it, so a collision with an unwritten column also refuses.
function projectBindings(target, scope, record) {
  if (!isPlainObject(target) || target.sheetId !== scope.sheetId
    || target.objectId !== deriveStockPreparationProjectSheetObjectId(scope.tenantId, scope.projectNo)
    || (target.keyField !== undefined && target.keyField !== 'idempotencyKey')
    || !isPlainObject(target.fieldIdMap)) return null
  const bindings = target.fieldIdMap
  const used = new Set()
  for (const physical of Object.values(bindings)) {
    if (!present(physical) || used.has(physical) || fields.has(physical) || Object.hasOwn(bindings, physical)
      || Object.hasOwn(Object.prototype, physical) || STOCK_PREPARATION_PULL_BATCH_FIELD_IDS.includes(physical)) return null
    used.add(physical)
  }
  const ids = Object.keys(record)
  if (!ids.every(id => Object.hasOwn(bindings, id))) return null
  return Object.fromEntries(ids.map(id => [id, bindings[id]]))
}

function addRecord(plan, source, target, recordKey, operationId, plannedAt) {
  const { line, occurrence } = source
  const path = occurrence?.path ?? line.pathKey
  const tokens = pathTokensOf({ path })
  if (!tokens || !tokens.every(present) || new Set(tokens).size !== tokens.length
    || (line.bomLevel !== undefined && line.bomLevel !== tokens.length - 1)) return null

  // Closed projection from the verified snapshot alone. designQty can fall back to total
  // quantity in the mapper, so it cannot prove rawQuantity.
  const row = {
    projectNo: plan.source.projectNo, idempotencyKey: recordKey, active: true,
    path, depth: tokens.length - 1, componentSourceId: tokens.at(-1), parentSourceId: tokens.at(-2),
    componentCode: line.childDrawingNo, sourceVersion: line.childVersion,
    totalQuantity: plan.create.fields.totalQuantity, componentSpec: plan.create.fields.componentSpec,
  }
  if (Object.hasOwn(target?.fieldIdMap ?? {}, 'designUnit')) row.designUnit = line.designUnit
  for (const [id, value] of [
    ['componentName', line.childName], ['material', line.material],
    ['parentComponentName', line.parentName], ['parentComponentCode', line.parentDrawingNo],
  ]) {
    if (value == null) continue
    if (!present(value)) return null
    row[id] = value
  }

  // Use the canonical ADD constructor and its fresh run stamps only. Never execute the
  // refresh writer here: an ADD for an occupied key there can turn into a patch.
  const { decisions } = planStockPreparationConflicts({ expandedRows: [row], runId: operationId, plannedAt })
  const [add] = decisions
  if (decisions.length !== 1 || add.decision !== DECISIONS.ADD || add.idempotencyKey !== recordKey) return null
  const { record } = add
  assertNoHumanFields(record, 'selected append')
  assertNoMachineWritebackFields(record, 'selected append')
  for (const [id, value] of Object.entries(record)) {
    const field = fields.get(id)
    if (typeof value === 'string' && value.includes('\0')) return null
    if (field?.ownership !== 'plm_system' || typeof value !== (['date', 'select'].includes(field.type) ? 'string' : field.type)) return null
  }
  return record
}

function buildSelectedAppendData(input) {
  if (!isPlainObject(input) || !Object.keys(input).every(key => inputKeys.includes(key))) return refuse('APPEND_INPUT_INVALID')
  const { scope, source, rows, decision, target, registrationId, operationId, actorId, plannedAt } = input
  if (!receiptText(registrationId) || !receiptText(actorId) || !present(operationId) || !operationPattern.test(operationId)
    || !present(plannedAt) || !Number.isFinite(Date.parse(plannedAt)) || new Date(plannedAt).toISOString() !== plannedAt) {
    return refuse('APPEND_INPUT_INVALID')
  }
  if (!isPlainObject(scope)) return refuse('SCOPE_MISMATCH')
  if (scope.registrationId !== undefined && scope.registrationId !== registrationId) return refuse('APPEND_INPUT_INVALID')
  const plan = planSelectedDispatch({ scope: { ...scope, registrationId }, source, rows, decision })
  if (!plan.ok) return plan
  if (!['supplement', 'independent'].includes(plan.mode) || !plan.create || plan.delta <= 0) return refuse('APPEND_MODE_UNSUPPORTED')

  const { tenantId, projectNo, sheetId, snapshotBatchId, snapshotLineId, snapshotVersion, demandId: priorDemandId } = plan.source
  if (![tenantId, projectNo, sheetId, snapshotBatchId, snapshotLineId, priorDemandId, source.line.designUnit].every(receiptText)) {
    return refuse('APPEND_SOURCE_INVALID')
  }
  // The same registered source occurrence is spendable once. Changing the operation,
  // decision, comparison set, amount or version must not mint a second identity.
  const digest = createHash('sha256').update(JSON.stringify([
    tenantId, projectNo, sheetId, registrationId, snapshotBatchId, snapshotLineId,
  ])).digest('hex')
  const recordKey = 'split:v1:' + digest
  const demandId = plan.mode === 'independent' ? 'demand:v1:' + digest : priorDemandId
  if (plan.mode === 'independent' && demandId === priorDemandId) return refuse('DEMAND_ID_CONFLICT')

  const record = addRecord(plan, source, target, recordKey, operationId, plannedAt)
  if (!record) return refuse('APPEND_SOURCE_INVALID')
  const fieldIdMap = projectBindings(target, scope, record)
  if (!fieldIdMap) return refuse('APPEND_TARGET_INVALID')
  // Rejoin by live record identity. A split can have a newer revision after human fills,
  // and its create stamps belong to its own append, even at an unnamed BOM position.
  const bindings = new Map(rows.map(binding => [binding.recordId, binding]))
  const checks = []
  for (const { recordId, recordVersion, idempotencyKey } of plan.checks) {
    const row = bindings.get(recordId)?.row
    const ref = recordRefOf(row)
    if (ref?.id !== recordId || ref.version !== recordVersion || row.idempotencyKey !== idempotencyKey) {
      return refuse('RECORD_UNBOUND')
    }
    const { totalQuantity, componentSpec, lastPlmRefreshRunId, lastPlmRefreshAt } = row
    const split = idempotencyKey.startsWith('split:')
    if (split && (!present(lastPlmRefreshAt) || !Number.isFinite(Date.parse(lastPlmRefreshAt))
      || new Date(lastPlmRefreshAt).toISOString() !== lastPlmRefreshAt)) return refuse('APPEND_SOURCE_INVALID')
    checks.push({
      recordId, recordVersion, idempotencyKey, totalQuantity, componentSpec,
      ...(split || source.occurrence ? { lastPlmRefreshRunId, lastPlmRefreshAt } : {}),
    })
  }
  checks.sort((a, b) => a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0)
  if (checks.some(check => Object.values(check).some(value => typeof value === 'string' && !present(value)))) {
    return refuse('APPEND_SOURCE_INVALID')
  }

  return {
    ok: true,
    append: {
      tenantId, projectNo, sheetId, registrationId, operationId, actorId,
      sourceBatchId: snapshotBatchId, sourceLineId: snapshotLineId, sourceVersion: snapshotVersion,
      mode: plan.mode, priorDemandId, demandId, recordKey, quantity: plan.delta,
      sourceQuantity: source.line.totalQuantity, designUnit: source.line.designUnit,
      checks, fieldIdMap, data: mapRecordFields(record, fieldIdMap),
    },
  }
}

module.exports = { buildSelectedAppendData }
