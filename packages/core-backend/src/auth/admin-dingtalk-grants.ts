import { supersedeDeprovisionEvidenceForAccessGraphWrite, type AccessGraphTransactionClient } from '../directory/access-graph-mutex'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { AccountLinkRefusedError } from './account-link-refusal'

const DINGTALK_PROVIDER = 'dingtalk'
const DINGTALK_OPEN_ID_REQUIRED_FOR_GRANT_ERROR =
  'User is missing DingTalk openId and cannot enable DingTalk login grant yet: with the account bound to its DingTalk member and activated, have them sign in with DingTalk once, then refresh and enable DingTalk login'

export async function assertUsersCanEnableDingTalkGrant(
  client: AccessGraphTransactionClient,
  userIds: string[],
): Promise<void> {
  if (userIds.length === 0) return

  if (isMultiOrgStrict()) {
    // Switching the permission on is the person's to confirm; one who waits for activation does so by activating.
    const notConfirmed = await client.query(
      `SELECT 1 FROM users u
        WHERE u.id = ANY($2::text[]) AND u.activation_status IS DISTINCT FROM 'pending_activation'
          AND NOT EXISTS (SELECT 1 FROM user_external_auth_grants g WHERE g.provider = $1 AND g.local_user_id = u.id AND g.enabled)
        LIMIT 1`,
      [DINGTALK_PROVIDER, userIds],
    )
    if (notConfirmed.rows.length > 0) throw new AccountLinkRefusedError('LOGIN_IDENTITY_CONFIRMATION_REQUIRED')
  }

  const identityResult = await client.query(
    `SELECT local_user_id, corp_id, provider_open_id
     FROM user_external_identities
     WHERE provider = $1
       AND local_user_id = ANY($2::text[])`,
    [DINGTALK_PROVIDER, userIds],
  )

  const blockedUserIds = new Set<string>()
  for (const row of identityResult.rows as Array<{
    local_user_id: string
    corp_id: string | null
    provider_open_id: string | null
  }>) {
    if (row.corp_id && !row.provider_open_id) {
      blockedUserIds.add(row.local_user_id)
    }
  }

  if (blockedUserIds.size > 0) {
    throw new Error(`${DINGTALK_OPEN_ID_REQUIRED_FOR_GRANT_ERROR} (userIds: ${Array.from(blockedUserIds).sort().join(', ')})`)
  }
}

export async function upsertDingTalkGrants(
  client: AccessGraphTransactionClient,
  userIds: string[],
  enabled: boolean,
  adminUserId: string,
): Promise<string[]> {
  if (userIds.length === 0) return []

  const current = await client.query(
    `SELECT local_user_id, enabled
       FROM user_external_auth_grants
      WHERE provider = $1
        AND local_user_id = ANY($2::text[])`,
    [DINGTALK_PROVIDER, userIds],
  )
  const currentByUserId = new Map(
    (current.rows as Array<{ local_user_id: string; enabled: boolean }>).map(
      (row) => [row.local_user_id, row.enabled],
    ),
  )
  const changedUserIds = userIds.filter(
    (userId) => currentByUserId.get(userId) !== enabled,
  )

  await client.query(
    `INSERT INTO user_external_auth_grants (provider, local_user_id, enabled, granted_by, created_at, updated_at)
     SELECT $1, target_user_id, $2, $3, NOW(), NOW()
     FROM unnest($4::text[]) AS target(target_user_id)
     ON CONFLICT (provider, local_user_id)
     DO UPDATE SET enabled = EXCLUDED.enabled, granted_by = EXCLUDED.granted_by, updated_at = NOW()`,
    [DINGTALK_PROVIDER, enabled, adminUserId, userIds],
  )
  if (changedUserIds.length > 0) {
    await supersedeDeprovisionEvidenceForAccessGraphWrite(client, {
      userIds: changedUserIds,
      actorId: adminUserId,
      reason: 'superseded by administrator DingTalk grant update',
    })
  }
  return changedUserIds
}
