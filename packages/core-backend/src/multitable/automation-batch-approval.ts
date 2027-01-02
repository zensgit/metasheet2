import { createHash } from 'node:crypto'
import { validateApprovalFormData } from '../services/ApprovalGraphExecutor'
import { validateAmountTotalConsistency } from '../services/amount-total-check'
import { actingForSheet } from '../org/object-org'
import { BatchPushError, type BatchQuery } from './batch-push'
import type { BatchTemplateLink, BatchWorkflowConfig } from './batch-workflow'
import { readWorkflowLinks } from './batch-workflow-links'
import { loadBatchWorkflowTemplate } from './batch-workflow-template'

/** Resolve the same two choices as manual preview. Save only a server-computed
 * fingerprint on the rule. The worker reconstructs the actual link and checks
 * the fingerprint again under the config lock before committing a binding. */
export async function readBatchApprovalChoice(
  query: BatchQuery, sheetId: string, creator: string, templateId: string,
) {
  const settings = await readWorkflowLinks(query, sheetId)
  let version: number | undefined
  let handlerDefinitionId: string | undefined
  if (settings.links.length) {
    const link = settings.links.find(item => item.templateId === templateId)
    if (!link) throw new BatchPushError(409, 'BATCH_LINK_CHANGED', '请选择本表批量下推已关联的流程。')
    if (link.posts.length) throw new BatchPushError(409, 'BATCH_POST_CHANGED', '合并审批暂不支持配置了岗位填写的流程。')
    version = settings.version
  } else {
    const config = (await query(`SELECT workflow,version,handler_results FROM multitable_batch_result_configs
      WHERE sheet_id=$1`, [sheetId])).rows[0] as {
      workflow: BatchWorkflowConfig; version: number; handler_results: { definitionId: string } | null
    } | undefined
    if (config?.workflow?.ownerFieldId) {
      throw new BatchPushError(409, 'BATCH_OWNER_CHANGED', '合并审批暂不支持按负责人列分派。')
    }
    if (config?.workflow?.templateId !== templateId) {
      throw new BatchPushError(409, 'BATCH_LINK_CHANGED', '请先在本表设置批量下推默认流程，并选择该流程。')
    }
    if (config.handler_results) {
      version = config.version
      handlerDefinitionId = config.handler_results.definitionId
    }
  }

  const { definitionId, template } = await loadBatchWorkflowTemplate(query, templateId, creator, await actingForSheet(query, sheetId))
  if (handlerDefinitionId !== undefined && handlerDefinitionId !== definitionId) {
    throw new BatchPushError(409, 'BATCH_HANDLER_CONFIG_CHANGED', '流程已变化，请在自动化设置中重新确认各环节的结果列。')
  }
  const schema = template.formSchema as Parameters<typeof validateApprovalFormData>[0]
  const needsChoice = template.approvalGraph.nodes.some(node =>
    node.config?.assigneeSources?.some(source => source.kind === 'requester_choice'))
  if (!Array.isArray(schema.fields) || needsChoice || validateApprovalFormData(schema, {}).length
    || (schema.amountConsistencyCheck && validateAmountTotalConsistency(schema, {}, schema.amountConsistencyCheck))) {
    throw new BatchPushError(422, 'BATCH_INPUT_REQUIRED', '合并审批不能使用需要填写表单或手动选择办理人的流程。')
  }
  const templateLink: BatchTemplateLink | undefined = settings.links.length
    ? { templateId, definitionId, version: settings.version } : undefined
  const pin = createHash('sha256').update(JSON.stringify([
    sheetId, creator, templateId, definitionId, !!templateLink, version,
  ])).digest('hex')
  return { templateId, definitionId, templateLink, pin }
}
