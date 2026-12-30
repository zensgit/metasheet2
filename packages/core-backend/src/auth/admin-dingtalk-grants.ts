import {
  supersedeDeprovisionEvidenceForAccessGraphWrite, type AccessGraphTransactionClient, type LockedAccessGraphUser,
} from '../directory/access-graph-mutex'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { AccountLinkRefusedError } from './account-link-refusal'
import { consumePermissionConfirmations, isProofSent } from './login-identity-confirmation'

const DINGTALK_PROVIDER = 'dingtalk'
const DINGTALK_OPEN_ID_REQUIRED_FOR_GRANT_ERROR =
  'User is missing DingTalk openId and cannot enable DingTalk login grant yet: with the account bound to its DingTalk member and activated, have them sign in with DingTalk once, then refresh and enable DingTalk login'

/** Strict mode: the locked rows of the users, and the proof in which each of them confirmed the permission. */
export type DingTalkGrantConfirmations = Readonly<{
  owners: ReadonlyMap<string, LockedAccessGraphUser>
  proofOf: (userId: string) => unknown
}>

export async function assertUsersCanEnableDingTalkGrant(
  client: AccessGraphTransactionClient,
  userIds: string[],
  confirmations?: DingTalkGrantConfirmations,
): Promise<void> {
  if (userIds.length === 0) return

  if (isMultiOrgStrict()) {
    // Switching the permission on is the person's to confirm, also for one who still waits for activation. This switch
    // writes none without a confirmation; the request that makes an account, and its activation, write their own.
    const toConfirm = await client.query(
      `SELECT u.id FROM users u
        WHERE u.id = ANY($2::text[])
          AND NOT EXISTS (SELECT 1 FROM user_external_auth_grants g WHERE g.provider = $1 AND g.local_user_id = u.id AND g.enabled)`,
      [DINGTALK_PROVIDER, userIds],
    )
    const confirmed = [...confirmations?.owners.values() ?? []]
      .map((owner) => ({ owner, proof: confirmations?.proofOf(owner.id) }))
      .filter(({ proof }) => isProofSent(proof))
    const confirmedIds = new Set(confirmed.map(({ owner }) => owner.id))
    if (toConfirm.rows.some((row) => !confirmedIds.has(String(row.id)))) {
      throw new AccountLinkRefusedError('LOGIN_IDENTITY_CONFIRMATION_REQUIRED')
    }
    if (confirmed.length > 0) await consumePermissionConfirmations(client, confirmed)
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
