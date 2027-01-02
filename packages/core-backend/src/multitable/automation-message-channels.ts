/** Delivery primitives shared between individual rule steps and merged messages. */
import { Logger } from '../core/logger'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { actingForSheet } from '../org/object-org'
import { membershipAtHomeSql } from '../org/org-membership-at-home'
import { keepPrincipals } from '../org/principal-wall'
import type { DingTalkDestinationRow } from '../services/automation-dingtalk'
import type { AutomationDeps } from './automation-executor'
import type { SendDingTalkGroupMessageConfig, SendDingTalkPersonMessageConfig } from './automation-actions'
import { loadSheetMemberUserIdSet, type QueryFn } from './permission-service'
import { insertRecordSubscriptionNotifications } from './record-subscription-service'

// The same transport and response checks serve ordinary and merged rule actions.
export {
  DINGTALK_GROUP_TIMEOUT_MS,
  resolveDingTalkCredentials,
  resolveDingTalkGroupWebhook,
  sendDingTalkGroupMarkdown,
  sendDingTalkPersonBatch,
  type DingTalkDestinationRow,
} from '../services/automation-dingtalk'

const logger = new Logger('AutomationExecutor')

export const AUTOMATION_RECIPIENT_NOT_AUTHORIZED_ERROR =
  '通知接收人不在可选人员范围内，请在编辑器中改选（RECIPIENT_NOT_AUTHORIZED）'

export const AUTOMATION_NOTIFICATION_ROSTER_UNAVAILABLE_ERROR =
  '通知接收人名册暂时读不到，未发送通知，请稍后重试（ROSTER_UNAVAILABLE）'

/** Shared recipient normalization for saving, executing and batching notifications. */
export function normalizeNotificationRecipients(userIds: unknown): string[] {
  return Array.from(new Set(
    (Array.isArray(userIds) ? userIds : [])
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter(Boolean),
  ))
}

type NotificationRecipientGate =
  /** The recipients to write to: in strict mode without those who are no active member of the sheet's organization. */
  | { ok: true; recipients: string[] }
  | { ok: false; error: string; rejected: number }

/**
 * Every recipient must be on the platform's selectable-people roster (same as the button
 * route). A failed read and an empty roster both refuse the entire send. Merged messages
 * additionally check sheet, view and record access. Simulation remains database-free.
 */
export async function checkNotificationRecipients(
  queryFn: QueryFn,
  recipients: string[],
  context: { ruleId: string; sheetId: string },
): Promise<NotificationRecipientGate> {
  let memberSet: Set<string>
  try {
    memberSet = await loadSheetMemberUserIdSet(queryFn, context.sheetId)
    recipients = (await keepPrincipals(queryFn, { sheetId: context.sheetId }, { userIds: recipients })).userIds
  } catch (err) {
    logger.warn('[automation.send_notification] recipient roster unreadable; delivery refused', {
      sheetId: context.sheetId,
      ruleId: context.ruleId,
      requested: recipients.length, // counts only — never the ids, never the message
      error: err instanceof Error ? err.name : 'unknown',
    })
    return { ok: false, error: AUTOMATION_NOTIFICATION_ROSTER_UNAVAILABLE_ERROR, rejected: recipients.length }
  }

  const rejected = recipients.filter((userId) => !memberSet.has(userId)).length
  if (rejected > 0) {
    logger.warn('[automation.send_notification] recipients rejected: outside selectable-people roster', {
      sheetId: context.sheetId,
      ruleId: context.ruleId,
      requested: recipients.length,
      rejected, // counts only — never the ids, never the message
    })
    return { ok: false, error: AUTOMATION_RECIPIENT_NOT_AUTHORIZED_ERROR, rejected }
  }
  return { ok: true, recipients }
}

/**
 * The caller controls the transaction boundary. The returned event is for after commit only.
 * Replaying an idempotent insert does not manufacture a second realtime notification. Strict mode answers the people it
 * wrote to, and the event names them only.
 */
export async function persistAutomationNotification(
  query: QueryFn,
  notification: { userIds: string[]; sheetId: string; recordId?: string; message: string; actorId?: string | null },
  idempotencyKey?: string,
) {
  const { inserted, userIds } = await insertRecordSubscriptionNotifications(query, {
    ...notification,
    eventType: 'notification.sent',
    actorId: notification.actorId ?? null,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  })
  return {
    inserted,
    userIds,
    emit(eventBus: AutomationDeps['eventBus']) {
      if (inserted > 0) eventBus.emit('automation.notification', userIds ? { ...notification, userIds } : notification)
    },
  }
}

// DingTalk group/person message limits: robot markdown title tops out around
// 128 chars and markdown body around 20000 chars upstream. A rendered
// template that exceeds either would otherwise be rejected (or silently
// mangled) by DingTalk outright; truncate with an ellipsis so delivery still
// goes through instead of failing on oversized input.
export const DINGTALK_MESSAGE_TITLE_MAX_LENGTH = 128
export const DINGTALK_MESSAGE_BODY_MAX_LENGTH = 20_000

export function truncateDingTalkMessageText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value
  if (maxLength <= 1) return value.slice(0, maxLength)
  return `${value.slice(0, maxLength - 1)}…`
}

/**
 * Assemble the message body + its 快捷入口 link block within DingTalk's body limit.
 * The link block is the actionable part of the message, so it gets its budget first
 * and the rendered body absorbs the truncation — truncating the assembled string
 * instead would silently drop the links whenever a template body ran long.
 */
export function composeDingTalkBodyWithLinks(renderedBody: string, linkLines: string[]): string {
  const linkSection = linkLines.length > 0 ? ['**快捷入口**', ...linkLines].join('\n') : ''
  const separatorLength = linkSection && renderedBody ? 2 : 0
  const bodyBudget = Math.max(0, DINGTALK_MESSAGE_BODY_MAX_LENGTH - linkSection.length - separatorLength)
  return [truncateDingTalkMessageText(renderedBody, bodyBudget), linkSection]
    .filter(Boolean)
    .join('\n\n')
}

export function resolveAutomationAppBaseUrl(): string | null {
  const raw = process.env.PUBLIC_APP_URL?.trim() || process.env.APP_BASE_URL?.trim() || ''
  if (!raw) return null
  return raw.endsWith('/') ? raw : `${raw}/`
}

export function buildAppLink(baseUrl: string, path: string, search?: Record<string, string>): string {
  const url = new URL(path.replace(/^\//, ''), baseUrl)
  for (const [key, value] of Object.entries(search ?? {})) {
    url.searchParams.set(key, value)
  }
  return url.toString()
}

export function lookupTemplateValue(path: string, data: Record<string, unknown>): unknown {
  const segments = path.split('.').filter(Boolean)
  let current: unknown = data
  for (const segment of segments) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

function normalizeIdScalar(value: unknown, objectKeys: string[]): string[] {
  if (typeof value === 'string') {
    return value
      .split(/[\n,]+/)
      .map((entry) => entry.trim())
      .filter(Boolean)
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return [String(value)]
  }
  if (typeof value === 'object' && value && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    for (const key of objectKeys) {
      const candidate = record[key]
      if (typeof candidate === 'string' && candidate.trim()) return [candidate.trim()]
      if (typeof candidate === 'number' && Number.isFinite(candidate)) return [String(candidate)]
    }
  }
  return []
}

function normalizeUserIdScalar(value: unknown): string[] {
  return normalizeIdScalar(value, ['localUserId', 'userId', 'id', 'value'])
}

function normalizeMemberGroupIdScalar(value: unknown): string[] {
  return normalizeIdScalar(value, ['memberGroupId', 'groupId', 'subjectId', 'id', 'value'])
}

function normalizeGroupDestinationIdScalar(value: unknown): string[] {
  return normalizeIdScalar(value, ['destinationId', 'groupDestinationId', 'id', 'value'])
}

function normalizeUserIdsFromUnknown(value: unknown): string[] {
  if (Array.isArray(value)) {
    return Array.from(new Set(
      value.flatMap((entry) => normalizeUserIdsFromUnknown(entry)),
    ))
  }
  return normalizeUserIdScalar(value)
}

function normalizeMemberGroupIdsFromUnknown(value: unknown): string[] {
  if (Array.isArray(value)) {
    return Array.from(new Set(
      value.flatMap((entry) => normalizeMemberGroupIdsFromUnknown(entry)),
    ))
  }
  return normalizeMemberGroupIdScalar(value)
}

function normalizeGroupDestinationIdsFromUnknown(value: unknown): string[] {
  if (Array.isArray(value)) {
    return Array.from(new Set(
      value.flatMap((entry) => normalizeGroupDestinationIdsFromUnknown(entry)),
    ))
  }
  return normalizeGroupDestinationIdScalar(value)
}

function normalizeRecipientFieldPath(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  return trimmed.replace(/^record\./, '')
}

export function normalizeRecipientFieldPaths(primary: unknown, additional: unknown): string[] {
  const values = [
    primary,
    ...(Array.isArray(additional) ? additional : [additional]),
  ]

  return Array.from(new Set(
    values
      .flatMap((value) => {
        if (typeof value !== 'string') return []
        return value
          .split(/[\n,]+/)
          .map((entry) => normalizeRecipientFieldPath(entry))
          .filter(Boolean)
      }),
  ))
}

function resolveRecipientUserIdsFromRecord(recordData: Record<string, unknown>, fieldPaths: unknown[]): string[] {
  return Array.from(new Set(
    fieldPaths.flatMap((fieldPath) => {
      const normalizedPath = normalizeRecipientFieldPath(fieldPath)
      if (!normalizedPath) return []
      return normalizeUserIdsFromUnknown(lookupTemplateValue(normalizedPath, recordData))
    }),
  ))
}

function resolveRecipientMemberGroupIdsFromRecord(recordData: Record<string, unknown>, fieldPaths: unknown[]): string[] {
  return Array.from(new Set(
    fieldPaths.flatMap((fieldPath) => {
      const normalizedPath = normalizeRecipientFieldPath(fieldPath)
      if (!normalizedPath) return []
      return normalizeMemberGroupIdsFromUnknown(lookupTemplateValue(normalizedPath, recordData))
    }),
  ))
}

export function resolveGroupDestinationIdsFromRecord(recordData: Record<string, unknown>, fieldPaths: unknown[]): string[] {
  return Array.from(new Set(
    fieldPaths.flatMap((fieldPath) => {
      const normalizedPath = normalizeRecipientFieldPath(fieldPath)
      if (!normalizedPath) return []
      return normalizeGroupDestinationIdsFromUnknown(lookupTemplateValue(normalizedPath, recordData))
    }),
  ))
}

export function resolveDingTalkSources(
  config: SendDingTalkPersonMessageConfig | Record<string, unknown>,
  recordData: Record<string, unknown>,
) {
  const staticUserIds = normalizeNotificationRecipients(config.userIds)
  const staticMemberGroupIds = normalizeNotificationRecipients(config.memberGroupIds)
  const recipientFieldPaths = normalizeRecipientFieldPaths(config.userIdFieldPath, config.userIdFieldPaths)
  const memberGroupRecipientFieldPaths = normalizeRecipientFieldPaths(config.memberGroupIdFieldPath, config.memberGroupIdFieldPaths)
  const recordUserIds = resolveRecipientUserIdsFromRecord(recordData, recipientFieldPaths)
  const recordMemberGroupIds = resolveRecipientMemberGroupIdsFromRecord(recordData, memberGroupRecipientFieldPaths)
  const memberGroupIds = Array.from(new Set([...staticMemberGroupIds, ...recordMemberGroupIds]))
  return { staticUserIds, recipientFieldPaths, memberGroupRecipientFieldPaths, recordUserIds, recordMemberGroupIds, memberGroupIds }
}

/**
 * Batched resolution keeps the membership relation to partition rows by the groups on each record. Strict mode finds the
 * groups of the given organization only: one of another organization is missing, like one nobody has.
 */
export async function loadDingTalkGroupRecipients(query: QueryFn, memberGroupIds: string[], orgId: string | undefined, byGroup = false) {
  const usersByGroup = new Map<string, string[]>()
  const memberGroupUserIds = new Set<string>()
  if (!memberGroupIds.length) return { missingGroupIds: [] as string[], memberGroupUserIds: [] as string[], usersByGroup }

  const strict = isMultiOrgStrict()
  const existing = await query(
    `SELECT id::text AS id FROM platform_member_groups WHERE id::text = ANY($1::text[])${strict ? ' AND org_id = $2' : ''}`,
    [memberGroupIds, ...(strict ? [orgId ?? null] : [])],
  )
  const existingGroupIds = new Set((existing.rows as { id: string }[]).map((row) => row.id?.trim()).filter(Boolean))
  const missingGroupIds = memberGroupIds.filter((groupId) => !existingGroupIds.has(groupId))
  if (!missingGroupIds.length) {
    const members = await query(
      `SELECT DISTINCT gm.user_id::text AS local_user_id${byGroup ? ', gm.group_id::text AS group_id' : ''}
         FROM platform_member_group_members gm
         JOIN users u ON u.id = gm.user_id
        WHERE gm.group_id::text = ANY($1::text[])
          AND u.is_active = TRUE`,
      [memberGroupIds],
    )
    for (const row of members.rows as { local_user_id: string; group_id?: string }[]) {
      const id = row.local_user_id?.trim()
      if (!id) continue
      memberGroupUserIds.add(id)
      if (row.group_id) {
        const ids = usersByGroup.get(row.group_id) ?? []
        ids.push(id)
        usersByGroup.set(row.group_id, ids)
      }
    }
  }
  return { missingGroupIds, memberGroupUserIds: [...memberGroupUserIds], usersByGroup }
}

export function resolveDingTalkGroupSources(
  config: SendDingTalkGroupMessageConfig | Record<string, unknown>,
  recordData: Record<string, unknown>,
) {
  const staticDestinationIds = Array.from(new Set([
    ...(Array.isArray(config.destinationIds)
      ? config.destinationIds
        .filter((value): value is string => typeof value === 'string')
        .map((value) => value.trim())
        .filter(Boolean)
      : []),
    ...(typeof config.destinationId === 'string' && config.destinationId.trim()
      ? [config.destinationId.trim()]
      : []),
  ]))
  const destinationFieldPaths = normalizeRecipientFieldPaths(config.destinationIdFieldPath, config.destinationIdFieldPaths)
  const recordDestinationIds = resolveGroupDestinationIdsFromRecord(recordData, destinationFieldPaths)
  const destinationIds = Array.from(new Set([...staticDestinationIds, ...recordDestinationIds]))
  return { staticDestinationIds, destinationFieldPaths, recordDestinationIds, destinationIds }
}

/** Authorize using the rule creator. Org destinations require both an active membership
 * at home and an active platform user (#4526). Both senders also require enabled=true.
 * Strict mode finds the destinations of the organization of the sheet only, while it is active. */
export async function loadDingTalkDestinations(
  query: QueryFn, destinationIds: string[], sheetId: string, createdBy: string,
) {
  const strict = isMultiOrgStrict()
  const { actingOrgId } = await actingForSheet(query, sheetId)
  const owner = strict ? ` AND dg.owner_org_id = $4 AND (dg.org_id IS NULL OR dg.org_id = $4)
        AND EXISTS (SELECT 1 FROM orgs WHERE org_id = dg.owner_org_id AND status = 'active')` : ''
  const destinationResult = await query(
    `SELECT id, name, webhook_url, secret, enabled
       FROM dingtalk_group_destinations dg
      WHERE id = ANY($1)${owner}
        AND (
          sheet_id = $2
          OR (sheet_id IS NULL AND org_id IS NULL AND created_by = $3)
          OR (
            sheet_id IS NULL
            AND org_id IS NOT NULL
            AND EXISTS (
              SELECT 1
              FROM user_orgs uo
              JOIN users u ON u.id = uo.user_id
              WHERE uo.user_id = $3
                AND uo.org_id = dg.org_id
                AND uo.is_active = true
                AND u.is_active = true
                AND ${membershipAtHomeSql('uo.user_id', 'uo.org_id')}
            )
          )
        )`,
    [destinationIds, sheetId, createdBy, ...(strict ? [actingOrgId ?? null] : [])],
  )
  const destinations = destinationResult.rows as DingTalkDestinationRow[]
  return new Map(destinations.map((destination) => [destination.id, destination]))
}
