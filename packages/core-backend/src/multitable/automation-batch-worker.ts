import { randomUUID } from 'node:crypto'
import { Logger } from '../core/logger'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { actingForSheet } from '../org/object-org'
import { holdActiveMembers } from '../org/org-membership'
import type { AutomationAction } from './automation-actions'
import { batchMessageTitle, readMergeRowsConfig, safeBatchPath } from './automation-batch-config'
import { insertBatchNotification, resolveBatchRecipients, sendBatchDingTalk, sendBatchDingTalkGroup } from './automation-batch-channels'
import { batchMessage } from './automation-batch-message'
import type { AutomationDeps } from './automation-executor'
import { sendToGroup } from './automation-send-authority'
import { loadReadableAutomationRows } from './batch-rows'

const logger = new Logger('AutomationBatchWorker')
const RETRY_SECONDS = [30, 120, 600, 1800, 3600]
type RetryReason = 'roster_unavailable' | 'dingtalk_unavailable' | 'internal_error'
type Failure = { reason: RetryReason; unsentId?: string; unreached?: number }
type Query = AutomationDeps['queryFn']
interface Claim {
  id: string
  sheet_id: string
  rule_id: string
  action_key: string
  action_type: string
  lease_token: string
  attempt_count: number
  exhausted: boolean
}
interface CurrentRule {
  enabled: boolean
  name: string | null
  created_by: string | null
  action_type: string
  action_config: Record<string, unknown>
  actions: AutomationAction[] | null
}
type Prepared =
  | { done: true; retry?: RetryReason; unreached?: number; publish?: Array<(bus: AutomationDeps['eventBus']) => void> }
  | { done: false; deliveryId: string; unreached: number; send: () => ReturnType<typeof sendBatchDingTalk> }

function logFailure(message: string, batch: Claim, error: unknown) {
  logger.warn(message, {
    batchId: batch.id, attempt: batch.attempt_count,
    errorClass: error instanceof Error ? error.constructor.name : typeof error,
  })
}

async function lockBatch(query: Query, batch: Claim, unsentId?: string) {
  const owned = (await query(`SELECT reason,failed_count FROM meta_automation_batches
    WHERE id=$1 AND lease_token=$2 AND lease_until>clock_timestamp() FOR UPDATE`,
  [batch.id, batch.lease_token])).rows[0] as { reason: string | null; failed_count: number } | undefined
  // An orphaned intent may have reached DingTalk. Only the same lease holder can
  // identify a pre-send failure whose initial receipt update failed.
  if (owned) await query(`UPDATE meta_automation_batch_deliveries
    SET status=CASE WHEN id=$2 THEN 'failed' ELSE 'unknown' END,
        reason=CASE WHEN id=$2 THEN 'dingtalk_unavailable' ELSE 'dingtalk_unknown' END
    WHERE batch_id=$1 AND status='attempted'`, [batch.id, unsentId ?? null])
  return owned
}

/** `unreached`: how many were named and could not be reached. They have no delivery to be counted by. */
async function finish(
  query: Query, id: string, stop?: 'cancelled' | 'failed' | 'exhausted', reason?: string, retrySeconds?: number, unreached = 0,
): Promise<Prepared> {
  // Called while holding the batch row lock. Keep only counts and a closed reason code in the run log.
  await query(`WITH counts AS (
      SELECT count(*) FILTER (WHERE status='sent')::int AS sent,
        count(*) FILTER (WHERE status='failed')::int AS failed,
        count(*) FILTER (WHERE status='skipped')::int AS skipped,
        count(*) FILTER (WHERE status='unknown')::int AS uncertain,
        min(reason) FILTER (WHERE status='unknown') AS unknown_reason,
        min(reason) FILTER (WHERE status='failed') AS failure_reason,
        min(reason) FILTER (WHERE status='skipped') AS skip_reason
      FROM meta_automation_batch_deliveries WHERE batch_id=$1
    )
    UPDATE meta_automation_batches SET
      status=CASE WHEN $4::int IS NOT NULL THEN 'sealed' WHEN uncertain>0 THEN 'unknown'
        WHEN $2::text='exhausted' THEN 'failed'
        WHEN sent>0 AND (failed+skipped>0 OR $2::text IS NOT NULL) THEN 'partly'
        WHEN sent>0 THEN 'sent' WHEN failed>0 THEN 'failed' ELSE coalesce($2,'cancelled') END,
      reason=CASE WHEN $4::int IS NOT NULL THEN $3 ELSE coalesce(unknown_reason,$3,failure_reason,skip_reason) END,
      sent_count=sent, failed_count=failed+$5::int, skipped_count=skipped, unknown_count=uncertain,
      next_attempt_at=statement_timestamp()+$4::int*interval '1 second',
      finished_at=CASE WHEN $4::int IS NULL THEN statement_timestamp() END,
      purge_at=CASE WHEN $4::int IS NULL THEN statement_timestamp()+interval '90 days' END,
      lease_token=NULL, lease_until=NULL
    FROM counts WHERE id=$1`, [id, stop ?? null, reason ?? null, retrySeconds ?? null, unreached])
  return { done: true }
}

/**
 * While a batch is being sent in strict mode its `failed_count` says how many have no receipt: who cannot be reached, and who is
 * still waiting for the turn. Whoever settles it after an interruption goes by that.
 */
const unreachedOnRecord = (owned: { failed_count: number }): number => (isMultiOrgStrict() ? owned.failed_count : 0)

const PURGE_CHECK_MS = 10 * 60 * 1000

export class AutomationBatchWorker {
  private nextPurgeAt = 0

  constructor(private readonly deps: AutomationDeps) {}

  /** Collector and closer both lock the open row before changing it. Never wait for a busy collector. */
  async closeDue(): Promise<void> {
    await this.deps.queryFn(`WITH due AS (
      SELECT id FROM meta_automation_batches WHERE status='open' AND due_at<=statement_timestamp()
      ORDER BY due_at LIMIT 100 FOR UPDATE SKIP LOCKED
    ) UPDATE meta_automation_batches b SET status='sealed' FROM due WHERE b.id=due.id`)
  }

  private async claim(): Promise<Claim | undefined> {
    // Ready work precedes expired leases. Only a proven pre-send failure can lose its
    // receipt and old row membership, once per claim, never in the per-recipient loop.
    // After the last attempt a reclaim can only settle receipts, never send again.
    // In strict mode `failed_count` turns into the number of those who have no receipt, the ones removed here included.
    const strict = isMultiOrgStrict()
    const result = await this.deps.queryFn(`WITH ready AS (
      SELECT id,attempt_count >= $2 AS exhausted FROM meta_automation_batches
      WHERE (status='sealed' AND (next_attempt_at IS NULL OR next_attempt_at<=statement_timestamp()))
        OR (status='sending' AND lease_until<=statement_timestamp())
      ORDER BY (status='sending'),coalesce(lease_until,next_attempt_at,due_at),id LIMIT 1 FOR UPDATE SKIP LOCKED
    ), retryable AS (
      DELETE FROM meta_automation_batch_deliveries d USING ready
      WHERE d.batch_id=ready.id AND NOT ready.exhausted AND d.status='failed' AND d.reason='dingtalk_unavailable'${strict ? ' RETURNING d.id' : ''}
    ) UPDATE meta_automation_batches b SET status='sending',lease_token=$1,
      attempt_count=b.attempt_count+CASE WHEN ready.exhausted THEN 0 ELSE 1 END,next_attempt_at=NULL,
      reason=CASE WHEN b.reason='sheet_deleted' THEN b.reason END,${strict ? `
      failed_count=b.failed_count+(SELECT count(*) FROM retryable)-CASE WHEN b.status='sealed' THEN (
        SELECT count(*) FROM meta_automation_batch_deliveries d WHERE d.batch_id=b.id AND d.status='failed') ELSE 0 END,` : ''}
      lease_until=statement_timestamp()+interval '90 seconds'
      FROM ready WHERE b.id=ready.id
      RETURNING b.id,b.sheet_id,b.rule_id,b.action_key,b.action_type,b.lease_token,b.attempt_count,ready.exhausted`,
    [randomUUID(), RETRY_SECONDS.length + 1])
    return result.rows[0] as Claim | undefined
  }

  /** One consistent snapshot for authority, recipients and membership. Inbox inserts and their
   * receipts commit together. For DingTalk, commit only ONE attempt before leaving PostgreSQL. */
  private async prepare(query: Query, batch: Claim): Promise<Prepared> {
    const { id, sheet_id: sheetId, rule_id: ruleId, action_type: type } = batch
    await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
    const sheet = await query('SELECT id FROM meta_sheets WHERE id=$1 AND deleted_at IS NULL FOR SHARE', [sheetId])
    const owned = await lockBatch(query, batch)
    if (!owned) return { done: true }
    if (batch.exhausted) return finish(query, id, 'exhausted', 'internal_error', undefined, unreachedOnRecord(owned))
    if (owned.reason === 'sheet_deleted' || !sheet.rows.length) return finish(query, id, 'cancelled', 'sheet_deleted')
    const rule = (await query(`SELECT enabled,name,created_by,actions,action_type,action_config
      FROM automation_rules WHERE id=$1 AND sheet_id=$2 FOR SHARE`, [ruleId, sheetId])).rows[0] as CurrentRule | undefined
    if (!rule) return finish(query, id, 'cancelled', 'rule_deleted')
    if (!rule.enabled) return finish(query, id, 'cancelled', 'rule_disabled')
    const actions = rule.actions?.length ? rule.actions : [{ type: rule.action_type, config: rule.action_config }]
    const action = actions[Number(batch.action_key)]
    if (!action) return finish(query, id, 'cancelled', 'action_removed')
    if (action.type !== type) return finish(query, id, 'cancelled', 'action_changed')
    const config = action.config
    const merge = config && readMergeRowsConfig(config)
    if (!merge) return finish(query, id, 'cancelled', 'merge_disabled')
    const { viewId } = merge
    const views = new Set([viewId])
    const isGroup = type === 'send_dingtalk_group_message'
    if ((isGroup || type === 'send_dingtalk_person_message') && typeof config.internalViewId === 'string'
      && config.internalViewId.trim()) views.add(config.internalViewId.trim())
    if (!safeBatchPath(sheetId, viewId) || (await query(
      'SELECT id FROM meta_views WHERE sheet_id=$1 AND id=ANY($2::text[]) FOR SHARE', [sheetId, [...views]],
    )).rows.length !== views.size) return finish(query, id, 'cancelled', 'view_unavailable')

    const rows = (await query(`SELECT r.id,r.data FROM meta_records r WHERE r.sheet_id=$1
      AND r.id IN (SELECT live_record_id FROM meta_automation_batch_rows WHERE batch_id=$2)
      ORDER BY r.id FOR KEY SHARE`, [sheetId, id])).rows as Array<{ id: string; data: Record<string, unknown> }>
    if (!rows.length) return finish(query, id, 'cancelled', 'records_deleted')
    const createdBy = rule.created_by ?? ''
    const targets = await resolveBatchRecipients(query, { ruleId, sheetId, createdBy, type, config, rows })
    if (targets.ok === false) {
      if (targets.reason === 'roster_unavailable' || targets.reason === 'dingtalk_unavailable') {
        return { done: true, retry: targets.reason }
      }
      return finish(query, id, 'failed', targets.reason)
    }
    const deliveries = (await query(`SELECT coalesce(recipient_id,destination_id) AS recipient_id,status,reason FROM meta_automation_batch_deliveries
      WHERE batch_id=$1`, [id])).rows as Array<{ recipient_id: string; status: string; reason: string | null }>
    const handled = new Set(deliveries.map(row => row.recipient_id))
    // Whoever was written to keeps that receipt, whatever became of them since.
    const unreached = targets.unreachable?.ids.filter(target => !handled.has(target)).length ?? 0
    if (!targets.recipients.length && !handled.size && !unreached) return finish(query, id, 'cancelled', 'no_recipients')
    const publish: Array<(bus: AutomationDeps['eventBus']) => void> = []
    const inbox = type === 'send_notification'
    const acting = await actingForSheet(query, sheetId)
    // The notices below are written for the people of this snapshot. They stay members, and the organization active, until
    // both are there; a change since the snapshot fails the statement, and the batch is tried again.
    if (inbox && acting.actingOrgId) {
      await holdActiveMembers(query, acting.actingOrgId, [createdBy, ...targets.recipients.map(({ userId }) => userId)])
    }
    for (const recipient of targets.recipients) {
      const { userId, binding, group, failureReason } = recipient
      if (handled.has(userId)) continue
      handled.add(userId)
      const allowed = isGroup ? recipient.recordIds : recipient.skipReason ? [] : await loadReadableAutomationRows(query, {
        ...acting, userId, sheetId, viewId, recordIds: recipient.recordIds,
      })
      const reason = failureReason ?? recipient.skipReason ?? (!allowed?.length ? 'no_readable_rows' : null)
      const deliveryId = randomUUID()
      const status = failureReason ? 'failed' : reason ? 'skipped' : inbox ? 'sent' : binding || group ? 'attempted' : 'failed'
      await query(`INSERT INTO meta_automation_batch_deliveries
        (id,batch_id,recipient_id,view_id,status,reason,destination_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [deliveryId, id, isGroup ? null : userId, viewId, status,
        reason ?? (status === 'failed' ? 'dingtalk_not_linked' : null), isGroup ? userId : null])
      if (!allowed?.length || status === 'failed') continue
      await query(`INSERT INTO meta_automation_batch_delivery_rows (delivery_id,record_id,live_record_id)
        SELECT $1,record_id,record_id FROM unnest($2::text[]) AS t(record_id)`, [deliveryId, allowed])
      const { text, message, path } = batchMessage(batchMessageTitle(config, rule.name ?? ''), allowed.length, sheetId, viewId, deliveryId, isGroup)
      if (inbox) {
        publish.push(await insertBatchNotification(query, { batchId: id, userId, sheetId, createdBy, message }))
      } else if (binding || group) {
        const waiting = acting.actingOrgId ? targets.recipients.filter(next => !handled.has(next.userId)).length : 0
        const withoutReceipt = unreached + waiting
        await (acting.actingOrgId
          ? query(`UPDATE meta_automation_batches SET lease_until=clock_timestamp()+interval '90 seconds',failed_count=$2
            WHERE id=$1`, [id, withoutReceipt])
          : query(`UPDATE meta_automation_batches SET lease_until=clock_timestamp()+interval '90 seconds'
            WHERE id=$1`, [id]))
        // The snapshot above is over by then. What a send cannot be made for any more is tried again with the batch,
        // which then reads who is left.
        const sender = { sheetId, ownerId: createdBy }
        const send = group
          ? () => sendToGroup(this.deps, sender, group, now => sendBatchDingTalkGroup(now, text, path, this.deps.fetchFn))
            .catch(() => ({ status: 'failed' as const, reason: 'dingtalk_unavailable' }))
          : () => sendBatchDingTalk(binding!, text, path, this.deps.fetchFn, acting.actingOrgId, sender)
        return { done: false, deliveryId, unreached: withoutReceipt, send }
      }
    }
    if (deliveries.some(d => d.status === 'failed' && d.reason === 'dingtalk_unavailable')) {
      return { done: true, retry: 'dingtalk_unavailable', unreached }
    }
    await (unreached ? finish(query, id, 'failed', targets.unreachable!.reason, undefined, unreached) : finish(query, id))
    return { done: true, publish }
  }

  private async deliver(batch: Claim): Promise<Failure | void> {
    const transaction = this.deps.transaction
    if (!transaction) throw new Error('合并消息需要数据库事务')
    while (!this.deps.shutdownSignal?.aborted) {
      const result = await transaction(({ query }) => this.prepare(query, batch))
      if (result.done === true) {
        for (const publish of result.publish ?? []) publish(this.deps.eventBus)
        return result.retry && { reason: result.retry, unreached: result.unreached }
      }
      const outcome = await result.send().catch(() => ({ status: 'unknown', reason: 'dingtalk_unknown' }))
      try {
        const written = await this.deps.queryFn(`WITH owned AS (
            SELECT id FROM meta_automation_batches WHERE id=$1 AND lease_token=$2 FOR UPDATE
          ) UPDATE meta_automation_batch_deliveries d SET status=$4,reason=$5
          FROM owned WHERE d.batch_id=owned.id AND d.id=$3 AND d.status='attempted' RETURNING d.id`,
        [batch.id, batch.lease_token, result.deliveryId, outcome.status, outcome.reason])
        if (!written.rows.length) return
      } catch (error) {
        if (outcome.status !== 'failed' || outcome.reason !== 'dingtalk_unavailable') throw error
        logFailure('Could not record unsent automation delivery', batch, error)
        return { reason: 'dingtalk_unavailable', unsentId: result.deliveryId, unreached: result.unreached }
      }
    }
  }

  /** The scan runs every two seconds. Look for expired data rarely, and write only when there is some. */
  private async purge(): Promise<void> {
    if (Date.now() < this.nextPurgeAt) return
    this.nextPurgeAt = Date.now() + PURGE_CHECK_MS
    const expired = (await this.deps.queryFn(`SELECT
      EXISTS (SELECT 1 FROM meta_automation_batch_deliveries d JOIN meta_automation_batches b ON b.id=d.batch_id
        WHERE b.finished_at IS NOT NULL AND d.expires_at<=statement_timestamp()) AS deliveries,
      EXISTS (SELECT 1 FROM meta_automation_batches WHERE purge_at<=statement_timestamp()) AS batches`))
      .rows[0] as { deliveries: boolean; batches: boolean } | undefined
    if (!expired?.deliveries && !expired?.batches) return
    // More than one round may be waiting. Come back at the next scan until nothing is left.
    this.nextPurgeAt = 0
    // A stale lease may be older than a link. Recover its attempt before removing the
    // only evidence that it must not be sent again. Delivery membership cascades.
    await this.deps.queryFn(`DELETE FROM meta_automation_batch_deliveries WHERE id IN (
      SELECT d.id FROM meta_automation_batch_deliveries d JOIN meta_automation_batches b ON b.id=d.batch_id
      WHERE b.finished_at IS NOT NULL AND d.expires_at<=statement_timestamp()
      ORDER BY d.expires_at LIMIT 200 FOR UPDATE OF d SKIP LOCKED)`)
    await this.deps.queryFn(`WITH expired AS (
        SELECT id FROM meta_automation_batches WHERE purge_at<=statement_timestamp()
        ORDER BY purge_at LIMIT 100 FOR UPDATE SKIP LOCKED
      ), purged AS (
        UPDATE meta_automation_batches b SET purge_at=NULL FROM expired WHERE b.id=expired.id RETURNING b.id
      ) DELETE FROM meta_automation_batch_rows r USING purged WHERE r.batch_id=purged.id`)
  }

  async scan(): Promise<void> {
    await this.closeDue()
    await this.purge()
    for (let i = 0; i < 25 && !this.deps.shutdownSignal?.aborted; i++) {
      const batch = await this.claim()
      if (!batch) return
      if (batch.action_type === 'start_approval') {
        try {
          if (!this.deps.transaction) throw new Error('合并审批需要数据库事务')
          const { deliverBatchApproval } = await import('./automation-batch-approval-worker')
          await deliverBatchApproval(this.deps.transaction, batch, RETRY_SECONDS[batch.attempt_count - 1])
        } catch (error) {
          // A receipt write may have failed after native approval commit.
          logFailure('Could not settle automation approval, leaving lease to expire', batch, error)
        }
        continue
      }
      const failure = await this.deliver(batch).catch((error): Failure => {
        logFailure('Automation batch failed', batch, error)
        return { reason: 'internal_error' }
      })
      if (!failure) continue
      // Preparation may have aborted its transaction. Recheck ownership before recording the failure.
      try {
        await this.deps.transaction?.(async ({ query }) => {
          const owned = await lockBatch(query, batch, failure.unsentId)
          if (!owned) return
          if (owned.reason === 'sheet_deleted') return finish(query, batch.id, 'cancelled', 'sheet_deleted')
          return finish(query, batch.id, 'failed', failure.reason, RETRY_SECONDS[batch.attempt_count - 1], failure.unreached ?? unreachedOnRecord(owned))
        })
      } catch (error) {
        logFailure('Could not record automation batch failure, leaving lease to expire', batch, error)
      }
    }
  }
}
