import type { ApprovalAssigneeSource, ConditionBranch } from '../types/approval-product'
import { extractApprovalConditionFormulaFieldIds } from './ApprovalConditionFormula'

/** Routing fields remain read-only while the workflow is in progress. */
export function collectRoutingDriverFieldIds(
  nodes: ReadonlyArray<{ type?: unknown; config?: unknown } | null | undefined>,
): Set<string> {
  const driverFieldIds = new Set<string>()
  for (const node of nodes) {
    if (!node) continue
    const config = (node.config ?? {}) as {
      assigneeSources?: ApprovalAssigneeSource[]
      branches?: ConditionBranch[]
    }
    if (node.type === 'approval' || node.type === 'handler') {
      for (const source of config.assigneeSources ?? []) {
        // form_field_user is the shipped driver kind. Lock-2's field-derived kinds
        // (manager_at_level etc.) are conditionally drivers too, but Lock-2 is not on main and
        // OD-L7-8 cites them without re-adjudicating — deferred to when Lock-2 lands.
        if (source.kind === 'form_field_user' && typeof source.fieldId === 'string' && source.fieldId) {
          driverFieldIds.add(source.fieldId)
        }
      }
    }
    if (node.type === 'condition') {
      for (const branch of config.branches ?? []) {
        for (const rule of branch.rules ?? []) {
          if (typeof rule.fieldId === 'string' && rule.fieldId) driverFieldIds.add(rule.fieldId)
        }
        if (branch.formula?.expression) {
          for (const fieldId of extractApprovalConditionFormulaFieldIds(branch.formula.expression)) {
            driverFieldIds.add(fieldId)
          }
        }
      }
    }
  }
  return driverFieldIds
}

