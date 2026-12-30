/**
 * Which organization a multitable object belongs to, and the fence strict mode puts around it (ADR v5 C.1 MO-H1, rule X).
 *
 * A base names its organization (`meta_bases.org_id`); a sheet belongs to the organization of its base. In strict mode
 * an access reaches only the objects of its own organization. Anything else is answered as if it did not exist, for a
 * platform administrator too: an object of another organization, a sheet without a base, a base without an
 * organization. An access that names no organization reaches nothing, so a caller that does not say for whom it works
 * is refused, not let through.
 *
 * In compatibility mode nothing here issues a statement and nothing is fenced.
 */
import { isMultiOrgStrict } from './multi-org-mode'

export type ObjectOrgQuery = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>

/** For whom an access works. */
export interface OrgBoundAccess {
  /** The verified organization of the session. */
  readonly authenticatedTenantId?: string
  /** Without a session: the organization of the object the work was started on. Read by this fence only. */
  readonly actingOrgId?: string
}

/** The organization the access is confined to; null when it names none; undefined in compatibility mode (no fence). */
export function fenceOrgOf(access: OrgBoundAccess): string | null | undefined {
  if (!isMultiOrgStrict()) return undefined
  return access.authenticatedTenantId || access.actingOrgId || undefined
}

export const SHEETS_OF_ORG_SQL =
  'SELECT s.id FROM meta_sheets s JOIN meta_bases b ON b.id = s.base_id WHERE s.id = ANY($1::text[]) AND b.org_id = $2'
export const BASES_OF_ORG_SQL = 'SELECT id FROM meta_bases WHERE id = ANY($1::text[]) AND org_id = $2'

async function insideFence(
  query: ObjectOrgQuery, statement: string, ids: readonly string[], access: OrgBoundAccess,
): Promise<ReadonlySet<string>> {
  const org = fenceOrgOf(access)
  if (org === undefined) return new Set(ids)
  if (org === null || ids.length === 0) return new Set()
  const { rows } = await query(statement, [[...new Set(ids)], org])
  return new Set((rows as Array<{ id: string }>).map((row) => row.id))
}

/** Of the given sheets (deleted ones included), those inside the fence of the access. */
export function sheetsInsideFence(query: ObjectOrgQuery, sheetIds: readonly string[], access: OrgBoundAccess): Promise<ReadonlySet<string>> {
  return insideFence(query, SHEETS_OF_ORG_SQL, sheetIds, access)
}

export async function isSheetInsideFence(query: ObjectOrgQuery, sheetId: string, access: OrgBoundAccess): Promise<boolean> {
  return (await sheetsInsideFence(query, [sheetId], access)).has(sheetId)
}

/** Of the given bases (deleted ones included), those inside the fence of the access. */
export function basesInsideFence(query: ObjectOrgQuery, baseIds: readonly string[], access: OrgBoundAccess): Promise<ReadonlySet<string>> {
  return insideFence(query, BASES_OF_ORG_SQL, baseIds, access)
}

export async function isBaseInsideFence(query: ObjectOrgQuery, baseId: string, access: OrgBoundAccess): Promise<boolean> {
  return (await basesInsideFence(query, [baseId], access)).has(baseId)
}

/**
 * What work without a session acts for: `{ actingOrgId }` of the sheet it was started on, to be spread into its access.
 * Empty in compatibility mode (no statement) and for a sheet that belongs to no organization.
 */
export async function actingForSheet(query: ObjectOrgQuery, sheetId: string): Promise<{ actingOrgId?: string }> {
  if (!isMultiOrgStrict()) return {}
  const { rows } = await query('SELECT b.org_id FROM meta_sheets s JOIN meta_bases b ON b.id = s.base_id WHERE s.id = $1', [sheetId])
  const orgId = (rows[0] as { org_id?: string | null } | undefined)?.org_id
  return orgId ? { actingOrgId: orgId } : {}
}
