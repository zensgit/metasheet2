import type { AccessGraphTransactionClient } from '../directory/access-graph-mutex'

/**
 * Strict mode: what an administrator may not do to an account that exists. They decide where somebody works; how that
 * person signs in is for the person to confirm. Fixed codes and sentences, without a name in them.
 */
const REFUSALS = {
  /** The code of every reference to a person (org/principal-wall.ts). Somebody who does not exist gets the same answer. */
  PRINCIPAL_NOT_IN_ORG: [422, 'The local user named here does not belong to this organization.'],
  LINK_TARGET_PRIVILEGED: [409, 'The local user holds administrative rights and cannot be linked by an administrator.'],
  LOGIN_IDENTITY_CONFIRMATION_REQUIRED: [409, 'This would give the user a new way to sign in, which they have to confirm themselves; nothing was changed.'],
} as const

export type AccountLinkRefusalCode = keyof typeof REFUSALS

/** The identity stored for an account at a provider. */
export type StoredSignInIdentity = {
  local_user_id: string
  external_key: string
  provider_union_id: string | null
  provider_open_id: string | null
  corp_id: string | null
}

/**
 * Those of `userIds` whom a change gives a way to sign in that they do not have. What counts is what the change adds: the
 * accounts are there before it, so the owner of each one answered here has to confirm it, also while the account waits
 * for activation. An account that the same operation makes is not asked about; its owner takes it over by activating it.
 */
export async function accountsGivenNewSignIn(
  client: AccessGraphTransactionClient,
  change: {
    provider: string
    userIds: readonly string[]
    /** The permission to sign in is switched on. */
    permission: boolean
    /** For a link: whether the stored identity is the one that the link brings. */
    isSameIdentity?: (stored: StoredSignInIdentity) => boolean
  },
): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT asked.id, g.enabled, i.local_user_id, i.external_key, i.provider_union_id, i.provider_open_id, i.corp_id
       FROM unnest($2::text[]) AS asked(id)
       LEFT JOIN user_external_auth_grants g ON g.provider = $1 AND g.local_user_id = asked.id
       LEFT JOIN user_external_identities i ON i.provider = $1 AND i.local_user_id = asked.id`,
    [change.provider, [...change.userIds]],
  )
  return rows
    .filter((row) => (change.permission && row.enabled !== true)
      || (change.isSameIdentity !== undefined && !(row.local_user_id && change.isSameIdentity(row as StoredSignInIdentity))))
    .map((row) => String(row.id))
}

export class AccountLinkRefusedError extends Error {
  readonly status: 409 | 422

  constructor(readonly code: AccountLinkRefusalCode) {
    super(REFUSALS[code][1])
    this.name = 'AccountLinkRefusedError'
    this.status = REFUSALS[code][0]
  }
}
