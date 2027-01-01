import type { Pool, PoolClient } from 'pg'
import { pool } from '../db/pg'
import { pgClientCleanup } from '../db/pg-client-cleanup'
import { hasPermissionCode, isAdmin, listUserPermissions } from '../rbac/rbac'
import { lockRecordLinkActorAuthorityRowsOnQuery } from './approval-record-link-txn-auth'
import { canReadApprovalInstance } from './approval-instance-readability'
import { prepareApprovalNotice } from './approval-personal-channels'
import { isApprovalNoticeEligible } from './approval-personal-enqueue'
import { approvalNoticeChannel, type ApprovalNoticeRow, type PreparedApprovalNotice } from './approval-personal-policy'

type Reason = 'ineligible' | 'disabled' | 'stale' | 'unavailable' | 'rejected' | 'uncertain'

// A crashed preparation has not sent anything. A crashed send may have succeeded.
async function recover(db: Pool): Promise<void> {
  await db.query(`WITH abandoned AS (
      SELECT id FROM approval_personal_notices
       WHERE status IN ('preparing', 'sending') AND updated_at < now() - interval '2 minutes'
       ORDER BY updated_at, id LIMIT 50 FOR UPDATE SKIP LOCKED
    )
    UPDATE approval_personal_notices n SET
      status = CASE WHEN status = 'sending' THEN 'outcome_unknown'
                    WHEN attempts >= 3 THEN 'failed' ELSE 'pending' END,
      reason = CASE WHEN status = 'sending' THEN 'uncertain' ELSE 'unavailable' END,
      next_attempt_at = now(), updated_at = now()
    FROM abandoned WHERE n.id = abandoned.id`)
}

async function claim(db: Pool): Promise<(ApprovalNoticeRow & { stale: boolean }) | undefined> {
  const result = await db.query<ApprovalNoticeRow & { stale: boolean }>(`WITH candidate AS (
      SELECT id FROM approval_personal_notices
       WHERE status = 'pending' AND next_attempt_at <= now() AND attempts < 3
       ORDER BY next_attempt_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE approval_personal_notices n SET status = 'preparing', attempts = attempts + 1,
      updated_at = now(), reason = NULL
    FROM candidate WHERE n.id = candidate.id
    RETURNING n.id, n.org_id, n.instance_id, n.instance_version, n.record_id::text, n.recipient_user_id,
      n.assignment_id, n.kind, n.channel, n.attempts, n.created_at <= now() - interval '2 hours' AS stale`)
  return result.rows[0]
}

async function settle(
  db: Pool | PoolClient,
  row: ApprovalNoticeRow,
  from: 'preparing' | 'sending',
  status: 'pending' | 'sent' | 'skipped' | 'failed' | 'outcome_unknown',
  reason: Reason | null,
): Promise<void> {
  await db.query(`UPDATE approval_personal_notices
     SET status = $4, reason = $5, updated_at = now(),
         next_attempt_at = CASE WHEN $4 = 'pending' THEN now() + interval '1 minute' ELSE next_attempt_at END
     WHERE id = $1 AND attempts = $2 AND status = $3`, [row.id, row.attempts, from, status, reason])
}

async function eligible(db: Pool | PoolClient, row: ApprovalNoticeRow): Promise<boolean> {
  if (!await isApprovalNoticeEligible(db, row)) return false
  const { recipient_user_id: id } = row
  if (!await canReadApprovalInstance(db, id, row.instance_id, { actingOrgId: row.org_id }, 'background')) return false
  const query = db.query.bind(db)
  if (await isAdmin(id, query)) return true
  const permissions = await listUserPermissions(id, query)
  if (hasPermissionCode(permissions, 'approvals:read')
    && (row.kind !== 'remind' || hasPermissionCode(permissions, 'approvals:act'))) return true
  // AuthService also preserves users.role for administrators without a user_roles grant.
  const legacy = await db.query("SELECT 1 FROM users WHERE id = $1 AND role = 'admin' AND is_active", [id])
  return legacy.rows.length > 0
}

// Serialize the final seat check with approval decisions and transfers. Commit the unique
// right to send before the HTTP request. A stale owner cannot use a later attempt's right.
async function beginSend(
  db: Pool,
  row: ApprovalNoticeRow,
  revalidate: Extract<PreparedApprovalNotice, { ok: true }>['revalidate'],
): Promise<boolean> {
  const client = await db.connect()
  const cleanup = pgClientCleanup(client)
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED')
    await client.query("SET LOCAL lock_timeout = '2s'")
    await client.query("SET LOCAL statement_timeout = '5s'")
    const instance = await client.query(`SELECT 1 FROM approval_instances
      WHERE id = $1 AND org_id = $2 FOR SHARE`, [row.instance_id, row.org_id])
    let send = false
    // Directory locks can wait. Read and lock grants and memberships *after* that wait.
    const current = !!instance.rowCount && await revalidate(client)
    if (current) {
      await lockRecordLinkActorAuthorityRowsOnQuery(client.query.bind(client), row.recipient_user_id)
      await client.query(`SELECT u.id FROM users u
        JOIN user_orgs membership ON membership.user_id = u.id
        JOIN orgs o ON o.org_id = membership.org_id
        WHERE o.org_id = $1 AND (u.id = $2 OR u.id = (
          SELECT actor_id FROM approval_records WHERE id = $3 AND instance_id = $4 AND action = 'remind'
        )) ORDER BY u.id FOR SHARE OF u, membership, o`, [row.org_id, row.recipient_user_id, row.record_id, row.instance_id])
    }
    if (!current || !await eligible(client, row)) {
      await settle(client, row, 'preparing', 'skipped', 'ineligible')
    } else if (approvalNoticeChannel() !== row.channel) {
      await settle(client, row, 'preparing', 'skipped', 'disabled')
    } else {
      const result = await client.query<{ status: string }>(`UPDATE approval_personal_notices
        SET status = CASE WHEN created_at <= statement_timestamp() - interval '2 hours' THEN 'skipped' ELSE 'sending' END,
            reason = CASE WHEN created_at <= statement_timestamp() - interval '2 hours' THEN 'stale' END,
            updated_at = statement_timestamp()
        WHERE id = $1 AND attempts = $2 AND status = 'preparing'
          AND updated_at > statement_timestamp() - interval '2 minutes'
        RETURNING status`, [row.id, row.attempts])
      send = result.rows[0]?.status === 'sending'
    }
    await client.query('COMMIT')
    return send
  } catch (error) {
    await cleanup.rollbackAfterError()
    throw error
  } finally {
    cleanup.release()
  }
}

async function deliver(
  db: Pool,
  row: ApprovalNoticeRow & { stale: boolean },
  prepare: typeof prepareApprovalNotice,
): Promise<void> {
  if (row.stale) return settle(db, row, 'preparing', 'skipped', 'stale')
  if (approvalNoticeChannel() !== row.channel) return settle(db, row, 'preparing', 'skipped', 'disabled')
  if (!await eligible(db, row)) return settle(db, row, 'preparing', 'skipped', 'ineligible')

  let prepared: PreparedApprovalNotice
  try {
    prepared = await prepare(row)
  } catch {
    prepared = { ok: false, retryable: true }
  }
  if (prepared.ok === false) {
    const status = !prepared.retryable ? 'skipped' : row.attempts < 3 ? 'pending' : 'failed'
    return settle(db, row, 'preparing', status, 'unavailable')
  }
  if (!await beginSend(db, row, prepared.revalidate)) return
  if (approvalNoticeChannel() !== row.channel) return settle(db, row, 'sending', 'skipped', 'disabled')
  let result: Awaited<ReturnType<typeof prepared.send>>
  try {
    result = await prepared.send()
  } catch {
    result = 'outcome_unknown'
  }
  if (result === 'ineligible') return settle(db, row, 'sending', 'skipped', 'ineligible')
  await settle(db, row, 'sending', result, result === 'sent' ? null : result === 'failed' ? 'rejected' : 'uncertain')
}

export async function runApprovalPersonalNotices(
  db: Pool,
  prepare = prepareApprovalNotice,
  running = () => true,
): Promise<void> {
  if (!approvalNoticeChannel()) return
  await recover(db)
  for (let i = 0; i < 20 && running() && approvalNoticeChannel(); i++) {
    const row = await claim(db)
    if (!row) break
    await deliver(db, row, prepare)
  }
}

export function startApprovalPersonalNoticeWorker(onError: () => void): (() => Promise<void>) | undefined {
  if (!pool || !approvalNoticeChannel()) return
  let stopped = false
  let active: Promise<void> | undefined
  const tick = () => {
    if (stopped || active) return
    active = runApprovalPersonalNotices(pool, prepareApprovalNotice, () => !stopped)
      .catch(() => onError())
      .finally(() => { active = undefined })
  }
  const timer = setInterval(tick, 15_000)
  timer.unref()
  return async () => {
    stopped = true
    clearInterval(timer)
    await active
  }
}
