import type { Pool } from '../db/pg'
import { ACTIVE_ORG_MEMBERS } from '../org/org-membership'
import { APPROVAL_CANCEL_ROUND_WORKFLOW_KEY, ATTENDANCE_APPROVAL_WORKFLOW_KEY } from '../attendance/w4c3b-central-approval-hooks'
import { approvalNoticeChannel, type ApprovalNoticeRow } from './approval-personal-policy'
import { decidableNodeKeysForInstance } from './approval-seat-authorization'

type Db = Pick<Pool, 'query'>
type Candidate = Pick<ApprovalNoticeRow, 'org_id' | 'instance_version' | 'recipient_user_id' | 'assignment_id'> & {
  workflow_key: string | null
  action: string
  status: string
  from_status: string | null
  published_definition_id: string | null
  current_node_key: string | null
  node_key: string | null
  parallel_branches: unknown
}

function noticeKind(row: Candidate): ApprovalNoticeRow['kind'] | null {
  const workflow = row.workflow_key?.trim()
  if (workflow === ATTENDANCE_APPROVAL_WORKFLOW_KEY || workflow === APPROVAL_CANCEL_ROUND_WORKFLOW_KEY
    || workflow === 'after-sales-refund') return null
  if (row.action === 'remind') {
    if (row.status !== 'pending' || row.from_status !== 'pending' || !row.assignment_id) return null
    // Legacy platform instances may have no workflow cursor or named node.
    if (row.published_definition_id === null && row.current_node_key === null && row.node_key === null) return 'remind'
    const nodes = decidableNodeKeysForInstance(row.current_node_key, { parallelBranchStates: row.parallel_branches })
    return row.node_key && nodes.includes(row.node_key) ? 'remind' : null
  }
  if (row.action === 'created') {
    return row.from_status === null && row.status === 'approved' && row.instance_version === 0 ? 'approved' : null
  }
  if (row.action === 'revoke' && row.status === 'cancelled'
    && (row.from_status === 'pending' || row.from_status === 'approved')) return 'cancelled'
  if (row.from_status !== 'pending') return null
  if (row.status === 'approved' && ['approve', 'handle', 'jump', 'return'].includes(row.action)) return 'approved'
  if (row.status === 'rejected' && row.action === 'reject') return 'rejected'
  if (row.status === 'revoked' && row.action === 'revoke') return 'revoked'
  return null
}

// One statement per check, on the writer's locked instance or a fresh delivery snapshot.
// Reminders historically record version 0. Bind the actual instance version AND the seat
// UUID: an in-place transfer replaces the seat without advancing the instance version.
async function candidates(db: Db, instanceId: string, recordId: string, expected?: ApprovalNoticeRow) {
  const recipient = `CASE WHEN r.action = 'remind' THEN a.assignee_id ELSE i.requester_snapshot->>'id' END`
  const { rows } = await db.query<Candidate>(
    `SELECT i.org_id, i.version AS instance_version, i.status, i.workflow_key, r.action, r.from_status,
            i.published_definition_id, i.current_node_key, i.metadata->'parallelBranchStates' AS parallel_branches,
            a.node_key, a.id AS assignment_id, ${recipient} AS recipient_user_id
       FROM approval_instances i
       JOIN approval_records r ON r.instance_id = i.id AND r.id = $2 AND r.to_status = i.status
       JOIN orgs o ON o.org_id = i.org_id AND o.status = 'active'
       LEFT JOIN approval_assignments a ON r.action = 'remind' AND a.instance_id = i.id
            AND a.is_active AND a.assignment_type = 'user' AND a.assignee_id <> r.actor_id
            AND ($5::uuid IS NULL OR a.id = $5)
      WHERE i.id = $1 AND i.source_system = 'platform' AND i.external_approval_id IS NULL
        AND i.id NOT LIKE 'plm:%' AND i.id NOT LIKE 'afs:%'
        AND i.org_id ~ '[^[:space:]]'
        AND ($3::text IS NULL OR (i.org_id = $3 AND ${recipient} = $4))
        AND EXISTS (SELECT 1 ${ACTIVE_ORG_MEMBERS} AND uo.org_id = i.org_id AND uo.user_id = ${recipient})
        AND ((r.action = 'remind' AND a.id IS NOT NULL
              AND EXISTS (SELECT 1 ${ACTIVE_ORG_MEMBERS} AND uo.org_id = i.org_id AND uo.user_id = r.actor_id))
          OR (r.action <> 'remind' AND r.to_version = i.version
              AND jsonb_typeof(i.requester_snapshot->'id') = 'string'))
      ORDER BY a.id`,
    [instanceId, recordId, expected?.org_id ?? null, expected?.recipient_user_id ?? null, expected?.assignment_id ?? null],
  )
  const eligible = new Map<string, Candidate & { kind: ApprovalNoticeRow['kind'] }>()
  for (const row of rows) {
    const kind = noticeKind(row)
    if (kind && row.recipient_user_id.trim() && !eligible.has(row.recipient_user_id)) {
      eligible.set(row.recipient_user_id, { ...row, kind })
    }
  }
  return eligible
}

export async function isApprovalNoticeEligible(db: Db, row: ApprovalNoticeRow): Promise<boolean> {
  const current = (await candidates(db, row.instance_id, row.record_id, row)).get(row.recipient_user_id)
  // A peer voting in an all/threshold node advances the instance without replacing this seat.
  return !!current && current.org_id === row.org_id && current.assignment_id === row.assignment_id
    && current.kind === row.kind && (row.kind === 'remind'
      ? current.instance_version >= row.instance_version : current.instance_version === row.instance_version)
}

export async function enqueueApprovalNotice(
  db: Db, instanceId: string, recordId: string | number | undefined,
): Promise<void> {
  const channel = approvalNoticeChannel()
  if (channel) await enqueue(db, instanceId, recordId, channel)
}

async function enqueue(
  db: Db, instanceId: string, recordId: string | number | undefined, channel: ApprovalNoticeRow['channel'],
): Promise<void> {
  if (!recordId) throw new Error('APPROVAL_NOTICE_RECORD_REQUIRED')
  const targets = [...(await candidates(db, instanceId, String(recordId))).values()]
  if (!targets.length) return
  const first = targets[0]
  await db.query(
    `INSERT INTO approval_personal_notices
       (org_id, instance_id, instance_version, record_id, recipient_user_id, assignment_id, kind, channel)
     SELECT $1, $2, $3, $4, recipient, seat, $5, $6 FROM unnest($7::text[], $8::uuid[]) AS t(recipient, seat)
     ON CONFLICT DO NOTHING`,
    [first.org_id, instanceId, first.instance_version, String(recordId), first.kind, channel,
      targets.map(row => row.recipient_user_id), targets.map(row => row.assignment_id)],
  )
}

// The legacy writers do not otherwise consume the audit id. Preserve their exact SQL when off.
export async function insertApprovalRecordWithNotice(
  db: Db, instanceId: string, sql: string, params: unknown[], platform = true,
): Promise<void> {
  const channel = platform && approvalNoticeChannel()
  const result = await db.query<{ id: string }>(channel ? `${sql} RETURNING id` : sql, params)
  if (channel) await enqueue(db, instanceId, result.rows[0]?.id, channel)
}
