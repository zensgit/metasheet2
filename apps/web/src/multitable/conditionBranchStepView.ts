import { redactString } from './utils/automation-log-redact'
import { callConnectionErrorText, callConnectionStepText, isConnectionStepType } from './callConnectionStepView'

export interface ConditionBranchNestedStepView {
  actionType: string
  status: 'success' | 'failed' | 'skipped'
  detail: string | null
}

export interface ConditionBranchStepView {
  summary: string
  steps: ConditionBranchNestedStepView[]
}

/** A sibling branch of the same step, used only to tell two identical names apart. */
export interface ConditionBranchName {
  key: string
  label: string
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const nonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const isStepStatus = (value: unknown): value is ConditionBranchNestedStepView['status'] => value === 'success' || value === 'failed' || value === 'skipped'

function branchNameForDisplay(rawLabel: string, key: string, siblings: readonly ConditionBranchName[] | undefined): string {
  const shown = redactString(rawLabel).replace(/\s+/g, ' ')
  if (!siblings || siblings.length === 0) return shown
  const identity = rawLabel.trim() ? rawLabel.trim() : key
  let count = 0
  for (const sibling of siblings) {
    const other = sibling.label.trim() ? sibling.label.trim() : sibling.key
    if (other === identity) count += 1
  }
  if (count < 2) return shown
  return `${shown}（${redactString(key).replace(/\s+/g, ' ')}）`
}

export function conditionBranchStepView(output: unknown, isZh: boolean, siblings?: readonly ConditionBranchName[]): ConditionBranchStepView {
  const empty = (summary: string): ConditionBranchStepView => ({ summary, steps: [] })
  if (!isRecord(output)) return empty(isZh ? '没有可显示的分支执行详情。' : 'Branch execution details are unavailable.')

  const hasMatched = typeof output.matched === 'boolean'
  const key = nonEmptyString(output.selectedBranchKey) ? output.selectedBranchKey : null
  const hasSelection = output.selectedBranchKey === null || key !== null
  if (!hasMatched && !hasSelection) return empty(isZh ? '没有可显示的分支执行详情。' : 'Branch execution details are unavailable.')

  let summary: string
  if (key) {
    // Text a person typed: masked like the raw output it replaces, and kept on one line for the support packet.
    const rawLabel = nonEmptyString(output.selectedBranchLabel) ? output.selectedBranchLabel : key
    const label = branchNameForDisplay(rawLabel, key, siblings)
    if (output.matched === false) {
      summary = isZh ? `没有条件符合，走默认分支「${label}」。` : `No condition matched; took the default branch "${label}".`
    } else {
      summary = isZh ? `走分支「${label}」。` : `Took branch "${label}".`
    }
  } else if (output.matched === false) {
    summary = isZh ? '没有条件符合，没有执行任何分支。' : 'No condition matched; no branch ran.'
  } else {
    summary = isZh ? '没有执行任何分支。' : 'No branch ran.'
  }

  const steps = (Array.isArray(output.branchSteps) ? output.branchSteps : []).flatMap((step): ConditionBranchNestedStepView[] => {
    if (!isRecord(step) || !nonEmptyString(step.actionType) || !isStepStatus(step.status)) return []
    return [{
      actionType: step.actionType,
      status: step.status,
      detail: isConnectionStepType(step.actionType) ? callConnectionStepText(step.output, isZh) : null,
    }]
  })
  return { summary, steps }
}

/** Null leaves ordinary condition-branch errors to the existing error renderer. */
export function conditionBranchStepErrorText(error: unknown, output: unknown, isZh: boolean): string | null {
  if (typeof error !== 'string' || !/^[a-z_]+\([a-z_]+\)$/.test(error)) return null
  const readable = callConnectionErrorText(error, isZh)
  if (!readable) return null
  const nestedFailure = conditionBranchStepView(output, isZh).steps.some((step) => (
    step.status !== 'success' && isConnectionStepType(step.actionType) && step.detail !== null
  ))
  return nestedFailure ? '' : readable
}
