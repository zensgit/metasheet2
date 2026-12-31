import { getVisibleFormFields } from '../approvals/fieldVisibility'
import type { FormFieldType } from '../types/approval'
import { getWorkflowLinks, getWorkflowOptions } from './api/batch-workflow-links'
import type { MultitableApiClient } from './api/client'
import { mergeRefusalText } from './automationMergeRefusals'
import { recordLabel } from './utils/meta-record-labels'

export interface BatchWorkflowChoice {
  templateId: string
  label: string
  disabledReason?: string
}

type BatchClient = Pick<MultitableApiClient, 'getBatchWorkflowSettings' | 'getBatchWorkflowForm'>
  & Partial<Pick<MultitableApiClient, 'getBatchResultConfig'>>

/** Follow the same entry and published form as manual push. Never widen a sheet
 * with no usable links to the default workflow or the global template list. */
export async function loadBatchWorkflows(
  client: BatchClient, sheetId: string, isZh: boolean, isCurrent: () => boolean,
): Promise<BatchWorkflowChoice[]> {
  const tr = (zh: string, en: string) => isZh ? zh : en
  const settings = await client.getBatchWorkflowSettings(sheetId)
  if (!isCurrent()) return []

  async function choice(templateId: string, name?: string, expectedDefinition?: string): Promise<BatchWorkflowChoice> {
    const fallback = { templateId, label: name || tr('常用流程', 'Default workflow') }
    try {
      const { template, definitionId, requiresBatchInput } = await client.getBatchWorkflowForm(sheetId, templateId)
      if (template.id !== templateId) {
        return { ...fallback, disabledReason: tr('流程已变化，请刷新后重新选择。', 'The workflow changed. Refresh and choose it again.') }
      }
      const item = { templateId, label: name || template.name || fallback.label }
      if (expectedDefinition && expectedDefinition !== definitionId) {
        const code = settings.requiresTemplateLink ? 'BATCH_WORKFLOW_VERSION_CHANGED' : 'BATCH_HANDLER_CONFIG_CHANGED'
        return { ...item, disabledReason: mergeRefusalText(code, isZh) ?? recordLabel('approval.formLoadFailed', isZh) }
      }
      if (template.servedGraphRequiresRequesterChoice) {
        return { ...item, disabledReason: tr('需要发起人手动选择审批人或办理人。', 'The requester must choose an approver or handler.') }
      }
      // The server submits {}. A required field hidden on an empty form is fine.
      const fields = template.formFields.map(field => ({ ...field, type: field.type as FormFieldType }))
      if (requiresBatchInput || getVisibleFormFields({ fields }, {}).some(field => field.required)) {
        return { ...item, disabledReason: tr('需要填写表单，无法自动发起。', 'Starting this workflow requires form input.') }
      }
      return item
    } catch {
      return { ...fallback, disabledReason: recordLabel('approval.formLoadFailed', isZh) }
    }
  }

  if (!settings.requiresTemplateLink) {
    if (!settings.templateId) return []
    if (settings.ownerFieldId) {
      return [{
        templateId: settings.templateId, label: tr('常用流程', 'Default workflow'),
        disabledReason: tr('整批审批不支持按负责人列分派。', 'Batch approval cannot assign by the owner column.'),
      }]
    }
    // Only a default workflow with per-step result columns is tied to their
    // definition. If they aren't readable, the server still checks them on save.
    const results = await client.getBatchResultConfig?.(sheetId).catch(() => null)
    if (!isCurrent()) return []
    const item = await choice(settings.templateId, undefined, results?.handlerResults?.definitionId)
    return isCurrent() ? [item] : []
  }

  const options = await getWorkflowOptions(sheetId, isCurrent)
  const available = options.links.filter(link => !link.unavailable)
  if (!isCurrent() || !available.length) return []
  // The launcher does not expose post assignments. When the editor may read
  // them, use the matching revision only to exclude workflows with post entry.
  const managed = await getWorkflowLinks(sheetId, isCurrent).catch(() => null)
  if (!isCurrent()) return []
  if (managed && managed.version !== options.version) throw new Error('Workflow settings changed')
  const choices = await Promise.all(available.map(({ templateId, name, definitionId }) => {
    const link = managed?.links.find(item => item.templateId === templateId)
    if (link?.unavailable) {
      return { templateId, label: name, disabledReason: recordLabel('approval.errorTemplateForbidden', isZh) }
    }
    if (link?.posts?.length) {
      return { templateId, label: name, disabledReason: tr('整批审批不支持岗位填写。', 'Batch approval does not support post-specific input.') }
    }
    return choice(templateId, name, definitionId)
  }))
  return isCurrent() ? choices : []
}
