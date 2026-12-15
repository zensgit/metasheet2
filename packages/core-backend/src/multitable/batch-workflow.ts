export const BATCH_OWNER_FIELD = 'batch_handler_users'
export interface BatchTemplateLink {
  templateId: string
  definitionId: string
  version: number
  pullBatch?: { fieldId: string; value: string }
}
export interface BatchWorkflowConfig {
  templateLink?: BatchTemplateLink
  templateId?: string | null
  groupFieldIds?: string[]
  ownerFieldId?: string | null
  definitionId?: string
  resultConfigVersion?: number
}
/** Every row in a group must name the same nonempty set of handlers. */
export function batchOwnerIds(values: unknown[]): string[] {
  let owners: string[] | undefined
  for (const value of values) {
    const raw = typeof value === 'string' ? [value] : value
    if (!Array.isArray(raw) || !raw.length || raw.length > 50 || raw.some(id => typeof id !== 'string' || !id.trim() || id !== id.trim())) return []
    const ids = [...new Set(raw as string[])].sort()
    if (owners && JSON.stringify(owners) !== JSON.stringify(ids)) return []
    owners = ids
  }
  return owners ?? []
}
/** Only dedicated handler sources consume this field; handlers cannot overwrite it. */
export function supportsBatchOwners(schema: { fields?: Array<{ id: string; type: string; props?: { selection?: string } }> }, graph: {
  nodes?: Array<{ type: string; config?: {
    handlerMode?: string
    handlerWorkMode?: string
    assigneeSources?: Array<{ kind: string; fieldId?: string; userIds?: string[] }>
    fieldPermissions?: Array<{ fieldId: string; access: string }>
    timeout?: { effect?: string; jumpToNodeKey?: string }
  } }>
  edges?: Array<{ source: string; target: string }>
  policy?: { handlerDedup?: string; autoApproval?: { samePersonPolicy?: string } }
}): boolean {
  if (!schema.fields?.some(field => field.id === BATCH_OWNER_FIELD && field.type === 'user' && field.props?.selection === 'multi')) return false
  let found = false
  if (graph.policy?.handlerDedup && graph.policy.handlerDedup !== 'none') return false
  for (const node of graph.nodes ?? []) {
    const sources = node.config?.assigneeSources ?? []
    if (sources.some(source => source.fieldId === BATCH_OWNER_FIELD)) {
      if (node.type !== 'handler' || node.config?.handlerMode !== 'all' || sources.length !== 1 || sources[0].kind !== 'form_field_user') return false
      found = true
    }
    if (node.type === 'handler') {
      const permissions = node.config?.fieldPermissions?.filter(field => field.fieldId === BATCH_OWNER_FIELD) ?? []
      if (!permissions.length || permissions.some(field => !['readonly', 'hidden'].includes(field.access))) return false
    }
  }
  return found
}
