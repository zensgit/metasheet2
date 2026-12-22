import type { StockPrepChangePlanProposal, StockPrepChangePlanProposalRecord } from './refreshChangePlan'
import {
  configuredLevel, type DispositionChangeType, type DispositionLevel, type DispositionPlan, type DispositionRow,
} from './materialDisposition'

// Only machine-owned fields with an explicit meaning can receive a lighter suggestion.
// Never guess based on a translated column title, or expose the source record to the editor.
const fields = new Map<string, DispositionChangeType>([
  ['componentCode', 'component_code_changed'], ['componentName', 'name_changed'],
  ['componentSpec', 'spec_changed'], ['material', 'material_changed'],
  ['sourceVersion', 'version_changed'], ['rawQuantity', 'quantity_changed'],
  ['totalQuantity', 'quantity_changed'],
])
const operatorColumns = new Map<string, DispositionChangeType>([
  ['materialType', 'material_type_changed'], ['blankType', 'blank_type_changed'],
])
export const operatorChangeTypes = Object.freeze([...operatorColumns.values()])
export const proposalChangeTypes = Object.freeze([...new Set(fields.values())])

// These are values-free reasons for keeping a whole record in the review list.
// Never put a raw field id, value, record identity or rule name into the result.
export type ProposalGuard = 'blocked' | 'relationship' | 'missingRecord' | 'unverifiedStatus'
  | 'human' | 'humanOwned' | 'unknown' | 'incomplete' | 'missingFields' | 'unverifiedSource'

function mapObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}
function textPresent(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function proposalPageGuard(plan: StockPrepChangePlanProposal, holdsMoved: boolean): ProposalGuard | null {
  if (holdsMoved || plan.blocked !== null || plan.structureHoldOpen !== false || plan.runbookHoldOpen !== false
    || !textPresent(plan.planFingerprint) || !textPresent(plan.sourceContentDigest) || !textPresent(plan.holdSetFingerprint)) return 'blocked'
  // Candidate pairs arrive with inContinuation=null, including descendants. The
  // response does not identify which records belong to the unresolved relationship.
  return plan.candidates.length ? 'relationship' : null
}

function recordGuard(record: StockPrepChangePlanProposalRecord): ProposalGuard | null {
  if (record.present !== true || !textPresent(record.recordId) || !textPresent(record.key)) return 'missingRecord'
  if (record.inContinuation != null) return 'relationship'
  const presence = record.humanColumnsPresent
  if (!mapObject(presence)) return 'unverifiedStatus'
  if (Object.values(presence).includes(true)) return 'human'
  if (presence.stockPreparationStatus !== false || Object.values(presence).some(flag => flag !== false)) return 'unverifiedStatus'
  return null
}

export function assessProposalRecord(record: StockPrepChangePlanProposalRecord, pageGuard: ProposalGuard | null): {
  row: DispositionRow
  guard: ProposalGuard | null
} {
  const changes = new Set<DispositionChangeType>()
  let guard = pageGuard ?? recordGuard(record)
  const entries = mapObject(record.fields) ? Object.entries(record.fields) : []
  if (!entries.length) guard ??= 'missingFields'
  for (const [key, cell] of entries) {
    const type = fields.get(key)
    if (!type) {
      // These two template columns belong to the operator, even when a saved
      // configuration contains an older override for them.
      guard ??= operatorColumns.has(key) ? 'humanOwned' : 'unknown'
      continue
    }
    if (!mapObject(cell) || !Object.prototype.hasOwnProperty.call(cell, 'before')
      || !Object.prototype.hasOwnProperty.call(cell, 'after')) {
      guard ??= 'incomplete'
      continue
    }
    if (type === 'quantity_changed') {
      if (typeof cell.before !== 'number' || typeof cell.after !== 'number'
        || !Number.isFinite(cell.before) || !Number.isFinite(cell.after)
        || cell.before < 0 || cell.after < 0 || cell.before === cell.after) guard ??= 'incomplete'
    } else if (!textPresent(cell.before) || !textPresent(cell.after)
      || cell.before.trim() === cell.after.trim()) guard ??= 'incomplete'
    changes.add(type)
  }
  // An apparently empty main template says nothing about installed operator
  // columns, a replacement row or edits since planning. Only the server can check them.
  if (record.dispositionCheck !== 'verified') guard ??= 'unverifiedSource'
  return {
    row: { diffType: guard ? 'held' : 'changed', changeTypes: [...changes], rowCount: 1, reviewStatus: 'held' },
    guard,
  }
}

export function proposalDisposition(record: StockPrepChangePlanProposalRecord, blocked: boolean): DispositionRow {
  return assessProposalRecord(record, blocked ? 'blocked' : null).row
}

// Explain the individual fields only after checking the entire record. A safe
// field cannot be assessed in isolation when another cell requires verification.
export function proposalFieldLevels(
  record: StockPrepChangePlanProposalRecord,
  pageGuard: ProposalGuard | null,
  plan: DispositionPlan | null,
): ReadonlyMap<string, DispositionLevel | null> {
  const result = new Map<string, DispositionLevel | null>()
  if (!record.fields || typeof record.fields !== 'object' || Array.isArray(record.fields)) return result
  const { guard } = assessProposalRecord(record, pageGuard)
  for (const key of Object.keys(record.fields)) {
    const type = fields.get(key)
    result.set(key, !guard && plan && type ? configuredLevel(plan, type) : null)
  }
  return result
}

// A difference between two PLM totals does not establish an order quantity or an allocation.
// Leave ambiguous values and fractional units in the original before/after columns.
export function totalQuantityDelta(field: string, before: unknown, after: unknown): string | null {
  if (field !== 'totalQuantity' || typeof before !== 'number' || typeof after !== 'number'
    || !Number.isSafeInteger(before) || !Number.isSafeInteger(after) || before < 0 || after < 0 || after === before) return null
  return after > before ? `+${after - before}` : String(after - before)
}

export interface QuantityTrialSeed {
  before: number
  after: number
  oldSpec?: string
  newSpec?: string
}

// The planner treats code, name, material and version changes as identity conflicts.
// A per-level usage change can accompany a new rollup, but never supplies the trial quantity.
const trialFields = new Set(['totalQuantity', 'rawQuantity', 'componentSpec'])
type QuantityTrialReview = { seed: QuantityTrialSeed; reason: null } | { seed: null; reason: 'otherFields' }

// Only seed the two numbers (and an explicitly changed specification) from this record.
// Position, batch labels and the presence of a human-controlled cell prove neither
// a shared demand nor completion. The trial requires its own manual checks for those.
export function assessQuantityTrial(record: StockPrepChangePlanProposalRecord): QuantityTrialReview | null {
  if (assessProposalRecord(record, null).guard) return null
  const pair = record.fields?.totalQuantity
  if (record.present !== true || !pair || typeof pair !== 'object' || !('before' in pair) || !('after' in pair)) return null
  const { before, after } = pair
  if (typeof before !== 'number' || typeof after !== 'number' || before <= 0
    || !totalQuantityDelta('totalQuantity', before, after)) return null
  if (Object.keys(record.fields ?? {}).some(key => !trialFields.has(key))) return { seed: null, reason: 'otherFields' }
  const spec = record.fields?.componentSpec
  if (spec === undefined) return { seed: { before, after }, reason: null }
  if (!spec || typeof spec !== 'object' || !('before' in spec) || !('after' in spec)
    || typeof spec.before !== 'string' || typeof spec.after !== 'string' || !spec.before.trim() || !spec.after.trim()) return null
  return { seed: { before, after, oldSpec: spec.before, newSpec: spec.after }, reason: null }
}

export function quantityTrialSeed(record: StockPrepChangePlanProposalRecord): QuantityTrialSeed | null {
  return assessQuantityTrial(record)?.seed ?? null
}
