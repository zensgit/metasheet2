'use strict'

const { EXISTING_ROW_RECORD_REF: REF } = require('./stock-preparation-conflict-planner.cjs')
const { HUMAN_PRESERVED_FIELD_IDS, MACHINE_WRITEBACK_FIELD_IDS } = require('./stock-preparation-templates.cjs')
const { candidateGroups, deriveParentChanges, moveIdFor, describe, differentParent } = require('./stock-preparation-parent-changes.cjs')
const { planCarry } = require('./stock-preparation-carry-policy.cjs')
const { StockPreparationConfirmWriteError, applyCarryViaConfirm } = require('./stock-preparation-confirm-writes.cjs')
const { __internals: { stableHash, resolveScopedLedger, queryAll, queryByValues } } = require('./stock-preparation-confirmation-decisions.cjs')
const { assertHostFencedWriteSupported } = require('./stock-preparation-apply-writer.cjs')
const { isHostWriteFenceError } = require('./stock-preparation-project-write-lock.cjs')

// Stored in the ledger's plain-text action column, not in the MVP tables' select of the same name.
const COPY = 'copy'
const ANSWERS = ['leave', COPY]
const conflictType = 'parent_change'
const bindingKeys = ['moveId', 'sourceId', 'targetId', 'sourceVersion', 'targetVersion']

function stale() {
  throw new StockPreparationConfirmWriteError(409, 'PARENT_CHANGE_STALE', 'read the current parent changes again')
}

function validateAnswer(input) {
  if (!input || typeof input !== 'object' || Object.keys(input).some(k => ![...bindingKeys, 'otherTargets', 'projectNo', 'componentSourceId', 'answer'].includes(k))
    || (input.otherTargets !== undefined && (!Array.isArray(input.otherTargets) || !input.otherTargets.length
      || !input.otherTargets.every(t => Array.isArray(t) && t.length === 2 && typeof t[0] === 'string' && t[0].trim()
        && Number.isSafeInteger(t[1]) && t[1] > 0)))
    || !ANSWERS.includes(input.answer)
    || ![input.projectNo, input.componentSourceId, input.moveId, input.sourceId, input.targetId].every(v => typeof v === 'string' && v && v === v.trim())
    || ![input.sourceVersion, input.targetVersion].every(v => Number.isSafeInteger(v) && v > 0)) {
    throw new StockPreparationConfirmWriteError(400, 'PARENT_CHANGE_INVALID', 'a parent change requires both displayed rows and versions')
  }
  return input
}

function matches(binding, input) {
  return bindingKeys.every(key => binding[key] === input[key])
    && JSON.stringify(binding.otherTargets) === JSON.stringify(input.otherTargets)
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
  const { action, projectNo } = deps
  const moveId = moveIdFor(action.target, projectNo, source.id, destination.id, source.data)
  if (!moveId || !differentParent(source.data, destination.data)) return
  const ledger = await findLedger(deps)
  if (!ledger) return
  if (!(await queryAll(ledger, { projectNo, conflictType, decisionId: moveId })).length) {
    const { items, answered } = await readParentChanges(deps, { moveId, componentSourceId: source.data.componentSourceId }, ledger)
    if (!answered && !items.some(item => item.kind === 'choice')) return
  }
  throw new StockPreparationConfirmWriteError(409, 'PARENT_CHANGE_CONFIRM_REQUIRED',
    '请在「物料变更确认」中核对换了上级的物料。Use Material Changes for this move.')
}

function storedAnswer(record) {
  const data = record.data
  const stored = JSON.parse(data.rowIdentity)
  const { fields, binding } = stored
  if (!record.id || !Number.isSafeInteger(record.version) || record.version < 1
    || data.status !== 'confirmed' || data.inputFingerprint !== fingerprint(data)
    || !['applying', 'done'].includes(data.resolvedAuxValue) || data.decisionId !== binding.moveId
    || !ANSWERS.includes(data.resolutionAction)
    || (data.resolvedAuxValue === 'applying' && data.resolutionAction !== COPY)
    || !Array.isArray(fields) || !fields.some(field => HUMAN_PRESERVED_FIELD_IDS.includes(field))
    || !fields.every(field => HUMAN_PRESERVED_FIELD_IDS.includes(field) || MACHINE_WRITEBACK_FIELD_IDS.includes(field))) stale()
  return stored
}

async function readParentChanges(deps, request, directLedger) {
  const { action, readRows, projectNo, database } = deps
  const requestedMoveId = request?.moveId
  if (action.carryPolicy) return { items: [], pairs: [] }
  const target = action.target
  const state = await deps.pullState()
  const unfinished = state === 'unfinished'
  const ledger = directLedger || await findLedger(deps)
  const filters = { projectNo, conflictType }
  // An applying receipt can outlive both positions. It must be discoverable
  // even with no current pairs, or while another pull is between chunks.
  const outstanding = ledger && !requestedMoveId ? await queryAll(ledger, { ...filters, resolvedAuxValue: 'applying' }) : []
  // Direct carry still needs to check the other positions in a group receipt.
  if (unfinished && !outstanding.length && !directLedger) return { items: [], pairs: [], unfinished }
  const rows = await readRows(request?.componentSourceId)
  const groups = unfinished && !directLedger ? [] : candidateGroups(rows, projectNo)
  const answers = new Map()
  if (ledger) {
    // Include former destinations. A decision on A → B still settles A's
    // retirement after B moves to D. Keep A as evidence for B → D.
    const possible = new Map()
    for (const { positions, candidates } of groups) {
      for (const source of candidates) {
        for (const other of positions) {
          if (!differentParent(source, other) || !source[REF] || !other[REF]) continue
          possible.set(moveIdFor(target, projectNo, source[REF].id, other[REF].id, source), { source, other })
        }
      }
    }
    const closed = new Set()
    const reviewed = new Map()
    const requested = possible.get(requestedMoveId)
    let replay
    for (const record of await queryByValues(ledger, filters, 'decisionId', possible.keys())) {
      const id = record.data.decisionId
      const { binding, sheetId, positionsOnly } = storedAnswer(record)
      const match = possible.get(id)
      if (answers.has(id) || !match || (sheetId && sheetId !== target.sheetId)
        || binding.sourceId !== match.source[REF].id || binding.targetId !== match.other[REF].id) stale()
      answers.set(id, record)
      const others = binding.otherTargets || []
      if (requested?.source === match.source && others.some(([id]) => id === requested.other[REF].id)) {
        return { items: [], pairs: [], answered: true }
      }
      // A check settles only the positions shown. A refused ADD may land
      // even between displaying a check and receiving the answer.
      if (positionsOnly) {
        if (!reviewed.has(match.source)) reviewed.set(match.source, new Set())
        const ids = reviewed.get(match.source)
        ids.add(binding.targetId)
        for (const [otherId] of others) ids.add(otherId)
      } else if (match.other.active !== true || record.data.resolvedAuxValue === 'done') closed.add(match.source)
      if (id === requestedMoveId && match.other.active === true && record.data.resolvedAuxValue === 'done') {
        // Both rows and the retirement still match. A replay only reads its receipt.
        const current = { ...binding, sourceVersion: match.source[REF].version, targetVersion: match.other[REF].version }
        replay = { record, source: match.source, original: binding, binding: current }
      }
    }
    if (unfinished && directLedger) return { items: [], pairs: [], unfinished }
    if (replay) return { items: [], pairs: [replay], ledger }
    for (const group of groups) {
      group.reviewed = reviewed
      group.candidates = group.candidates.filter(row => {
        if (closed.has(row)) return false
        const ids = reviewed.get(row)
        return !ids || group.positions.some(other => other.active === true && differentParent(row, other) && !ids.has(other[REF]?.id))
      })
    }
  }
  const derived = await deriveParentChanges({
    groups: groups.filter(group => group.candidates.length), projectNo, target, database, ready: state === 'ready',
  })
  const pairs = requestedMoveId ? derived.filter(pair => pair.binding?.moveId === requestedMoveId) : derived
  const items = []
  const shown = new Set()
  for (const pair of pairs) {
    const { item } = pair
    // An unsuccessful ADD can leave no other record to inspect. A known
    // failure can veto a choice, a later success cannot establish uniqueness.
    if (state === 'partial' && item.kind === 'choice') item.kind = 'check'
    if (!pair.binding) {
      items.push(item)
      continue
    }
    const binding = { ...pair.binding, componentSourceId: pair.source.componentSourceId }
    const record = answers.get(binding.moveId)
    if (record) {
      const { fields, binding: original } = storedAnswer(record)
      pair.record = record
      pair.original = original
      shown.add(binding.moveId)
      pair.progress = resume(pair, target, original, fields)
      pair.fields = fields
      items.push({ ...item, fields, kind: pair.progress === 'interrupted' ? 'interrupted' : 'retry',
        ...(pair.progress === 'interrupted' ? {} : { binding }) })
    } else if (pair.fields.length) {
      items.push(ledger ? { ...item, binding } : { ...item, kind: 'unavailable' })
    }
  }
  if (outstanding.length) {
    const byId = new Map(rows.map(row => [row[REF]?.id, row]))
    for (const record of outstanding) {
      if (record.data.resolvedAuxValue !== 'applying' || shown.has(record.data.decisionId)
        || answers.get(record.data.decisionId)?.data.resolvedAuxValue === 'done') continue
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
  return { items, pairs, ledger, unfinished, partial: state === 'partial' }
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
  const { ledger, pairs, partial } = await readParentChanges(deps, input)
  if (!ledger || pairs.length !== 1) stale()
  const [pair] = pairs
  const { source, destination, binding, fields, original } = pair
  if (source.componentSourceId !== input.componentSourceId) stale()
  let record = pair.record
  const result = { answer, completed: true, persisted: false }
  if (record) {
    if (record.data.resolutionAction !== answer || (!matches(original, input) && !matches(binding, input))) stale()
    if (record.data.resolvedAuxValue === 'done') return result
    if (pair.progress === 'interrupted') stale()
  }
  if (pair.progress !== 'finish') {
    const checked = answer === 'leave' && (pair.item.kind === 'check' || pair.item.kind === 'manual')
    if (!matches(binding, input) || (pair.item.kind !== 'choice' && !checked) || !fields.length) stale()
    const decision = planCarry([source], destination, { carryKey: 'component_source_id' })
    decision.carryFields = decision.carryFields.filter(field => fields.includes(field))
    const recordAnswer = async () => {
      if (record) return
      const at = new Date().toISOString()
      const positionsOnly = partial || pair.item.kind === 'check' || undefined
      const data = {
        projectNo, conflictType, decisionId: binding.moveId, stableDecisionKey: binding.moveId,
        rowIdentity: JSON.stringify({ sheetId: deps.action.target.sheetId, binding, fields, positionsOnly }), status: 'confirmed', openedAt: at,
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
