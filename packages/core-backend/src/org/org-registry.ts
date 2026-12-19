/**
 * The organization registry (ADR v5 B.1, MO-A2b): read, create, suspend, resume and close organizations, and close
 * the registry. The database (MO-A2a, `orgs` and its triggers) is the authority; this module issues the commands and
 * maps the database's refusals to stable codes by SQLSTATE and constraint name only (B.0), never by message text.
 *
 * - Creating is an owner step (O layer) and one way: the database accepts an organization created through the API only
 *   while isolation is enforced (`orgs_api_needs_isolation`), and the second organization latches multi-organization
 *   data at once. The command therefore takes a one-way confirmation (the id typed twice and a fixed sentence) and
 *   writes the organization's profile row in the same transaction. It never adds the creator as a member (home
 *   organization rule, B.1).
 * - Closing is final (`orgs_closed_final`); `default` cannot be suspended or closed (`orgs_default_open`); a non-local
 *   directory source must be detached first (`orgs_close_sources_bound`). Data stays as it is (M4).
 * - Closing the registry is an owner step too: every switch row is locked in name order (C.0) before the one-way update,
 *   and malformed or case-conflicting ids refuse it (`oir_registry_malformed`, `oir_registry_case_conflict`).
 *
 * Locks follow C.0: switch rows (name order) -> organization row. A status change locks the organization row FOR
 * UPDATE first, so it waits for memberships and connections that hold it FOR SHARE (MO-A2a registration).
 */

export type RegistryClient = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }> }

export type OrganizationStatus = 'active' | 'suspended' | 'closed'

export interface OrganizationRow {
  orgId: string
  origin: 'backfill' | 'auto' | 'api'
  status: OrganizationStatus
  caseRank: number
  shapeOk: boolean
  createdAt: string
  closedAt: string | null
}

/** The fixed sentence the creation and registry-close commands require, besides the id typed twice. */
export const CREATE_ORGANIZATION_CONFIRMATION = 'I understand that creating this organization cannot be undone'
export const CLOSE_REGISTRY_CONFIRMATION = 'I understand that closing the organization registry cannot be undone'

/** Ids the API refuses because they name a route segment of /api/admin/orgs. */
export const RESERVED_ORGANIZATION_IDS: readonly string[] = Object.freeze(['registry'])

/**
 * The shape of an id created through the API. The database holds API ids to printable ASCII (`orgs_api_shape`); the API
 * is stricter, because every organization command addresses the id as one path segment (/api/admin/orgs/:orgId/...):
 * a letter or digit first, then letters, digits and the unreserved marks `.`, `_`, `~`, `-` — no `/`, `?`, `#`, `%` or
 * `\`, and never `.` or `..` (round 6 A2B-4: `..` and `a/b` were created and could then not be addressed).
 */
export const API_ORGANIZATION_ID = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/
const API_ORGANIZATION_ID_SENTENCE = 'The organization id must start with a letter or digit and use only letters, digits, ".", "_", "~" or "-", at most 64 characters'

export class OrgRegistryError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'OrgRegistryError'
  }
}

/** Refusals of the database, by constraint name (B.0). Anything else is not mapped and propagates. */
const CONSTRAINT_REFUSALS: Readonly<Record<string, [number, string, string]>> = Object.freeze({
  orgs_api_needs_isolation: [409, 'ORG_CREATE_NEEDS_ISOLATION', 'An organization can be created only while isolation is enforced'],
  orgs_api_shape: [400, 'ORG_ID_INVALID', 'The organization id must be printable ASCII, at most 64 characters'],
  orgs_pkey: [409, 'ORG_EXISTS', 'The organization already exists'],
  orgs_id_ci: [409, 'ORG_EXISTS_OTHER_CASE', 'An organization with this id in another letter case already exists'],
  org_profiles_pkey: [409, 'ORG_EXISTS', 'The organization already exists'],
  orgs_closed_final: [409, 'ORG_CLOSED', 'A closed organization cannot be changed'],
  orgs_default_open: [409, 'ORG_DEFAULT_OPEN', 'The default organization cannot be suspended or closed'],
  orgs_close_sources_bound: [409, 'ORG_SOURCES_BOUND', 'Detach the organization\'s directory sources before closing it'],
  oir_registry_malformed: [409, 'REGISTRY_MALFORMED_IDS', 'Some organization ids are malformed; resolve them before closing the registry'],
  oir_registry_case_conflict: [409, 'REGISTRY_CASE_CONFLICTS', 'Some organization ids differ only by letter case; resolve them before closing the registry'],
  oir_one_way: [409, 'REGISTRY_ALREADY_CLOSED', 'The organization registry is already closed'],
})

/** A database refusal this module knows, as an OrgRegistryError; null for anything else. */
export function mapRegistryRefusal(error: unknown): OrgRegistryError | null {
  const constraint = (error as { constraint?: unknown } | null)?.constraint
  if (typeof constraint !== 'string') return null
  const known = CONSTRAINT_REFUSALS[constraint]
  return known ? new OrgRegistryError(known[0], known[1], known[2]) : null
}

const iso = (value: unknown): string | null => value == null ? null : value instanceof Date ? value.toISOString() : String(value)

function toRow(row: Record<string, unknown>): OrganizationRow {
  return {
    orgId: String(row.org_id),
    origin: String(row.origin) as OrganizationRow['origin'],
    status: String(row.status) as OrganizationStatus,
    caseRank: Number(row.ci_rank ?? 0),
    shapeOk: row.shape_ok === true,
    createdAt: iso(row.created_at) ?? '',
    closedAt: iso(row.closed_at),
  }
}

const COLUMNS = 'org_id, origin, status, ci_rank, shape_ok, created_at, closed_at'

/** Every registered organization, in id order ("C" collation, so the order does not depend on the locale). */
export async function listOrganizations(client: RegistryClient): Promise<OrganizationRow[]> {
  const result = await client.query(`SELECT ${COLUMNS} FROM orgs ORDER BY org_id COLLATE "C"`)
  return result.rows.map(toRow)
}

/** The organization's row, or null. No lock. */
export async function readOrganization(client: RegistryClient, orgId: string): Promise<OrganizationRow | null> {
  const row = (await client.query(`SELECT ${COLUMNS} FROM orgs WHERE org_id = $1`, [orgId])).rows[0]
  return row ? toRow(row) : null
}

export interface CreateOrganizationInput {
  orgId: string
  name: string
  actorId: string
}

/**
 * Creates an organization through the API with its profile row, inside the caller's transaction. The database decides
 * whether that is allowed now (isolation enforced) and latches multi-organization data when it is the second one.
 */
export async function createOrganization(client: RegistryClient, input: CreateOrganizationInput): Promise<OrganizationRow> {
  if (!API_ORGANIZATION_ID.test(input.orgId) || RESERVED_ORGANIZATION_IDS.includes(input.orgId.toLowerCase())) {
    throw new OrgRegistryError(400, 'ORG_ID_INVALID', API_ORGANIZATION_ID_SENTENCE)
  }
  try {
    const row = (await client.query(
      `INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'api', $2) RETURNING ${COLUMNS}`,
      [input.orgId, `user:${input.actorId}`],
    )).rows[0]
    await client.query(`INSERT INTO org_profiles (org_id, name, updated_by) VALUES ($1, $2, $3)`, [input.orgId, input.name, input.actorId])
    return toRow(row)
  } catch (error) {
    throw mapRegistryRefusal(error) ?? error
  }
}

const TRANSITIONS: Readonly<Record<'suspend' | 'resume' | 'close', { from: readonly OrganizationStatus[]; to: OrganizationStatus; code: string }>> = Object.freeze({
  suspend: { from: ['active'], to: 'suspended', code: 'ORG_NOT_ACTIVE' },
  resume: { from: ['suspended'], to: 'active', code: 'ORG_NOT_SUSPENDED' },
  close: { from: ['active', 'suspended'], to: 'closed', code: 'ORG_CLOSED' },
})

export type OrganizationTransition = keyof typeof TRANSITIONS

/**
 * Suspends, resumes or closes an organization inside the caller's transaction. The organization row is locked first,
 * so the change waits for writers that registered against it (MO-A2a takes it FOR SHARE) and refuses a transition from
 * the wrong state with a stable code. The database still has the last word (default, closed, bound sources).
 */
export async function changeOrganizationStatus(client: RegistryClient, orgId: string, transition: OrganizationTransition): Promise<{ before: OrganizationStatus; after: OrganizationRow }> {
  const rule = TRANSITIONS[transition]
  try {
    const current = (await client.query(`SELECT status FROM orgs WHERE org_id = $1 FOR UPDATE`, [orgId])).rows[0]
    if (!current) throw new OrgRegistryError(404, 'ORG_NOT_FOUND', 'Organization not found')
    const before = String(current.status) as OrganizationStatus
    if (!rule.from.includes(before)) {
      throw new OrgRegistryError(409, before === 'closed' ? 'ORG_CLOSED' : rule.code, before === 'closed' ? 'A closed organization cannot be changed' : `The organization is ${before}`)
    }
    const row = (await client.query(
      `UPDATE orgs SET status = $2, closed_at = CASE WHEN $2 = 'closed' THEN now() ELSE NULL END
        WHERE org_id = $1 RETURNING ${COLUMNS}`,
      [orgId, rule.to],
    )).rows[0]
    return { before, after: toRow(row) }
  } catch (error) {
    if (error instanceof OrgRegistryError) throw error
    throw mapRegistryRefusal(error) ?? error
  }
}

/** Closes the registry inside the caller's transaction: every switch row locked in name order, then the one-way update. */
export async function closeRegistry(client: RegistryClient, actorId: string): Promise<{ revision: number }> {
  try {
    const rows = (await client.query(`SELECT rule, mode FROM org_isolation_rules ORDER BY rule FOR UPDATE`)).rows
    const registry = rows.find(row => row.rule === 'registry')
    if (!registry) throw new OrgRegistryError(503, 'REGISTRY_UNAVAILABLE', 'The organization registry is not installed')
    if (registry.mode === 'closed') throw new OrgRegistryError(409, 'REGISTRY_ALREADY_CLOSED', 'The organization registry is already closed')
    const updated = (await client.query(
      `UPDATE org_isolation_rules SET mode = 'closed', changed_by = $1 WHERE rule = 'registry' RETURNING revision`,
      [`user:${actorId}`],
    )).rows[0]
    return { revision: Number(updated.revision) }
  } catch (error) {
    if (error instanceof OrgRegistryError) throw error
    throw mapRegistryRefusal(error) ?? error
  }
}
