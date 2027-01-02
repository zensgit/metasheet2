import type { Request } from 'express'
import { authService } from '../auth/AuthService'
import type { pool } from '../db/pg'
import { evaluateRequestGuard } from '../rbac/rbac'
import { strictGuardLookups } from '../rbac/strict-guard-lookups'
import { validateStrictSession } from '../rbac/strict-principal'
import type { ApprovalNodeConfig, FormSchema, RuntimeGraph } from '../types/approval-product'
import { ServiceError } from './ApprovalBridgeService'
import { validateApprovalFormData } from './ApprovalGraphExecutor'
import { effectiveCommentRequired, nodeOperationPolicyAt } from './approval-effective-node-operations'
import { canReadApprovalInstance } from './approval-instance-readability'
import { lockRecordLinkActorAuthorityRowsOnQuery } from './approval-record-link-txn-auth'
import type { InboxDecisionBinding } from './inbox-decision-input'

export type InboxSession = { orgId: string, token: string }
type DecisionRow = {
  title: string
  status: string
  version: number
  definitionId: string
  nodeKey: string
  graph: RuntimeGraph
  schema: FormSchema
  form: Record<string, unknown>
  policy: Record<string, unknown>
}

function directSeat(config: ApprovalNodeConfig, userId: string, fromSource: boolean): boolean {
  if ((config.approvalMode !== undefined && config.approvalMode !== 'single')
    || (config.approvalType !== undefined && config.approvalType !== 'manual')
    || config.approvalThreshold !== undefined || config.signaturePolicy?.required
    || config.fieldPermissions?.some(field => field.access !== 'readonly')) return false
  const { assigneeType, assigneeIds, assigneeSources } = config
  if (!fromSource) {
    return !assigneeSources && assigneeType === 'user' && assigneeIds?.length === 1 && assigneeIds[0] === userId
  }
  const source = assigneeSources?.[0]
  return !assigneeIds && !assigneeType && assigneeSources?.length === 1 && source?.kind === 'static_user'
    && source.userIds.length === 1 && source.userIds[0] === userId
}

function unavailable(): never {
  throw new ServiceError('Approval not found', 404, 'APPROVAL_NOT_FOUND')
}

function stale(): never {
  throw new ServiceError('Decision changed', 409, 'APPROVAL_DECISION_CHANGED')
}

export async function assertInboxAccess(
  client: { query: typeof pool.query },
  userId: string,
  { orgId, token }: InboxSession,
  locked = false,
) {
  const query = (sql: string, params?: unknown[]) => client.query(sql, params)
  if (locked) await lockRecordLinkActorAuthorityRowsOnQuery(query, userId)
  const lookups = strictGuardLookups(query)
  // Membership lookup may wait for a row lock. Read session revocations after that wait.
  if (!orgId || await authService.resolveSessionTenantId(userId, orgId, client) !== orgId
    || !await validateStrictSession(query, token, userId)
    || !await evaluateRequestGuard(
      { user: { id: userId, permissions: await lookups.listPermissions(userId) } } as Request,
      'all', ['approvals:read', 'approvals:act'], lookups,
    )) {
    throw new ServiceError('Access denied', 403, 'APPROVAL_FORBIDDEN')
  }
}

// Submission enters here with the instance locked in dispatchAction, for both approve and reject.
export async function readInboxDecision(
  client: { query: typeof pool.query },
  id: string,
  userId: string,
  session: InboxSession,
  expected?: InboxDecisionBinding,
) {
  if (expected) {
    // A blocked submit must observe revocations committed while waiting for the seat.
    await client.query('SELECT id FROM approval_assignments WHERE instance_id = $1 AND is_active FOR UPDATE', [id])
  }
  await assertInboxAccess(client, userId, session, !!expected)
  const { orgId } = session
  const { rows: [row] } = await client.query<DecisionRow>(
    `SELECT i.title, i.status, i.version, i.current_node_key AS "nodeKey", d.id AS "definitionId",
            d.runtime_graph AS graph, v.form_schema AS schema, i.form_snapshot AS form, i.policy_snapshot AS policy
       FROM approval_instances i
       JOIN approval_published_definitions d ON d.id = i.published_definition_id AND d.template_id = i.template_id
       JOIN approval_template_versions v ON v.id = i.template_version_id AND v.id = d.template_version_id AND v.template_id = i.template_id
      WHERE i.id = $1 AND i.org_id = $2 AND i.source_system = 'platform' AND i.external_approval_id IS NULL
        AND i.workflow_key = 'approval-product-template' AND i.policy_snapshot->>'sourceOfTruth' = 'platform'
        AND i.metadata = jsonb_build_object('templateKey', i.business_key)
        AND i.subject_snapshot = jsonb_build_object('templateId', i.template_id, 'templateKey', i.business_key)
        AND NOT EXISTS (
          SELECT 1 FROM multitable_record_approval_submissions
           WHERE approval_instance_id = i.id OR (status = 'creating' AND template_id = i.template_id::text)
        )
        AND NOT EXISTS (
          SELECT 1 FROM multitable_automation_approval_bridges
           WHERE approval_instance_id = i.id OR (status = 'creating' AND approval_template_id = i.template_id::text)
        )
        AND NOT EXISTS (
          SELECT 1 FROM automation_rules WHERE enabled AND trigger_type IN ('approval.completed', 'approval.task_created')
            AND trigger_config->>'templateId' = i.template_id::text
        )
        AND NOT EXISTS (SELECT 1 FROM approval_attachments WHERE instance_id = i.id AND status = 'bound')`,
    [id, orgId],
  )
  if (!row || !await canReadApprovalInstance(client, userId, id, { authenticatedTenantId: orgId })) unavailable()
  const { title, version, definitionId, nodeKey, graph, schema, form } = row
  if (expected && (expected.version !== version || expected.definitionId !== definitionId || expected.nodeKey !== nodeKey)) stale()
  if (row.status !== 'pending' || !title?.trim() || !nodeKey || !Array.isArray(graph?.nodes)
    || graph.policy?.autoApproval || graph.nodes.some(node =>
      node.type === 'parallel' || (node.type === 'approval' && (
        'autoApprovalPolicy' in node.config || ('approvalType' in node.config && node.config.approvalType !== 'manual')
      )))
    || !Array.isArray(schema?.fields) || !form || schema.amountConsistencyCheck
    || Object.keys(form).some(key => !schema.fields.some(field => field.id === key))
    || schema.fields.some(field => field.columns || field.visibilityRule || field.simpleWorkflowStage === 'handling'
      || (field.props && Object.keys(field.props).length) || !['text', 'textarea', 'number', 'date', 'datetime', 'select', 'multi-select', 'user', 'department'].includes(field.type))
    || validateApprovalFormData(schema, form).length) unavailable()
  const nodes = graph.nodes.filter(node => node.key === nodeKey)
  if (nodes.length !== 1 || nodes[0].type !== 'approval' || !nodes[0].config) unavailable()

  const { rows: seats } = await client.query<{ id: string, epoch: string | number, eligible: boolean, sourced: boolean }>(
    `SELECT a.id, a.entry_epoch AS epoch, a.metadata <> '{}'::jsonb AS sourced,
            a.assignment_type = 'user' AND a.assignee_id = $2 AND a.node_key = $3
            AND a.entry_epoch = i.node_activation_seq
            AND a.metadata IN ('{}'::jsonb, '{"resolvedFrom":{"kind":"static_user","sourceIndex":0}}'::jsonb) AS eligible
       FROM approval_assignments a JOIN approval_instances i ON i.id = a.instance_id
      WHERE a.instance_id = $1 AND a.is_active`,
    [id, userId, nodeKey],
  )
  const seat = seats[0]
  if (seats.length !== 1 || !seat.eligible || !directSeat(nodes[0].config as ApprovalNodeConfig, userId, seat.sourced)) unavailable()
  const entryEpoch = Number(seat.epoch)
  if (!Number.isSafeInteger(entryEpoch) || entryEpoch < 1) unavailable()
  if (expected && (expected.entryEpoch !== entryEpoch || expected.assignmentId !== seat.id)) stale()
  return {
    title,
    commentRequired: effectiveCommentRequired(nodeOperationPolicyAt(graph, nodeKey), row.policy),
    expected: { version, definitionId, nodeKey, entryEpoch, assignmentId: seat.id },
  }
}
