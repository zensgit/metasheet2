import type { ApprovalNode, ApprovalNodeConfig, ApprovalTemplateDetailDTO, CcNodeConfig, CreateApprovalTemplateRequest, FormField, HandlerNodeConfig, RuntimePolicy } from '../types/approval'

export type SimpleFieldType = 'text' | 'textarea' | 'number' | 'date' | 'select'
export type SimpleWorkflowPreset = 'direct' | 'approve_then_handle'
export type SimpleHandlerWorkMode = 'serial' | 'independent' | 'shared'
export interface SimpleWorkflowField {
  id: string
  label: string
  type: SimpleFieldType
  stage: 'request' | 'handling'
  required: boolean
  optionsText: string
}
export interface SimpleWorkflowStep {
  id: string
  name: string
  type: 'approval' | 'handler'
  userIds: string[]
  workMode?: SimpleHandlerWorkMode
  recipientMode?: 'fixed' | 'batch_owner'
  editableFieldIds: string[]
}
export const BATCH_OWNER_FIELD = 'batch_handler_users'
export interface SimpleWorkflowDraft {
  key: string
  name: string
  fields: SimpleWorkflowField[]
  steps: SimpleWorkflowStep[]
  ccUserIds: string[]
}

export function simpleWorkflowId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

export function simpleWorkflowPresetSteps(preset: SimpleWorkflowPreset, batchOwners: boolean): SimpleWorkflowStep[] {
  const handler: SimpleWorkflowStep = {
    id: 'handle', name: '办理', type: 'handler', userIds: [], editableFieldIds: ['handling_result'],
    ...(batchOwners ? { recipientMode: 'batch_owner' } : {}),
  }
  if (preset === 'direct') return [handler]
  return [{ id: 'approve', name: '审批', type: 'approval', userIds: [], editableFieldIds: [] }, handler]
}

export function newSimpleWorkflow(batchOwners = false): SimpleWorkflowDraft {
  return {
    key: simpleWorkflowId('flow'),
    name: '',
    fields: [
      { id: 'request_details', label: '事项说明', type: 'textarea', stage: 'request', required: true, optionsText: '' },
      { id: 'handling_result', label: '办理结果', type: 'textarea', stage: 'handling', required: true, optionsText: '' },
    ],
    steps: simpleWorkflowPresetSteps('direct', batchOwners),
    ccUserIds: [],
  }
}

export function simpleFieldOptions(field: SimpleWorkflowField): string[] {
  return field.optionsText.split(/\r?\n/).map(value => value.trim()).filter(Boolean)
}

export function validateSimpleWorkflow(draft: SimpleWorkflowDraft, section?: 'fields' | 'steps'): string[] {
  const errors: string[] = []
  if (section !== 'steps') {
    if (!draft.name.trim()) errors.push('请填写流程名称')
    if (!draft.fields.length) errors.push('请至少保留一项填写内容')
    const labels = new Set<string>()
    for (const [index, field] of draft.fields.entries()) {
      const label = field.label.trim()
      if (!label) errors.push(`请填写第 ${index + 1} 项的名称`)
      else if (labels.has(label)) errors.push(`填写内容「${label}」重名，请区分名称`)
      labels.add(label)
      if (field.type === 'select') {
        const options = simpleFieldOptions(field)
        if (options.length < 2) errors.push(`「${label || `第 ${index + 1} 项`}」请至少填写两个选项，每行一个`)
        if (new Set(options).size !== options.length) errors.push(`「${label}」的选项重复，请删除重复项`)
      }
    }
  }
  if (section !== 'fields') {
    if (!draft.steps.length) errors.push('请至少添加一个环节')
    const keys = draft.steps.flatMap(expandStep).map(step => step.id)
    if (new Set(keys).size !== keys.length) errors.push('办理环节标识重复，请重新添加冲突的环节')
    for (const [index, step] of draft.steps.entries()) {
      if (!step.name.trim()) errors.push(`请填写第 ${index + 1} 个环节的名称`)
      if (step.recipientMode === 'batch_owner' && step.type !== 'handler') errors.push('来自批次负责人的分派方式只能用于办理环节')
      if (step.recipientMode !== 'batch_owner' && !step.userIds.length) {
        const recipient = step.type === 'approval' ? '审批人' : '负责人'
        errors.push(`请为「${step.name.trim() || `第 ${index + 1} 个环节`}」选择${recipient}`)
      }
      if (step.workMode && step.workMode !== 'shared') {
        if (step.type !== 'handler' || !['serial', 'independent'].includes(step.workMode)) {
          errors.push(`请检查「${step.name}」的办理方式`)
        } else if (step.recipientMode === 'batch_owner') {
          if (step.workMode === 'serial') errors.push(`「${step.name}」串行办理需要指定负责人和办理顺序`)
        } else if (step.userIds.length && (step.userIds.length < 2 || step.userIds.some(id => !id.trim())
          || new Set(step.userIds.map(id => id.trim())).size !== step.userIds.length)) {
          errors.push(`请为「${step.name}」选择至少两位不同的负责人`)
        }
      }
      if (step.editableFieldIds.some(id => !draft.fields.some(field => field.id === id))) {
        errors.push(`「${step.name}」包含已删除的填写内容，请重新选择`)
      }
    }
    for (const field of draft.fields) {
      if (field.stage === 'handling' && field.required && !draft.steps.some(step =>
        step.type === 'handler' && step.editableFieldIds.includes(field.id))) {
        errors.push(`「${field.label}」需要在办理时填写，请安排一个可填写它的办理环节`)
      }
    }
  }
  return errors
}

// Serial work uses ordinary handler nodes. Keys track positions across template revisions,
// so result-column bindings can distinguish the first handler from subsequent handlers.
function serialStepKey(base: string, position: number) {
  return position === 1 ? base : `${base}__serial_${position}`
}

function expandStep(step: SimpleWorkflowStep): SimpleWorkflowStep[] {
  if (step.workMode !== 'serial') return [step]
  return step.userIds.map((userId, index) => ({
    ...step,
    id: serialStepKey(step.id, index + 1),
    name: `${step.name.trim()}（第 ${index + 1} 位）`,
    userIds: [userId],
  }))
}

export function simpleHandlerMode(step: SimpleWorkflowStep): SimpleHandlerWorkMode | undefined {
  if (step.type !== 'handler') return
  if (step.workMode === 'serial' || step.workMode === 'independent') return step.workMode
  if (step.recipientMode === 'batch_owner' || step.userIds.length > 1) return 'shared'
}

/** The template timeline displays every native node, including each leg of a serial step. */
export function simpleHandlerModesByKey(draft: SimpleWorkflowDraft): Map<string, SimpleHandlerWorkMode> {
  const modes = new Map<string, SimpleHandlerWorkMode>()
  for (const step of draft.steps.flatMap(expandStep)) {
    const mode = simpleHandlerMode(step)
    if (mode) modes.set(step.id, mode)
  }
  return modes
}

function groupSerialSteps(steps: SimpleWorkflowStep[]): SimpleWorkflowStep[] {
  const grouped: SimpleWorkflowStep[] = []
  for (const step of steps) {
    const prior = grouped.at(-1)
    if (prior?.type === 'handler' && step.type === 'handler'
      && (prior.workMode === 'serial' || prior.name.endsWith('（第 1 位）'))
      && step.id === serialStepKey(prior.id, prior.userIds.length + 1)) {
      // The full graph comparison below also verifies the name, permissions and source of every leg.
      if (prior.workMode !== 'serial') prior.name = prior.name.replace(/（第 1 位）$/, '')
      prior.workMode = 'serial'
      prior.userIds.push(...step.userIds)
    } else grouped.push(step)
  }
  return grouped
}

// Uses the existing template and runtime contracts; no scenario-specific engine or settings store.
export function buildSimpleWorkflow(draft: SimpleWorkflowDraft): CreateApprovalTemplateRequest {
  const errors = validateSimpleWorkflow(draft)
  if (errors.length) throw new Error(errors[0])
  const fields: FormField[] = draft.fields.map(field => ({
    id: field.id,
    type: field.type,
    label: field.label.trim(),
    required: field.stage === 'request' && field.required,
    simpleWorkflowStage: field.stage,
    ...(field.type === 'select' ? { options: simpleFieldOptions(field).map(value => ({ label: value, value })) } : {}),
  }))
  const usesBatchOwners = draft.steps.some(step => step.recipientMode === 'batch_owner')
  if (usesBatchOwners) {
    if (fields.some(field => field.id === BATCH_OWNER_FIELD)) throw new Error('填写内容与批次负责人字段冲突')
    fields.push({ id: BATCH_OWNER_FIELD, type: 'user', label: '本批负责人', required: true, props: { selection: 'multi', maxSelections: 50 } })
  }
  const nodes: ApprovalNode[] = [
    { key: 'start', type: 'start', name: '发起', config: {} },
    ...draft.steps.flatMap(expandStep).map((step): ApprovalNode => ({
      key: step.id,
      type: step.type,
      name: step.name.trim(),
      config: {
        assigneeSources: step.recipientMode === 'batch_owner'
          ? [{ kind: 'form_field_user', fieldId: BATCH_OWNER_FIELD }]
          : [{ kind: 'static_user', userIds: [...new Set(step.userIds)] }],
        ...(step.type === 'handler' ? {
          handlerMode: 'all' as const,
          ...(step.workMode === 'independent' ? { handlerWorkMode: 'independent' as const } : {}),
        } : {
          approvalMode: 'all' as const,
          emptyAssigneePolicy: 'error' as const,
        }),
        // Explicitly protect every unselected field; the runtime default would otherwise be editable.
        fieldPermissions: [...draft.fields.map(field => ({
          fieldId: field.id,
          access: step.type === 'handler' && step.editableFieldIds.includes(field.id)
            ? field.stage === 'handling' && field.required ? 'required' as const : 'editable' as const
            : 'readonly' as const,
        })), ...(usesBatchOwners ? [{ fieldId: BATCH_OWNER_FIELD, access: 'readonly' as const }] : [])],
      },
    })),
    ...(draft.ccUserIds.length ? [{
      key: 'completion_notice', type: 'cc' as const, name: '完成通知',
      config: { targetType: 'user' as const, targetIds: [...new Set(draft.ccUserIds)] },
    }] : []),
    { key: 'end', type: 'end', name: '完成', config: {} },
  ]
  return {
    key: draft.key,
    name: draft.name.trim(),
    visibilityScope: { type: 'all', ids: [] },
    formSchema: { fields },
    approvalGraph: {
      nodes,
      edges: nodes.slice(1).map((node, index) => ({
        key: `edge_${nodes[index].key}_${node.key}`, source: nodes[index].key, target: node.key,
      })),
    },
  }
}

// Explicit participation: the same person on consecutive steps still completes both steps.
export const SIMPLE_WORKFLOW_POLICY: RuntimePolicy = { allowRevoke: true, handlerDedup: 'none' }

// Key order changes through PostgreSQL jsonb. Array order and every stored setting
// remain significant: a partial decoder must never erase advanced configuration.
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)
}

export function simpleWorkflowFromTemplate(template: ApprovalTemplateDetailDTO): SimpleWorkflowDraft | null {
  try {
    if (template.status === 'archived') return null
    if (template.activeVersionId && !template.policy) return null
    if (template.policy && canonical(template.policy) !== canonical(SIMPLE_WORKFLOW_POLICY)) return null
    const { nodes } = template.approvalGraph
    const steps: SimpleWorkflowStep[] = nodes.filter(node => node.type === 'approval' || node.type === 'handler').map(node => {
      const config = node.config as ApprovalNodeConfig | HandlerNodeConfig | undefined
      const sources = config?.assigneeSources
      const source = sources?.[0]
      return {
        id: node.key, name: node.name ?? '', type: node.type as SimpleWorkflowStep['type'],
        ...(node.type === 'handler' && config && 'handlerWorkMode' in config && config.handlerWorkMode === 'independent'
          ? { workMode: 'independent' as const } : {}),
        recipientMode: source?.kind === 'form_field_user' && source.fieldId === BATCH_OWNER_FIELD ? 'batch_owner' : 'fixed',
        userIds: source?.kind === 'static_user' ? [...source.userIds] : [],
        editableFieldIds: (config?.fieldPermissions ?? []).filter(permission => permission.access === 'editable' || permission.access === 'required').map(permission => permission.fieldId),
      }
    })
    const fields: SimpleWorkflowField[] = template.formSchema.fields.filter(field => field.id !== BATCH_OWNER_FIELD).map(field => {
      const requiredAtHandling = nodes.some(node => (node.config as ApprovalNodeConfig | undefined)?.fieldPermissions?.some(permission => permission.fieldId === field.id && permission.access === 'required'))
      const stage = field.simpleWorkflowStage ?? (requiredAtHandling ? 'handling' : 'request')
      if (!['text', 'textarea', 'number', 'date', 'select'].includes(field.type) || (stage !== 'handling' && stage !== 'request')) throw new Error('Unsupported field')
      return { id: field.id, label: field.label, type: field.type as SimpleFieldType, stage,
        required: field.required === true || requiredAtHandling,
        optionsText: (field.options ?? []).map(option => option.value).join('\n') }
    })
    const cc = nodes.find(node => node.type === 'cc')
    const draft: SimpleWorkflowDraft = { key: template.key, name: template.name, fields, steps: groupSerialSteps(steps), ccUserIds: [...((cc?.config as CcNodeConfig | undefined)?.targetIds ?? [])] }
    const rebuilt = buildSimpleWorkflow(draft)
    // Old simple templates predate the stage annotation. Permit its addition only;
    // all runtime fields, permissions, source settings and graph edges must match.
    const comparison = structuredClone(rebuilt.formSchema)
    for (const field of comparison.fields) {
      const original = template.formSchema.fields.find(item => item.id === field.id)
      if (original?.simpleWorkflowStage === undefined) delete field.simpleWorkflowStage
    }
    if (canonical(comparison) !== canonical(template.formSchema) || canonical(rebuilt.approvalGraph) !== canonical(template.approvalGraph)) return null
    return draft
  } catch { return null }
}
