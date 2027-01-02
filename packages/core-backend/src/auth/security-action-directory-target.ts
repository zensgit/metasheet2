/**
 * The target of the two security actions that give an account a way to sign in with DingTalk: a directory account, the
 * entry of one member of an enterprise in a directory of the organization.
 *
 * The witness covers the account's id, the enterprise, the provider and the two identifiers a link stores, so a proof
 * stands for exactly the identity its owner confirmed. The same reads serve both sides: the resolvers answer the person
 * who confirms, and the transaction that carries the change out takes its targets from here as well.
 */
import { createHash } from 'node:crypto'
import { isDirectoryConnectionInUse } from '../directory/org-directory-sources'
import type { Queryable } from '../multitable/automation-durable-dispatcher'
import type {
  SecurityActionHandedOverTarget, SecurityActionTargetRequest, SecurityActionTargetResolution,
} from './security-action-proof'

const PROVIDER = 'dingtalk'
const WITNESS_DOMAIN = 'metasheet:security-action:directory-account:v1|'

const ACCOUNT_COLUMNS = `a.id::text AS id, a.provider, a.corp_id, NULLIF(a.union_id, '') AS union_id, NULLIF(a.open_id, '') AS open_id,
       i.id::text AS connection_id, i.org_id`
const ACCOUNTS = `directory_accounts a
  JOIN directory_integrations i ON i.id = a.integration_id AND i.provider = a.provider AND i.corp_id = a.corp_id`

function targetOf(row: Record<string, unknown>): SecurityActionHandedOverTarget {
  const identity = JSON.stringify([row.id, row.corp_id, row.provider, row.union_id, row.open_id])
  return Object.freeze({
    orgId: String(row.org_id),
    connectionId: String(row.connection_id),
    kind: 'empty_slot',
    witness: createHash('sha256').update(WITNESS_DOMAIN + identity, 'utf8').digest('hex'),
    ref: `directory-account:${row.id}`,
  })
}

/** What a link of this directory account stores; null once the member has left the directory. */
export async function readLinkTarget(executor: Queryable, directoryAccountId: string): Promise<SecurityActionHandedOverTarget | null> {
  const { rows } = await executor.query(
    `SELECT ${ACCOUNT_COLUMNS}
  FROM ${ACCOUNTS}
 WHERE a.id = $1::uuid AND a.provider = '${PROVIDER}' AND a.is_active`,
    [directoryAccountId],
  )
  return rows[0] ? targetOf(rows[0]) : null
}

/**
 * What the permission to sign in stands for, per user: the directory accounts linked to them whose identity is the one
 * stored for them. `hold` keeps link, account and identity from being removed until the transaction ends; a directory
 * sync that only refreshes them is not waited for.
 */
export async function readPermissionTargets(
  executor: Queryable, userIds: readonly string[], { hold }: { hold: boolean },
): Promise<Map<string, SecurityActionHandedOverTarget[]>> {
  const { rows } = await executor.query(
    `SELECT l.local_user_id AS user_id, ${ACCOUNT_COLUMNS}
  FROM ${ACCOUNTS}
  JOIN directory_account_links l ON l.directory_account_id = a.id AND l.link_status = 'linked'
  JOIN user_external_identities e ON e.provider = a.provider AND e.local_user_id = l.local_user_id AND e.corp_id = a.corp_id
   AND COALESCE(NULLIF(e.provider_union_id, '') = NULLIF(a.union_id, ''), NULLIF(e.provider_open_id, '') = NULLIF(a.open_id, ''), false)
 WHERE l.local_user_id = ANY($1::text[]) AND a.provider = '${PROVIDER}' AND a.is_active
 ORDER BY l.local_user_id, a.id${hold ? '\n   FOR KEY SHARE OF l, a, e' : ''}`,
    [userIds],
  )
  const targets = new Map<string, SecurityActionHandedOverTarget[]>()
  for (const row of rows) {
    const userId = String(row.user_id)
    targets.set(userId, [...(targets.get(userId) ?? []), targetOf(row)])
  }
  return targets
}

/** Those of the targets whose connection is in use, which it then stays until the transaction ends. */
export async function holdTargetsInUse(
  executor: Queryable, targets: readonly SecurityActionHandedOverTarget[],
): Promise<SecurityActionHandedOverTarget[]> {
  const orgOf = new Map(targets.map((target) => [target.connectionId, target.orgId]))
  const inUse = new Set<string>()
  // One connection after the other, in one order, so that two requests do not wait for each other.
  for (const connectionId of [...orgOf.keys()].sort()) {
    if (await isDirectoryConnectionInUse(executor, orgOf.get(connectionId)!, connectionId, true)) inUse.add(connectionId)
  }
  return targets.filter((target) => inUse.has(target.connectionId))
}

/** The directory account of the request, when it is one of the session's organization and its connection is in use there. */
async function requestedTarget(executor: Queryable, request: SecurityActionTargetRequest): Promise<SecurityActionHandedOverTarget | null> {
  const target = request.directoryAccountId === null ? null : await readLinkTarget(executor, request.directoryAccountId)
  if (!target || target.connectionId !== request.connectionId || target.orgId !== request.orgId) return null
  return await isDirectoryConnectionInUse(executor, target.orgId, target.connectionId) ? target : null
}

// One answer for an account that does not exist, is another organization's, has left or whose connection is not in use.
const NOT_PERMITTED: SecurityActionTargetResolution = Object.freeze({ ok: false, refused: 'connection_not_permitted' })

export async function resolveLinkTarget(executor: Queryable, request: SecurityActionTargetRequest): Promise<SecurityActionTargetResolution> {
  const target = await requestedTarget(executor, request)
  return target ? { ok: true, kind: target.kind, witness: target.witness } : NOT_PERMITTED
}

export async function resolvePermissionTarget(executor: Queryable, request: SecurityActionTargetRequest): Promise<SecurityActionTargetResolution> {
  const target = await requestedTarget(executor, request)
  if (!target) return NOT_PERMITTED
  const own = (await readPermissionTargets(executor, [request.userId], { hold: false })).get(request.userId) ?? []
  if (!own.some((candidate) => candidate.witness === target.witness)) return { ok: false, refused: 'target_conflict' }
  return { ok: true, kind: target.kind, witness: target.witness }
}
