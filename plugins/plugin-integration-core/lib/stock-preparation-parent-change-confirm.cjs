'use strict'

const { deriveParentChanges } = require('./stock-preparation-parent-changes.cjs')
const { planCarry } = require('./stock-preparation-carry-policy.cjs')
const { StockPreparationConfirmWriteError, applyCarryViaConfirm } = require('./stock-preparation-confirm-writes.cjs')
const { __internals: { stableHash, resolveScopedLedger, queryAll } } = require('./stock-preparation-confirmation-decisions.cjs')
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
  if (pair.item.kind !== 'choice' || JSON.stringify(pair.fields) !== JSON.stringify(fields)) return 'interrupted'
  const since = revisions.filter(r => r.version > original.targetVersion)
  const physical = fields.map(field => target.fieldIdMap?.[field] || field)
  if (since.length !== binding.targetVersion - original.targetVersion
    || since.some((r, i) => r.version !== binding.targetVersion - i || !Array.isArray(r.changedFields)
      || physical.some(field => r.changedFields.includes(field)))) return 'interrupted'
  return 'retry'
}

async function readParentChanges({ action, readRows, projectNo, recordsApi, provisioning, targetProjectId, database, writeUnfinished }) {
  // Explicit policies already control cross-key handling, including a site's
  // choice to disable it. Do not offer an independent route around that choice.
  if (action.carryPolicy) return { items: [], pairs: [] }
  const target = action.target
  // Between chunks a second retirement can still be outstanding. Recheck in
  // the POST's lease as well as on the page before claiming uniqueness.
  if (await writeUnfinished() !== false) return { items: [], pairs: [], unfinished: true }
  const pairs = await deriveParentChanges({ rows: await readRows(), projectNo, target, database })
  const items = []
  let ledger
  const answers = new Map()
  if (pairs.some(pair => pair.binding)) {
    try {
      ledger = await resolveScopedLedger(recordsApi, provisioning, targetProjectId, ['queryRecords'])
      for (const record of await queryAll(ledger, { projectNo, conflictType })) {
        const id = record.data.decisionId
        if (answers.has(id)) stale()
        answers.set(id, record)
      }
    } catch (error) {
      if (error.code !== 'CONFIRMATION_DECISION_TARGET_NOT_READY') throw error
      // The ledger is provisioned separately. A read never installs a table.
    }
  }
  for (const pair of pairs) {
    const { item, binding } = pair
    if (!binding) {
      items.push(item)
      continue
    }
    const record = answers.get(binding.moveId)
    if (record) {
      const data = record.data
      const stored = JSON.parse(data.rowIdentity)
      const { fields, binding: original } = stored
      if (!record.id || !Number.isSafeInteger(record.version) || record.version < 1
        || data.status !== 'confirmed' || data.inputFingerprint !== fingerprint(data)
        || !['applying', 'done'].includes(data.resolvedAuxValue) || binding.moveId !== original.moveId
        || binding.sourceId !== original.sourceId || binding.targetId !== original.targetId) stale()
      pair.record = record
      pair.original = original
      if (data.resolvedAuxValue === 'done') continue
      pair.progress = resume(pair, target, original, fields)
      items.push({ ...item, kind: pair.progress === 'interrupted' ? 'interrupted' : 'retry',
        ...(pair.progress === 'interrupted' ? {} : { binding }) })
    } else if (pair.fields.length) {
      if (item.kind !== 'choice') items.push(item)
      else items.push(ledger ? { ...item, binding } : { ...item, kind: 'unavailable' })
    }
  }
  return { items, pairs, ledger }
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
  const { ledger, pairs } = await readParentChanges(deps)
  const pair = pairs.find(p => p.binding?.moveId === input.moveId)
  if (!ledger || !pair) stale()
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
        rowIdentity: JSON.stringify({ binding, fields }), status: 'confirmed', openedAt: at,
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
    await writeLedger(ledger, guard, 'patchRecord', {
      recordId: record.id, expectedVersion: record.version,
      changes: { resolvedAuxValue: 'done', inputFingerprint: fingerprint({ ...record.data, resolvedAuxValue: 'done' }) },
    })
  }
  return result
}

module.exports = { validateAnswer, readParentChanges, answerParentChange }
