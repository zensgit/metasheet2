import { createHash, randomUUID } from 'node:crypto'
import type { AutomationAction } from './automation-actions'
import { parseMergeApproval, readMergeRowsConfig } from './automation-batch-config'
import type { AutomationDeps, AutomationStepResult, ClassAActionIdentity, ExecutionContext } from './automation-executor'

/** The executor's top-level path survives edits to the title and audience. A replay may have
 * a new execution root (redelivery) or a redacted trigger (manual retry), so check both. */
export async function collectAutomationRow(
  transaction: AutomationDeps['transaction'], action: AutomationAction,
  context: ExecutionContext, identity?: ClassAActionIdentity,
): Promise<AutomationStepResult> {
  const approval = action.type === 'start_approval'
  const options = approval ? parseMergeApproval(action.config) : readMergeRowsConfig(action.config)
  const revision = approval ? context.ruleRevision : null
  const { ruleId, sheetId, recordId } = context
  const actionType = action.type
  if (!transaction || !options || typeof options === 'string' || !identity
    || (approval && (!revision || !action.config.batchApprovalPin)) || !/^\d+$/.test(identity.structuralPath)
    || !recordId || identity.kind === 'test_run' || context.dispatchMode === 'simulate') {
    return { actionType, status: 'failed', error: '当前步骤不能合并多行' }
  }
  const group = [sheetId, ruleId, identity.structuralPath]
  const digest = (value: string) => createHash('sha256').update(JSON.stringify([...group, value])).digest('hex')
  const event = (context.triggerEvent as { _eventId?: unknown } | null)?._eventId
  const eventHash = typeof event === 'string' && event.trim() ? digest(event.trim()) : null
  const rootHash = digest(identity.rootExecutionId)
  try {
    const batchId = await transaction(async ({ query }) => {
      await query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(group)])
      const replay = (await query(`SELECT batch_id FROM meta_automation_batch_rows
        WHERE root_hash=$1 OR event_hash=$2 LIMIT 1`, [rootHash, eventHash])).rows[0] as { batch_id: string } | undefined
      if (replay) return replay.batch_id

      // Serialize with sheet deletion. The worker can seal an open batch, but never add to one.
      const sheet = await query('SELECT id FROM meta_sheets WHERE id=$1 AND deleted_at IS NULL FOR SHARE', [sheetId])
      if (!sheet.rows.length) throw new Error('sheet_deleted')
      const existing = (await query(`SELECT id, action_type, due_at <= clock_timestamp() AS due,
        approval_revision IS DISTINCT FROM $4::timestamptz AS changed
        FROM meta_automation_batches WHERE sheet_id=$1 AND rule_id=$2 AND action_key=$3
        AND status='open' FOR UPDATE`, [...group, revision])).rows[0] as {
          id: string; action_type: string; due: boolean; changed: boolean
        } | undefined
      let id = existing?.id
      if (existing && (existing.due || existing.changed || existing.action_type !== actionType)) {
        await query("UPDATE meta_automation_batches SET status='sealed' WHERE id=$1", [existing.id])
        id = undefined
      }
      if (!id) {
        id = randomUUID()
        await query(`INSERT INTO meta_automation_batches
          (id,sheet_id,rule_id,action_key,action_type,due_at,approval_plan_id,approval_revision)
          VALUES ($1,$2,$3,$4,$5,statement_timestamp(),$6,$7)`, [id, ...group, actionType, approval ? randomUUID() : null, revision])
      }
      // Count only the first match of a distinct record. Do not revive a deleted contribution.
      await query(`WITH added AS (
          INSERT INTO meta_automation_batch_rows (batch_id,record_id,live_record_id,root_hash,event_hash)
          VALUES ($1,$2,(SELECT id FROM meta_records WHERE id=$2 AND sheet_id=$3 FOR KEY SHARE),$4,$5)
          RETURNING batch_id
        ), delta AS (
          SELECT CASE WHEN EXISTS (SELECT 1 FROM meta_automation_batch_rows WHERE batch_id=$1 AND record_id=$2)
            THEN 0 ELSE 1 END AS n
        )
        UPDATE meta_automation_batches SET row_count=row_count+n,
          status=CASE WHEN row_count+n >= 500 THEN 'sealed' ELSE 'open' END,
          due_at=least(statement_timestamp()+$6::int*interval '1 second',opened_at+$7::int*interval '1 second')
        FROM delta,added WHERE id=added.batch_id`,
      [id, recordId, sheetId, rootHash, eventHash, options.quietSeconds, options.maxWaitSeconds])
      return id
    })
    return { actionType, status: 'success', output: { message: '已加入批次', batchId } }
  } catch {
    return { actionType, status: 'failed', error: '加入批次失败' }
  }
}
