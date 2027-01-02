import { userHasApprovalsWriteOnQuery } from '../services/approval-record-link-txn-auth'
import { readBatchApprovalChoice } from './automation-batch-approval'
import { parseMergeApproval } from './automation-batch-config'
import type { AutomationDeps } from './automation-executor'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { actingForSheet } from '../org/object-org'
import { memberOrgOfSheet } from '../org/org-membership'
import { BatchPushError, BatchStaleError, type BatchQuery } from './batch-push'
import { evaluateWebhookOwnerSheetAccess } from './webhook-delivery-authority'

interface ApprovalClaim {
  id: string
  sheet_id: string
  rule_id: string
  lease_token: string
  exhausted: boolean
}

type Owned = { approval_plan_id: string; reason: string | null }
type Stop = { status: 'failed' | 'cancelled'; reason: string; retry?: boolean }

async function lockApproval(query: BatchQuery, batch: ApprovalClaim) {
  return (await query(`SELECT approval_plan_id,reason FROM meta_automation_batches
    WHERE id=$1 AND lease_token=$2 AND status='sending' AND lease_until>clock_timestamp()
      AND action_type='start_approval' FOR UPDATE`, [batch.id, batch.lease_token])).rows[0] as Owned | undefined
}

async function renewApproval(query: BatchQuery, batch: ApprovalClaim) {
  const renewed = await query(`UPDATE meta_automation_batches SET lease_until=clock_timestamp()+interval '90 seconds'
    WHERE id=$1 AND lease_token=$2 AND status='sending' AND lease_until>clock_timestamp() RETURNING id`,
  [batch.id, batch.lease_token])
  if (!renewed.rows.length) throw new BatchPushError(409, 'BATCH_BUSY', '批次正在由其他进程处理')
}

// The binding is the receipt. Read it after locking the batch, in a new statement
// so even a commit we waited for is visible. The binding transaction takes this
// same lock in guard(), and cannot proceed with a stolen/finished lease.
async function recover(query: BatchQuery, batch: ApprovalClaim, owned: Owned) {
  const bound = (await query(`SELECT g.instance_id FROM multitable_batch_pushes p
    JOIN multitable_batch_push_groups g ON g.push_id=p.id
    WHERE p.id=$1 AND p.sheet_id=$2 AND p.workflow_config @> '{"automationOwned":true}'::jsonb
      AND g.position=0 AND g.instance_id IS NOT NULL`,
  [owned.approval_plan_id, batch.sheet_id])).rows[0] as { instance_id: string } | undefined
  if (!bound) return false
  await query(`UPDATE meta_automation_batches SET status='sent',approval_instance_id=$2,
    sent_count=1,failed_count=0,reason=NULL,lease_token=NULL,lease_until=NULL,next_attempt_at=NULL,
    finished_at=statement_timestamp(),purge_at=statement_timestamp()+interval '90 days'
    WHERE id=$1`, [batch.id, bound.instance_id])
  return true
}

async function stop(query: BatchQuery, id: string, outcome: Stop, delay?: number) {
  const seconds = outcome.retry ? delay : undefined
  if (seconds === undefined) {
    // The locked batch keeps its reserved UUID even when the draft is gone.
    await query(`WITH draft AS (
        SELECT p.id FROM meta_automation_batches b JOIN multitable_batch_pushes p
          ON p.id=b.approval_plan_id AND p.sheet_id=b.sheet_id
        WHERE b.id=$1 AND p.workflow_config @> '{"automationOwned":true}'::jsonb
          AND NOT EXISTS (SELECT 1 FROM multitable_batch_push_groups WHERE push_id=p.id AND instance_id IS NOT NULL)
      ), removed AS (
        DELETE FROM multitable_batch_push_groups g USING draft WHERE g.push_id=draft.id AND g.instance_id IS NULL
      ) DELETE FROM multitable_batch_pushes p USING draft WHERE p.id=draft.id`, [id])
  }
  await query(`UPDATE meta_automation_batches SET status=$2,reason=$3,lease_token=NULL,lease_until=NULL,
    failed_count=CASE WHEN $2='failed' THEN 1 ELSE 0 END,
    next_attempt_at=statement_timestamp()+$4::int*interval '1 second',
    finished_at=CASE WHEN $4::int IS NULL THEN statement_timestamp() END,
    purge_at=CASE WHEN $4::int IS NULL THEN statement_timestamp()+interval '90 days' END
    WHERE id=$1`, [id, seconds ? 'sealed' : outcome.status, outcome.reason, seconds ?? null])
}

async function liveIds(query: BatchQuery, id: string) {
  const result = await query(`SELECT DISTINCT live_record_id AS id FROM meta_automation_batch_rows
    WHERE batch_id=$1 AND live_record_id IS NOT NULL ORDER BY id`, [id])
  return result.rows.map(row => (row as { id: string }).id)
}

/** Rows of this batch that already wait in an open approval of the same workflow, one by one or as a batch,
 * by a rule or by hand. */
async function pendingIds(query: BatchQuery, batch: ApprovalClaim, templateId: string) {
  const result = await query(`SELECT DISTINCT r.live_record_id AS id
    FROM (
      SELECT g.instance_id,item->>'id' AS record_id
        FROM multitable_batch_pushes p JOIN multitable_batch_push_groups g ON g.push_id=p.id
        CROSS JOIN LATERAL jsonb_array_elements(g.records) item
        WHERE p.sheet_id=$2 AND p.id<>(SELECT approval_plan_id FROM meta_automation_batches WHERE id=$1)
      UNION ALL SELECT approval_instance_id,record_id FROM multitable_record_approval_submissions
        WHERE sheet_id=$2 AND status='pending'
      UNION ALL SELECT approval_instance_id,record_id FROM multitable_automation_approval_bridges
        WHERE sheet_id=$2 AND status='pending'
    ) sent
    JOIN approval_instances i ON i.id=sent.instance_id AND i.status='pending' AND i.template_id::text=$3
    JOIN meta_automation_batch_rows r ON r.batch_id=$1 AND r.live_record_id=sent.record_id`,
  [batch.id, batch.sheet_id, templateId])
  return result.rows.map(row => (row as { id: string }).id)
}

/** Skipped for good, like a deleted row: an approval that ends between two attempts must not
 * bring a row back into a frozen plan. The replay keys stay. */
async function skipPending(query: BatchQuery, batch: ApprovalClaim, templateId: string) {
  const ids = await pendingIds(query, batch, templateId)
  if (!ids.length) return
  await query('UPDATE meta_automation_batch_rows SET live_record_id=NULL WHERE batch_id=$1 AND live_record_id=ANY($2::text[])',
    [batch.id, ids])
  await query('UPDATE meta_automation_batches SET skipped_count=skipped_count+$2 WHERE id=$1', [batch.id, ids.length])
}

async function stopEmpty(query: BatchQuery, id: string) {
  const batch = (await query('SELECT skipped_count FROM meta_automation_batches WHERE id=$1', [id]))
    .rows[0] as { skipped_count: number }
  return stop(query, id, { status: 'cancelled', reason: batch.skipped_count ? 'approval_pending' : 'records_deleted' })
}

async function authorize(query: BatchQuery, batch: ApprovalClaim, owned: Owned) {
  if (owned.reason === 'sheet_deleted') throw new BatchPushError(409, 'sheet_deleted', '数据表已删除')
  const rule = (await query(`SELECT r.enabled,r.created_by,r.actions,r.action_config,r.action_type,r.execution_mode,
      date_trunc('milliseconds',r.updated_at)=b.approval_revision AS current_revision
    FROM automation_rules r JOIN meta_automation_batches b ON b.id=$1 AND b.rule_id=r.id AND b.sheet_id=r.sheet_id
    WHERE r.id=$2 AND r.sheet_id=$3 FOR SHARE OF r`, [batch.id, batch.rule_id, batch.sheet_id])).rows[0] as {
      enabled: boolean; created_by: string | null; current_revision: boolean; execution_mode: string
      action_type: string; action_config: Record<string, unknown>
      actions: Array<{ type: string; config: Record<string, unknown> }> | null
    } | undefined
  if (!rule) throw new BatchPushError(409, 'rule_deleted', '规则已删除')
  if (!rule.enabled) throw new BatchPushError(409, 'rule_disabled', '规则已停用')
  const actions = rule.actions?.length ? rule.actions : [{ type: rule.action_type, config: rule.action_config }]
  const action = actions[0]
  if (!rule.current_revision || rule.execution_mode !== 'workflow_job_v1' || actions.length !== 1
    || action.type !== 'start_approval' || !action.config) {
    throw new BatchPushError(409, 'approval_rule_changed', '合并审批规则已更改')
  }
  const merge = parseMergeApproval(action.config)
  if (typeof merge === 'string') throw new BatchPushError(409, 'approval_rule_changed', merge)
  const actorId = rule.created_by
  const org = await actingForSheet(query, batch.sheet_id)
  const creator = actorId && await evaluateWebhookOwnerSheetAccess(query, actorId, batch.sheet_id, {
    ...org,
    requireManageAutomation: true, refuseHiddenSheet: true,
  })
  if (!actorId || !creator || !creator.ok || !creator.capabilities.canSubmitApproval
    || !await userHasApprovalsWriteOnQuery(query, actorId)
    // Permissions stay with a person who moved to another organization; the approval would go there with them. Nor does
    // one start for a suspended organization.
    || (isMultiOrgStrict() && !await memberOrgOfSheet(query, batch.sheet_id, actorId))) {
    throw new BatchPushError(403, 'FORBIDDEN', '规则创建人已无权限')
  }
  const choice = await readBatchApprovalChoice(query, batch.sheet_id, actorId, merge.templateId)
  if (choice.pin !== action.config.batchApprovalPin) {
    throw new BatchPushError(409, 'BATCH_WORKFLOW_VERSION_CHANGED', '流程已变化，请重新选择流程。')
  }
  return { ...choice, actorId }
}

export function approvalFailure(error: unknown, rowsDeleted: boolean): Stop {
  const failure = error as { code?: string; statusCode?: number } | undefined
  const code = typeof failure?.code === 'string' ? failure.code : ''
  const status = error instanceof BatchPushError ? error.status : failure?.statusCode
  if (['rule_disabled', 'rule_deleted', 'sheet_deleted', 'approval_rule_changed'].includes(code)) {
    return { status: 'cancelled', reason: code }
  }
  if (status === 403 || code.startsWith('START_APPROVAL_REQUESTER_')) {
    return { status: 'failed', reason: 'creator_unauthorized' }
  }
  if (rowsDeleted && ['BATCH_RECORD_DELETED', 'NOT_FOUND', 'BATCH_SOURCE_CHANGED'].includes(code)) {
    return { status: 'failed', reason: 'approval_rows_changed', retry: true }
  }
  if (['BATCH_SOURCE_CHANGED', 'BATCH_SELECTION_CHANGED', 'BATCH_RECORD_DELETED'].includes(code)) {
    return { status: 'failed', reason: 'approval_rows_changed' }
  }
  if (/^(BATCH_(LINK|TEMPLATE|WORKFLOW|POST|OWNER|HANDLER|RESULT|INPUT)|APPROVAL_TEMPLATE)/.test(code)) {
    return { status: 'failed', reason: 'approval_template_changed' }
  }
  // Only retry a transient DB/lock failure after ruling out a committed binding.
  if (['40001', '40P01', '55P03', '57014', '53300', '57P03', 'BATCH_BUSY', 'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED'].includes(code)) {
    return { status: 'failed', reason: 'internal_error', retry: true }
  }
  return { status: 'failed', reason: 'approval_failed' }
}

export async function deliverBatchApproval(
  transaction: NonNullable<AutomationDeps['transaction']>, batch: ApprovalClaim, delay?: number,
) {
  let selected = 0
  let failure: unknown
  let templateId: string | undefined
  try {
    const prepared = await transaction(async ({ query }) => {
      const owned = await lockApproval(query, batch)
      if (!owned || await recover(query, batch, owned)) return
      if (batch.exhausted) return stop(query, batch.id, { status: 'failed', reason: 'internal_error' })
      if (!(await liveIds(query, batch.id)).length) return stopEmpty(query, batch.id)
      const choice = await authorize(query, batch, owned)
      await skipPending(query, batch, choice.templateId)
      const recordIds = await liveIds(query, batch.id)
      if (!recordIds.length) return stopEmpty(query, batch.id)
      await renewApproval(query, batch)
      return { ...choice, planId: owned.approval_plan_id, sheetId: batch.sheet_id, recordIds }
    })
    if (!prepared) return
    selected = prepared.recordIds.length
    templateId = prepared.templateId
    // Native preview and submit own their transactions. Never hold a worker
    // transaction open while waiting for the native group lock or a pool checkout.
    const { runAutomationBatchPush } = await import('./batch-push-service')
    await runAutomationBatchPush({
      ...prepared,
      async guard(query, records) {
        const owned = await lockApproval(query, batch)
        if (!owned || owned.approval_plan_id !== prepared.planId) {
          throw new BatchPushError(409, 'BATCH_BUSY', '批次正在由其他进程处理')
        }
        const current = await authorize(query, batch, owned)
        if (current.pin !== prepared.pin) throw new BatchPushError(409, 'BATCH_LINK_CHANGED', '流程已变化')
        const ids = await liveIds(query, batch.id)
        if (ids.length !== records.length || records.some((row, index) => row.id !== ids[index])) {
          throw new BatchStaleError(409, 'BATCH_RECORD_DELETED', '本批记录已删除')
        }
        // Every send of this sheet holds the same configuration lock here, so two batches cannot both pass.
        if ((await pendingIds(query, batch, prepared.templateId)).length) {
          throw new BatchPushError(409, 'APPROVAL_PENDING', '本批有记录的审批还没结束')
        }
        await renewApproval(query, batch)
      },
    })
  } catch (error) {
    failure = error
  }

  // Even an exception after native commit is success. If this transaction
  // itself fails, leave the lease for another worker to recover.
  await transaction(async ({ query }) => {
    const owned = await lockApproval(query, batch)
    if (!owned || await recover(query, batch, owned)) return
    if (owned.reason === 'sheet_deleted') return stop(query, batch.id, { status: 'cancelled', reason: 'sheet_deleted' })
    const remaining = await liveIds(query, batch.id)
    if (templateId) await skipPending(query, batch, templateId)
    if (!(await liveIds(query, batch.id)).length) return stopEmpty(query, batch.id)
    if ((failure as { code?: string } | undefined)?.code === 'APPROVAL_PENDING') {
      // Another approval was committed after this batch was prepared. Send the other rows at once.
      // This is no fault, so it must not use up the last attempt.
      await query('UPDATE meta_automation_batches SET attempt_count=greatest(attempt_count-1,0) WHERE id=$1', [batch.id])
      return stop(query, batch.id, { status: 'failed', reason: 'approval_pending', retry: true }, 1)
    }
    await stop(query, batch.id, approvalFailure(failure, remaining.length < selected), delay)
  })
}
