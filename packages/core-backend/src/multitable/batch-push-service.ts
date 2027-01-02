import { z } from 'zod'
import { query as poolQuery, transaction } from '../db/pg'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { actingForSheet, fenceOrgOf, isSheetInsideFence, type OrgBoundAccess } from '../org/object-org'
import { holdActiveMembers } from '../org/org-membership'
import { lockRecordLinkMultiTargetCreatePathOnQuery } from '../services/approval-record-link-txn-auth'
import { ApprovalProductService } from '../services/ApprovalProductService'
import { loadReadableRecordFieldIdsForAccess } from '../routes/univer-meta'
import type { ResolvedRequestAccess } from './access'
import { loadAuthorizedApprovalActor } from './automation-approval-bridge-service'
import { loadDatabaseFreshRecoveryAccess } from './recovery-authorization-stability'
import { loadDeniedRecordIds, resolveSheetCapabilitiesForAccess, loadRecordPermissionScopeMap, loadRowLevelReadDenyEnabled } from './permission-service'
import { deriveRecordPermissions } from './permission-derivation'
import { batchLabelFields } from './batch-posts'
import { loadHiddenBatchDeletions } from './batch-rows'
import { allBatchResultFields, type BatchHandlerResults, type BatchResultField } from './batch-results'
import { assertFrozenWorkflowPosts, batchTemplateLinkSchema, linkChanged, resolveWorkflowLink } from './batch-workflow-links'
import { workflowSelection } from './batch-workflow-selection'
import { BATCH_OWNER_FIELD, type BatchTemplateLink, batchOwnerIds, type BatchWorkflowConfig } from './batch-workflow'
import { assertWorkflowReadable, loadBatchWorkflowTemplate as workflowTemplate } from './batch-workflow-template'
import { createPersonMemberResolver, personRestrictGroupIds } from './person-field-restriction'
import {
  BatchPushError, BatchStaleError, batchGroupRevision, createBatchPlan, isSavedBatchPlan, pendingBatchOverlaps,
  readBatchGroups, submitBatchGroup, type BatchQuery, type BatchField, type BatchSource, type BatchGroup, type BatchRequest, type PlanWorkflow,
} from './batch-push'

// The request only identifies the actor and (when supplied) the tenant. All rights are read from PostgreSQL.
// A worker has no session: it names the organization of the sheet instead.
type BatchAccess = Pick<ResolvedRequestAccess, 'userId'> & OrgBoundAccess
interface AutomationBatchPushInput {
  planId: string
  sheetId: string
  actorId: string
  recordIds: string[]
  templateId: string
  definitionId: string
  templateLink?: BatchTemplateLink
  guard: (query: BatchQuery, records: BatchGroup['records']) => Promise<void>
}

const id = z.string().min(1).max(200)
export const planSchema = z.object({ operationId: z.string().uuid(), recordIds: z.array(id).min(1).max(500), groupFieldIds: z.array(id).max(3).default([]), templateLink: batchTemplateLinkSchema.optional() }).strict()
export const sendSchema = z.object({ templateId: id, definitionId: z.string().uuid(), formData: z.record(z.unknown()).default({}) }).strict()
// Optional: a page opened before revisions existed does not send one.
const sendRevisionSchema = z.object({ revision: z.string().min(1).max(200).optional() }).passthrough()
export const routePreviewSchema = sendSchema.extend({ groupIds: z.array(z.string().uuid()).min(1).max(100) })
export const denied = () => { throw new BatchPushError(403, 'FORBIDDEN', '没有操作这些记录的权限') }
export const missing = () => { throw new BatchPushError(404, 'NOT_FOUND', '批次或记录不存在，或当前不可读取') }

/** Current DB authority and the shared field mask, both on the caller's transaction.
 * Only handling an existing batch may omit unreadable deletions. Sender plans expose frozen IDs. */
export async function loadBatchSources(query: BatchQuery, requestAccess: BatchAccess, sheetId: string, recordIds: string[], submit = true, allowDeleted = false) {
  const access = isMultiOrgStrict()
    ? await loadDatabaseFreshRecoveryAccess(query, requestAccess.userId!, requestAccess)
    : { ...await loadDatabaseFreshRecoveryAccess(query, requestAccess.userId!), authenticatedTenantId: requestAccess.authenticatedTenantId }
  if (!await isSheetInsideFence(query, sheetId, access)) missing()
  if (!access.userId) denied()
  const auth = await resolveSheetCapabilitiesForAccess(query, sheetId, access)
  if (!auth.capabilities.canRead || (submit && !auth.capabilities.canSubmitApproval)) denied()
  if (auth.sheetLiveness !== 'live') missing()
  const grants = await loadRecordPermissionScopeMap(query, sheetId, recordIds, access.userId!)
  const respectDeny = !access.isAdminRole && await loadRowLevelReadDenyEnabled(query, sheetId)
  const hidden = respectDeny ? await loadDeniedRecordIds(query, sheetId, access.userId!, recordIds) : new Set<string>()
  if (!access.isAdminRole) {
    for (const id of recordIds) if (!deriveRecordPermissions(id, auth.capabilities, grants, respectDeny).canRead) hidden.add(id)
  }
  if (hidden.size && (submit || !allowDeleted)) denied()
  const allowed = await loadReadableRecordFieldIdsForAccess(query, sheetId, access, auth.capabilities)
  const fields = (await query('SELECT id,name,type FROM meta_fields WHERE sheet_id=$1 ORDER BY "order",id', [sheetId])).rows as BatchField[]
  const found = (await query('SELECT id,version,data FROM meta_records WHERE sheet_id=$1 AND id=ANY($2::text[])', [sheetId, recordIds])).rows as BatchSource[]
  if (found.some(row => hidden.has(row.id))) denied()
  const byId = new Map(found.map(row => [row.id, row]))
  const deleted = recordIds.filter(recordId => !byId.has(recordId))
  if (!allowDeleted && deleted.length) missing()
  if (deleted.length && respectDeny) {
    for (const id of await loadHiddenBatchDeletions(query, sheetId, deleted)) hidden.add(id)
    if (submit && hidden.size) denied()
  }
  return {
    access, fields: fields.filter(field => allowed.has(field.id)),
    hidden, deletedCount: deleted.filter(id => !hidden.has(id)).length,
    rows: recordIds.filter(recordId => byId.has(recordId)).map(recordId => {
      const row = byId.get(recordId)!
      return { ...row, version: Number(row.version), data: Object.fromEntries(Object.entries(row.data).filter(([key]) => allowed.has(key))) }
    }),
  }
}

export async function loadWorkflow(query: BatchQuery, sheetId: string, source: Awaited<ReturnType<typeof loadBatchSources>>) {
  const config = (await query('SELECT workflow FROM multitable_batch_result_configs WHERE sheet_id=$1', [sheetId])).rows[0] as { workflow: BatchWorkflowConfig } | undefined
  const workflow = config?.workflow ?? {}
  if ([...(workflow.groupFieldIds ?? []), ...(workflow.ownerFieldId ? [workflow.ownerFieldId] : [])].some(id => !source.fields.some(field => field.id === id))) throw new BatchPushError(409, 'BATCH_WORKFLOW_FIELD_UNAVAILABLE', '下推配置中的字段不可用，请检查自动化设置')
  return workflow
}

export async function checkOwners(query: BatchQuery, sheetId: string, workflow: BatchWorkflowConfig, group: Pick<BatchGroup, 'records' | 'owner_ids'>, source: Awaited<ReturnType<typeof loadBatchSources>>, lock = false) {
  if (!workflow.ownerFieldId) return
  const ownerField = workflow.ownerFieldId
  if (!source.fields.some(field => field.id === ownerField && field.type === 'person')) throw new BatchPushError(409, 'BATCH_OWNER_FIELD_UNAVAILABLE', '负责人列不可用，请检查自动化设置')
  if (!group.owner_ids?.length) throw new BatchPushError(422, 'BATCH_OWNER_REQUIRED', '本组负责人为空或不一致，请补充负责人并按负责人重新分组')
  const current = batchOwnerIds(group.records.map(record => source.rows.find(row => row.id === record.id)?.data[ownerField]))
  if (JSON.stringify(current) !== JSON.stringify(group.owner_ids)) throw new BatchPushError(409, 'BATCH_OWNER_CHANGED', '本组负责人已变化，请重新建立批次并确认接收人')
  const field = (await query(`SELECT property FROM meta_fields WHERE id=$1 AND sheet_id=$2 ${lock ? 'FOR SHARE' : ''}`, [ownerField, sheetId])).rows[0] as { property?: unknown } | undefined
  const allowed = await createPersonMemberResolver(query, sheetId)(personRestrictGroupIds(field))
  const active = new Set(((await query(`SELECT id FROM users WHERE id=ANY($1::text[]) AND is_active=TRUE AND role IS DISTINCT FROM 'disabled' ORDER BY id ${lock ? 'FOR SHARE' : ''}`, [group.owner_ids])).rows as Array<{ id: string }>).map(user => user.id))
  if (group.owner_ids.some(id => !allowed.has(id) || !active.has(id))) throw new BatchPushError(422, 'BATCH_OWNER_UNAVAILABLE', '本组负责人已停用或不在人员字段允许范围，请先调整负责人')
}

export function effectiveRequest(workflow: BatchWorkflowConfig, group: Pick<BatchGroup, 'owner_ids'>, request?: BatchRequest): BatchRequest | undefined {
  if (!request) return request
  if (workflow.templateLink && (request.templateId !== workflow.templateLink.templateId
    || request.definitionId !== workflow.templateLink.definitionId)) throw linkChanged()
  if ((workflow.ownerFieldId || workflow.resultConfigVersion !== undefined) && request.templateId !== workflow.templateId) throw new BatchPushError(400, 'BATCH_OWNER_TEMPLATE', '请使用本批配置的流程')
  if (!workflow.ownerFieldId) return request
  if (Object.prototype.hasOwnProperty.call(request.formData, BATCH_OWNER_FIELD)) throw new BatchPushError(400, 'BATCH_OWNER_SERVER_MANAGED', '办理人由本批负责人决定，不能在发起内容中替换')
  return { ...request, formData: { ...request.formData, [BATCH_OWNER_FIELD]: group.owner_ids ?? [] } }
}

async function checkWorkflowVersion(query: BatchQuery, workflow: BatchWorkflowConfig, access: BatchAccess) {
  if ((!workflow.ownerFieldId && workflow.resultConfigVersion === undefined) || !workflow.templateId) return
  const template = await workflowTemplate(query, workflow.templateId, access.userId, access)
  if ((workflow.ownerFieldId && !template.supportsOwners) || template.definitionId !== workflow.definitionId) throw new BatchPushError(409, 'BATCH_WORKFLOW_CHANGED', '流程已变化，请重新建立批次并预览')
}

async function checkRequestDefinition(query: BatchQuery, request: BatchRequest, access: BatchAccess, lock = false) {
  if (!z.string().uuid().safeParse(request.definitionId).success) throw new BatchPushError(409, 'BATCH_WORKFLOW_VERSION_CHANGED', '请重新读取流程并预览后下推')
  // Publication locks this same parent row. Hold it through binding so the write cannot race
  // a version/policy republish after the final check. The created definition is checked too.
  if (lock) await query('SELECT id FROM approval_templates WHERE id=$1 FOR SHARE', [request.templateId])
  const current = await workflowTemplate(query, request.templateId, access.userId, access)
  if (current.definitionId !== request.definitionId) throw new BatchPushError(409, 'BATCH_WORKFLOW_VERSION_CHANGED', '流程已重新发布，请重新读取流程并预览后下推')
}

export type StoredConfig = { fields: BatchResultField[]; version: number; workflow: BatchWorkflowConfig; handler_results: BatchHandlerResults | null }

export function checkHandlerConfiguration(config: Pick<StoredConfig, 'handler_results'> | undefined, template: Awaited<ReturnType<typeof workflowTemplate>> | null) {
  if (!config?.handler_results) return
  if (!template || config.handler_results.definitionId !== template.definitionId) throw new BatchPushError(409, 'BATCH_HANDLER_CONFIG_CHANGED', '流程已变化，请在自动化设置中重新确认各环节的结果列')
  if (Object.keys(config.handler_results.byNode).some(key => !template.template.approvalGraph.nodes.some(node => node.key === key && node.type === 'handler'))) throw new BatchPushError(400, 'BATCH_HANDLER_NODE_INVALID', '请选择当前已启用流程中的办理环节')
}

export async function loadBatchPushPlan(
  query: BatchQuery, pushId: string, access: BatchAccess, operation?: AutomationBatchPushInput | 'read',
) {
  if (!z.string().uuid().safeParse(pushId).success) missing()
  const plan = (await query('SELECT * FROM multitable_batch_pushes WHERE id=$1 AND actor_id=$2', [pushId, access.userId])).rows[0] as { id: string; sheet_id: string; group_field_ids: string[]; workflow_config: PlanWorkflow } | undefined
  if (!plan) return missing()
  // Manual controls must never turn a worker draft into a send or refresh its frozen records.
  if (operation !== 'read' && Boolean(operation) !== !!plan.workflow_config.automationOwned) return missing()
  if (operation && operation !== 'read' && (operation.sheetId !== plan.sheet_id || operation.planId !== plan.id)) return missing()
  const groups = await readBatchGroups(query, plan.id)
  if (operation === 'read' && plan.workflow_config.automationOwned && !groups[0]?.instance_id) return missing()
  const source = await loadBatchSources(query, access, plan.sheet_id, groups.flatMap(group => group.records.map(record => record.id)), true, true)
  if (plan.group_field_ids.some(fieldId => !source.fields.some(field => field.id === fieldId))) denied()
  if (plan.workflow_config.ownerFieldId && !source.fields.some(field => field.id === plan.workflow_config.ownerFieldId)) denied()
  const band = plan.workflow_config.templateLink?.pullBatch
  if (band && !source.fields.some(field => field.id === band.fieldId)) denied()
  return { plan, groups, source }
}

// loadBatchPushPlan opens a batch whose records were partly deleted. A step on one group still needs all of its records.
export function checkDeleted(group: Pick<BatchGroup, 'records'>, source: Awaited<ReturnType<typeof loadBatchSources>>) {
  const found = new Set(source.rows.map(row => row.id))
  if (group.records.some(record => !found.has(record.id))) throw new BatchStaleError(409, 'BATCH_RECORD_DELETED', '本组有记录已被删除，不能下推。请恢复记录后刷新状态，或重新选择记录建立批次')
}

export function present(loaded: Awaited<ReturnType<typeof loadBatchPushPlan>>) {
  const { plan, groups, source } = loaded
  const rows = new Map(source.rows.map(row => [row.id, row]))
  const titleField = source.fields.find(field => field.type === 'string' || field.type === 'longText')?.id
  const labels = new Map(groups.flatMap(group => group.records).map(({ id }, i) => {
    const title = rows.get(id)?.data[titleField]
    return [id, typeof title === 'string' ? title : `记录 ${i + 1}`]
  }))
  return { id: plan.id, sheetId: plan.sheet_id, groupFieldIds: plan.group_field_ids, fields: source.fields, workflow: plan.workflow_config,
    groups: groups.map(group => ({ id: group.id, position: group.position, values: group.group_values,
      revision: batchGroupRevision(group.records, source.rows),
      records: group.records.map(record => ({ id: record.id, label: labels.get(record.id), data: rows.get(record.id)?.data ?? {}, changed: rows.get(record.id)?.version !== record.version, missing: !rows.has(record.id) })),
      instanceId: group.instance_id, status: group.status ?? (group.error_code ? 'failed' : 'draft'), errorCode: group.error_code, hasRequest: !!group.request?.definitionId,
      ownerIds: group.owner_ids ?? null,
    })),
  }
}

export async function previewBatchPush(
  access: BatchAccess, sheetId: string, input: z.infer<typeof planSchema>, automation?: AutomationBatchPushInput,
) {
  const link = input.templateLink as BatchTemplateLink | undefined
  if (link && input.groupFieldIds.length) throw new BatchPushError(400, 'BATCH_SINGLE_GROUP', '一次发起只生成一个流程，请勿分组')
  if (link) await loadAuthorizedApprovalActor(access.userId!)
  return transaction(async ({ query }) => {
    // Match submit's group → configuration lock order when resuming a saved worker plan.
    if (automation) await query('SELECT id FROM multitable_batch_push_groups WHERE push_id=$1 FOR UPDATE', [input.operationId])
    // Configuration saves use the same lock; workflow and result version must describe
    // one revision even when a manager changes the owner column during preview.
    await query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['batch-result-config:' + sheetId])
    // A page that lost the answer repeats its operation. Only that may meet a record deleted since.
    const repeated = !automation && await isSavedBatchPlan(query, { id: input.operationId, sheetId, actorId: access.userId!,
      groupFieldIds: input.groupFieldIds, workflowConfig: link && { templateLink: link } }, input.recordIds)
    const source = await loadBatchSources(query, access, sheetId, input.recordIds, true, repeated)
    if (automation) await automation.guard(query, source.rows)
    // The saved plan is returned as it is. The steps below need every record and stay for a new preview.
    if (source.rows.length < input.recordIds.length) return present(await loadBatchPushPlan(query, input.operationId, access))
    if (link) {
      // A committed retry has no new recipients. The original operation hash still has to match.
      const sent = await query(`SELECT 1 FROM multitable_batch_pushes p JOIN multitable_batch_push_groups g ON g.push_id=p.id
        WHERE p.id=$1 AND p.actor_id=$2 AND p.sheet_id=$3 AND g.instance_id IS NOT NULL`,
      [input.operationId, access.userId, sheetId])
      if (!sent.rows.length) {
        await resolveWorkflowLink(query, sheetId, source.access, source.fields, link)
        await workflowSelection(query, sheetId, source, link)
      }
      await createBatchPlan(query, { id: input.operationId, sheetId, actorId: access.userId!, groupFieldIds: [],
        workflowConfig: { templateId: link.templateId, definitionId: link.definitionId, templateLink: link,
          ...(automation ? { automationOwned: true as const } : {}) } }, source.rows, source.fields)
      return present(await loadBatchPushPlan(query, input.operationId, access, automation))
    }
    await resolveWorkflowLink(query, sheetId, source.access, source.fields)
    const workflow = await loadWorkflow(query, sheetId, source)
    const template = workflow.templateId ? await workflowTemplate(query, workflow.templateId, source.access.userId, source.access) : null
    const config = (await query('SELECT fields,version,handler_results FROM multitable_batch_result_configs WHERE sheet_id=$1', [sheetId])).rows[0] as StoredConfig | undefined
    checkHandlerConfiguration(config, template)
    if (automation && (workflow.templateId !== automation.templateId || template?.definitionId !== automation.definitionId)) throw linkChanged()
    if (workflow.ownerFieldId && !template?.supportsOwners) throw new BatchPushError(409, 'BATCH_WORKFLOW_CHANGED', '流程不再支持按负责人分派，请检查自动化设置')
    await createBatchPlan(query, { id: input.operationId, sheetId, actorId: access.userId!, groupFieldIds: input.groupFieldIds,
      workflowConfig: { ...workflow, ...(automation ? { automationOwned: true as const, definitionId: automation.definitionId } : {}),
        ...((workflow.ownerFieldId || config?.handler_results) && template ? { definitionId: template.definitionId } : {}),
        ...(config?.handler_results ? { resultConfigVersion: config.version } : {}) } }, source.rows, source.fields)
    return present(await loadBatchPushPlan(query, input.operationId, access, automation))
  })
}

/** The rights of the actor, and the organization the approval is started in. */
async function approvalRequester({ userId, authenticatedTenantId, actingOrgId }: BatchAccess) {
  return { ...await loadAuthorizedApprovalActor(userId!), authenticatedTenantId, ...(actingOrgId ? { actingOrgId } : {}) }
}

export async function previewBatchPushRoute(
  product: ApprovalProductService, access: BatchAccess, pushId: string, input: z.infer<typeof routePreviewSchema>,
  automation?: AutomationBatchPushInput,
) {
  const { loaded, groups, overlaps } = await transaction(async ({ query }) => {
    await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const loaded = await loadBatchPushPlan(query, pushId, access, automation)
    const groups = input.groupIds.map(id => {
      const group = loaded.groups.find(item => item.id === id && !item.instance_id)
      if (!group) return missing()
      checkDeleted(group, loaded.source)
      return group
    })
    await assertWorkflowReadable(query, input.templateId, access.userId, access, automation ? 'stored' : 'body')
    const overlaps = await pendingBatchOverlaps(query, loaded.plan.sheet_id, input.groupIds)
    return { loaded, groups, overlaps }
  })
  const query = poolQuery
  const requester = await approvalRequester(access)
  const link = loaded.plan.workflow_config.templateLink
  const bindings = await resolveWorkflowLink(query, loaded.plan.sheet_id, access, loaded.source.fields, link)
  const labelFieldIds = bindings && batchLabelFields(loaded.source.fields, bindings.posts).map(field => field.id)
  if (link) await workflowSelection(query, loaded.plan.sheet_id, loaded.source, link)
  await checkWorkflowVersion(query, loaded.plan.workflow_config, access)
  const data = []
  for (const group of groups) {
    await checkOwners(query, loaded.plan.sheet_id, loaded.plan.workflow_config, group, loaded.source)
    const request = effectiveRequest(loaded.plan.workflow_config, group, { templateId: input.templateId, definitionId: input.definitionId, formData: input.formData })!
    await checkRequestDefinition(query, request, access)
    const preview = await product.previewApprovalRoute(request, requester)
    data.push({ groupId: group.id, position: group.position, preview, pendingOverlap: overlaps.get(group.id),
      ...(labelFieldIds ? { labelFieldIds } : {}) })
  }
  await checkWorkflowVersion(query, loaded.plan.workflow_config, access)
  await checkRequestDefinition(query, { templateId: input.templateId, definitionId: input.definitionId, formData: input.formData }, access)
  return data
}

export async function sendBatchPushGroup(
  query: BatchQuery, product: ApprovalProductService, access: BatchAccess, pushId: string, groupId: string,
  body: unknown, automation?: AutomationBatchPushInput,
) {
  const loaded = await loadBatchPushPlan(query, pushId, access, automation)
  const group = loaded.groups.find(item => item.id === groupId)
  if (!group) return missing()
  const seen = sendRevisionSchema.safeParse(body)
  if (!seen.success) throw new BatchPushError(400, 'VALIDATION_ERROR', '请检查发起内容')
  // The revision is checked, never saved: a retry must compare equal to the saved request.
  const { revision, ...content } = seen.data
  const parsed = sendSchema.safeParse(content)
  const request = !Object.keys(content).length ? undefined : parsed.success ? parsed.data as BatchRequest : null
  if (request === null) throw new BatchPushError(400, 'VALIDATION_ERROR', '请检查发起内容')
  // A record that was deleted and restored keeps its values and gets another version. The revision names the
  // saved versions, so the live ones are compared here as well. A send without a revision is left to the
  // version check under the lock, which keeps its form for the retry after a reload.
  const checkRevision = (records: BatchGroup['records'], source: Awaited<ReturnType<typeof loadBatchSources>>) => {
    if (revision === undefined) return
    const live = new Map(source.rows.map(row => [row.id, row.version]))
    if (revision !== batchGroupRevision(records, source.rows) || records.some(record => live.get(record.id) !== record.version)) throw new BatchStaleError(409, 'BATCH_SOURCE_CHANGED', '记录已变化，请重新读取本组并确认后重试')
  }
  // Refuse before the request is saved, so a stale page cannot fix the content of this group.
  if (!group.instance_id) {
    checkDeleted(group, loaded.source)
    checkRevision(group.records, loaded.source)
  }
  const effective = effectiveRequest(loaded.plan.workflow_config, group, request)
  const chosen = effective ?? group.request
  if (!chosen) throw new BatchPushError(400, 'BATCH_REQUEST_REQUIRED', '请选择流程')
  await assertWorkflowReadable(query, chosen.templateId, access.userId, access, effective && !automation ? 'body' : 'stored')
  const requester = await approvalRequester(access)
  return submitBatchGroup(query, group, effective, {
    automationOwned: !!automation,
    createApproval: (body, binding) => product.createApproval(body, requester, binding),
    async validateCreated(q, { instanceId, orgId }, pinned) {
      const sheetOrg = fenceOrgOf(access)
      if (sheetOrg !== undefined && orgId !== sheetOrg) throw new BatchPushError(403, 'FORBIDDEN', '审批不属于数据表所属的组织')
      if (loaded.plan.workflow_config.templateLink) await assertFrozenWorkflowPosts(q, group.id, instanceId)
      const created = (await q('SELECT published_definition_id FROM approval_instances WHERE id=$1', [instanceId])).rows[0] as { published_definition_id: string }
      if (created.published_definition_id !== pinned.definitionId) throw new BatchPushError(409, 'BATCH_WORKFLOW_VERSION_CHANGED', '流程已重新发布，请重新读取流程并预览后下推')
    },
    async authorize(q, records, pinned) {
      // The approval is of the organization of the sheet. Its requester is a member there until it is committed.
      const sheetOrg = fenceOrgOf(access)
      if (sheetOrg !== undefined && !(await holdActiveMembers(q, sheetOrg, [access.userId])).has(access.userId)) throw new BatchPushError(403, 'FORBIDDEN', '发起人已不在数据表所属的组织')
      const sheet = (await q('SELECT base_id FROM meta_sheets WHERE id=$1', [loaded.plan.sheet_id])).rows[0] as { base_id: string } | undefined
      if (!sheet) missing()
      await lockRecordLinkMultiTargetCreatePathOnQuery(q, { userId: access.userId!, targets: records.map(record => ({ baseId: sheet!.base_id, sheetId: loaded.plan.sheet_id, recordId: record.id })) })
      const link = loaded.plan.workflow_config.templateLink
      if (link) {
        if (pinned.templateId !== link.templateId || pinned.definitionId !== link.definitionId) throw linkChanged()
        await q('SELECT id FROM approval_templates WHERE id=$1 FOR SHARE', [link.templateId])
        await q('SELECT id FROM meta_fields WHERE sheet_id=$1 ORDER BY id FOR SHARE', [loaded.plan.sheet_id])
      }
      const source = await loadBatchSources(q, access, loaded.plan.sheet_id, records.map(record => record.id), true, true)
      // The group and its records are locked now. Since the check above another window can have refreshed
      // the group, a record can have been deleted and a formula recalculated. A deletion answers 409 here:
      // the 404 of a strict read would erase a prepared request.
      checkDeleted({ records }, source)
      checkRevision(records, source)
      await checkWorkflowVersion(q, loaded.plan.workflow_config, source.access)
      await checkRequestDefinition(q, pinned, source.access, true)
      await checkOwners(q, loaded.plan.sheet_id, loaded.plan.workflow_config, group, source, true)
      if (records.some(record => source.rows.find(row => row.id === record.id)?.version !== record.version)) throw new BatchPushError(409, 'BATCH_SOURCE_CHANGED', '记录已变化，请重新读取本组并确认后重试')
      await q('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['batch-result-config:' + loaded.plan.sheet_id])
      if (automation) await automation.guard(q, records)
      const snapshot = await resolveWorkflowLink(q, loaded.plan.sheet_id, source.access, source.fields, link, true)
      if (link) {
        await workflowSelection(q, loaded.plan.sheet_id, source, link)
        await q('UPDATE multitable_batch_push_groups SET handler_results=$2::jsonb WHERE id=$1', [group.id, snapshot ? JSON.stringify(snapshot) : null])
        return
      }
      const config = (await q('SELECT fields,version,handler_results FROM multitable_batch_result_configs WHERE sheet_id=$1', [loaded.plan.sheet_id])).rows[0] as StoredConfig | undefined
      if (config?.handler_results || loaded.plan.workflow_config.resultConfigVersion !== undefined) {
        if (config?.version !== loaded.plan.workflow_config.resultConfigVersion) throw new BatchPushError(409, 'BATCH_RESULT_CONFIG_CHANGED', '各环节办理配置已变化，请重新建立批次并预览')
        if (config.handler_results?.definitionId !== pinned.definitionId) throw new BatchPushError(409, 'BATCH_HANDLER_CONFIG_CHANGED', '请重新确认流程和各环节的结果列')
      }
      if (config && allBatchResultFields({ result_fields: config.fields, handler_results: config.handler_results }).some(field => !source.fields.some(current => current.id === field.id && current.type === field.type))) throw new BatchPushError(409, 'BATCH_RESULT_FIELD_CHANGED', '结果列已变化，请先检查自动化中的配置')
      await q('UPDATE multitable_batch_push_groups SET result_fields=$2::jsonb,handler_results=$3::jsonb WHERE id=$1', [group.id, JSON.stringify(config?.fields ?? []), config?.handler_results ? JSON.stringify(config.handler_results) : null])
    },
  })
}

/** A worker has no form or grouping choices. Use the same plan, route preview and
 * versioned send as the sender page. All three must share the same operation id. */
export async function runAutomationBatchPush(input: AutomationBatchPushInput): Promise<string> {
  const access = { userId: input.actorId, ...await actingForSheet(poolQuery, input.sheetId) }
  const selection = planSchema.safeParse({
    operationId: input.planId, recordIds: input.recordIds, groupFieldIds: [], templateLink: input.templateLink,
  })
  if (!selection.success) throw new BatchPushError(400, 'VALIDATION_ERROR', '请选择记录和分组方式')
  const preview = await previewBatchPush(access, input.sheetId, selection.data, input)
  const [group] = preview.groups
  if (preview.groups.length !== 1 || !group) throw new BatchPushError(409, 'BATCH_SINGLE_GROUP', '一次发起只生成一个流程，请勿分组')
  if (group.instanceId) return group.instanceId
  const product = new ApprovalProductService()
  const request = { templateId: input.templateId, definitionId: input.definitionId, formData: {} }
  await previewBatchPushRoute(product, access, input.planId, { ...request, groupIds: [group.id] }, input)
  const sent = await sendBatchPushGroup(poolQuery, product, access, input.planId, group.id, {
    ...request, revision: group.revision,
  }, input)
  if (!sent?.instance_id) throw new BatchPushError(409, 'BATCH_BUSY', '此组正在下推，请稍后重试')
  return sent.instance_id
}
