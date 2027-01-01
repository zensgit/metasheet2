import { createHash } from 'node:crypto'
import { isMultiOrgStrict } from '../org/multi-org-mode'

export const ASSIGNMENT_RESULTS_SYSTEM_KIND = 'elearning_assignment_results'
export const ASSIGNMENT_RESULTS_SYSTEM_OWNER = 'system:elearning-assignment-results'
export const ASSIGNMENT_RESULTS_REGISTRY = 'elearning_assignment_result_sheets'

export const ASSIGNMENT_RESULT_FIELDS = [
  { key: 'learnerName', name: '学员姓名', type: 'string' },
  { key: 'departmentName', name: '组织内部门', type: 'string' },
  { key: 'courseVersionTitle', name: '课程版本标题', type: 'string' },
  { key: 'assignedAt', name: '指派时间', type: 'dateTime' },
  { key: 'assignmentStatus', name: '指派状态', type: 'string' },
  { key: 'courseProgress', name: '课程进度', type: 'string' },
  { key: 'examStatus', name: '考试状态', type: 'string' },
  { key: 'score', name: '课程版本得分', type: 'number' },
  { key: 'maxScore', name: '课程版本满分', type: 'number' },
  { key: 'completedAt', name: '完成时间', type: 'dateTime' },
] as const

export type AssignmentResultFieldKey = typeof ASSIGNMENT_RESULT_FIELDS[number]['key']

export interface AssignmentResultsScope {
  orgId: string
  actorId: string
  assignmentId: string
}

export interface AssignmentResultsBinding extends AssignmentResultsScope {
  sheetId: string
  baseId: string
  learnerIds: string[]
}

export type AssignmentResultsQuery = (
  sql: string,
  params?: unknown[],
) => Promise<{ rows: unknown[] }>

function digest(parts: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
}

export function isAssignmentResultsSheetId(id: unknown): id is string {
  return typeof id === 'string' && /^sht_el_res_[0-9a-f]{32}$/.test(id)
}

export function isAssignmentResultsBaseId(id: unknown): id is string {
  return typeof id === 'string' && /^base_el_res_[0-9a-f]{32}$/.test(id)
}

export function deriveAssignmentResultsTarget(scope: AssignmentResultsScope): { baseId: string; sheetId: string } {
  const hash = digest([scope.orgId, scope.actorId, scope.assignmentId.toLowerCase()])
  return { baseId: `base_el_res_${hash}`, sheetId: `sht_el_res_${hash}` }
}

export function deriveAssignmentResultFieldId(sheetId: string, key: AssignmentResultFieldKey): string {
  return `fld_el_res_${digest([sheetId, key])}`
}

export function deriveAssignmentResultViewId(sheetId: string): string {
  return `view_el_res_${digest([sheetId])}`
}

export function deriveAssignmentResultRecordId(sheetId: string, userId: string): string {
  return `rec_el_res_${digest([sheetId, userId])}`
}

export function isAssignmentResultLearnerId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value === value.trim()
}

/** Reserved ids always need a matching live registry, base and sheet, even when the binding is missing. */
export async function loadAssignmentResultsBinding(
  query: AssignmentResultsQuery,
  target: { sheetId: string } | { baseId: string },
): Promise<AssignmentResultsBinding | null> {
  const bySheet = 'sheetId' in target
  const id = bySheet ? target.sheetId : target.baseId
  if (bySheet ? !isAssignmentResultsSheetId(id) : !isAssignmentResultsBaseId(id)) return null
  const result = await query(
    `SELECT binding.org_id, binding.actor_id, binding.assignment_id::text, binding.base_id,
            binding.sheet_id, binding.learner_ids
       FROM elearning_assignment_result_sheets binding
       JOIN meta_bases base ON base.id = binding.base_id AND base.deleted_at IS NULL
         AND base.owner_id = $2 AND base.workspace_id IS NULL${isMultiOrgStrict() ? ' AND base.org_id = binding.org_id' : ''}
       JOIN meta_sheets sheet ON sheet.id = binding.sheet_id AND sheet.base_id = base.id
         AND sheet.deleted_at IS NULL AND sheet.system_kind = $3
      WHERE ${bySheet ? 'binding.sheet_id' : 'binding.base_id'} = $1`,
    [id, ASSIGNMENT_RESULTS_SYSTEM_OWNER, ASSIGNMENT_RESULTS_SYSTEM_KIND],
  )
  if (result.rows.length !== 1) return null
  const row = result.rows[0] as Record<string, unknown>
  if (typeof row.org_id !== 'string' || typeof row.actor_id !== 'string' || typeof row.assignment_id !== 'string') return null
  const scope = { orgId: row.org_id, actorId: row.actor_id, assignmentId: row.assignment_id }
  const derived = deriveAssignmentResultsTarget(scope)
  const ids = row.learner_ids
  if (row.base_id !== derived.baseId || row.sheet_id !== derived.sheetId
    || !Array.isArray(ids) || !ids.length || ids.length > 10_000
    || !ids.every(isAssignmentResultLearnerId) || new Set(ids).size !== ids.length) return null
  return { ...scope, ...derived, learnerIds: ids }
}
