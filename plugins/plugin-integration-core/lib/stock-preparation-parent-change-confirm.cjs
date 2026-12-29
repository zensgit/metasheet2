'use strict'

const { EXISTING_ROW_RECORD_REF: REF } = require('./stock-preparation-conflict-planner.cjs')
const { HUMAN_PRESERVED_FIELD_IDS, MACHINE_WRITEBACK_FIELD_IDS } = require('./stock-preparation-templates.cjs')
const { deriveParentChanges, moveIdFor, describe } = require('./stock-preparation-parent-changes.cjs')
const { planCarry } = require('./stock-preparation-carry-policy.cjs')
const { StockPreparationConfirmWriteError, applyCarryViaConfirm } = require('./stock-preparation-confirm-writes.cjs')
const { __internals: { stableHash, resolveScopedLedger, queryAll, queryByValues } } = require('./stock-preparation-confirmation-decisions.cjs')
const { assertHostFencedWriteSupported } = require('./stock-preparation-apply-writer.cjs')
const { isHostWriteFenceError } = require('./stock-preparation-project-write-lock.cjs')

const conflictType = 'parent_change'
const bindingKeys = ['moveId', 'sourceId', 'targetId', 'sourceVersion', 'targetVersion']

function stale() {
  throw new StockPreparationConfirmWriteError(409, 'PARENT_CHANGE_STALE', 'read the current parent changes again')
}

function validateAnswer(input) {
  if (!input || typeof input !== 'object' || Object.keys(input).some(k => ![...bindingKeys, 'projectNo', 'answer'].includes(k))
    || !['copy', 'leave'].includes(input.answer)
    || ![input.projectNo, input.moveId, input.sourceId, input.targetId].every(v => typeof v === 'string' && v && v === v.trim())
    || ![input.sourceVersion, input.targetVersion].every(v => Number.isSafeInteger(v) && v > 0)) {
    throw new StockPreparationConfirmWriteError(400, 'PARENT_CHANGE_INVALID', 'a parent change requires both displayed rows and versions')
  }
  return input
}

function matches(binding, input) {
  return bindingKeys.every(key => binding[key] === input[key])
}

function fingerprint(data) {
  return stableHash('parent-answer', [data.rowIdentity, data.resolutionAction, data.resolvedAuxValue])
}

// Never reapply a copy after someone has cleared it. A newer target is eligible
// only for closing a completed copy, or if the entire intervening history
// proves that none of the fields in the original answer was touched.
function resume(pair, target, original, fields) {
  const { source, destination, binding, revisions } = pair
  if (binding.sourceVersion !== original.sourceVersion) return 'interrupted'
  if (binding.targetVersion > original.targetVersion && fields.every(field => destination[field] === source[field])) return 'finish'
  if (pair.item.kind !== 'choice' || !fields.every(field => pair.fields.includes(field))) return 'interrupted'
  const since = revisions.filter(r => r.version > original.targetVersion)
  const physical = fields.map(field => target.fieldIdMap?.[field] || field)
  if (since.length !== binding.targetVersion - original.targetVersion
    || since.some((r, i) => r.version !== binding.targetVersion - i || !Array.isArray(r.changedFields)
      || physical.some(field => r.changedFields.includes(field)))) return 'interrupted'
  return 'retry'
}

async function findLedger({ recordsApi, provisioning, targetProjectId }) {
  try {
    return await resolveScopedLedger(recordsApi, provisioning, targetProjectId, ['queryRecords'])
  } catch (error) {
    if (error.code !== 'CONFIRMATION_DECISION_TARGET_NOT_READY') throw error
    // The ledger is provisioned separately. A read never installs a table.
    return null
  }
}

// Called inside the carry lease on the two rows K2 actually found. The source
// retirement still identifies an answered move after target revisions expire.
async function checkDirectCarry(deps, source, destination) {
  const { action, projectNo, database } = deps
  const moveId = moveIdFor(action.target, projectNo, source.id, destination.id, source.data)
  if (!moveId || (source.data.parentSourceId ?? null) === (destination.data.parentSourceId ?? null)) return
  const rows = (await deps.readRows()).filter(row => row.componentSourceId === source.data.componentSourceId)
  const pairs = await deriveParentChanges({ rows, projectNo, target: action.target, database })
  if (!pairs.some(p => p.binding?.moveId === moveId && p.item.kind === 'choice' && p.fields.length)) {
    const ledger = await findLedger(deps)
    if (!ledger || !(await queryAll(ledger, { projectNo, conflictType, decisionId: moveId })).length) return
  }
  throw new StockPreparationConfirmWriteError(409, 'PARENT_CHANGE_CONFIRM_REQUIRED',
    '请在「物料变更确认」中处理此父件变更。Use Material Changes for this move.')
}

function storedAnswer(record) {
  const data = record.data
  const stored = JSON.parse(data.rowIdentity)
  const { fields, binding } = stored
  if (!record.id || !Number.isSafeInteger(record.version) || record.version < 1
    || data.status !== 'confirmed' || data.inputFingerprint !== fingerprint(data)
    || !['applying', 'done'].includes(data.resolvedAuxValue) || data.decisionId !== binding.moveId
    || !['leave', 'copy'].includes(data.resolutionAction)
    || (data.resolvedAuxValue === 'applying' && data.resolutionAction !== 'copy')
    || !Array.isArray(fields) || !fields.some(field => HUMAN_PRESERVED_FIELD_IDS.includes(field))
    || !fields.every(field => HUMAN_PRESERVED_FIELD_IDS.includes(field) || MACHINE_WRITEBACK_FIELD_IDS.includes(field))) stale()
  return stored
}

async function readParentChanges(deps, requestedMoveId) {
  const { action, readRows, projectNo, database } = deps
  if (action.carryPolicy) return { items: [], pairs: [] }
  const target = action.target
  const state = await deps.pullState()
  const unfinished = state === 'unfinished'
  const ledger = await findLedger(deps)
  const filters = { projectNo, conflictType }
  // An applying receipt can outlive both positions. It must be discoverable
  // even with no current pairs, or while another pull is between chunks.
  const outstanding = ledger && !requestedMoveId ? await queryAll(ledger, { ...filters, resolvedAuxValue: 'applying' }) : []
  if (unfinished && !outstanding.length) return { items: [], pairs: [], unfinished }
  const rows = await readRows()
  // Derive over the entire sheet before narrowing a POST to its one answer.
  const derived = unfinished ? [] : await deriveParentChanges({ rows, projectNo, target, database })
  const pairs = requestedMoveId ? derived.filter(pair => pair.binding?.moveId === requestedMoveId) : derived
  const items = []
  const answers = new Map()
  if (ledger) {
    const ids = pairs.filter(p => p.binding).map(p => p.binding.moveId)
    for (const record of await queryByValues(ledger, filters, 'decisionId', ids)) {
      const id = record.data.decisionId
      if (answers.has(id)) stale()
      answers.set(id, record)
    }
  }
  for (const pair of pairs) {
    const { item, binding } = pair
    // An unsuccessful ADD can leave no other record to inspect. A known
    // failure can veto a choice, a later success cannot establish uniqueness.
    if (state === 'partial' && item.kind === 'choice') item.kind = 'check'
    if (!binding) {
      items.push(item)
      continue
    }
    const record = answers.get(binding.moveId)
    if (record) {
      const { fields, binding: original, sheetId } = storedAnswer(record)
      if ((sheetId && sheetId !== target.sheetId) || binding.sourceId !== original.sourceId
        || binding.targetId !== original.targetId) stale()
      pair.record = record
      pair.original = original
      if (record.data.resolvedAuxValue === 'done') continue
      pair.progress = resume(pair, target, original, fields)
      pair.fields = fields
      items.push({ ...item, fields, kind: pair.progress === 'interrupted' ? 'interrupted' : 'retry',
        ...(pair.progress === 'interrupted' ? {} : { binding }) })
    } else if (pair.fields.length) {
      if (item.kind !== 'choice') items.push(item)
      else items.push(ledger ? { ...item, binding } : { ...item, kind: 'unavailable' })
    }
  }
  if (outstanding.length) {
    const byId = new Map(rows.map(row => [row[REF]?.id, row]))
    for (const record of outstanding) {
      if (answers.has(record.data.decisionId)) continue
      const { fields, binding, sheetId } = storedAnswer(record)
      const source = byId.get(binding.sourceId)
      const destination = byId.get(binding.targetId)
      // Older receipts have only the original record IDs. Require both on
      // this sheet before showing them. Never substitute a later position.
      if (sheetId ? sheetId !== target.sheetId : !source || !destination) continue
      const item = describe('interrupted', source ? [source] : [], destination ? [destination] : [], fields)
      items.push({ ...item, fields })
    }
  }
  return { items, pairs, ledger, unfinished }
}

async function writeLedger(ledger, guard, operation, input) {
  assertHostFencedWriteSupported(ledger, guard)
  await guard.beforeWrite({ operation, subject: 'carry' })
  try {
    return await guard.withHostWrite(() => ledger[operation]({ ...input, writeFence: guard.hostWriteFence() }))
  } catch (error) {
    if (isHostWriteFenceError(error)) throw await guard.hostFenceRefused(error)
    if (error.code === 'VERSION_CONFLICT') stale()
    throw error
  }
}

// The project lease serializes both answers. Confirm the choice ONCE before
// copying. Reconciliation only sweeps pending rows, so an unfinished copy
// survives even a reconcile with no carry candidates.
async function answerParentChange(deps, input, guard, actor) {
  const { projectNo, answer } = input
  const { ledger, pairs } = await readParentChanges(deps, input.moveId)
  if (!ledger || pairs.length !== 1) stale()
  const [pair] = pairs
  const { source, destination, binding, fields, original } = pair
  let record = pair.record
  const result = { answer, completed: true, persisted: false }
  if (record) {
    if (record.data.resolutionAction !== answer || (!matches(original, input) && !matches(binding, input))) stale()
    if (record.data.resolvedAuxValue === 'done') return result
    if (pair.progress === 'interrupted') stale()
  }
  if (pair.progress !== 'finish') {
    if (!matches(binding, input) || pair.item.kind !== 'choice' || !fields.length) stale()
    const decision = planCarry([source], destination, { carryKey: 'component_source_id' })
    decision.carryFields = decision.carryFields.filter(field => fields.includes(field))
    const recordAnswer = async () => {
      if (record) return
      const at = new Date().toISOString()
      const data = {
        projectNo, conflictType, decisionId: binding.moveId, stableDecisionKey: binding.moveId,
        rowIdentity: JSON.stringify({ sheetId: deps.action.target.sheetId, binding, fields }), status: 'confirmed', openedAt: at,
        confirmedAt: at, confirmedBy: actor, resolutionAction: answer,
        resolvedAuxValue: answer === 'copy' ? 'applying' : 'done',
      }
      data.inputFingerprint = fingerprint(data)
      record = await writeLedger(ledger, guard, 'createRecord', { data })
      if (!record?.id || !Number.isSafeInteger(record.version) || record.version < 1) stale()
    }
    const applied = await applyCarryViaConfirm({
      permission: 'admin', confirmedBy: actor, recordsApi: deps.recordsApi, target: deps.action.target,
      decision, writeFence: guard, writeFenceRequired: true, parentChange: { binding, fields, recordAnswer, answer },
    })
    result.persisted = applied.persisted
  }
  if (answer === 'copy') {
    try {
      await writeLedger(ledger, guard, 'patchRecord', {
        recordId: record.id, expectedVersion: record.version,
        changes: { resolvedAuxValue: 'done', inputFingerprint: fingerprint({ ...record.data, resolvedAuxValue: 'done' }) },
      })
    } catch (error) {
      // The route must invalidate pre-copy approvals after releasing the
      // lease, even when it then reports a failed receipt update.
      if (!result.persisted) throw error
      return { ...result, completed: false, completionError: error }
    }
  }
  return result
}

module.exports = { validateAnswer, checkDirectCarry, readParentChanges, answerParentChange }
