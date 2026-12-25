/**
 * iPaaS E2 — a `condition_branch` condition may name what an earlier read or convert step produced: its `fieldId` is
 * then `steps.<key>.output.count` or `steps.<key>.output.first.<column>`, the reference grammar without its braces.
 * The evaluator does not know: the values are laid over the record it is given. Every reference of the step is
 * resolved before any condition is judged, and one that cannot be fails the step, because "is empty" would otherwise
 * hold for a read that failed.
 */
import {
  evaluateConditions,
  normalizeConditionFields,
  type AutomationConditionField,
  type ConditionEvaluationOptions,
  type ConditionGroup,
} from './automation-conditions'
import { isRunValueStoreError } from './automation-run-values'
import { parseStepOutputReference } from './automation-step-outputs'

export const CONDITION_BRANCH_ACTION_TYPE = 'condition_branch'

const NAMES_A_STEP = /^\s*steps\s*\./
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Off: such a condition cannot be saved, and a stored one fails its step. */
export function isStepConditionsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.INTEGRATION_AUTOMATION_STEP_CONDITIONS_ENABLED === 'true'
}

const templateOf = (fieldId: string): string => `{{${fieldId}}}`

/** The branches with `replace` applied to every condition that names a step; `config` itself is left alone. */
function mapStepConditions(config: unknown, replace: (fieldId: string) => string): unknown {
  const visit = (node: unknown): unknown => {
    if (!isRecord(node)) return node
    if (Array.isArray(node.conditions)) return { ...node, conditions: node.conditions.map(visit) }
    return typeof node.fieldId === 'string' && NAMES_A_STEP.test(node.fieldId) ? { ...node, fieldId: replace(node.fieldId) } : node
  }
  if (!isRecord(config) || !Array.isArray(config.branches)) return config
  return { ...config, branches: config.branches.map((branch) => (isRecord(branch) ? { ...branch, conditions: visit(branch.conditions) } : branch)) }
}

/** Every condition of the step that names a step, well-formed or not, once each. */
export function stepConditionIds(step: { type: string; config?: unknown }): string[] {
  const found = new Set<string>()
  if (step.type === CONDITION_BRANCH_ACTION_TYPE) mapStepConditions(step.config, (fieldId) => { found.add(fieldId); return fieldId })
  return [...found]
}

/** The same, as the references the plan and the store read. */
export const stepConditionReferences = (step: { type: string; config?: unknown }): string[] => stepConditionIds(step).map(templateOf)

/** The config with those conditions taken out of sight, for the check that nothing else in it names a step. */
export const withoutStepConditions = (step: { type: string; config?: unknown }): unknown =>
  (step.type === CONDITION_BRANCH_ACTION_TYPE ? mapStepConditions(step.config, () => '') : step.config)

/** What the save check and the evaluator take the reference for. Null: not a reference. */
export function stepConditionField(fieldId: string): AutomationConditionField | null {
  try {
    return { id: fieldId, type: parseStepOutputReference(templateOf(fieldId)).selector === 'count' ? 'number' : 'string' }
  } catch (error) {
    if (isRunValueStoreError(error)) return null
    throw error
  }
}

export class StepConditionError extends Error {
  constructor(readonly reason: 'action_disabled' | 'input_unresolved') {
    super(reason === 'action_disabled' ? `skipped(${reason})` : `not_started(${reason})`)
  }
}

interface Branch { conditions?: ConditionGroup }

/** The first branch whose conditions hold; `resolve` throws for a value that is not there. */
export function matchBranch<T extends Branch>(
  config: { branches?: T[] },
  recordData: Record<string, unknown>,
  options: ConditionEvaluationOptions,
  resolve: (reference: string) => unknown,
): T | null {
  const known = new Map(normalizeConditionFields(options.fields) ?? [])
  // A field of the sheet may have such an id; only what cannot be a reference is taken for one.
  const ids = stepConditionIds({ type: CONDITION_BRANCH_ACTION_TYPE, config })
    .filter((id) => stepConditionField(id) || !(known.has(id) || Object.hasOwn(recordData, id)))
  if (ids.length > 0) {
    if (!isStepConditionsEnabled()) throw new StepConditionError('action_disabled')
    const values: Record<string, unknown> = {}
    for (const id of ids) {
      const field = stepConditionField(id)
      if (!field) throw new StepConditionError('input_unresolved')
      const value = resolve(templateOf(id))
      // A column has no declared type, so it is compared as the text a person would see.
      values[id] = value === null || field.type === 'number' ? value : String(value)
      known.set(id, field)
    }
    recordData = { ...recordData, ...values }
    options = { ...options, fields: known }
  }
  const branches = Array.isArray(config.branches) ? config.branches : []
  return branches.find((branch) => branch.conditions && evaluateConditions(branch.conditions, recordData, options)) ?? null
}
