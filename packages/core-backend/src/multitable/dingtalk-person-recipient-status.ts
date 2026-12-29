/**
 * DingTalk person-message recipient status — ONE definition of "can this local user be reached".
 *
 * 客户反馈 2026-10-21 item 1: a rule author typed a local user id the sheet roster does not list (a
 * directory-synced user with no multitable role), the editor showed no DingTalk link status for it, and
 * the real run reached 0 people. The send path (automation-executor.ts, send_dingtalk_person_message) and
 * the rule editor's preflight (routes/automation.ts, POST …/automations/dingtalk-person-recipient-status)
 * therefore read the SAME query and the SAME row decision (resolveDingTalkPersonRecipientRows), so the
 * PREFLIGHT can never answer "reachable" for a user the sender would skip. (The editor's suggestion list
 * still shows the roster's own DingTalk flags until a picked user's preflight answer arrives.)
 * Like the sender, it is not limited to users with a multitable role (review round 1c decision).
 * `dingtalkLinked` is the link itself: an INACTIVE user may still be linked (the sender skips them because
 * they are inactive, and the editor says 已停用).
 *
 * Conditions (unchanged from the sender, DT-OPS-04): the user row exists; `is_active`; and the most
 * recently updated `directory_account_links` row with `link_status = 'linked'` to an ACTIVE `dingtalk`
 * `directory_accounts` row, whose `external_user_id` is the DingTalk userid (its integration is carried
 * so the sender can notify with the right corp's credentials).
 */

import { dingTalkAccountSourceJoin } from '../integrations/dingtalk/runtime-policy'
import { fenceOrgOf, type OrgBoundAccess } from '../org/object-org'
import { activeMemberInOrgSql } from '../org/org-membership'

export type DingTalkPersonRecipientStatusQueryFn = (
  sql: string,
  params?: unknown[],
) => Promise<{ rows: unknown[] }>

/** Strict mode: the live connection of the organization that a linked account `a` is written to through. */
export function dingTalkConnectionOfOrgJoin(orgParameter: string): string {
  return `
             JOIN directory_integrations i ON i.id = a.integration_id
              AND i.provider = 'dingtalk' AND i.status = 'active' AND i.org_id = ${orgParameter}${dingTalkAccountSourceJoin()}`
}

function recipientSql(scoped: boolean): string {
  const integration = scoped ? dingTalkConnectionOfOrgJoin('$2') : ''
  return `SELECT u.id AS local_user_id,
              u.is_active AS local_user_active,
              linked.external_user_id AS dingtalk_user_id,
              linked.integration_id AS integration_id
         FROM users u
         LEFT JOIN LATERAL (
           SELECT a.external_user_id, a.integration_id::text AS integration_id
             FROM directory_account_links l
             JOIN directory_accounts a ON a.id = l.directory_account_id${integration}
            WHERE l.local_user_id = u.id
              AND l.link_status = 'linked'
              AND a.provider = 'dingtalk'
              AND a.is_active = TRUE
            ORDER BY a.updated_at DESC
            LIMIT 1
         ) linked ON TRUE
        WHERE u.id = ANY($1::text[])${scoped ? ' AND ' + activeMemberInOrgSql('u.id', '$2') : ''}`
}

export const DINGTALK_PERSON_RECIPIENT_STATUS_SQL = recipientSql(false)

/** Filter before ordering the linked accounts. The most recent link can belong to a previous organization. */
export function readDingTalkRecipientsInOrg(
  query: DingTalkPersonRecipientStatusQueryFn,
  userIds: string[],
  orgId: string | null | undefined,
): Promise<{ rows: unknown[] }> {
  if (!orgId) return Promise.resolve({ rows: [] })
  return query(recipientSql(true), [userIds, orgId])
}

/** Most ids one preflight request may ask about (a rule's typed recipient list, not a directory scan). */
export const DINGTALK_PERSON_RECIPIENT_STATUS_MAX_IDS = 200
/** Longest local user id the preflight accepts (ids are opaque text; this only bounds the request). */
export const DINGTALK_PERSON_RECIPIENT_STATUS_MAX_ID_LENGTH = 256

/** Booleans only — no name, email, DingTalk userid or integration ever leaves this module. */
export interface DingTalkPersonRecipientStatus {
  userId: string
  exists: boolean
  active: boolean
  dingtalkLinked: boolean
}

export type DingTalkPersonRecipientIdsParse =
  | { ok: true; userIds: string[] }
  | { ok: false; code: 'USER_IDS_REQUIRED' | 'INVALID_USER_IDS' | 'TOO_MANY_USER_IDS' }

// C0 controls and DEL: an id carrying them is not something a person typed into the editor.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

/** Validate + trim + dedupe the request's `userIds`. Order of first appearance is kept. */
export function parseDingTalkPersonRecipientIds(raw: unknown): DingTalkPersonRecipientIdsParse {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, code: 'USER_IDS_REQUIRED' }
  const seen = new Set<string>()
  for (const entry of raw) {
    if (typeof entry !== 'string') return { ok: false, code: 'INVALID_USER_IDS' }
    const id = entry.trim()
    if (!id || id.length > DINGTALK_PERSON_RECIPIENT_STATUS_MAX_ID_LENGTH || CONTROL_CHARS.test(id)) {
      return { ok: false, code: 'INVALID_USER_IDS' }
    }
    seen.add(id)
    if (seen.size > DINGTALK_PERSON_RECIPIENT_STATUS_MAX_IDS) return { ok: false, code: 'TOO_MANY_USER_IDS' }
  }
  return { ok: true, userIds: Array.from(seen) }
}

export interface DingTalkPersonReachableRecipient {
  localUserId: string
  dingtalkUserId: string
  integrationId: string
}

export interface DingTalkPersonRecipientResolution {
  /** Local users that exist (first row per user) → whether they are active. Only to explain skips. */
  activeByUserId: Map<string, boolean>
  /** Local users that exist (first row per user) → whether they carry a DingTalk link. */
  linkedByUserId: Map<string, boolean>
  /** The users the sender notifies: first row per user that is active AND linked. */
  reachable: Map<string, DingTalkPersonReachableRecipient>
}

/**
 * Review round 2: THE row → recipient decision, used by the sender (automation-executor.ts,
 * send_dingtalk_person_message) and by the preflight below — so the two cannot drift apart. Rows are
 * DINGTALK_PERSON_RECIPIENT_STATUS_SQL rows (one per user: users.id is the primary key and the link is a
 * LIMIT 1 lateral); the "first row per user" rules only matter if that ever changes.
 */
export function resolveDingTalkPersonRecipientRows(rows: unknown[]): DingTalkPersonRecipientResolution {
  const activeByUserId = new Map<string, boolean>()
  const linkedByUserId = new Map<string, boolean>()
  const reachable = new Map<string, DingTalkPersonReachableRecipient>()
  for (const raw of rows as Array<Record<string, unknown>>) {
    const localUserId = typeof raw.local_user_id === 'string' ? raw.local_user_id.trim() : ''
    if (!localUserId) continue
    const dingtalkUserId = typeof raw.dingtalk_user_id === 'string' ? raw.dingtalk_user_id.trim() : ''
    const integrationId = typeof raw.integration_id === 'string' ? raw.integration_id.trim() : ''
    const isActive = raw.local_user_active === true
    if (!activeByUserId.has(localUserId)) {
      activeByUserId.set(localUserId, isActive)
      linkedByUserId.set(localUserId, dingtalkUserId.length > 0)
    }
    if (!isActive || !dingtalkUserId || reachable.has(localUserId)) continue
    reachable.set(localUserId, { localUserId, dingtalkUserId, integrationId })
  }
  return { activeByUserId, linkedByUserId, reachable }
}

/**
 * Status of each requested id, in request order. An id with no user row → all false. `dingtalkLinked`
 * is the link itself (an inactive user may still be linked); the sender reaches a user only when
 * `active && dingtalkLinked`.
 */
export async function readDingTalkPersonRecipientStatuses(
  queryFn: DingTalkPersonRecipientStatusQueryFn,
  userIds: string[],
  access: OrgBoundAccess = {},
): Promise<DingTalkPersonRecipientStatus[]> {
  if (userIds.length === 0) return []
  const orgId = fenceOrgOf(access)
  const result = orgId === undefined
    ? await queryFn(DINGTALK_PERSON_RECIPIENT_STATUS_SQL, [userIds])
    : await readDingTalkRecipientsInOrg(queryFn, userIds, orgId)
  const resolution = resolveDingTalkPersonRecipientRows(result.rows)
  return userIds.map((userId) => ({
    userId,
    exists: resolution.activeByUserId.has(userId),
    active: resolution.activeByUserId.get(userId) ?? false,
    dingtalkLinked: resolution.linkedByUserId.get(userId) ?? false,
  }))
}
