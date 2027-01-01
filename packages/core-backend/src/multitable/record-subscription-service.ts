import { createHash, randomUUID } from 'crypto'
import { CompiledQuery, sql, type Kysely } from 'kysely'
import { isApprovalNotice, isLearningNotice, learningNoticeTargets, noticeInstance } from '../org/hard-rule-scanner'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { fenceOrgOf, type OrgBoundAccess } from '../org/object-org'
import { activeMemberInOrgSql } from '../org/org-membership'

export type QueryFn = (
  sql: string,
  params?: unknown[],
) => Promise<{ rows: unknown[]; rowCount?: number | null }>

// B1-S1 D0-A: `notification.sent` joins the two watcher event types. It is the
// durable in-app notification produced by a side-effecting `send_notification`
// button action (recipient-validated server-side at dispatch). The two watcher
// types stay untouched (no regression).
export type RecordSubscriptionEventType = 'record.updated' | 'comment.created' | 'notification.sent'

export interface RecordSubscription {
  id: string
  sheetId: string
  recordId: string
  userId: string
  createdAt: string
  updatedAt: string
}

export interface RecordSubscriptionNotification {
  id: string
  sheetId: string
  recordId: string
  userId: string
  eventType: RecordSubscriptionEventType
  actorId: string | null
  revisionId: string | null
  commentId: string | null
  /** Custom message body — populated for `notification.sent`; NULL for watcher events. */
  message: string | null
  createdAt: string
  readAt: string | null
}

export interface NotifyRecordSubscribersInput {
  sheetId: string
  recordId: string
  eventType: RecordSubscriptionEventType
  actorId?: string | null
  revisionId?: string | null
  commentId?: string | null
}

/** Callers select recipients. Strict mode rechecks membership when writing each notification. */
export interface InsertRecordSubscriptionNotificationsInput {
  /** Stable, server-generated event identity. Each recipient gets one durable row per event. */
  idempotencyKey?: string
  /** Approval links use empty sheet and record ids. Their parent is the instance that emitted the notice. */
  approvalInstanceId?: string
  userIds: string[]
  sheetId: string
  recordId?: string | null
  eventType: RecordSubscriptionEventType
  message?: string | null
  actorId?: string | null
  revisionId?: string | null
  commentId?: string | null
}

const ACTIVE_SHEETS = `FROM meta_sheets s JOIN meta_bases b ON b.id = s.base_id
    JOIN orgs o ON o.org_id = b.org_id AND o.status = 'active'`

/**
 * The organization of the course a learning notice is about: of the assignment or the course version it names as its
 * record, as its message says. Like the scan, no notice is looked for among the other kind.
 */
function learningOrgs(notice: string): string {
  const uuid = "'^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'"
  const id = `CASE WHEN ${isLearningNotice(notice)} AND ${notice}.record_id ~ ${uuid} THEN ${notice}.record_id::uuid END`
  return Object.entries(learningNoticeTargets(notice))
    .map(([table, named]) => `SELECT org_id FROM ${table} WHERE id = ${id} AND ${named}`).join(' UNION ALL ')
}

/**
 * One statement for the input and for those of the same event in `others`: their recipients, message and key are their
 * own, all the rest is that of the input.
 */
export async function insertRecordSubscriptionNotifications(
  query: QueryFn,
  input: InsertRecordSubscriptionNotificationsInput,
  others: ReadonlyArray<Pick<InsertRecordSubscriptionNotificationsInput, 'userIds' | 'message' | 'idempotencyKey'>> = [],
): Promise<{ inserted: number; userIds?: string[] }> {
  const strict = isMultiOrgStrict()
  const recordId = input.recordId ?? ''
  const values = [input, ...others].flatMap(({ userIds, message, idempotencyKey }) => userIds
    .map((userId) => (typeof userId === 'string' ? userId.trim() : ''))
    .filter((userId) => userId.length > 0)
    .map((userId) => ({
      id: idempotencyKey
        ? createHash('sha256').update(JSON.stringify(['inbox', idempotencyKey, userId])).digest('hex').slice(0, 32)
        : randomUUID(),
      sheet_id: input.sheetId,
      record_id: recordId,
      user_id: userId,
      event_type: input.eventType,
      actor_id: input.actorId ?? null,
      revision_id: input.revisionId ?? null,
      comment_id: input.commentId ?? null,
      message: message ?? null,
    })))
  if (values.length === 0) return strict ? { inserted: 0, userIds: [] } : { inserted: 0 }

  const params = [JSON.stringify(values)]
  let recipients = ''
  if (strict) {
    const sheetless = input.sheetId === '' && input.eventType === 'notification.sent'
    const approval = sheetless && recordId === '' && input.approvalInstanceId
    if (approval) params.push(approval)
    const parent = approval
      ? `FROM approval_instances a JOIN orgs o ON o.org_id = a.org_id AND o.status = 'active' WHERE a.id = $2`
      : sheetless && recordId !== ''
        ? `FROM (${learningOrgs('item')}) course JOIN orgs o ON o.org_id = course.org_id AND o.status = 'active' WHERE true`
        : `${ACTIVE_SHEETS} WHERE s.id = item.sheet_id`
    recipients = ` WHERE EXISTS (SELECT 1 ${parent} AND ${activeMemberInOrgSql('item.user_id', 'o.org_id')})`
  }
  const conflict = input.idempotencyKey ? ' ON CONFLICT (id) DO NOTHING' : ''
  const result = await query(
    `INSERT INTO meta_record_subscription_notifications (
       id,
       sheet_id,
       record_id,
       user_id,
       event_type,
       actor_id,
       revision_id,
       comment_id,
       message
     )
     SELECT
       item.id::uuid,
       item.sheet_id,
       item.record_id,
       item.user_id,
       item.event_type,
       item.actor_id,
       item.revision_id::uuid,
       item.comment_id,
       item.message
     FROM jsonb_to_recordset($1::jsonb) AS item(
       id text,
       sheet_id text,
       record_id text,
       user_id text,
       event_type text,
       actor_id text,
       revision_id text,
       comment_id text,
       message text
     )${recipients}${conflict}${strict ? ' RETURNING user_id' : ''}`,
    params,
  )

  if (strict) {
    const written = (result.rows as Array<{ user_id: string }>).map(row => row.user_id)
    return { inserted: written.length, userIds: written }
  }
  return { inserted: input.idempotencyKey ? result.rowCount ?? values.length : values.length }
}

export async function subscribeRecord(
  query: QueryFn,
  input: { sheetId: string; recordId: string; userId: string },
): Promise<RecordSubscription> {
  const result = await query(
    `INSERT INTO meta_record_subscriptions (id, sheet_id, record_id, user_id, created_at, updated_at)
     VALUES ($1::uuid, $2, $3, $4, now(), now())
     ON CONFLICT (sheet_id, record_id, user_id)
     DO UPDATE SET updated_at = now()
     RETURNING id, sheet_id, record_id, user_id, created_at, updated_at`,
    [randomUUID(), input.sheetId, input.recordId, input.userId],
  )
  return serializeSubscription((result.rows as Array<Record<string, unknown>>)[0])
}

export async function unsubscribeRecord(
  query: QueryFn,
  input: { sheetId: string; recordId: string; userId: string },
): Promise<boolean> {
  const result = await query(
    `DELETE FROM meta_record_subscriptions
     WHERE sheet_id = $1 AND record_id = $2 AND user_id = $3`,
    [input.sheetId, input.recordId, input.userId],
  )
  return Number(result.rowCount ?? 0) > 0
}

export async function listRecordSubscriptions(
  query: QueryFn,
  input: { sheetId: string; recordId: string },
): Promise<RecordSubscription[]> {
  const result = await query(
    `SELECT id, sheet_id, record_id, user_id, created_at, updated_at
     FROM meta_record_subscriptions
     WHERE sheet_id = $1 AND record_id = $2
     ORDER BY updated_at DESC, user_id ASC`,
    [input.sheetId, input.recordId],
  )
  return (result.rows as Array<Record<string, unknown>>).map(serializeSubscription)
}

export async function getRecordSubscriptionStatus(
  query: QueryFn,
  input: { sheetId: string; recordId: string; userId: string },
): Promise<{ subscribed: boolean; subscription: RecordSubscription | null }> {
  const result = await query(
    `SELECT id, sheet_id, record_id, user_id, created_at, updated_at
     FROM meta_record_subscriptions
     WHERE sheet_id = $1 AND record_id = $2 AND user_id = $3`,
    [input.sheetId, input.recordId, input.userId],
  )
  const row = (result.rows as Array<Record<string, unknown>>)[0]
  return {
    subscribed: !!row,
    subscription: row ? serializeSubscription(row) : null,
  }
}

export async function notifyRecordSubscribers(
  query: QueryFn,
  input: NotifyRecordSubscribersInput,
): Promise<{ inserted: number; userIds: string[] }> {
  const subscriptions = await query(
    `SELECT user_id
     FROM meta_record_subscriptions
     WHERE sheet_id = $1 AND record_id = $2
       AND ($3::text IS NULL OR user_id <> $3::text)
     ORDER BY user_id ASC`,
    [input.sheetId, input.recordId, input.actorId ?? null],
  )
  const userIds = (subscriptions.rows as Array<Record<string, unknown>>)
    .map((row) => (typeof row.user_id === 'string' ? row.user_id : ''))
    .filter((userId) => userId.length > 0)

  if (userIds.length === 0) return { inserted: 0, userIds: [] }

  const result = await insertRecordSubscriptionNotifications(query, {
    userIds,
    sheetId: input.sheetId,
    recordId: input.recordId,
    eventType: input.eventType,
    actorId: input.actorId ?? null,
    revisionId: input.revisionId ?? null,
    commentId: input.commentId ?? null,
  })

  return { inserted: result.inserted, userIds: result.userIds ?? userIds }
}

export async function notifyRecordSubscribersBestEffort(
  query: QueryFn,
  input: NotifyRecordSubscribersInput,
  context = 'record-subscription',
): Promise<{ inserted: number; userIds: string[] } | null> {
  try {
    return await notifyRecordSubscribers(query, input)
  } catch (error) {
    console.warn(`[${context}] Failed to notify record subscribers`, error)
    return null
  }
}

export async function notifyRecordSubscribersWithKysely<DB>(
  db: Kysely<DB>,
  input: NotifyRecordSubscribersInput,
): Promise<{ inserted: number; userIds: string[] }> {
  if (isMultiOrgStrict()) {
    return notifyRecordSubscribers((text, params) => db.executeQuery(CompiledQuery.raw(text, params)), input)
  }

  const subscriptionRows = await sql<{ user_id: string }>`
    SELECT user_id
    FROM meta_record_subscriptions
    WHERE sheet_id = ${input.sheetId}
      AND record_id = ${input.recordId}
      AND (${input.actorId ?? null}::text IS NULL OR user_id <> ${input.actorId ?? null}::text)
    ORDER BY user_id ASC
  `.execute(db)

  const userIds = subscriptionRows.rows
    .map((row) => (typeof row.user_id === 'string' ? row.user_id : ''))
    .filter((userId) => userId.length > 0)

  if (userIds.length === 0) return { inserted: 0, userIds: [] }

  await sql`
    INSERT INTO meta_record_subscription_notifications (
      id,
      sheet_id,
      record_id,
      user_id,
      event_type,
      actor_id,
      revision_id,
      comment_id
    )
    SELECT
      gen_random_uuid(),
      ${input.sheetId},
      ${input.recordId},
      user_id,
      ${input.eventType},
      ${input.actorId ?? null},
      ${input.revisionId ?? null}::uuid,
      ${input.commentId ?? null}
    FROM unnest(${userIds}::text[]) AS user_id
  `.execute(db)

  return { inserted: userIds.length, userIds }
}

/**
 * Whether a notification belongs to the organization of the access: the one condition of the list, the unread count and
 * both read marks. A notification of a sheet belongs to the organization of the sheet. One that names no sheet belongs
 * to the organization of what it is about, with one arm for each such kind.
 */
function notificationOrgFilter(params: unknown[], access: OrgBoundAccess = {}): string {
  const orgId = fenceOrgOf(access)
  if (orgId === undefined) return ''
  params.push(orgId)
  const org = `$${params.length}`
  const about = (kind: string, target: string): string => `EXISTS (
       SELECT 1 FROM (SELECT sheet_id, record_id, event_type, message) notice
       JOIN ${target} JOIN orgs o ON o.org_id = target.org_id AND o.status = 'active'
       WHERE ${kind} AND target.org_id = ${org})`
  const kinds = [
    `sheet_id IN (SELECT s.id ${ACTIVE_SHEETS} WHERE b.org_id = ${org})`,
    about(isApprovalNotice('notice'), `approval_instances target ON target.id = ${noticeInstance('notice')}`),
    about(isLearningNotice('notice'), `LATERAL (${learningOrgs('notice')}) target ON true`),
  ]
  return ` AND (${kinds.join(' OR ')})`
}

export async function listRecordSubscriptionNotifications(
  query: QueryFn,
  input: { access?: OrgBoundAccess; userId: string; sheetId?: string; recordId?: string; limit?: number; offset?: number },
): Promise<RecordSubscriptionNotification[]> {
  const limit = Math.min(Math.max(Number(input.limit ?? 50), 1), 100)
  const offset = Math.max(Number(input.offset ?? 0), 0)
  const params: unknown[] = [input.userId, limit, offset]
  const filters: string[] = ['user_id = $1']
  if (input.sheetId) {
    params.push(input.sheetId)
    filters.push(`sheet_id = $${params.length}`)
  }
  if (input.recordId) {
    params.push(input.recordId)
    filters.push(`record_id = $${params.length}`)
    if (isMultiOrgStrict()) {
      filters.push(`sheet_id IN (SELECT r.sheet_id FROM meta_records r WHERE r.id = $${params.length})`)
    }
  }
  const result = await query(
    `SELECT id, sheet_id, record_id, user_id, event_type, actor_id, revision_id, comment_id, message, created_at, read_at
     FROM meta_record_subscription_notifications
     WHERE ${filters.join(' AND ')}${notificationOrgFilter(params, input.access)}
     ORDER BY created_at DESC, id DESC
     LIMIT $2 OFFSET $3`,
    params,
  )
  return (result.rows as Array<Record<string, unknown>>).map(serializeNotification)
}

// Notification Center S1 — mark-read / unread-count over the actor's OWN notifications.
// SELF-SCOPED: every statement filters `user_id = $1`, so a caller can only ever touch their own
// rows — passing another user's notification id is a silent no-op (0 rows), never a cross-user write.
export async function markRecordSubscriptionNotificationsRead(
  query: QueryFn,
  input: { access?: OrgBoundAccess; userId: string; ids: string[] },
): Promise<number> {
  const ids = input.ids.filter((id) => typeof id === 'string' && id.length > 0)
  if (ids.length === 0) return 0
  // Only flip still-unread rows so the returned count is the number actually transitioned (idempotent
  // re-marks return 0). `user_id = $1` is the cross-user guard. Compare `id::text = ANY($2)` rather than
  // casting the input to uuid[] — a malformed/non-uuid id then simply fails to match (0 rows) instead of
  // throwing a Postgres invalid-uuid error that would surface as a 500.
  const params: unknown[] = [input.userId, ids]
  const result = await query(
    `UPDATE meta_record_subscription_notifications
     SET read_at = now()
     WHERE user_id = $1 AND id::text = ANY($2) AND read_at IS NULL${notificationOrgFilter(params, input.access)}`,
    params,
  )
  return Number(result.rowCount ?? 0)
}

export async function markAllRecordSubscriptionNotificationsRead(
  query: QueryFn,
  input: { access?: OrgBoundAccess; userId: string },
): Promise<number> {
  const params: unknown[] = [input.userId]
  const result = await query(
    `UPDATE meta_record_subscription_notifications
     SET read_at = now()
     WHERE user_id = $1 AND read_at IS NULL${notificationOrgFilter(params, input.access)}`,
    params,
  )
  return Number(result.rowCount ?? 0)
}

export async function countUnreadRecordSubscriptionNotifications(
  query: QueryFn,
  input: { access?: OrgBoundAccess; userId: string },
): Promise<number> {
  const params: unknown[] = [input.userId]
  const result = await query(
    `SELECT COUNT(*)::int AS count
     FROM meta_record_subscription_notifications
     WHERE user_id = $1 AND read_at IS NULL${notificationOrgFilter(params, input.access)}`,
    params,
  )
  return Number((result.rows[0] as { count: number } | undefined)?.count ?? 0)
}

function serializeSubscription(row: Record<string, unknown>): RecordSubscription {
  return {
    id: String(row.id),
    sheetId: String(row.sheet_id),
    recordId: String(row.record_id),
    userId: String(row.user_id),
    createdAt: serializeTime(row.created_at),
    updatedAt: serializeTime(row.updated_at),
  }
}

function serializeNotification(row: Record<string, unknown>): RecordSubscriptionNotification {
  return {
    id: String(row.id),
    sheetId: String(row.sheet_id),
    recordId: String(row.record_id),
    userId: String(row.user_id),
    // Map ALL three known types — coercing an unknown value to record.updated
    // would silently mislabel a notification.sent row and hide its message.
    eventType: normalizeEventType(row.event_type),
    actorId: typeof row.actor_id === 'string' ? row.actor_id : null,
    revisionId: typeof row.revision_id === 'string' ? row.revision_id : null,
    commentId: typeof row.comment_id === 'string' ? row.comment_id : null,
    message: typeof row.message === 'string' ? row.message : null,
    createdAt: serializeTime(row.created_at),
    readAt: row.read_at === null || row.read_at === undefined ? null : serializeTime(row.read_at),
  }
}

function normalizeEventType(value: unknown): RecordSubscriptionEventType {
  if (value === 'comment.created') return 'comment.created'
  if (value === 'notification.sent') return 'notification.sent'
  return 'record.updated'
}

function serializeTime(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value ?? '')
}
