import { randomUUID } from 'node:crypto'
import { ApprovalProductService } from '../services/ApprovalProductService'
import type { QueryFn } from './record-write-service'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { actingForSheet, approvalTemplateOrgCondition, isSheetInsideFence } from '../org/object-org'
import { assertSheetLiveForUpdate, SheetNotLiveError } from './sheet-liveness'
import { loadAuthorizedApprovalActor } from './automation-approval-bridge-service'
import { lookupTemplateValue, renderAutomationTemplate } from './automation-executor'
import { HandoffRefusal, missing, ofActiveOrganizationSql } from './stock-preparation-row-handoff'

export interface HandoffCompletionCc {
  templateId: string
  formDataMapping?: Record<string, string>
}

export interface HandoffEntryFlow extends HandoffCompletionCc {
  releaseOn: 'handler_completed' | 'human_approved'
  nodeKey: string
}

type Phase = 'entry' | 'completion_cc'
type FlowStatus = 'creating' | 'pending' | 'released' | 'returned' | 'blocked' | 'completed'
export interface HandoffFlowView {
  id: string
  phase: Phase
  attemptNo: number
  templateId: string
  releaseOn: HandoffEntryFlow['releaseOn'] | null
  nodeKey: string | null
  status: FlowStatus
  instanceId: string | null
  errorCode: string | null
}
export interface HandoffFlowContext extends HandoffFlowView {
  batchId: string
  actorId: string
  evidenceActorId?: string
  tenantId: string
  sheetId: string
  projectNo: string
  templateVersionId: string
  publishedDefinitionId: string
}
export interface HandoffFlowDeps {
  query: QueryFn
  transaction: (work: (q: QueryFn) => Promise<void>) => Promise<void>
  authorize: (q: QueryFn, flow: HandoffFlowContext) => Promise<void>
  release: (q: QueryFn, flow: HandoffFlowContext) => Promise<void>
}

function isEntryConfig(config: HandoffCompletionCc): config is HandoffEntryFlow {
  return 'releaseOn' in config && 'nodeKey' in config
}

interface StoredFlow {
  id: string
  batch_id: string
  actor_id: string
  phase: Phase
  attempt_no: number
  config: HandoffCompletionCc | HandoffEntryFlow
  template_id: string
  template_version_id: string
  published_definition_id: string
  instance_id: string | null
  status: FlowStatus
  error_code: string | null
  sheet_id: string
  view_id: string
  tenant_id: string
  project_no: string
}

const flowSource = `SELECT f.*, b.sheet_id,b.view_id,b.tenant_id,b.project_no FROM stock_prep_row_handoff_flows f
  JOIN stock_prep_row_handoffs b ON b.id=f.batch_id WHERE b.project_sealed_at IS NULL`

function view(flow: StoredFlow): HandoffFlowView {
  const entry = isEntryConfig(flow.config) ? flow.config : null
  return {
    id: flow.id,
    phase: flow.phase,
    attemptNo: flow.attempt_no,
    templateId: flow.template_id,
    releaseOn: entry?.releaseOn ?? null,
    nodeKey: entry?.nodeKey ?? null,
    status: flow.status,
    instanceId: flow.instance_id,
    errorCode: flow.error_code,
  }
}

function context(flow: StoredFlow): HandoffFlowContext {
  return {
    ...view(flow),
    batchId: flow.batch_id,
    actorId: flow.actor_id,
    tenantId: flow.tenant_id,
    sheetId: flow.sheet_id,
    projectNo: flow.project_no,
    templateVersionId: flow.template_version_id,
    publishedDefinitionId: flow.published_definition_id,
  }
}

export async function readHandoffFlows(q: QueryFn, batchId: string) {
  const result = await q(
    `SELECT DISTINCT ON (phase) * FROM (
    ${flowSource} AND f.batch_id=$1) selected ORDER BY phase,attempt_no DESC`,
    [batchId],
  )
  const flows = (result.rows as StoredFlow[]).map(view)
  return {
    entry: flows.find((flow) => flow.phase === 'entry') ?? null,
    completionCc: flows.find((flow) => flow.phase === 'completion_cc') ?? null,
  }
}

const terminalApprovalStatuses = ['approved', 'rejected', 'revoked', 'cancelled']

async function readBoundApprovalStatus(q: QueryFn, instanceId: string) {
  const instance = (await q('SELECT status FROM approval_instances WHERE id=$1', [instanceId]))
    .rows[0] as { status: string } | undefined
  return instance?.status
}

export async function canWithdrawUnreleasedHandoff(q: QueryFn, entry: HandoffFlowView | null) {
  if (entry?.status === 'returned') return true
  if (entry?.status !== 'blocked') return false
  if (!entry.instanceId) return true
  const status = await readBoundApprovalStatus(q, entry.instanceId)
  return !!status && terminalApprovalStatuses.includes(status)
}

function refuse(code: string, message: string): never {
  throw new HandoffRefusal(409, code, message)
}

type EnqueueInput = {
  batchId: string
  actorId: string
  phase: Phase
  config?: HandoffCompletionCc | HandoffEntryFlow
  retryOf?: string
}

/** Called on the business transaction, after it has locked the sheet and fixed the item order. */
export async function enqueueHandoffFlow(q: QueryFn, input: EnqueueInput): Promise<string> {
  const batch = (
    await q(
      `SELECT sheet_id,view_id,project_no FROM stock_prep_row_handoffs
    WHERE id=$1 AND project_sealed_at IS NULL FOR UPDATE`,
      [input.batchId],
    )
  ).rows[0] as { sheet_id: string; view_id: string; project_no: string } | undefined
  if (!batch) refuse('HANDOFF_FLOW_BATCH_UNAVAILABLE', '交接清单已不可用')
  const previous = (
    await q(
      `${flowSource} AND f.batch_id=$1 AND f.phase=$2
    ORDER BY f.attempt_no DESC LIMIT 1 FOR UPDATE OF f`,
      [input.batchId, input.phase],
    )
  ).rows[0] as StoredFlow | undefined
  if (previous) {
    if (!input.retryOf) return previous.id
    if (input.retryOf !== previous.id || !['returned', 'blocked'].includes(previous.status))
      refuse('HANDOFF_FLOW_RETRY_CONFLICT', '流程状态已改变，请刷新后重试')
    // A permission failure after binding can be retried on the same still-running instance.
    if (previous.instance_id) {
      if (input.phase === 'completion_cc') refuse('HANDOFF_FLOW_RETRY_CONFLICT', '完工抄送已生成')
      const status = await readBoundApprovalStatus(q, previous.instance_id)
      if (
        previous.status === 'blocked' &&
        (status === 'pending' || (status === 'approved' && previous.error_code === 'FORBIDDEN'))
      ) {
        await q(
          "UPDATE stock_prep_row_handoff_flows SET status='pending',error_code=NULL,next_check_at=now(),changed_at=now() WHERE id=$1",
          [previous.id],
        )
        return previous.id
      }
      if (!status || !terminalApprovalStatuses.includes(status))
        refuse('HANDOFF_FLOW_RETRY_CONFLICT', '原流程尚未结束，不能重新发起')
    }
  } else if (input.retryOf) refuse('HANDOFF_FLOW_RETRY_CONFLICT', '原流程不存在，请刷新后重试')

  const config = input.config
  if (!config || (input.phase === 'entry') !== isEntryConfig(config))
    refuse('HANDOFF_FLOW_CONFIG_INVALID', '请核对交接流程策略')
  const params: unknown[] = [config.templateId]
  const inOrganization = approvalTemplateOrgCondition(await actingForSheet(q, batch.sheet_id), params)
  const definition = (
    await q(
      `SELECT pd.id,pd.template_version_id,pd.runtime_graph,v.form_schema FROM approval_templates t
      JOIN approval_template_versions v ON v.id=t.active_version_id
      JOIN approval_published_definitions pd ON pd.template_id=t.id AND pd.template_version_id=t.active_version_id
      WHERE t.id=$1 AND t.status='published' AND pd.is_active${inOrganization}`,
      params,
    )
  ).rows[0] as
    | {
        id: string
        template_version_id: string
        runtime_graph: { nodes: { key: string; type: string }[] }
        form_schema: { fields: { id: string }[] }
      }
    | undefined

  const nodes = definition?.runtime_graph.nodes ?? []
  const validGraph = isEntryConfig(config)
    ? nodes.some(
        (node) =>
          node.key === config.nodeKey &&
          node.type === (config.releaseOn === 'human_approved' ? 'approval' : 'handler'),
      )
    : nodes.some((node) => node.type === 'cc') &&
      nodes.every((node) => ['start', 'cc', 'end'].includes(node.type))
  const knownFields = new Set(definition?.form_schema?.fields?.map((field) => field.id) ?? [])
  const unknownMapping = Object.keys(config.formDataMapping ?? {}).some((id) => !knownFields.has(id))
  const issue = !definition
    ? 'HANDOFF_FLOW_TEMPLATE_UNAVAILABLE'
    : !validGraph
      ? 'HANDOFF_FLOW_TEMPLATE_MISMATCH'
      : unknownMapping
        ? 'HANDOFF_FLOW_FORM_MAPPING_INVALID'
        : null
  if (issue && input.phase === 'entry') refuse(issue, '请核对已发布模板与本次放行节点的类型')

  const formData = await buildHandoffFormData(q, input.batchId, batch, config)
  const id = randomUUID()
  // An obsolete CC template must not undo the last handler's committed business completion.
  await q(
    `INSERT INTO stock_prep_row_handoff_flows
    (id,batch_id,actor_id,phase,attempt_no,config,form_data,template_id,template_version_id,published_definition_id,status,error_code)
    VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,$11,$12)`,
    [
      id,
      input.batchId,
      previous?.actor_id ?? input.actorId,
      input.phase,
      (previous?.attempt_no ?? 0) + 1,
      JSON.stringify(config),
      JSON.stringify(formData),
      config.templateId,
      definition?.template_version_id ?? null,
      definition?.id ?? null,
      issue ? 'blocked' : 'creating',
      issue,
    ],
  )
  return id
}

async function buildHandoffFormData(
  q: QueryFn,
  batchId: string,
  batch: { sheet_id: string; view_id: string; project_no: string },
  config: HandoffCompletionCc,
) {
  const { rows } = await q('SELECT count(*)::int AS count FROM stock_prep_row_handoff_items WHERE batch_id=$1', [batchId])
  const count = (rows[0] as { count: number }).count
  const data = {
    batch: {
      id: batchId,
      projectNo: batch.project_no,
      recordCount: count,
      summary: `${count} 项物料`,
      url: `/multitable/${encodeURIComponent(batch.sheet_id)}/${encodeURIComponent(batch.view_id)}?stockPrepHandoff=${batchId}`,
    },
  }
  return Object.fromEntries(
    Object.entries(config.formDataMapping ?? {}).map(([fieldId, expression]) => [
      fieldId,
      expression.includes('{{')
        ? renderAutomationTemplate(expression, data)
        : (lookupTemplateValue(expression, data) ?? ''),
    ]),
  )
}

async function lockFlow(q: QueryFn, candidate: StoredFlow): Promise<StoredFlow | undefined> {
  if (!await isSheetInsideFence(q, candidate.sheet_id, { actingOrgId: candidate.tenant_id })) missing()
  await assertSheetLiveForUpdate(q, candidate.sheet_id)
  await q('SELECT id FROM stock_prep_row_handoffs WHERE id=$1 AND project_sealed_at IS NULL FOR UPDATE', [
    candidate.batch_id,
  ])
  return (await q(`${flowSource} AND f.id=$1 FOR UPDATE OF f`, [candidate.id])).rows[0] as
    | StoredFlow
    | undefined
}

class ConcurrentFlowChange extends Error {}

async function createBoundFlow(deps: HandoffFlowDeps, flow: StoredFlow) {
  const actor = {
    ...await loadAuthorizedApprovalActor(flow.actor_id),
    ...(isMultiOrgStrict() ? { actingOrgId: flow.tenant_id } : {}),
  }
  const product = new ApprovalProductService()
  // Re-render here as well so a queued attempt from an older package cannot publish material IDs.
  const formData = await buildHandoffFormData(deps.query, flow.batch_id, flow, flow.config)
  await product.createApproval({ templateId: flow.template_id, formData }, actor, {
    stockPreparationHandoffId: flow.batch_id,
    stockPreparationFlowId: flow.id,
    async lock(q) {
      const locked = await lockFlow(q, flow)
      if (!locked || locked.instance_id || locked.status !== 'creating') throw new ConcurrentFlowChange()
      await deps.authorize(q, context(locked))
    },
    async bind(q, created) {
      if (created.orgId !== flow.tenant_id) refuse('HANDOFF_FLOW_TENANT_MISMATCH', '申请人的组织与项目不一致')
      if (
        created.templateVersionId !== flow.template_version_id ||
        created.publishedDefinitionId !== flow.published_definition_id
      )
        refuse('HANDOFF_FLOW_TEMPLATE_CHANGED', '模板已重新发布，请核对并重试')
      const invalidPrincipal = await q(
        `WITH targets(kind,id) AS (
        SELECT assignment_type,assignee_id FROM approval_assignments WHERE instance_id=$1 AND is_active
        UNION SELECT metadata->>'targetType',metadata->>'targetId' FROM approval_records WHERE instance_id=$1 AND action='cc'
      ) SELECT 1 FROM targets t WHERE NOT stock_prep_handoff_recipient_in_org(t.kind,t.id,$2) LIMIT 1`,
        [created.instanceId, flow.tenant_id],
      )
      if (invalidPrincipal.rows.length)
        refuse('HANDOFF_FLOW_RECIPIENT_UNAVAILABLE', '流程收件人或办理岗位不在本项目组织内')
      if (flow.phase === 'completion_cc') {
        const receipts = await q(
          `SELECT id FROM approval_records WHERE instance_id=$1 AND action='cc' LIMIT 1`,
          [created.instanceId],
        )
        if (!receipts.rows.length) refuse('HANDOFF_FLOW_NO_CC_RECIPIENT', '抄送流程没有有效收件人')
      }
      await q(
        `UPDATE stock_prep_row_handoff_flows SET instance_id=$2,status=$3,error_code=NULL,changed_at=now(),next_check_at=now()
        WHERE id=$1`,
        [flow.id, created.instanceId, flow.phase === 'completion_cc' ? 'completed' : 'pending'],
      )
    },
  })
}

/** A final vote differs from partial votes and after-sign. Handler dedup may close a node by
 * reference to an actual handler submission on the same instance and in the same effective round. */
async function readNodeEvidence(q: QueryFn, flow: StoredFlow) {
  const config = flow.config as HandoffEntryFlow
  const action = config.releaseOn === 'human_approved' ? 'approve' : 'handle'
  const result = await q(
    `WITH bounds AS (
    SELECT COALESCE((SELECT MAX(audit_record_id) FROM approval_form_field_revisions WHERE instance_id=$1),0) edit,
      COALESCE((SELECT MAX(to_version) FROM approval_records WHERE instance_id=$1 AND
        (action='return' OR (action='jump' AND metadata->>'backwardReentry'='true'))),0) reentry,
      (SELECT MAX(entry_epoch) FROM approval_assignments WHERE instance_id=$1 AND node_key=$2) last_epoch
  ) SELECT r.id,CASE WHEN r.metadata->>'autoHandled'='true' THEN source.actor_id ELSE r.actor_id END AS actor_id
    FROM approval_records r CROSS JOIN bounds b
    LEFT JOIN approval_records source ON source.instance_id=r.instance_id AND source.id::text=r.metadata->'matchedAgainst'->>'recordId'
      AND source.action='handle' AND source.metadata->>'nodeKey'=r.metadata->'matchedAgainst'->>'nodeKey'
      AND COALESCE(source.metadata->>'autoHandled','false')='false' AND source.actor_id <> 'system' AND source.actor_id NOT LIKE 'system:%'
      AND source.id < r.id AND source.id >= b.edit AND source.to_version >= b.reentry
    WHERE r.instance_id=$1 AND r.action=$3 AND r.metadata->>'nodeKey'=$2
      AND r.metadata->>'aggregateComplete'='true' AND COALESCE(r.metadata->>'addSignAfter','false')='false'
      AND r.to_version >= b.reentry AND ((r.action='approve' AND r.id>b.edit) OR (r.action='handle' AND r.id>=b.edit))
      AND (b.last_epoch IS NULL OR (r.metadata->>'nodeEntryEpoch')::bigint>=b.last_epoch)
      AND COALESCE(r.metadata->>'autoApproved','false')='false'
      AND ((COALESCE(r.metadata->>'autoHandled','false')='false' AND r.actor_id <> 'system' AND r.actor_id NOT LIKE 'system:%')
        OR (r.action='handle' AND r.metadata->>'autoHandled'='true' AND source.id IS NOT NULL))
    ORDER BY r.id DESC LIMIT 1`,
    [flow.instance_id, config.nodeKey, action],
  )
  return result.rows[0] as { id: string; actor_id: string } | undefined
}

async function applyNodeResult(deps: HandoffFlowDeps, candidate: StoredFlow) {
  await deps.transaction(async (q) => {
    const flow = await lockFlow(q, candidate)
    if (!flow || flow.status !== 'pending' || !flow.instance_id) return
    const instance = (
      await q(
        `SELECT status FROM approval_instances WHERE id=$1 AND org_id=$2
      AND template_id=$3 AND template_version_id=$4 AND published_definition_id=$5 FOR SHARE`,
        [
          flow.instance_id,
          flow.tenant_id,
          flow.template_id,
          flow.template_version_id,
          flow.published_definition_id,
        ],
      )
    ).rows[0] as { status: string } | undefined
    if (!instance) refuse('HANDOFF_FLOW_BINDING_MISMATCH', '无法核对已绑定的流程')
    if (['rejected', 'revoked', 'cancelled'].includes(instance.status)) {
      await q(
        "UPDATE stock_prep_row_handoff_flows SET status='returned',error_code=$2,changed_at=now() WHERE id=$1",
        [flow.id, `HANDOFF_FLOW_${instance.status.toUpperCase()}`],
      )
      return
    }
    const evidence = await readNodeEvidence(q, flow)
    if (!evidence) {
      if (instance.status === 'approved')
        refuse('HANDOFF_FLOW_NO_NODE_EVIDENCE', '本流程结束时没有指定节点的有效办理记录')
      await q(
        "UPDATE stock_prep_row_handoff_flows SET next_check_at=now()+interval '10 seconds' WHERE id=$1",
        [flow.id],
      )
      return
    }
    const authorizedFlow = {
      ...context(flow),
      evidenceActorId: evidence.actor_id,
    }
    await deps.authorize(q, authorizedFlow)
    await deps.release(q, authorizedFlow)
    await q(
      "UPDATE stock_prep_row_handoff_flows SET status='released',evidence_record_id=$2,error_code=NULL,changed_at=now() WHERE id=$1",
      [flow.id, evidence.id],
    )
  })
}

async function retryOrBlock(q: QueryFn, flow: StoredFlow, err: unknown) {
  if (err instanceof ConcurrentFlowChange) return
  const failure = err as {
    status?: number
    statusCode?: number
    code?: string
  }
  const status = failure?.statusCode ?? failure?.status
  const definitive = (typeof status === 'number' && status >= 400 && status < 500)
    || (isMultiOrgStrict() && err instanceof SheetNotLiveError)
  const code =
    typeof failure?.code === 'string' && /^[A-Z0-9_]{2,96}$/.test(failure.code)
      ? failure.code
      : 'HANDOFF_FLOW_RETRY_LATER'
  // Post-commit exceptions and competing workers must never overwrite an already-bound instance.
  await q(
    `UPDATE stock_prep_row_handoff_flows SET status=CASE WHEN $3 THEN 'blocked' ELSE status END,
    error_code=$4,changed_at=now(),next_check_at=now()+interval '30 seconds'
    WHERE id=$1 AND status=$2 AND instance_id IS NOT DISTINCT FROM $5::text`,
    [flow.id, flow.status, definitive, code, flow.instance_id],
  )
}

export async function reconcileHandoffFlows(deps: HandoffFlowDeps, flowId?: string): Promise<void> {
  const candidates = await deps.query(
    `${flowSource} AND f.status IN ('creating','pending')${ofActiveOrganizationSql('b')}
    ${flowId ? 'AND f.id=$1' : 'AND f.next_check_at<=now()'}
    ORDER BY f.next_check_at,f.id LIMIT 20`,
    flowId ? [flowId] : [],
  )
  for (const flow of candidates.rows as StoredFlow[]) {
    try {
      if (flow.status === 'creating') await createBoundFlow(deps, flow)
      else await applyNodeResult(deps, flow)
    } catch (err) {
      await retryOrBlock(deps.query, flow, err)
    }
  }
}

export function startHandoffFlowRecovery(deps: HandoffFlowDeps, report: (err: unknown) => void) {
  let running: Promise<void> | undefined
  const tick = () => {
    if (!running)
      running = reconcileHandoffFlows(deps)
        .catch(report)
        .finally(() => {
          running = undefined
        })
  }
  const timer = setInterval(tick, 5_000)
  timer.unref()
  tick()
  return async () => {
    clearInterval(timer)
    await running
  }
}
