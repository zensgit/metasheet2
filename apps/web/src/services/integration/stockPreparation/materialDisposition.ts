import type { StockPreparationDiffChangeType, StockPreparationSnapshotDiffRow } from './bomSnapshotDiff'
import { actionChoices, manualChoices, readPreferences, type RuleActions, type ManualPolicies } from './materialRuleOptions'

// The configuration also contains fields absent from historical diff summaries.
// The order adapter separately checks ownership before applying an override.
export type DispositionChangeType = StockPreparationDiffChangeType
  | 'name_changed' | 'material_type_changed' | 'blank_type_changed'
type ChangeType = DispositionChangeType
export type DispositionRow = Pick<StockPreparationSnapshotDiffRow, 'diffType' | 'reviewStatus' | 'rowCount'> & {
  changeTypes: ChangeType[]
  /** Derived only from the full snapshot pair. Never changes the source hold or the saved rule. */
  uncertainMatch?: true
}

// Local preview only. No review decision, row identity, business value or write payload is returned.
export const presetIds = Object.freeze(['std', 'custom', 'spare'] as const)
export const levels = Object.freeze(['must', 'warn', 'auto', 'log'] as const) // highest priority first
export type PresetId = (typeof presetIds)[number]
export type DispositionLevel = (typeof levels)[number]
export interface DispositionPlan {
  preset: PresetId
  name: string
  overrides: Partial<Record<ChangeType, DispositionLevel>>
  actions?: RuleActions
  manual?: ManualPolicies
}

export interface DispositionSuggestion {
  level: DispositionLevel
  protected: boolean
}

const names: Record<PresetId, string> = { std: '标准设备', custom: '非标设备', spare: '售后备件' }
type Rule = Record<PresetId, DispositionLevel> & { allowed: readonly DispositionLevel[] }
const mandatory: Rule = { std: 'must', custom: 'must', spare: 'must', allowed: Object.freeze(['must']) }
const technical: Rule = { std: 'must', custom: 'must', spare: 'must', allowed: Object.freeze(['must', 'warn']) }
const revision: Rule = { std: 'warn', custom: 'must', spare: 'log', allowed: Object.freeze(['must', 'warn', 'log']) }

// Exhaustive by design. New diff tokens need an explicit review before they can be simulated.
const rules: Record<ChangeType, Rule> = {
  added: { std: 'auto', custom: 'must', spare: 'auto', allowed: Object.freeze(['must', 'warn', 'auto']) },
  removed: mandatory,
  quantity_changed: mandatory, // snapshot rows expose neither direction nor magnitude
  unit_changed: mandatory,
  version_changed: revision,
  path_changed: technical,
  parent_changed: revision,
  material_changed: technical,
  spec_changed: technical,
  name_changed: revision,
  material_type_changed: technical,
  blank_type_changed: technical,
  component_code_changed: mandatory,
  source_fingerprint_changed: mandatory,
  invalid_qty: mandatory,
  missing_child_bom: mandatory,
  duplicate_path_key: mandatory,
  missing_path_key: mandatory,
}
export const dispositionChangeTypes = Object.freeze(Object.keys(rules) as ChangeType[])

export function defaultPlan(id: PresetId): DispositionPlan {
  return { preset: id, name: names[id], overrides: {} }
}

function isChangeType(key: string): key is ChangeType {
  return Object.prototype.hasOwnProperty.call(rules, key)
}

export function allowedLevels(type: ChangeType): readonly DispositionLevel[] {
  return isChangeType(type) ? rules[type].allowed : mandatory.allowed
}

export function configuredLevel(plan: DispositionPlan, type: ChangeType): DispositionLevel {
  if (!isChangeType(type) || !presetIds.includes(plan.preset)) return 'must'
  const override = plan.overrides[type]
  if (override === undefined) return rules[type][plan.preset]
  // Keep the same floor even when an in-memory edit bypasses parsePlan.
  return allowedLevels(type).includes(override) ? override : 'must'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** Reject the complete saved plan on schema drift or an illegal downgrade. */
export function parsePlan(input: unknown): DispositionPlan | null {
  if (!isRecord(input) || Object.keys(input).some(key => !['preset', 'name', 'overrides', 'actions', 'manual'].includes(key))) return null
  const { preset, name, overrides } = input
  if (!(presetIds as readonly unknown[]).includes(preset) || !isRecord(overrides)) return null
  if (typeof name !== 'string' || !name.trim() || name.length > 32 || /[\p{C}\p{Zl}\p{Zp}<>]/u.test(name)) return null

  const parsed: DispositionPlan = { preset: preset as PresetId, name: name.trim(), overrides: {} }
  for (const [type, level] of Object.entries(overrides)) {
    if (!isChangeType(type) || !(allowedLevels(type) as readonly unknown[]).includes(level)) return null
    parsed.overrides[type] = level as DispositionLevel
  }
  if ('actions' in input) {
    const actions = readPreferences(input.actions, actionChoices)
    if (!actions) return null
    parsed.actions = actions
  }
  if ('manual' in input) {
    const manual = readPreferences(input.manual, manualChoices)
    if (!manual) return null
    parsed.manual = manual
  }
  return parsed
}

const requireReview = (): DispositionSuggestion => ({ level: 'must', protected: true })

/** Omit only a single, unambiguously unchanged record from both preview totals and per-row labels. */
export function previewDispositionLevel(row: DispositionRow, plan: DispositionPlan): DispositionLevel | null {
  if (row.diffType === 'unchanged' && row.rowCount === 1 && row.reviewStatus === 'ready'
    && Array.isArray(row.changeTypes) && !row.changeTypes.length) return null
  return evaluateDisposition(row, plan).level
}

/**
 * A review-only specification difference can be shown on a row that was never held by sync.
 * Only diffType "held" signals a matching problem.
 * Keep reviewStatus separate from this simulation, including for a suggested "auto" or "log".
 */
export function evaluateDisposition(
  row: DispositionRow,
  plan: DispositionPlan,
): DispositionSuggestion {
  const { diffType, changeTypes } = row
  if (row.uncertainMatch || row.rowCount !== 1 || diffType === 'held' || !Array.isArray(changeTypes)) return requireReview()
  if (diffType === 'unchanged') {
    return row.reviewStatus === 'ready' && changeTypes.length === 0
      ? { level: 'log', protected: false }
      : requireReview()
  }
  if (diffType === 'added') {
    // An addition with an exception (e.g. missing child BOM) cannot use the default for a clean addition.
    if (changeTypes.length !== 1 || changeTypes[0] !== 'added') return requireReview()
  } else if (diffType !== 'changed' || changeTypes.includes('added') || changeTypes.includes('removed')) {
    return requireReview()
  }

  let highest: DispositionLevel | undefined
  for (const type of changeTypes) {
    // A version token cannot explain every input to the aggregate fingerprint.
    // Source identity, relationship or old rollup evidence may also have changed.
    if (allowedLevels(type).length === 1) return requireReview()
    const level = configuredLevel(plan, type)
    if (!highest || levels.indexOf(level) < levels.indexOf(highest)) highest = level
  }
  return highest ? { level: highest, protected: false } : requireReview()
}
