/**
 * Strict mode: an administrator gives an account a way to sign in, with the proof in which the owner of the account
 * confirmed it. A proof that does not hold is answered like a missing one, whatever is wrong with it.
 *
 * The rows the change writes are locked here, before the session and the proof: that is their place in the lock order.
 * The caller has locked the rows of the users.
 */
import type { AccessGraphTransactionClient, LockedAccessGraphUser } from '../directory/access-graph-mutex'
import type { Queryable } from '../multitable/automation-durable-dispatcher'
import { AccountLinkRefusedError } from './account-link-refusal'
import { holdTargetsInUse, readLinkTarget, readPermissionTargets } from './security-action-directory-target'
import type { SecurityActionHandedOverInput } from './security-action-proof'

const PROVIDER = 'dingtalk'

/** `undefined` and `null` are no proof. Everything else was sent as one and has to hold, also where none is needed. */
export function isProofSent(proof: unknown): boolean {
  return proof !== undefined && proof !== null
}

/**
 * How many confirmations one `dingtalk-grants/bulk` request may bring. Each one is read and consumed on its own while the
 * transaction of the whole batch holds its rows, so a batch stays small; it still takes effect as a whole or not at all.
 * `batch-bind` commits each entry on its own and is not limited by this.
 */
export const MAX_CONFIRMATIONS_PER_REQUEST = 50

export function countProofsSent(sent: unknown): number {
  return sent !== null && typeof sent === 'object' ? Object.values(sent).filter(isProofSent).length : 0
}

/** The proofs of a request about several people, by user id. */
export function proofsByUser(sent: unknown, userIds: readonly string[]): (userId: string) => unknown {
  if (!isProofSent(sent)) return () => undefined
  // Malformed batches and proofs for unselected users must not silently turn into
  // a request without proofs, even when every selected account is exempt.
  const selected = new Set(userIds)
  if (sent === null || typeof sent !== 'object' || Array.isArray(sent)
    || Object.entries(sent).some(([id, proof]) => !selected.has(id) && isProofSent(proof))) {
    throw new AccountLinkRefusedError('LOGIN_IDENTITY_CONFIRMATION_REQUIRED')
  }
  const proofs = sent as Record<string, unknown>
  return (userId) => (Object.hasOwn(proofs, userId) ? proofs[userId] : undefined)
}

async function consumeProof(client: Queryable, input: SecurityActionHandedOverInput): Promise<void> {
  // Loaded when a proof was sent: the module brings the session service, which the directory scripts do without.
  const { consumeHandedOverSecurityActionProof, SecurityActionProofError } = await import('./security-action-proof')
  try {
    await consumeHandedOverSecurityActionProof(client, input)
  } catch (error) {
    // A database that failed says nothing about the proof.
    if (!(error instanceof SecurityActionProofError) || error.code === 'SECURITY_ACTION_UNAVAILABLE') throw error
    throw new AccountLinkRefusedError('LOGIN_IDENTITY_CONFIRMATION_REQUIRED')
  }
}

async function lockPermissions(client: AccessGraphTransactionClient, userIds: readonly string[]): Promise<void> {
  await client.query(
    `SELECT 1 FROM user_external_auth_grants WHERE provider = $1 AND local_user_id = ANY($2::text[]) ORDER BY local_user_id FOR UPDATE`,
    [PROVIDER, userIds],
  )
}

/** A link with this directory account, with the identity and the permission to sign in that are written with it. */
export async function consumeLinkConfirmation(
  client: AccessGraphTransactionClient,
  link: { owner: LockedAccessGraphUser; directoryAccountId: string; proof: unknown },
): Promise<void> {
  const { owner, directoryAccountId, proof } = link
  await client.query(`SELECT 1 FROM directory_account_links WHERE directory_account_id = $1::uuid FOR UPDATE`, [directoryAccountId])
  await client.query(`SELECT 1 FROM user_external_identities WHERE provider = $1 AND local_user_id = $2 FOR UPDATE`, [PROVIDER, owner.id])
  await lockPermissions(client, [owner.id])
  const target = await readLinkTarget(client as Queryable, directoryAccountId)
  // The connection is judged again here: it may have been paused since the owner confirmed. The proof then stays unused.
  const targets = await holdTargetsInUse(client as Queryable, target ? [target] : [])
  await consumeProof(client as Queryable, { proof, purpose: 'external_identity_bind', lockedUser: owner, targets })
}

/** The permission to sign in, for several people, each with the proof they gave. */
export async function consumePermissionConfirmations(
  client: AccessGraphTransactionClient,
  people: ReadonlyArray<{ owner: LockedAccessGraphUser; proof: unknown }>,
): Promise<void> {
  const userIds = people.map(({ owner }) => owner.id)
  const targets = await readPermissionTargets(client as Queryable, userIds, { hold: true })
  // As for a link: a connection that was switched off since the owner confirmed stands for nothing now.
  const inUse = new Set(await holdTargetsInUse(client as Queryable, [...targets.values()].flat()))
  await lockPermissions(client, userIds)
  for (const { owner, proof } of people) {
    await consumeProof(client as Queryable, {
      proof, purpose: 'login_grant_enable', lockedUser: owner,
      targets: (targets.get(owner.id) ?? []).filter((target) => inUse.has(target)),
    })
  }
}
