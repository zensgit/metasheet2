/**
 * The native published-workflow read used by batch settings, dry-run and template capture.
 * Moved out of the route so capture can reuse the same access check, publication ordering
 * and owner-capability test without a second copy of the policy.
 */
import type { OrgBoundAccess } from '../org/object-org'
import { BatchPushError, type BatchQuery } from './batch-push'
import { canReadApprovalTemplateForAutomation } from './automation-approval-template-access'
import { supportsBatchOwners } from './batch-workflow'

export async function assertWorkflowReadable(query: BatchQuery, templateId: string, userId: string, org: OrgBoundAccess = {}) {
  if (!await canReadApprovalTemplateForAutomation(query, templateId, userId, org)) {
    throw new BatchPushError(403, 'FORBIDDEN', '当前账号没有查看审批流程的权限，请联系管理员开通。')
  }
}

export async function loadBatchWorkflowTemplate(query: BatchQuery, templateId: string, userId: string, org: OrgBoundAccess = {}) {
  await assertWorkflowReadable(query, templateId, userId, org)
  const template = (await query(`SELECT d.id,t.name,t.active_version_id,t.latest_version_id,v.form_schema,d.runtime_graph FROM approval_templates t
    JOIN approval_template_versions v ON v.id=t.active_version_id
    JOIN approval_published_definitions d ON d.template_version_id=v.id
    WHERE t.id=$1 AND t.status='published' ORDER BY d.is_active DESC,d.published_at DESC LIMIT 1`, [templateId])).rows[0] as
    { id: string; name: string; active_version_id: string; latest_version_id: string; form_schema: Parameters<typeof supportsBatchOwners>[0]; runtime_graph: Omit<Parameters<typeof supportsBatchOwners>[1], 'nodes'> & { nodes: Array<NonNullable<Parameters<typeof supportsBatchOwners>[1]['nodes']>[number] & { key: string; name: string }> } } | undefined
  if (!template) throw new BatchPushError(409, 'BATCH_TEMPLATE_UNAVAILABLE', '流程不可用，请重新选择已启用的流程')
  return {
    definitionId: template.id,
    supportsOwners: supportsBatchOwners(template.form_schema, template.runtime_graph),
    template: {
      id: templateId,
      name: template.name,
      status: 'published' as const,
      activeVersionId: template.active_version_id,
      latestVersionId: template.latest_version_id,
      servedVersionId: template.active_version_id,
      formSchema: template.form_schema,
      approvalGraph: template.runtime_graph,
    },
  }
}
