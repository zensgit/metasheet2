import { Router, type Request, type Response } from 'express'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { poolManager } from '../integration/db/connection-pool'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { isSheetInsideFence } from '../org/object-org'
import { resolveRequestAccess, hasPermission } from '../multitable/access'
import { loadDatabaseFreshRecoveryAccess } from '../multitable/recovery-authorization-stability'
import { loadDeniedRecordIds, resolveSheetCapabilitiesForAccess, loadRecordPermissionScopeMap, loadViewPermissionScopeMap, loadRowLevelReadDenyEnabled, ensureRecordWriteAllowed } from '../multitable/permission-service'
import { deriveRecordPermissions, deriveViewPermissions, isFieldWriteForbidden } from '../multitable/permission-derivation'
import { loadReadableRecordFieldIdsForAccess, buildRecordPatchContext, createManualRecordWriter } from './univer-meta'
import { batchLabelFields, batchPostSummaries, currentPostWriteVersion, postSource, postSourceActive } from '../multitable/batch-posts'
import { isBatchOrgMember, loadHiddenBatchDeletions, readsAsPostHandler } from '../multitable/batch-rows'
import { BATCH_RESULT_TYPES, postFor, allBatchResultFields, completedBatchResults, effectiveBatchResultFields, personalBatchResults, type BatchHandlerResults, type BatchResultField } from '../multitable/batch-results'
import { batchResultChanges, prepareBatchResultReceipt, resultSaveSchema } from '../multitable/batch-result-receipts'
import { ensureRecordNotLocked, type LockGuardRow } from '../multitable/record-lock'
import { assertFrozenWorkflowPosts, batchTemplateLinkSchema, linkChanged, presentWorkflowLinks, readWorkflowLinks, resolveWorkflowLink, saveWorkflowLinks, workflowLinksSchema } from '../multitable/batch-workflow-links'
import { linkedProject, workflowSelection } from '../multitable/batch-workflow-selection'
import { BATCH_OWNER_FIELD, type BatchTemplateLink, batchOwnerIds, type BatchWorkflowConfig } from '../multitable/batch-workflow'
import { assertWorkflowReadable, loadBatchWorkflowTemplate as workflowTemplate } from '../multitable/batch-workflow-template'
import { deletePendingBatchConfigProposal, InvalidStoredBatchConfigProposalError, readPendingBatchWorkflowProposal } from '../multitable/batch-config-proposals'
import { assertBindingsCoveredByLockedFields, batchConfigTemplateId, lockSharedBatchConfig } from '../multitable/batch-config-capture'
import { batchWorkflowReferencesUnreadableField } from '../multitable/template-batch-workflow'
import { createPersonMemberResolver, personRestrictGroupIds } from '../multitable/person-field-restriction'
import { VersionConflictError, RecordValidationError, RecordFieldForbiddenError } from '../multitable/record-write-service'
import { loadAuthorizedApprovalActor } from '../multitable/automation-approval-bridge-service'
import { hasApprovalInstance } from '../services/approval-instance-org-loader'
import { canReadApprovalInstance } from '../services/approval-instance-readability'
import { lockRecordLinkMultiTargetAuthorityPhasedOnQuery, lockRecordLinkMultiTargetCreatePathOnQuery } from '../services/approval-record-link-txn-auth'
import { acquireRecordLinkRowAuthLockOnQuery } from '../services/approval-record-link-row-auth-lock'
import { ApprovalProductService } from '../services/ApprovalProductService'
import { CrossOrgReferenceError } from '../org/reference-wall'
import { BATCH_GROUP_TYPES, BatchPushError, BatchStaleError, batchGroupRevision, createBatchPlan, isSavedBatchPlan, pendingBatchOverlaps, planBatchGroups, readBatchGroups, submitBatchGroup, type BatchQuery, type BatchField, type BatchSource, type BatchGroup, type BatchRequest } from '../multitable/batch-push'

const id = z.string().min(1).max(200)
const planSchema = z.object({ operationId: z.string().uuid(), recordIds: z.array(id).min(1).max(500), groupFieldIds: z.array(id).max(3).default([]), templateLink: batchTemplateLinkSchema.optional() }).strict()
const sendSchema = z.object({ templateId: id, definitionId: z.string().uuid(), formData: z.record(z.unknown()).default({}) }).strict()
// Optional: a page opened before revisions existed does not send one.
const sendRevisionSchema = z.object({ revision: z.string().min(1).max(200).optional() }).passthrough()
const workflowSchema = z.object({ templateId: id.nullable().default(null), groupFieldIds: z.array(id).max(3).default([]), ownerFieldId: id.nullable().default(null) }).strict()
const resultFieldsSchema = z.array(z.object({ id, required: z.boolean() }).strict()).max(20)
const handlerResultsSchema = z.object({ definitionId: z.string().uuid(), byNode: z.record(id, resultFieldsSchema).refine(value => Object.keys(value).length <= 50) }).strict()
const resultConfigSchema = z.object({
  version: z.number().int().min(0),
  fields: resultFieldsSchema,
  workflow: workflowSchema.optional(),
  handlerResults: handlerResultsSchema.nullable().optional(),
  definitionId: z.string().uuid().nullable().optional(),
}).strict()
const dryRunSchema = sendSchema.extend({ recordIds: z.array(id).min(1).max(20), configVersion: z.number().int().min(0), definitionId: z.string().uuid() }).strict()
const historyQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(50).optional(), cursor: z.string().min(1).max(500).optional() }).strict()
const historyCursorSchema = z.object({ id: z.string().uuid(), createdAt: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/).refine(value => Number.isFinite(Date.parse(value))) }).strict()
const denied = () => { throw new BatchPushError(403, 'FORBIDDEN', '没有操作这些记录的权限') }
const missing = () => { throw new BatchPushError(404, 'NOT_FOUND', '批次或记录不存在，或当前不可读取') }

async function actor(req: Request) {
  const access = await resolveRequestAccess(req)
  if (!access.userId) throw new BatchPushError(401, 'UNAUTHORIZED', '请先登录')
  return access
}

/** Current DB authority and the shared field mask, both on the caller's transaction.
 * Only handling an existing batch may omit unreadable deletions. Sender plans expose frozen IDs. */
export async function loadBatchSources(query: BatchQuery, requestAccess: Awaited<ReturnType<typeof actor>>, sheetId: string, recordIds: string[], submit = true, allowDeleted = false) {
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

/** The grid a reader opens to see the source table: the stock-preparation fill view when there is one,
 * else the oldest grid view. Only views this reader may open count; null means there is nothing to link to.
 * hiddenFieldIds are the fill view's hidden columns (system columns), none for an ordinary view. */
async function sourceView(query: BatchQuery, sheetId: string, access: Awaited<ReturnType<typeof loadBatchSources>>['access']): Promise<{ id: string; hiddenFieldIds: string[] } | null> {
  const { capabilities } = await resolveSheetCapabilitiesForAccess(query, sheetId, access)
  const views = (await query(`SELECT id, hidden_field_ids AS hidden, config #> '{stockPreparation,fillView}' IS NOT NULL AS fill
    FROM meta_views WHERE sheet_id=$1 AND type='grid' ORDER BY created_at, id`, [sheetId])).rows as Array<{ id: string; hidden: unknown; fill: boolean }>
  const allowed = deriveViewPermissions(views, capabilities, await loadViewPermissionScopeMap(query, views.map(view => view.id), access.userId!))
  const open = views.filter(view => allowed[view.id]?.canAccess)
  const view = open.find(item => item.fill) ?? open[0]
  return view ? { id: view.id, hiddenFieldIds: view.fill && Array.isArray(view.hidden) ? view.hidden.map(String) : [] } : null
}

function failure(res: Response, error: unknown) {
  if (error instanceof BatchPushError || error instanceof InvalidStoredBatchConfigProposalError) {
    return res.status(error.status).json({ ok: false, error: { code: error.code, message: error.message } })
  }
  if (error instanceof CrossOrgReferenceError) return res.status(error.status).json({ ok: false, error: { code: error.code, message: '流程不属于当前组织，请重新选择流程' } })
  const known = error as { statusCode?: number; code?: string }
  // Values-free public failures; form validation remains enforced by the approval engine.
  const status = [400, 403, 404, 409, 422].includes(known?.statusCode ?? 0) ? known.statusCode! : 500
  return res.status(status).json({ ok: false, error: { code: 'BATCH_SUBMIT_FAILED', message: status === 403 ? '没有发起此流程的权限' : '下推未完成，请检查流程必填内容和权限后重试' } })
}

export function createMultitableBatchPushRoutes(): Router {
  const router = Router()
  const product = new ApprovalProductService()
  async function loadWorkflow(query: BatchQuery, sheetId: string, source: Awaited<ReturnType<typeof loadBatchSources>>) {
    const config = (await query('SELECT workflow FROM multitable_batch_result_configs WHERE sheet_id=$1', [sheetId])).rows[0] as { workflow: BatchWorkflowConfig } | undefined
    const workflow = config?.workflow ?? {}
    if ([...(workflow.groupFieldIds ?? []), ...(workflow.ownerFieldId ? [workflow.ownerFieldId] : [])].some(id => !source.fields.some(field => field.id === id))) throw new BatchPushError(409, 'BATCH_WORKFLOW_FIELD_UNAVAILABLE', '下推配置中的字段不可用，请检查自动化设置')
    return workflow
  }
  async function checkOwners(query: BatchQuery, sheetId: string, workflow: BatchWorkflowConfig, group: Pick<BatchGroup, 'records' | 'owner_ids'>, source: Awaited<ReturnType<typeof loadBatchSources>>, lock = false) {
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
  function effectiveRequest(workflow: BatchWorkflowConfig, group: Pick<BatchGroup, 'owner_ids'>, request?: BatchRequest): BatchRequest | undefined {
    if (!request) return request
    if (workflow.templateLink && (request.templateId !== workflow.templateLink.templateId
      || request.definitionId !== workflow.templateLink.definitionId)) throw linkChanged()
    if ((workflow.ownerFieldId || workflow.resultConfigVersion !== undefined) && request.templateId !== workflow.templateId) throw new BatchPushError(400, 'BATCH_OWNER_TEMPLATE', '请使用本批配置的流程')
    if (!workflow.ownerFieldId) return request
    if (Object.prototype.hasOwnProperty.call(request.formData, BATCH_OWNER_FIELD)) throw new BatchPushError(400, 'BATCH_OWNER_SERVER_MANAGED', '办理人由本批负责人决定，不能在发起内容中替换')
    return { ...request, formData: { ...request.formData, [BATCH_OWNER_FIELD]: group.owner_ids ?? [] } }
  }
  async function checkWorkflowVersion(query: BatchQuery, workflow: BatchWorkflowConfig, access: Awaited<ReturnType<typeof actor>>) {
    if ((!workflow.ownerFieldId && workflow.resultConfigVersion === undefined) || !workflow.templateId) return
    const template = await workflowTemplate(query, workflow.templateId, access.userId, access)
    if ((workflow.ownerFieldId && !template.supportsOwners) || template.definitionId !== workflow.definitionId) throw new BatchPushError(409, 'BATCH_WORKFLOW_CHANGED', '流程已变化，请重新建立批次并预览')
  }
  async function checkRequestDefinition(query: BatchQuery, request: BatchRequest, access: Awaited<ReturnType<typeof actor>>, lock = false) {
    if (!z.string().uuid().safeParse(request.definitionId).success) throw new BatchPushError(409, 'BATCH_WORKFLOW_VERSION_CHANGED', '请重新读取流程并预览后下推')
    // Publication locks this same parent row. Hold it through binding so the write cannot race
    // a version/policy republish after the final check. The created definition is checked too.
    if (lock) await query('SELECT id FROM approval_templates WHERE id=$1 FOR SHARE', [request.templateId])
    const current = await workflowTemplate(query, request.templateId, access.userId, access)
    if (current.definitionId !== request.definitionId) throw new BatchPushError(409, 'BATCH_WORKFLOW_VERSION_CHANGED', '流程已重新发布，请重新读取流程并预览后下推')
  }
  type ResultGroup = { id: string; sheet_id: string; actor_id: string; push_id: string; records: Array<{ id: string; version: number }>; result_fields: BatchResultField[]; handler_results?: BatchHandlerResults | null }
  type StoredConfig = { fields: BatchResultField[]; version: number; workflow: BatchWorkflowConfig; handler_results: BatchHandlerResults | null }
  function checkHandlerConfiguration(config: Pick<StoredConfig, 'handler_results'> | undefined, template: Awaited<ReturnType<typeof workflowTemplate>> | null) {
    if (!config?.handler_results) return
    if (!template || config.handler_results.definitionId !== template.definitionId) throw new BatchPushError(409, 'BATCH_HANDLER_CONFIG_CHANGED', '流程已变化，请在自动化设置中重新确认各环节的结果列')
    if (Object.keys(config.handler_results.byNode).some(key => !template.template.approvalGraph.nodes.some(node => node.key === key && node.type === 'handler'))) throw new BatchPushError(400, 'BATCH_HANDLER_NODE_INVALID', '请选择当前已启用流程中的办理环节')
  }
  const resultGroup = async (query: BatchQuery, instanceId: string) => (await query(`SELECT g.*,p.sheet_id,p.actor_id FROM multitable_batch_push_groups g
    JOIN multitable_batch_pushes p ON p.id=g.push_id WHERE g.instance_id=$1`, [instanceId])).rows[0] as ResultGroup | undefined
  async function verifyPostTenant(query: BatchQuery, instanceId: string, access: Awaited<ReturnType<typeof actor>>) {
    if (!(await isBatchOrgMember(query, instanceId, access))) denied()
  }
  async function activeResultRound(query: BatchQuery, instanceId: string, access: Awaited<ReturnType<typeof actor>>) {
    try { return await product.batchResultHandler(query, instanceId, access.userId!, false, access) }
    catch (error) {
      if (![403, 409].includes((error as { statusCode?: number }).statusCode ?? 0)) throw error
      return null
    }
  }
  async function resultAuthority(req: Request, query: BatchQuery, group: ResultGroup, ids: string[]) {
    const source = await loadBatchSources(query, await actor(req), group.sheet_id, ids, false)
    const auth = await resolveSheetCapabilitiesForAccess(query, group.sheet_id, source.access)
    const ctx = await buildRecordPatchContext(req, query, group.sheet_id, source.access, auth.capabilities)
    if (!ctx) return missing()
    const grants = await loadRecordPermissionScopeMap(query, group.sheet_id, ids, source.access.userId!)
    const owners = (await query('SELECT id,created_by FROM meta_records WHERE sheet_id=$1 AND id=ANY($2::text[])', [group.sheet_id, ids])).rows as Array<{ id: string; created_by: string | null }>
    const fieldsWritable = group.result_fields.every(frozen => ctx.readableEchoFields.some(field => field.id === frozen.id && field.type === frozen.type)
      && !isFieldWriteForbidden(ctx.fieldPermissions[frozen.id]))
    const writableIds = new Set(fieldsWritable ? owners.filter(row => ensureRecordWriteAllowed(auth.capabilities, auth.sheetScope, source.access, row.created_by, 'edit', grants, row.id)).map(row => row.id) : [])
    // The owner query has no row order. Keep the frozen batch order after permission filtering.
    const editable = ids.filter(id => writableIds.has(id))
    return { source, auth, ctx, editable, fieldsWritable, grants }
  }

  router.get('/sheets/:sheetId/batch-result-config', async (req, res) => {
    try {
      const data = await poolManager.get().transaction(async ({ query }) => {
        const source = await loadBatchSources(query, await actor(req), req.params.sheetId, [], false)
        const auth = await resolveSheetCapabilitiesForAccess(query, req.params.sheetId, source.access)
        if (!auth.capabilities.canManageAutomation) denied()
        const config = (await query('SELECT fields,version,workflow,handler_results FROM multitable_batch_result_configs WHERE sheet_id=$1', [req.params.sheetId])).rows[0] as StoredConfig | undefined
        // Configuration does not disclose fields the manager cannot read.
        const existing = new Set(((await query('SELECT id FROM meta_fields WHERE sheet_id=$1', [req.params.sheetId])).rows as Array<{ id: string }>).map(field => field.id))
        if (config && allBatchResultFields({ result_fields: config.fields, handler_results: config.handler_results }).some(field => existing.has(field.id) && !source.fields.some(readable => readable.id === field.id))) denied()
        if ([...(config?.workflow.groupFieldIds ?? []), ...(config?.workflow.ownerFieldId ? [config.workflow.ownerFieldId] : [])].some(id => existing.has(id) && !source.fields.some(field => field.id === id))) denied()
        const proposal = await readPendingBatchWorkflowProposal(query, req.params.sheetId)
        const readable = new Set(source.fields.map(field => field.id))
        if (proposal && batchWorkflowReferencesUnreadableField(proposal, existing, readable)) denied()
        const active = config ? { fields: config.fields, version: config.version, workflow: config.workflow, handlerResults: config.handler_results } : { fields: [], version: 0, workflow: {}, handlerResults: null }
        return proposal ? { ...active, proposal } : active
      })
      return res.json({ ok: true, data })
    } catch (error) { return failure(res, error) }
  })
  router.put('/sheets/:sheetId/batch-result-config', async (req, res) => {
    try {
      const input = resultConfigSchema.safeParse(req.body)
      if (!input.success || new Set(input.data.fields.map(field => field.id)).size !== input.data.fields.length) throw new BatchPushError(400, 'VALIDATION_ERROR', '请选择最多 20 个不同的结果字段')
      const checksDefinition = input.data.definitionId !== undefined
      const data = await poolManager.get().transaction(async ({ query }) => {
        // One lock order for every save. Omitting definitionId keeps today's comparison
        // (no exact publication match) and still takes the template share before the advisory lock.
        const requestAccess = await actor(req)
        // Reject unauthorized callers before any configuration read or lock. The check below
        // the lock remains necessary in case access was revoked during the wait.
        const initialSource = await loadBatchSources(query, requestAccess, req.params.sheetId, [], false)
        const initialAuth = await resolveSheetCapabilitiesForAccess(query, req.params.sheetId, initialSource.access)
        if (!initialAuth.capabilities.canManageAutomation) denied()
        const sheetRow = (await query('SELECT base_id FROM meta_sheets WHERE id=$1 AND deleted_at IS NULL', [req.params.sheetId])).rows[0] as { base_id?: unknown } | undefined
        const baseId = typeof sheetRow?.base_id === 'string' ? sheetRow.base_id : ''
        if (!baseId) missing()
        const candidate = (await query('SELECT version, workflow FROM multitable_batch_result_configs WHERE sheet_id=$1', [req.params.sheetId])).rows[0] as { version?: unknown; workflow?: unknown } | undefined
        const candidateVersion = Number(candidate?.version ?? 0)
        const lockedTemplateId = input.data.workflow ? input.data.workflow.templateId : batchConfigTemplateId(candidate?.workflow)
        const lockedFields = await lockSharedBatchConfig(query, {
          userId: requestAccess.userId!,
          baseId,
          sheetId: req.params.sheetId,
          templateId: lockedTemplateId,
        })
        const current = (await query('SELECT version,workflow,handler_results FROM multitable_batch_result_configs WHERE sheet_id=$1', [req.params.sheetId])).rows[0] as StoredConfig | undefined
        const storedTemplateId = batchConfigTemplateId(current?.workflow)
        const effectiveTemplateId = input.data.workflow ? input.data.workflow.templateId : storedTemplateId
        if (effectiveTemplateId !== lockedTemplateId || Number(current?.version ?? 0) !== (Number.isFinite(candidateVersion) ? candidateVersion : 0)) {
          throw new BatchPushError(409, 'BATCH_CONFIG_CHANGED', '配置已变化，请重新读取后修改')
        }
        const workflow = input.data.workflow ?? current?.workflow ?? {}
        const groups = workflow.groupFieldIds ?? []
        const scoped = input.data.handlerResults === undefined ? current?.handler_results : input.data.handlerResults
        const source = await loadBatchSources(query, requestAccess, req.params.sheetId, [], false)
        const auth = await resolveSheetCapabilitiesForAccess(query, req.params.sheetId, source.access)
        if (!auth.capabilities.canManageAutomation) denied()
        const ctx = await buildRecordPatchContext(req, query, req.params.sheetId, source.access, auth.capabilities)
        const normalizeFields = (selected: z.infer<typeof resultFieldsSchema>): BatchResultField[] => {
          if (new Set(selected.map(field => field.id)).size !== selected.length) throw new BatchPushError(400, 'BATCH_RESULT_FIELD_INVALID', '同一环节的结果列不能重复')
          return selected.map(field => {
            const current = ctx?.readableEchoFields.find(item => item.id === field.id)
            if (!current || !BATCH_RESULT_TYPES.has(current.type) || isFieldWriteForbidden(ctx!.fieldPermissions[field.id])) throw new BatchPushError(400, 'BATCH_RESULT_FIELD_INVALID', '请选择可编辑的普通字段作为结果列')
            return { id: field.id, required: field.required, type: current.type }
          })
        }
        const fields = normalizeFields(input.data.fields)
        if ((current?.version ?? 0) !== input.data.version) throw new BatchPushError(409, 'BATCH_CONFIG_CHANGED', '配置已变化，请重新读取后修改')
        if (new Set(groups).size !== groups.length || groups.some(id => !source.fields.some(field => field.id === id && BATCH_GROUP_TYPES.has(field.type)))) throw new BatchPushError(400, 'BATCH_GROUP_FIELD_INVALID', '请选择可用的分组字段')
        const template = workflow.templateId
          ? await workflowTemplate(query, workflow.templateId, source.access.userId!, source.access, input.data.workflow ? 'body' : 'stored') : null
        if (checksDefinition && workflow.templateId) {
          if (workflow.templateId !== lockedTemplateId) throw new BatchPushError(409, 'BATCH_CONFIG_CHANGED', '配置已变化，请重新读取后修改')
          if (!template || template.definitionId !== input.data.definitionId) throw new BatchPushError(409, 'BATCH_WORKFLOW_VERSION_CHANGED', '流程已重新发布，请重新确认当前流程后再保存')
        }
        if (workflow.ownerFieldId && (!source.fields.some(field => field.id === workflow.ownerFieldId && field.type === 'person') || !groups.includes(workflow.ownerFieldId) || !template?.supportsOwners)) throw new BatchPushError(400, 'BATCH_OWNER_CONFIG_INVALID', '请选择负责人列，并使用支持“来自批次负责人”的流程；默认分组需包含负责人列')
        const handlerResults: BatchHandlerResults | null = scoped ? { definitionId: scoped.definitionId, byNode: Object.fromEntries(Object.entries(scoped.byNode).map(([key, selected]) => [key, normalizeFields(selected)])) } : null
        checkHandlerConfiguration({ handler_results: handlerResults }, template)
        // Same refusal as at launch, while the manager can still correct it. Without a default workflow only the launch can tell.
        if (template && allBatchResultFields({ result_fields: fields, handler_results: handlerResults }).length
          && !template.template.approvalGraph.nodes?.some(node => node.type === 'handler')) throw new BatchPushError(400, 'BATCH_HANDLER_REQUIRED', '已配置结果列，请选择包含办理环节的流程')
        // Check membership only after native authorization and field validation so inaccessible
        // and missing fields keep the same refusal. Never acquire a new field lock behind config.
        assertBindingsCoveredByLockedFields(lockedFields, [
          ...fields.map(field => field.id),
          ...groups,
          ...(workflow.ownerFieldId ? [workflow.ownerFieldId] : []),
          ...Object.values(handlerResults?.byNode ?? {}).flat().map(field => field.id),
        ])
        const version = input.data.version + 1
        await query(`INSERT INTO multitable_batch_result_configs(sheet_id,fields,version,updated_by,workflow,handler_results) VALUES($1,$2::jsonb,$3,$4,$5::jsonb,$6::jsonb)
          ON CONFLICT(sheet_id) DO UPDATE SET fields=EXCLUDED.fields,version=EXCLUDED.version,updated_by=EXCLUDED.updated_by,workflow=EXCLUDED.workflow,handler_results=EXCLUDED.handler_results,updated_at=now()`, [req.params.sheetId, JSON.stringify(fields), version, source.access.userId, JSON.stringify(workflow), handlerResults ? JSON.stringify(handlerResults) : null])
        await deletePendingBatchConfigProposal(query, req.params.sheetId)
        return { fields, version, workflow, handlerResults }
      })
      return res.json({ ok: true, data })
    } catch (error) { return failure(res, error) }
  })

  router.get('/sheets/:sheetId/batch-workflow-links', async (req, res) => {
    try {
      const data = await poolManager.get().transaction(async ({ query }) => {
        await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
        const source = await loadBatchSources(query, await actor(req), req.params.sheetId, [], false)
        const auth = await resolveSheetCapabilitiesForAccess(query, req.params.sheetId, source.access)
        if (!auth.capabilities.canManageAutomation) denied()
        await linkedProject(query, req.params.sheetId, source.access, 'manage')
        return presentWorkflowLinks(query, req.params.sheetId, source.access, source.fields, true)
      })
      return res.json({ ok: true, data })
    } catch (error) { return failure(res, error) }
  })

  router.put('/sheets/:sheetId/batch-workflow-links', async (req, res) => {
    try {
      const input = workflowLinksSchema.safeParse(req.body)
      if (!input.success) throw new BatchPushError(400, 'VALIDATION_ERROR', '请选择不同的已发布流程，并核对岗位和填写列')
      const requestAccess = await actor(req)
      const data = await poolManager.get().transaction(async ({ query }) => {
        const before = await loadBatchSources(query, requestAccess, req.params.sheetId, [], false)
        const initial = await resolveSheetCapabilitiesForAccess(query, req.params.sheetId, before.access)
        if (!initial.capabilities.canManageAutomation) denied()
        const sheet = (await query('SELECT base_id FROM meta_sheets WHERE id=$1 AND deleted_at IS NULL', [req.params.sheetId])).rows[0] as { base_id: string } | undefined
        if (!sheet?.base_id) return missing()
        const locked = await lockSharedBatchConfig(query, {
          userId: requestAccess.userId!, baseId: sheet.base_id, sheetId: req.params.sheetId,
          templateId: null, templateIds: input.data.links.map(link => link.templateId),
        })
        const source = await loadBatchSources(query, requestAccess, req.params.sheetId, [], false)
        const auth = await resolveSheetCapabilitiesForAccess(query, req.params.sheetId, source.access)
        if (!auth.capabilities.canManageAutomation) denied()
        await linkedProject(query, req.params.sheetId, source.access, 'manage')
        const editor = await buildRecordPatchContext(req, query, req.params.sheetId, source.access, auth.capabilities)
        if (!editor) return missing()
        assertBindingsCoveredByLockedFields(locked, input.data.links.flatMap(link => link.posts.flatMap(post => post.fields.map(field => field.id))))
        return saveWorkflowLinks(query, req.params.sheetId, source.access, input.data, editor)
      })
      return res.json({ ok: true, data })
    } catch (error) { return failure(res, error) }
  })

  router.get('/sheets/:sheetId/batch-workflow-options', async (req, res) => {
    try {
      const access = await actor(req)
      await loadAuthorizedApprovalActor(access.userId!)
      const data = await poolManager.get().transaction(async ({ query }) => {
        await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
        const source = await loadBatchSources(query, access, req.params.sheetId, [])
        const settings = await presentWorkflowLinks(query, req.params.sheetId, source.access, source.fields, false)
        const pullBatches = settings.links.length ? await workflowSelection(query, req.params.sheetId, source) : []
        return { ...settings, pullBatches }
      })
      return res.json({ ok: true, data })
    } catch (error) { return failure(res, error) }
  })

  router.get('/sheets/:sheetId/batch-push-settings', async (req, res) => {
    try {
      const data = await poolManager.get().transaction(async ({ query }) => {
        const source = await loadBatchSources(query, await actor(req), req.params.sheetId, [])
        if ((await readWorkflowLinks(query, req.params.sheetId)).links.length) return { requiresTemplateLink: true }
        const workflow = await loadWorkflow(query, req.params.sheetId, source)
        if (workflow.templateId) await workflowTemplate(query, workflow.templateId, source.access.userId!, source.access)
        return workflow
      })
      return res.json({ ok: true, data })
    } catch (error) { return failure(res, error) }
  })
  router.get('/sheets/:sheetId/batch-workflow-template/:templateId', async (req, res) => {
    try {
      const data = await poolManager.get().transaction(async ({ query }) => {
        const source = await loadBatchSources(query, await actor(req), req.params.sheetId, [], false)
        const auth = await resolveSheetCapabilitiesForAccess(query, req.params.sheetId, source.access)
        if (!auth.capabilities.canManageAutomation && !auth.capabilities.canSubmitApproval) denied()
        const template = await workflowTemplate(query, req.params.templateId, source.access.userId!, source.access, 'path')
        return template
      })
      return res.json({ ok: true, data })
    } catch (error) { return failure(res, error) }
  })

  router.post('/sheets/:sheetId/batch-workflow-dry-run', async (req, res) => {
    try {
      const parsed = dryRunSchema.safeParse(req.body)
      if (!parsed.success || new Set(parsed.data.recordIds).size !== parsed.data.recordIds.length) throw new BatchPushError(400, 'BATCH_DRY_RUN_INPUT', '请选择 1–20 条不同记录进行试跑')
      const input = parsed.data
      const access = await actor(req)
      const snapshot = () => poolManager.get().transaction(async ({ query }) => {
        // A rehearsal has no ledger entry, version update, row write or instance binding.
        await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
        const source = await loadBatchSources(query, access, req.params.sheetId, input.recordIds)
        const auth = await resolveSheetCapabilitiesForAccess(query, req.params.sheetId, source.access)
        if (!auth.capabilities.canManageAutomation) denied()
        const config = (await query('SELECT fields,version,handler_results FROM multitable_batch_result_configs WHERE sheet_id=$1', [req.params.sheetId])).rows[0] as StoredConfig | undefined
        if ((config?.version ?? 0) !== input.configVersion) throw new BatchPushError(409, 'BATCH_CONFIG_CHANGED', '配置已变化，请重新读取设置后试跑')
        const workflow = await loadWorkflow(query, req.params.sheetId, source)
        if (workflow.templateId && workflow.templateId !== input.templateId) throw new BatchPushError(400, 'BATCH_DRY_RUN_TEMPLATE', '请使用当前配置的常用流程试跑')
        const template = await workflowTemplate(query, input.templateId, source.access.userId!, source.access, 'body')
        checkHandlerConfiguration(config, template)
        if (template.definitionId !== input.definitionId) throw new BatchPushError(409, 'BATCH_WORKFLOW_CHANGED', '流程已重新发布，请关闭试跑并重新打开')
        if (workflow.ownerFieldId && (!template.supportsOwners || !(workflow.groupFieldIds ?? []).includes(workflow.ownerFieldId))) throw new BatchPushError(400, 'BATCH_OWNER_CONFIG_INVALID', '请检查负责人列、默认分组和流程设置')
        const presentFields = (fields: BatchResultField[]) => fields.map(field => {
          const current = source.fields.find(item => item.id === field.id && item.type === field.type)
          if (!current) throw new BatchPushError(409, 'BATCH_RESULT_FIELD_CHANGED', '结果列已变化，请先检查自动化中的配置')
          return { ...current, required: field.required }
        })
        const resultFields = presentFields(config?.fields ?? [])
        const handlerResultSteps = template.template.approvalGraph.nodes.filter(node => node.type === 'handler').map(node => ({ nodeKey: node.key, nodeName: node.name,
          ...(node.config?.handlerWorkMode === 'independent' ? { independent: true } : {}),
          fields: presentFields(effectiveBatchResultFields({ result_fields: config?.fields ?? [], handler_results: config?.handler_results }, node.key)) }))
        if (resultFields.length && !template.template.approvalGraph.nodes?.some(node => node.type === 'handler')) throw new BatchPushError(400, 'BATCH_HANDLER_REQUIRED', '已配置结果列，请选择包含办理环节的流程')
        const groups = []
        for (const [position, group] of planBatchGroups(source.rows, source.fields, workflow.groupFieldIds ?? []).entries()) {
          const ownerIds = workflow.ownerFieldId ? batchOwnerIds(group.records.map(record => source.rows.find(row => row.id === record.id)?.data[workflow.ownerFieldId!])) : null
          let error: { code: string; message: string } | null = null
          try { await checkOwners(query, req.params.sheetId, workflow, { records: group.records, owner_ids: ownerIds }, source) }
          catch (reason) { if (!(reason instanceof BatchPushError)) throw reason; error = { code: reason.code, message: reason.message } }
          groups.push({ position, values: group.values, recordIds: group.records.map(record => record.id), ownerIds, error })
        }
        // Reject browser-supplied owners even if every sample group has invalid owners.
        effectiveRequest(workflow, { owner_ids: [] }, { templateId: input.templateId, formData: input.formData })
        return { configVersion: config?.version ?? 0, workflow, definitionId: template.definitionId, resultFields, handlerResultSteps,
          groupFields: (workflow.groupFieldIds ?? []).map(id => source.fields.find(field => field.id === id)!), groups,
          records: source.rows.map(row => ({ id: row.id, version: row.version })) }
      })
      const before = await snapshot()
      const requester = { ...await loadAuthorizedApprovalActor(access.userId!), authenticatedTenantId: access.authenticatedTenantId }
      const groups = []
      for (const group of before.groups) {
        let preview: Awaited<ReturnType<ApprovalProductService['previewApprovalRoute']>> | null = null
        let error = group.error
        if (!error) {
          try {
            const request = effectiveRequest(before.workflow, { owner_ids: group.ownerIds }, { templateId: input.templateId, formData: input.formData })!
            preview = await product.previewApprovalRoute(request, requester)
          } catch (reason) {
            const status = (reason as { statusCode?: number })?.statusCode
            if (![400, 403, 404, 409, 422].includes(status ?? 0)) throw reason
            error = { code: 'BATCH_DRY_RUN_ROUTE_FAILED', message: '本组无法预览，请检查填写内容、流程设置和发起权限' }
          }
        }
        groups.push({ ...group, preview, error })
      }
      // The native walker is read-only too. Recheck its surrounding inputs so a concurrent
      // edit cannot leave a mixed-version rehearsal displayed as a coherent result.
      const after = await snapshot()
      if (JSON.stringify(before) !== JSON.stringify(after)) throw new BatchPushError(409, 'BATCH_DRY_RUN_SOURCE_CHANGED', '记录或人员配置已变化，请重新试跑')
      return res.json({ ok: true, data: { configVersion: before.configVersion, definitionId: before.definitionId,
        recordCount: before.records.length, groupFields: before.groupFields, resultFields: before.resultFields, handlerResultSteps: before.handlerResultSteps, groups } })
    } catch (error) {
      if (error instanceof BatchPushError || error instanceof CrossOrgReferenceError) return failure(res, error)
      const status = (error as { statusCode?: number })?.statusCode
      return res.status([400, 403, 404, 409, 422].includes(status ?? 0) ? status! : 500).json({ ok: false, error: { code: 'BATCH_DRY_RUN_FAILED', message: '试跑未完成，请核对配置和权限后重试' } })
    }
  })

  router.post('/batch-push-context/:instanceId/results', async (req, res) => {
    try {
      const parsed = resultSaveSchema.safeParse(req.body)
      if (!parsed.success || new Set(parsed.data.rows.map(row => row.id)).size !== parsed.data.rows.length) throw new BatchPushError(400, 'VALIDATION_ERROR', '请检查填写内容')
      const input = parsed.data
      const access = await actor(req)
      const pool = poolManager.get(); const query = pool.query.bind(pool)
      const { group, post } = await pool.transaction(async ({ query }) => {
        await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
        const storedGroup = await resultGroup(query, req.params.instanceId)
        if (!storedGroup || !await isSheetInsideFence(query, storedGroup.sheet_id, access)
          || !await hasApprovalInstance({ query }, req.params.instanceId, access)) return missing()
        const post = postFor(storedGroup, input.nodeKey, access.userId!)
        if (storedGroup.handler_results?.posts?.some(item => item.nodeKey === input.nodeKey) && !post) denied()
        if (post) await verifyPostTenant(query, req.params.instanceId, access)
        const group = { ...storedGroup, result_fields: post?.fields ?? effectiveBatchResultFields(storedGroup, input.nodeKey) }
        const source = await loadBatchSources(query, access, group.sheet_id, (post ? input.rows : group.records).map(row => row.id), false, true)
        if (input.rows.some(row => source.hidden.has(row.id))) denied()
        return { group, post }
      })
      if (input.rows.some(row => !group.records.some(member => member.id === row.id))) throw new BatchPushError(400, 'BATCH_RESULT_SCOPE', '请选择本批记录和已配置的结果列')
      // Choose a write path from the frozen graph only. The transaction checks the seat and mode again.
      const active = await activeResultRound(query, req.params.instanceId, access)
      if (active?.nodeKey === input.nodeKey && !active.independent && !group.result_fields.length) throw new BatchPushError(400, 'BATCH_RESULT_SCOPE', '请选择本批记录和已配置的结果列')
      const updated: string[] = []; const failed: Array<{ recordId: string; reason: string; code: string }> = []
      const historyBatchId = randomUUID()
      for (const row of input.rows) {
        const receipt = prepareBatchResultReceipt(req.params.instanceId, group.id, access.userId!, input, row)
        try {
          // An exact receipt can be recovered even after the seat completed. Read permission is
          // still required above; it reports the prior commit and never executes a new write.
          if (await receipt.replay(query)) { updated.push(row.id); continue }
          if (!active || active.nodeKey !== input.nodeKey || active.entryEpoch !== input.entryEpoch) throw new BatchPushError(409, 'BATCH_HANDLER_CHANGED', '办理环节已变化，请重新读取')
          const before = await resultAuthority(req, query, group, [row.id])
          if (!before.editable.includes(row.id)) denied()
          const recordPermissionScopes = new Map(before.grants)
          const writer = createManualRecordWriter(req)
          if (post && (!active.independent || row.skip)) throw new BatchPushError(400, 'BATCH_RESULT_SCOPE', '岗位填写不能跳过物料')
          // Partial saves are drafts. The complete field set and live values are checked again at handle.
          const draftFields = post ? post.fields.map(field => ({ ...field, required: false })) : group.result_fields
          const changesByRecord = batchResultChanges(row, draftFields, !!active.independent, before.ctx.fieldById)
          const preWriteGuard = async (q: BatchQuery) => {
            const sheet = (await q('SELECT base_id FROM meta_sheets WHERE id=$1', [group.sheet_id])).rows[0] as { base_id: string } | undefined
            if (!sheet) missing()
            // Match the canonical base → sheet → actor → grants → row-auth lock order.
            // Keep authority stable while waiting for the instance/record locks and committing.
            await lockRecordLinkMultiTargetAuthorityPhasedOnQuery(q, { userId: access.userId!, targets: [{ baseId: sheet!.base_id, sheetId: group.sheet_id }] })
            await acquireRecordLinkRowAuthLockOnQuery(q, group.sheet_id, row.id)
            await q('SELECT id FROM meta_fields WHERE sheet_id=$1 AND id=ANY($2::text[]) ORDER BY id FOR SHARE', [group.sheet_id, group.result_fields.map(field => field.id)])
            const round = await product.batchResultHandler(q, req.params.instanceId, access.userId!, true, access)
            if (round.nodeKey !== input.nodeKey || round.entryEpoch !== input.entryEpoch || round.independent !== active.independent) throw new BatchPushError(409, 'BATCH_HANDLER_CHANGED', '办理环节已变化，请重新读取')
            if (post) {
              await verifyPostTenant(q, req.params.instanceId, access)
              const peerFields = group.handler_results!.posts!.filter(other => other.nodeKey === post.nodeKey && other.userId !== post.userId)
                .flatMap(other => other.fields.map(field => field.id))
              const version = await currentPostWriteVersion(q, group.sheet_id, row.id, row.version, peerFields)
              for (const change of changesByRecord.get(row.id) ?? []) change.expectedVersion = version
            } else if (round.independent) {
              const record = (await q('SELECT version,locked,locked_by,created_by FROM meta_records WHERE sheet_id=$1 AND id=$2 FOR SHARE', [group.sheet_id, row.id])).rows[0] as (LockGuardRow & { version: number }) | undefined
              if (!record) return missing()
              ensureRecordNotLocked(access.userId!, record, () => new RecordValidationError('Record is locked', 'FORBIDDEN'))
              if (Number(record.version) !== row.version) throw new VersionConflictError(row.id, Number(record.version))
            }
            const fresh = await resultAuthority(req, q, group, [row.id])
            if (post && !await postSourceActive(q, group.sheet_id, fresh.source.access, [row.id])) {
              throw new BatchPushError(409, 'BATCH_SELECTION_CHANGED', '物料已停用，请联系发起人核对批次')
            }
            if (!fresh.editable.includes(row.id) || (!fresh.source.access.isAdminRole && !hasPermission(fresh.source.access.permissions, 'approvals:act'))) denied()
            recordPermissionScopes.clear()
            for (const [id, scope] of fresh.grants) recordPermissionScopes.set(id, scope)
            if (group.result_fields.some(field => JSON.stringify(fresh.ctx.fieldById.get(field.id)) !== JSON.stringify(before.ctx.fieldById.get(field.id)))) throw new BatchPushError(409, 'BATCH_RESULT_FIELD_CHANGED', '字段设置已变化，请重新读取后确认')
            // Instance locking serializes row saves with completing/transferring the handler seat.
            if (await receipt.replay(q)) throw new BatchPushError(409, 'BATCH_RESULT_REPLAY', '此记录已保存')
            if (round.independent && !post) await writer.validateChanges({ sheetId: group.sheet_id, fieldById: fresh.ctx.fieldById, changesByRecord })
            await receipt.insert(q, !!round.independent)
          }
          if (active.independent && !post) await pool.transaction(({ query }) => preWriteGuard(query))
          else await writer.patchRecords({
            sheetId: group.sheet_id, actorId: access.userId!, fields: before.ctx.fields,
            visiblePropertyFields: before.ctx.readableEchoFields, visiblePropertyFieldIds: before.ctx.readableEchoFieldIds,
            attachmentFields: before.ctx.attachmentFields, fieldById: before.ctx.fieldById,
            capabilities: before.auth.capabilities, sheetScope: before.auth.sheetScope, access: before.source.access, batchId: historyBatchId,
            recordPermissionScopes, changesByRecord, preWriteGuard,
          })
          updated.push(row.id)
        } catch (error) {
          // The receipt and source write share one transaction. Post-commit delivery errors or
          // duplicate concurrent requests recover this receipt instead of writing twice.
          if (await receipt.replay(query)) { updated.push(row.id); continue }
          const code = error instanceof BatchPushError ? error.code : error instanceof VersionConflictError ? 'VERSION_CONFLICT' : error instanceof RecordFieldForbiddenError ? error.code : error instanceof RecordValidationError ? error.code : 'BATCH_RESULT_FAILED'
          const reason = error instanceof BatchPushError ? error.message : error instanceof VersionConflictError ? '记录已变化，请重新读取后确认' : '保存失败，请核对字段类型、记录锁和办理权限'
          failed.push({ recordId: row.id, reason, code })
        }
      }
      return res.json({ ok: true, data: { updated, failed } })
    } catch (error) { return failure(res, error) }
  })
  async function loadPlan(query: BatchQuery, pushId: string, access: Awaited<ReturnType<typeof actor>>) {
    if (!z.string().uuid().safeParse(pushId).success) missing()
    const plan = (await query('SELECT * FROM multitable_batch_pushes WHERE id=$1 AND actor_id=$2', [pushId, access.userId])).rows[0] as { id: string; sheet_id: string; group_field_ids: string[]; workflow_config: BatchWorkflowConfig } | undefined
    if (!plan) return missing()
    const groups = await readBatchGroups(query, plan.id)
    const source = await loadBatchSources(query, access, plan.sheet_id, groups.flatMap(group => group.records.map(record => record.id)), true, true)
    if (plan.group_field_ids.some(fieldId => !source.fields.some(field => field.id === fieldId))) denied()
    if (plan.workflow_config.ownerFieldId && !source.fields.some(field => field.id === plan.workflow_config.ownerFieldId)) denied()
    const band = plan.workflow_config.templateLink?.pullBatch
    if (band && !source.fields.some(field => field.id === band.fieldId)) denied()
    return { plan, groups, source }
  }
  // loadPlan opens a batch whose records were partly deleted. A step on one group still needs all of its records.
  function checkDeleted(group: Pick<BatchGroup, 'records'>, source: Awaited<ReturnType<typeof loadBatchSources>>) {
    const found = new Set(source.rows.map(row => row.id))
    if (group.records.some(record => !found.has(record.id))) throw new BatchStaleError(409, 'BATCH_RECORD_DELETED', '本组有记录已被删除，不能下推。请恢复记录后刷新状态，或重新选择记录建立批次')
  }
  function present(loaded: Awaited<ReturnType<typeof loadPlan>>) {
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

  router.post('/sheets/:sheetId/batch-pushes/preview', async (req, res) => {
    try {
      const parsed = planSchema.safeParse(req.body)
      if (!parsed.success) throw new BatchPushError(400, 'VALIDATION_ERROR', '请选择记录和分组方式')
      const access = await actor(req)
      const link = parsed.data.templateLink as BatchTemplateLink | undefined
      if (link && parsed.data.groupFieldIds.length) throw new BatchPushError(400, 'BATCH_SINGLE_GROUP', '一次发起只生成一个流程，请勿分组')
      if (link) await loadAuthorizedApprovalActor(access.userId!)
      const data = await poolManager.get().transaction(async ({ query }) => {
        // Configuration saves use the same lock; workflow and result version must describe
        // one revision even when a manager changes the owner column during preview.
        await query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['batch-result-config:' + req.params.sheetId])
        // A page that lost the answer repeats its operation. Only that may meet a record deleted since.
        const repeated = await isSavedBatchPlan(query, { id: parsed.data.operationId, sheetId: req.params.sheetId, actorId: access.userId!,
          groupFieldIds: parsed.data.groupFieldIds, workflowConfig: link && { templateLink: link } }, parsed.data.recordIds)
        const source = await loadBatchSources(query, access, req.params.sheetId, parsed.data.recordIds, true, repeated)
        // The saved plan is returned as it is. The steps below need every record and stay for a new preview.
        if (source.rows.length < parsed.data.recordIds.length) return present(await loadPlan(query, parsed.data.operationId, access))
        if (link) {
          // A committed retry has no new recipients. The original operation hash still has to match.
          const sent = await query(`SELECT 1 FROM multitable_batch_pushes p JOIN multitable_batch_push_groups g ON g.push_id=p.id
            WHERE p.id=$1 AND p.actor_id=$2 AND p.sheet_id=$3 AND g.instance_id IS NOT NULL`,
          [parsed.data.operationId, access.userId, req.params.sheetId])
          if (!sent.rows.length) {
            await resolveWorkflowLink(query, req.params.sheetId, source.access, source.fields, link)
            await workflowSelection(query, req.params.sheetId, source, link)
          }
          await createBatchPlan(query, { id: parsed.data.operationId, sheetId: req.params.sheetId, actorId: access.userId!, groupFieldIds: [],
            workflowConfig: { templateId: link.templateId, definitionId: link.definitionId, templateLink: link } }, source.rows, source.fields)
          return present(await loadPlan(query, parsed.data.operationId, access))
        }
        await resolveWorkflowLink(query, req.params.sheetId, source.access, source.fields)
        const workflow = await loadWorkflow(query, req.params.sheetId, source)
        const template = workflow.templateId ? await workflowTemplate(query, workflow.templateId, source.access.userId!, source.access) : null
        const config = (await query('SELECT fields,version,handler_results FROM multitable_batch_result_configs WHERE sheet_id=$1', [req.params.sheetId])).rows[0] as StoredConfig | undefined
        checkHandlerConfiguration(config, template)
        if (workflow.ownerFieldId && !template?.supportsOwners) throw new BatchPushError(409, 'BATCH_WORKFLOW_CHANGED', '流程不再支持按负责人分派，请检查自动化设置')
        await createBatchPlan(query, { id: parsed.data.operationId, sheetId: req.params.sheetId, actorId: access.userId!, groupFieldIds: parsed.data.groupFieldIds,
          workflowConfig: { ...workflow, ...((workflow.ownerFieldId || config?.handler_results) && template ? { definitionId: template.definitionId } : {}),
            ...(config?.handler_results ? { resultConfigVersion: config.version } : {}) } }, source.rows, source.fields)
        return present(await loadPlan(query, parsed.data.operationId, access))
      })
      return res.json({ ok: true, data })
    } catch (error) { return failure(res, error) }
  })

  router.get('/sheets/:sheetId/batch-pushes', async (req, res) => {
    try {
      const access = await actor(req)
      const input = historyQuerySchema.safeParse(req.query)
      if (!input.success) throw new BatchPushError(400, 'BATCH_HISTORY_QUERY', '请重新打开批次记录')
      const paged = input.data.limit !== undefined || input.data.cursor !== undefined
      const limit = input.data.limit ?? 20
      let cursor: z.infer<typeof historyCursorSchema> | null = null
      if (input.data.cursor) {
        try { cursor = historyCursorSchema.parse(JSON.parse(Buffer.from(input.data.cursor, 'base64url').toString('utf8'))) }
        catch { throw new BatchPushError(400, 'BATCH_HISTORY_QUERY', '批次记录翻页信息无效，请重新打开') }
      }
      const data = await poolManager.get().transaction(async ({ query }) => {
        await loadBatchSources(query, access, req.params.sheetId, [])
        const params: unknown[] = [req.params.sheetId, access.userId, limit + (paged ? 1 : 0)]
        if (cursor) params.push(cursor.createdAt, cursor.id)
        const rows = (await query(`SELECT p.id,p.created_at AS "createdAt",p.created_at::text AS "cursorTime",count(g.id)::int AS "groupCount",
          count(g.instance_id)::int AS "sentCount" FROM multitable_batch_pushes p
          JOIN multitable_batch_push_groups g ON g.push_id=p.id WHERE p.sheet_id=$1 AND p.actor_id=$2
          ${cursor ? 'AND (p.created_at,p.id)<($4::timestamptz,$5::uuid)' : ''}
          GROUP BY p.id ORDER BY p.created_at DESC,p.id DESC LIMIT $3`, params)).rows as Array<{ id: string; createdAt: Date; cursorTime: string; groupCount: number; sentCount: number }>
        const hasMore = paged && rows.length > limit
        const page = rows.slice(0, limit)
        const last = page.at(-1)
        const items = page.map(({ cursorTime: _cursorTime, ...item }) => item)
        return paged ? { items, nextCursor: hasMore && last ? Buffer.from(JSON.stringify({ id: last.id, createdAt: last.cursorTime })).toString('base64url') : null } : items
      })
      return res.json({ ok: true, data })
    } catch (error) { return failure(res, error) }
  })

  router.get('/batch-pushes/:pushId', async (req, res) => {
    try {
      const access = await actor(req)
      const data = await poolManager.get().transaction(async ({ query }) => {
        await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
        return present(await loadPlan(query, req.params.pushId, access))
      })
      return res.json({ ok: true, data })
    } catch (error) { return failure(res, error) }
  })

  router.post('/batch-pushes/:pushId/route-preview', async (req, res) => {
    try {
      const input = sendSchema.extend({ groupIds: z.array(z.string().uuid()).min(1).max(100) }).safeParse(req.body)
      if (!input.success) throw new BatchPushError(400, 'VALIDATION_ERROR', '请选择需要下推的组')
      const access = await actor(req)
      const pool = poolManager.get()
      const { loaded, groups, overlaps } = await pool.transaction(async ({ query }) => {
        await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
        const loaded = await loadPlan(query, req.params.pushId, access)
        const groups = input.data.groupIds.map(id => {
          const group = loaded.groups.find(item => item.id === id && !item.instance_id)
          if (!group) return missing()
          checkDeleted(group, loaded.source)
          return group
        })
        await assertWorkflowReadable(query, input.data.templateId, access.userId!, access, 'body')
        const overlaps = await pendingBatchOverlaps(query, loaded.plan.sheet_id, input.data.groupIds)
        return { loaded, groups, overlaps }
      })
      const query = pool.query.bind(pool)
      const requester = { ...await loadAuthorizedApprovalActor(access.userId!), authenticatedTenantId: access.authenticatedTenantId }
      const link = loaded.plan.workflow_config.templateLink
      const bindings = await resolveWorkflowLink(query, loaded.plan.sheet_id, access, loaded.source.fields, link)
      const labelFieldIds = bindings && batchLabelFields(loaded.source.fields, bindings.posts).map(field => field.id)
      if (link) await workflowSelection(query, loaded.plan.sheet_id, loaded.source, link)
      await checkWorkflowVersion(query, loaded.plan.workflow_config, access)
      const data = []
      for (const group of groups) {
        await checkOwners(query, loaded.plan.sheet_id, loaded.plan.workflow_config, group, loaded.source)
        const request = effectiveRequest(loaded.plan.workflow_config, group, { templateId: input.data.templateId, definitionId: input.data.definitionId, formData: input.data.formData })!
        await checkRequestDefinition(query, request, access)
        const preview = await product.previewApprovalRoute(request, requester)
        data.push({ groupId: group.id, position: group.position, preview, pendingOverlap: overlaps.get(group.id),
          ...(labelFieldIds ? { labelFieldIds } : {}) })
      }
      await checkWorkflowVersion(query, loaded.plan.workflow_config, access)
      await checkRequestDefinition(query, { templateId: input.data.templateId, definitionId: input.data.definitionId, formData: input.data.formData }, access)
      return res.json({ ok: true, data })
    } catch (error) { return failure(res, error) }
  })

  router.post('/batch-pushes/:pushId/groups/:groupId/send', async (req, res) => {
    try {
      const access = await actor(req)
      const query = poolManager.get().query.bind(poolManager.get()) as BatchQuery
      const loaded = await loadPlan(query, req.params.pushId, access)
      const group = loaded.groups.find(item => item.id === req.params.groupId)
      if (!group) return missing()
      const seen = sendRevisionSchema.safeParse(req.body)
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
      await assertWorkflowReadable(query, chosen.templateId, access.userId!, access, effective ? 'body' : 'stored')
      const requester = { ...await loadAuthorizedApprovalActor(access.userId!), authenticatedTenantId: access.authenticatedTenantId }
      await submitBatchGroup(query, group, effective, {
        createApproval: (body, binding) => product.createApproval(body, requester, binding),
        async validateCreated(q, instanceId, pinned) {
          if (loaded.plan.workflow_config.templateLink) await assertFrozenWorkflowPosts(q, group.id, instanceId)
          const created = (await q('SELECT published_definition_id FROM approval_instances WHERE id=$1', [instanceId])).rows[0] as { published_definition_id: string }
          if (created.published_definition_id !== pinned.definitionId) throw new BatchPushError(409, 'BATCH_WORKFLOW_VERSION_CHANGED', '流程已重新发布，请重新读取流程并预览后下推')
        },
        async authorize(q, records, pinned) {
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
      return res.json({ ok: true, data: present(await loadPlan(query, loaded.plan.id, access)) })
    } catch (error) { return failure(res, error) }
  })

  router.post('/batch-pushes/:pushId/groups/:groupId/refresh', async (req, res) => {
    try {
      const access = await actor(req)
      const data = await poolManager.get().transaction(async ({ query }) => {
        const loaded = await loadPlan(query, req.params.pushId, access)
        const group = loaded.groups.find(item => item.id === req.params.groupId)
        if (!group) return missing()
        if (!group.instance_id) {
          checkDeleted(group, loaded.source)
          await checkOwners(query, loaded.plan.sheet_id, loaded.plan.workflow_config, group, loaded.source)
        }
        await query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['batch-group:' + group.id])
        const versions = new Map(loaded.source.rows.map(row => [row.id, row.version]))
        // Membership and request stay fixed. Already-sent groups can never be refreshed/recreated.
        await query(`UPDATE multitable_batch_push_groups SET records=$2::jsonb,error_code=NULL,updated_at=now()
          WHERE id=$1 AND instance_id IS NULL`, [group.id, JSON.stringify(group.records.map(record => ({ id: record.id, version: versions.get(record.id) })))])
        return present(await loadPlan(query, loaded.plan.id, access))
      })
      return res.json({ ok: true, data })
    } catch (error) { return failure(res, error) }
  })

  router.get('/batch-push-context/:instanceId', async (req, res) => {
    try {
      const requestAccess = await actor(req)
      const data = await poolManager.get().transaction(async ({ query }) => {
        await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
        const access = await loadDatabaseFreshRecoveryAccess(query, requestAccess.userId!, requestAccess)
        if (!access.userId || (!access.isAdminRole && !hasPermission(access.permissions, 'approvals:read'))) denied()
        if (!(await canReadApprovalInstance({ query }, access.userId!, req.params.instanceId, access))) missing()
        const group = await resultGroup(query, req.params.instanceId)
        if (!group) return null
        if (!await isSheetInsideFence(query, group.sheet_id, access)) missing()
        const hasPosts = !!group.handler_results?.posts?.length
        if (hasPosts) await verifyPostTenant(query, req.params.instanceId, requestAccess)
        const ids = group.records.map(record => record.id)
        const invisible = hasPosts && !access.isAdminRole && await loadRowLevelReadDenyEnabled(query, group.sheet_id)
          ? await loadDeniedRecordIds(query, group.sheet_id, access.userId, ids) : new Set<string>()
        const readableIds = ids.filter(id => !invisible.has(id))
        const source = await loadBatchSources(query, requestAccess, group.sheet_id, readableIds, false, true)
        const { deletedCount } = source
        const visible = { ...group, records: source.rows }
        const round = access.isAdminRole || hasPermission(access.permissions, 'approvals:act')
          ? await activeResultRound(query, req.params.instanceId, requestAccess) : null
        const post = round && postFor(group, round.nodeKey, access.userId)
        const sourceActive = !post || await postSourceActive(query, group.sheet_id, source.access, source.rows.map(row => row.id))
        if (hasPosts && !post) await linkedProject(query, group.sheet_id, source.access, 'manage')
        if (round && group.handler_results?.posts?.some(item => item.nodeKey === round.nodeKey) && !post) denied()
        // Finishing a task or losing act permission must not broaden the former handler's view.
        const posts = group.handler_results?.posts ?? []
        const own = posts.filter(item => item.userId === access.userId)
        const viewPost = post || (!round && group.actor_id !== access.userId && own.length
          ? { ...own[0], fields: own.flatMap(item => item.fields) } : null)
        const scoped = { ...visible, result_fields: viewPost?.fields ?? (round ? effectiveBatchResultFields(group, round.nodeKey)
          : [...new Map(allBatchResultFields(group).map(field => [field.id, field])).values()]) }
        let handling = null
        let readable = source.fields
        if (scoped.result_fields.length || round?.independent) {
          const authority = await resultAuthority(req, query, scoped, visible.records.map(row => row.id))
          readable = source.fields.filter(field => authority.ctx.readableEchoFieldIds.has(field.id))
          const saved = round && !round.independent ? (await query('SELECT DISTINCT record_id FROM multitable_batch_results WHERE group_id=$1 AND node_key=$2 AND entry_epoch=$3', [group.id, round.nodeKey, round.entryEpoch])).rows as Array<{ record_id: string }> : []
          const savedIds = new Set(saved.map(row => row.record_id))
          const progress = round?.independent
            ? await personalBatchResults(query, visible, readable, round.nodeKey, round.entryEpoch, access.userId!)
            : { savedRecordIds: source.rows.map(row => row.id).filter(id => savedIds.has(id)) }
          const fields = authority.ctx.readableEchoFields.filter(field => scoped.result_fields.some(result => result.id === field.id && result.type === field.type))
          // A rule that hides a record outlives it, so ask whether one of the hidden records still exists.
          const hiddenLive = !!post && invisible.size > 0
            && (await query('SELECT 1 FROM meta_records WHERE sheet_id=$1 AND id=ANY($2::text[]) LIMIT 1', [group.sheet_id, [...invisible]])).rows.length > 0
          const writeDenied = (source.rows.length > 0 && !authority.editable.length)
            || (post && (!sourceActive || hiddenLive || authority.editable.length !== source.rows.length))
          handling = { fields,
            requiredFieldIds: scoped.result_fields.filter(field => field.required && fields.some(current => current.id === field.id)).map(field => field.id),
            round: round ? { nodeKey: round.nodeKey, entryEpoch: round.entryEpoch } : null, editableRecordIds: round ? authority.editable : [], ...progress,
            blockedReason: round && !authority.fieldsWritable ? 'result_fields_unavailable' : round && writeDenied ? 'source_write_denied' : null }
        }
        const progress = hasPosts ? (await batchPostSummaries(query, [req.params.instanceId], access.userId, access)).get(req.params.instanceId) : undefined
        const independentResults = viewPost ? [] : await completedBatchResults(query, req.params.instanceId, visible, readable)
        const scope = viewPost ? postSource(viewPost, posts, readable, source.rows) : source
        // A post handler fills the batch from their own page, so they get no link to the whole table.
        const view = viewPost ? null : await sourceView(query, group.sheet_id, source.access)
        // Also at a later ordinary step: the link would be refused. The hidden columns still apply to this page.
        const linkedView = view && !deletedCount && !(await readsAsPostHandler(query, req.params.instanceId, access.userId!, group.actor_id, posts)) ? view : null
        const shown = (ids: string[]) => ids.filter(id => scope.fields.some(field => field.id === id))
        const hiddenFieldIds = shown(view?.hiddenFieldIds ?? [])
        const grouping = (await query('SELECT group_field_ids AS ids FROM multitable_batch_pushes WHERE id=$1', [group.push_id])).rows[0] as { ids: string[] } | undefined
        const groupFieldIds = shown(grouping?.ids ?? [])
        // Nothing can be filled at an approval step, whoever is looking. Parallel branches have no single current step.
        const approvalStep = (await query(`SELECT 1 FROM approval_instances i JOIN approval_published_definitions d ON d.id=i.published_definition_id
          WHERE i.id=$1 AND i.status='pending'
            AND d.runtime_graph->'nodes' @> jsonb_build_array(jsonb_build_object('key',i.current_node_key,'type','approval'))`, [req.params.instanceId])).rows.length > 0
        return { groupId: group.id, sheetId: group.sheet_id, ...(linkedView ? { viewId: linkedView.id } : {}),
          ...(deletedCount ? { deletedCount } : {}),
          ...(hasPosts && !viewPost ? { labelFieldIds: batchLabelFields(scope.fields, posts).map(field => field.id) } : {}),
          ...(hiddenFieldIds.length ? { hiddenFieldIds } : {}), ...(groupFieldIds.length ? { groupFieldIds } : {}),
          ...(approvalStep ? { approvalStep } : {}),
          fields: scope.fields, rows: scope.rows, handling,
          ...(progress ? { postProgress: progress.postProgress } : {}),
          ...(independentResults.length ? { independentResults } : {}),
          changedRecordIds: source.rows.filter(row => group.records.find(record => record.id === row.id)?.version !== row.version).map(row => row.id) }
      })
      return res.json({ ok: true, data })
    } catch (error) { return failure(res, error) }
  })
  return router
}
