/**
 * Local member profile for a person whose only active organization is the default org.
 * Does not create or revive the local integration, and does not write membership, grants,
 * deprovision evidence, or access_generation. The link is `profile` / `local_member_profile`
 * (never `linked`), so departure vouching and other linked-account consumers leave it out.
 */

import { transaction } from '../auth/user-access-transaction'
import { activeMembers } from '../employee-directory/members'
import {
  declareUsersForAccessGraphWrite,
  lockUsersForAccessGraphWrite,
} from './access-graph-mutex'
import {
  LOCAL_MEMBER_PROFILE_LINK_STATUS,
  LOCAL_MEMBER_PROFILE_MATCH_STRATEGY,
  LocalDirectoryConflictError,
  LocalDirectoryValidationError,
  canManageLocalMemberProfile,
} from './local-directory-org'
import { readOrgMembershipHistory, type OrgMembershipHistoryClient } from './org-membership-history'

const DEFAULT_ORG_ID = 'default'
const MAX_NAME_LENGTH = 200
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isLocalMemberProfileTenant(session: { readonly authenticatedTenantId?: string }): boolean {
  return session.authenticatedTenantId === DEFAULT_ORG_ID
}

const STALE_MESSAGE = 'local member profile state changed; retry'
const DUPLICATE_MESSAGE = 'a directory account link already exists for this user'

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505'
}

function stale(): LocalDirectoryConflictError {
  return new LocalDirectoryConflictError(STALE_MESSAGE)
}

function duplicate(): LocalDirectoryConflictError {
  return new LocalDirectoryConflictError(DUPLICATE_MESSAGE)
}

type Refusal = 'ok' | 'stale' | 'duplicate'

/**
 * Same active-member predicate as `employee-directory/members.ts`, plus platform admin
 * (`users.role` or an `admin` role grant), exactly one active org and it is the default,
 * no directory link yet, and no applied deprovision event or effect.
 */
async function profileRefusal(
  client: OrgMembershipHistoryClient,
  actorId: string,
  localUserId: string,
  lock: boolean,
): Promise<Refusal> {
  if (!await canManageLocalMemberProfile(client, actorId, lock)) return 'stale'

  const target = await client.query(
    `WITH members AS (${activeMembers}) SELECT id FROM members WHERE id = $2`,
    [DEFAULT_ORG_ID, localUserId],
  )
  if (target.rows.length !== 1) return 'stale'

  const orgs = await client.query(
    `SELECT org_id
       FROM user_orgs
      WHERE user_id = $1::text AND is_active IS TRUE${lock ? ' FOR SHARE' : ''}`,
    [localUserId],
  )
  if (orgs.rows.length !== 1 || orgs.rows[0]?.org_id !== DEFAULT_ORG_ID) return 'stale'

  const links = await client.query(
    `SELECT 1
       FROM directory_account_links
      WHERE local_user_id = $1::text${lock ? ' FOR UPDATE' : ''}
      LIMIT 1`,
    [localUserId],
  )
  if (links.rows.length > 0) return 'duplicate'

  const history = await readOrgMembershipHistory(client, { userId: localUserId, orgId: DEFAULT_ORG_ID })
  if (history.deprovisionApplied) return 'stale'
  return 'ok'
}

async function activeLocalIntegrationId(client: OrgMembershipHistoryClient, lock: boolean): Promise<string | null> {
  const result = await client.query(
    `SELECT id
       FROM directory_integrations
      WHERE org_id = $1 AND provider = 'local' AND status = 'active'${lock ? ' FOR SHARE' : ''}`,
    [DEFAULT_ORG_ID],
  )
  if (result.rows.length !== 1) return null
  return String(result.rows[0]?.id ?? '')
}

/** Active departments of the one active default local integration, or empty when the pair is ineligible. */
export async function listLocalProfileDepartments(
  actorId: string,
  localUserId: string,
): Promise<{ id: string; name: string }[]> {
  if (!actorId || !localUserId) return []
  return transaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    if (await profileRefusal(client, actorId, localUserId, false) !== 'ok') return []
    const integrationId = await activeLocalIntegrationId(client, false)
    if (!integrationId) return []
    const departments = await client.query(
      `SELECT id::text AS id, name
         FROM directory_departments
        WHERE integration_id = $1::uuid
          AND provider = 'local'
          AND is_active IS TRUE
        ORDER BY order_index, name, id`,
      [integrationId],
    )
    return departments.rows.map((row) => ({ id: String(row.id), name: String(row.name ?? '') }))
  })
}

export async function createLocalMemberProfile(
  actorId: string,
  localUserId: string,
  departmentId: string,
): Promise<{ localUserId: string; departmentId: string; accountId: string }> {
  if (!actorId) throw new LocalDirectoryValidationError('actorId is required')
  if (!localUserId) throw new LocalDirectoryValidationError('localUserId is required')
  if (!departmentId) throw new LocalDirectoryValidationError('departmentId is required')
  if (!UUID_SHAPE.test(departmentId)) throw new LocalDirectoryValidationError('departmentId must be a UUID')

  try {
    return await transaction(async (client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
      // Declare first. Lock the existing integration before the user rows, the same order as the
      // anchor writers, but never insert or revive one.
      const userIds = Array.from(new Set([actorId, localUserId])).sort()
      await declareUsersForAccessGraphWrite(client, userIds)
      const integrationId = await activeLocalIntegrationId(client, true)
      if (!integrationId) throw stale()

      const lockedUsers = await lockUsersForAccessGraphWrite(client, userIds, { lockOnly: true })
      if (!lockedUsers.has(actorId) || !lockedUsers.has(localUserId)) throw stale()
      const refusal = await profileRefusal(client, actorId, localUserId, true)
      if (refusal === 'duplicate') throw duplicate()
      if (refusal !== 'ok') throw stale()

      const departmentRow = await client.query(
        `SELECT id
           FROM directory_departments
          WHERE id = $1::uuid
            AND integration_id = $2::uuid
            AND provider = 'local'
            AND is_active IS TRUE
          FOR UPDATE`,
        [departmentId, integrationId],
      )
      if (departmentRow.rows.length !== 1) throw stale()

      const name = lockedUsers.get(localUserId)?.name?.trim() || localUserId
      if (name.length > MAX_NAME_LENGTH) {
        throw new LocalDirectoryValidationError(`name must be at most ${MAX_NAME_LENGTH} characters`)
      }
      const inserted = await client.query(
        `INSERT INTO directory_accounts (
           integration_id, provider, corp_id, external_user_id, external_key, name, email, mobile,
           title, is_active, raw, last_seen_at, created_at, updated_at
         )
         VALUES ($1, 'local', NULL, $2, $3, $4, NULL, NULL, NULL, true, $5::jsonb, NOW(), NOW(), NOW())
         RETURNING id`,
        [
          integrationId,
          localUserId,
          `${DEFAULT_ORG_ID}:${localUserId}`,
          name,
          JSON.stringify({ source: 'local', localUserId }),
        ],
      )
      const accountId = String(inserted.rows[0]?.id ?? '')
      if (!accountId) throw new Error('local member profile account insert returned no id')
      await client.query(
        `INSERT INTO directory_account_links (
           directory_account_id, local_user_id, link_status, match_strategy, created_at, updated_at
         )
         VALUES ($1, $2, $3::text, $4::text, NOW(), NOW())`,
        [accountId, localUserId, LOCAL_MEMBER_PROFILE_LINK_STATUS, LOCAL_MEMBER_PROFILE_MATCH_STRATEGY],
      )
      await client.query(
        `INSERT INTO directory_account_departments (
           directory_account_id, directory_department_id, is_primary, is_manager, created_at
         )
         VALUES ($1, $2, true, false, NOW())`,
        [accountId, departmentId],
      )
      return { localUserId, departmentId, accountId }
    })
  } catch (error) {
    if (isUniqueViolation(error)) throw duplicate()
    throw error
  }
}
