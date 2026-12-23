import { assigneeSourceSummary } from '../../approvals/assigneeSource'
import { BATCH_OWNER_FIELD } from '../../approvals/simpleWorkflow'
import type { ApprovalAssigneeSource } from '../../types/approval'
import type { BatchConfigProposal, BatchResultField } from '../api/batch-push'

/** Fields a stored batch configuration points at. Order is stable and duplicates are dropped. */
export interface BatchBindingSource {
  fields?: ReadonlyArray<{ id?: string | null }>
  workflow?: { groupFieldIds?: readonly string[] | null; ownerFieldId?: string | null } | null
  handlerResults?: { byNode?: Record<string, ReadonlyArray<{ id?: string | null }>> | null } | null
}

export function batchBindingFieldIds(source: BatchBindingSource | null | undefined): string[] {
  if (!source) return []
  const ids: string[] = []
  const push = (id: string | null | undefined) => {
    if (typeof id !== 'string') return
    const trimmed = id.trim()
    if (!trimmed || ids.includes(trimmed)) return
    ids.push(trimmed)
  }
  for (const field of source.fields ?? []) push(field?.id)
  for (const id of source.workflow?.groupFieldIds ?? []) push(id)
  push(source.workflow?.ownerFieldId)
  for (const fields of Object.values(source.handlerResults?.byNode ?? {})) {
    for (const field of fields ?? []) push(field?.id)
  }
  return ids
}

/** Named gaps stay as labels. Bindings with no current column become a count, never a raw id. */
export function classifyMissingBatchBindings(
  bindingIds: readonly string[],
  selectedIds: readonly string[],
  fields: ReadonlyArray<{ id: string; name: string }>,
): { labels: string[]; unavailableCount: number } {
  const selected = new Set(selectedIds)
  const labels: string[] = []
  let unavailableCount = 0
  for (const id of bindingIds) {
    if (selected.has(id)) continue
    const name = fields.find((field) => field.id === id)?.name?.trim()
    if (name) labels.push(name)
    else unavailableCount += 1
  }
  return { labels, unavailableCount }
}

export function missingBatchBindingLabels(
  bindingIds: readonly string[],
  selectedIds: readonly string[],
  fields: ReadonlyArray<{ id: string; name: string }>,
): string[] {
  return classifyMissingBatchBindings(bindingIds, selectedIds, fields).labels
}

/** False stays off the wire so older template saves remain byte-compatible. */
export function withIncludeBatchWorkflow<T extends object>(body: T, include: boolean): T | (T & { includeBatchWorkflow: true }) {
  if (include !== true) return body
  return { ...body, includeBatchWorkflow: true }
}

export function installNavigationQuery(
  baseId: string,
  sheet: { batchWorkflowPending?: boolean } | null | undefined,
): { baseId: string; batchSetup?: '1' } {
  if (sheet?.batchWorkflowPending === true) return { baseId, batchSetup: '1' }
  return { baseId }
}

/** Only the exact query value written by install-and-open. */
export function readBatchSetupFlag(value: unknown): boolean {
  const raw = Array.isArray(value) ? value[0] : value
  return raw === '1'
}

export interface ImportedBatchSetupInput {
  requestedSheetId: string | null
  activeSheetId: string | null
  capabilitiesSheetId: string | null
  canManageAutomation: boolean
  /** True after the workbench has already shown the requested sheet. */
  arrived: boolean
}

export type ImportedBatchSetupDecision = 'wait' | 'open' | 'denied' | 'drop'

/**
 * Open the existing automation panel only after the requested sheet's own
 * capabilities have landed. A late arrival for a sheet the user already left
 * is dropped. Missing automation permission is a visible denial, not a silent skip.
 */
export function decideImportedBatchSetup(input: ImportedBatchSetupInput): ImportedBatchSetupDecision {
  if (!input.requestedSheetId) return 'wait'
  if (input.activeSheetId !== input.requestedSheetId) return input.arrived ? 'drop' : 'wait'
  if (input.capabilitiesSheetId !== input.requestedSheetId) return 'wait'
  return input.canManageAutomation ? 'open' : 'denied'
}

const MAX_FIELDS = 20
const MAX_HANDLERS = 50
const MAX_GROUPS = 3

function isResultField(value: unknown): value is BatchResultField {
  if (!value || typeof value !== 'object') return false
  const field = value as Partial<BatchResultField>
  return typeof field.id === 'string' && field.id.trim().length > 0
    && typeof field.type === 'string' && field.type.trim().length > 0
    && typeof field.required === 'boolean'
}

function isHandlerResults(value: unknown): value is NonNullable<BatchConfigProposal['handlerResults']> {
  if (!value || typeof value !== 'object') return false
  const record = value as { definitionId?: unknown; byNode?: unknown }
  if (typeof record.definitionId !== 'string' || !record.definitionId.trim()) return false
  if (!record.byNode || typeof record.byNode !== 'object' || Array.isArray(record.byNode)) return false
  const entries = Object.entries(record.byNode as Record<string, unknown>)
  if (entries.length > MAX_HANDLERS) return false
  return entries.every(([key, fields]) => key.trim().length > 0 && Array.isArray(fields) && fields.length <= MAX_FIELDS && fields.every(isResultField))
}

/** Absent is normal. A present but malformed proposal is refused before the form is touched. */
export function parseBatchProposal(value: unknown):
  | { state: 'absent' }
  | { state: 'invalid' }
  | { state: 'ready'; proposal: BatchConfigProposal } {
  if (value == null) return { state: 'absent' }
  if (!value || typeof value !== 'object') return { state: 'invalid' }
  const record = value as Partial<BatchConfigProposal>
  if (record.version !== 1) return { state: 'invalid' }
  if (record.definitionId !== null && typeof record.definitionId !== 'string') return { state: 'invalid' }
  if (!Array.isArray(record.fields) || record.fields.length > MAX_FIELDS || !record.fields.every(isResultField)) return { state: 'invalid' }
  if (!record.workflow || typeof record.workflow !== 'object') return { state: 'invalid' }
  const groups = record.workflow.groupFieldIds
  if (groups != null && (!Array.isArray(groups) || groups.length > MAX_GROUPS || groups.some((id) => typeof id !== 'string' || !id.trim()))) {
    return { state: 'invalid' }
  }
  if (record.workflow.ownerFieldId != null && typeof record.workflow.ownerFieldId !== 'string') return { state: 'invalid' }
  if (record.workflow.templateId != null && typeof record.workflow.templateId !== 'string') return { state: 'invalid' }
  if (record.handlerResults != null && !isHandlerResults(record.handlerResults)) return { state: 'invalid' }
  return { state: 'ready', proposal: record as BatchConfigProposal }
}

export interface ProposalFieldProblem {
  id: string
  problem: 'missing' | 'type'
}

export function bindingFieldProblems(
  binding: {
    fields?: ReadonlyArray<{ id?: string | null; type?: string | null }> | null
    groupFieldIds?: readonly (string | null | undefined)[] | null
    ownerFieldId?: string | null
    handlerFields?: ReadonlyArray<{ id?: string | null; type?: string | null }> | null
  },
  fields: ReadonlyArray<{ id: string; type: string }>,
): ProposalFieldProblem[] {
  const byId = new Map(fields.map((field) => [field.id, field]))
  const problems: ProposalFieldProblem[] = []
  const indexById = new Map<string, number>()
  // A column can be a group (any type) and also an owner or result field.
  // Remembering only the first look would hide a later person/type mismatch.
  const check = (id: string | null | undefined, type?: string | null) => {
    if (typeof id !== 'string' || !id) return
    const current = byId.get(id)
    const problem: ProposalFieldProblem['problem'] | null = !current
      ? 'missing'
      : (type && current.type !== type ? 'type' : null)
    const existing = indexById.get(id)
    if (existing === undefined) {
      if (!problem) return
      indexById.set(id, problems.length)
      problems.push({ id, problem })
      return
    }
    if (problem === 'missing' || (problem === 'type' && problems[existing]?.problem !== 'missing')) {
      problems[existing] = { id, problem }
    }
  }
  for (const field of binding.fields ?? []) check(field?.id, field?.type)
  for (const id of binding.groupFieldIds ?? []) check(id)
  if (binding.ownerFieldId) check(binding.ownerFieldId, 'person')
  for (const field of binding.handlerFields ?? []) check(field?.id, field?.type)
  return problems
}

export function proposalFieldProblems(
  proposal: BatchConfigProposal,
  fields: ReadonlyArray<{ id: string; type: string }>,
): ProposalFieldProblem[] {
  return bindingFieldProblems({
    fields: proposal.fields,
    groupFieldIds: proposal.workflow.groupFieldIds,
    ownerFieldId: proposal.workflow.ownerFieldId,
    handlerFields: Object.values(proposal.handlerResults?.byNode ?? {}).flat(),
  }, fields)
}

export function missingProposalHandlerCount(proposal: BatchConfigProposal, handlerKeys: readonly string[]): number {
  const published = new Set(handlerKeys)
  return Object.keys(proposal.handlerResults?.byNode ?? {}).filter((key) => !published.has(key)).length
}

export interface WorkflowReviewNode {
  key?: string
  name?: string
  type?: string
  config?: {
    handlerWorkMode?: string
    assigneeSources?: ApprovalAssigneeSource[]
    assigneeType?: string
    assigneeIds?: string[]
    // Native completion notices (`simpleWorkflow` cc nodes) carry CcNodeConfig, not assigneeSources.
    targetType?: string
    targetIds?: string[]
  }
}

export interface WorkflowReviewLine {
  nodeKey: string
  nodeName: string
  nodeType: string
  staticUserIds: string[]
  explanations: string[]
}

const RECIPIENT_NODE_TYPES = new Set(['approval', 'handler', 'cc'])

function pushId(target: string[], id: unknown) {
  if (typeof id !== 'string') return
  const trimmed = id.trim()
  if (!trimmed || target.includes(trimmed)) return
  target.push(trimmed)
}

function explainDynamicAssignee(source: ApprovalAssigneeSource, isZh: boolean): string {
  if (source.kind === 'static_role') {
    const count = Array.isArray(source.roleIds) ? source.roleIds.length : 0
    return isZh
      ? `指定角色（${count} 个）。角色不会在这里展开成具体的人，请用试跑确认实际接收人。`
      : `Specified roles (${count}). Roles are not expanded into people here; the rehearsal confirms the exact recipients.`
  }
  if (source.kind === 'form_field_user' && typeof source.fieldId === 'string' && source.fieldId.trim() === BATCH_OWNER_FIELD) {
    return isZh
      ? '来自批次负责人列。这是动态办理人，具体接收人请用试跑确认。'
      : 'From batch owners. This assignee is resolved dynamically; the rehearsal confirms the exact recipients.'
  }
  const summary = assigneeSourceSummary(source, isZh)
  return isZh
    ? `${summary}。这是动态办理人，具体接收人请用试跑确认。`
    : `${summary}. This assignee is resolved dynamically; the rehearsal confirms the exact recipients.`
}

function unnamedCompletionNotice(isZh: boolean): string {
  return isZh
    ? '这一完成通知没有写明具体成员。请在流程配置中核对接收范围。'
    : 'This completion notice does not name specific people. Check the recipient scope in the workflow configuration.'
}

function completionNoticeTargets(config: WorkflowReviewNode['config'], isZh: boolean): Pick<WorkflowReviewLine, 'staticUserIds' | 'explanations'> {
  const staticUserIds: string[] = []
  const explanations: string[] = []
  const targetType = config?.targetType
  const targetIds = Array.isArray(config?.targetIds) ? config.targetIds : []
  if (targetType === 'user') {
    for (const id of targetIds) pushId(staticUserIds, id)
    if (!staticUserIds.length) explanations.push(unnamedCompletionNotice(isZh))
    return { staticUserIds, explanations }
  }
  if (targetType === 'role' || targetType === 'group') {
    const count = targetIds.filter((id) => typeof id === 'string' && id.trim()).length
    explanations.push(targetType === 'role'
      ? (isZh
        ? `完成通知按指定角色的成员发送（${count} 个）；请在流程配置中核对接收范围。`
        : `The completion notice is sent to members of the specified roles (${count}). Check the recipient scope in the workflow configuration.`)
      : (isZh
        ? `完成通知按指定用户组的成员发送（${count} 个）；请在流程配置中核对接收范围。`
        : `The completion notice is sent to members of the specified groups (${count}). Check the recipient scope in the workflow configuration.`))
    return { staticUserIds, explanations }
  }
  explanations.push(unnamedCompletionNotice(isZh))
  return { staticUserIds, explanations }
}

/**
 * Static members stay as ids for the native directory resolver.
 * Every other assignee source is explained, never presented as a named person.
 * Completion notices use CcNodeConfig targetType/targetIds: user ids join that same lookup,
 * and role or group targets stay explanations.
 */
export function reviewWorkflowRecipients(nodes: readonly WorkflowReviewNode[], isZh: boolean): WorkflowReviewLine[] {
  const lines: WorkflowReviewLine[] = []
  nodes.forEach((node, index) => {
    if (!node || !RECIPIENT_NODE_TYPES.has(node.type ?? '')) return
    if (node.type === 'cc' && typeof node.config?.targetType !== 'string') return
    const reviewed = node.type === 'cc' ? completionNoticeTargets(node.config, isZh) : null
    const staticUserIds: string[] = reviewed?.staticUserIds ?? []
    const explanations: string[] = reviewed?.explanations ?? []
    if (!reviewed) {
      const sources = Array.isArray(node.config?.assigneeSources) ? node.config.assigneeSources : []
      if (sources.length) {
        for (const source of sources) {
          if (!source || typeof source !== 'object' || typeof source.kind !== 'string') continue
          if (source.kind === 'static_user') {
            for (const id of source.userIds ?? []) pushId(staticUserIds, id)
            continue
          }
          explanations.push(explainDynamicAssignee(source, isZh))
        }
      } else if (node.config?.assigneeType === 'user') {
        for (const id of node.config.assigneeIds ?? []) pushId(staticUserIds, id)
      } else if (node.config?.assigneeType === 'role') {
        const count = node.config.assigneeIds?.length ?? 0
        explanations.push(isZh
          ? `指定角色（${count} 个）。具体接收人请用试跑确认。`
          : `Specified roles (${count}). The rehearsal confirms the exact recipients.`)
      } else {
        explanations.push(isZh
          ? '这一环节没有写明具体成员。请用试跑确认实际接收人。'
          : 'This step does not name specific people. The rehearsal confirms the exact recipients.')
      }
    }
    if (node.type === 'handler' && node.config?.handlerWorkMode === 'independent') {
      explanations.push(isZh
        ? '独立并行办理。每人逐条确认或跳过，个人结果保存在流程中。'
        : 'Independent parallel handling. Each person confirms or skips each record. Individual results stay in the workflow.')
    }
    lines.push({
      nodeKey: node.key?.trim() || `step-${index + 1}`,
      nodeName: node.name?.trim() || (isZh ? '未命名环节' : 'Untitled step'),
      nodeType: node.type ?? '',
      staticUserIds,
      explanations,
    })
  })
  return lines
}
