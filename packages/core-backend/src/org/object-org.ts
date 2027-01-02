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
  return access.authenticatedTenantId || access.actingOrgId || null
}

export const SHEETS_OF_ORG_SQL =
  'SELECT s.id FROM meta_sheets s JOIN meta_bases b ON b.id = s.base_id WHERE s.id = ANY($1::text[]) AND b.org_id = $2'
export const BASES_OF_ORG_SQL = 'SELECT id FROM meta_bases WHERE id = ANY($1::text[]) AND org_id = $2'
const APPROVALS_OF_ORG_SQL = 'SELECT id FROM approval_instances WHERE id = ANY($1::text[]) AND org_id = $2'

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

/** Of the given approval instances, those inside the fence of the access. One without an organization is in none. */
export function approvalInstancesInsideFence(
  query: ObjectOrgQuery, instanceIds: readonly string[], access: OrgBoundAccess,
): Promise<ReadonlySet<string>> {
  return insideFence(query, APPROVALS_OF_ORG_SQL, instanceIds, access)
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

/** SQL for a group reference in a larger statement. The arguments are SQL expressions, never request values. */
export function memberGroupInOrgSql(groupColumn: string, orgParameter: string): string {
  return `${groupColumn} IN (SELECT id FROM platform_member_groups WHERE org_id = ${orgParameter})`
}

/** The same for a department: it belongs to the organization of its directory connection. */
export function directoryDepartmentInOrgSql(departmentColumn: string, orgParameter: string): string {
  return `${departmentColumn} IN (SELECT d.id FROM directory_departments d
    JOIN directory_integrations i ON i.id = d.integration_id WHERE i.org_id = ${orgParameter})`
}

/** SQL for approval templates in a larger statement: those of the organization of the access and the system ones. */
export function approvalTemplateOrgCondition(access: OrgBoundAccess, params: unknown[]): string {
  const org = fenceOrgOf(access)
  if (org === undefined) return ''
  if (org === null) return ' AND FALSE'
  params.push(org)
  return ` AND (org_id = $${params.length} OR org_attribution = 'system')`
}

/**
 * A scope template has no organization of its own. All of its groups and departments must be local; while it has none,
 * it belongs to the home organization of its creator.
 */
export function scopeTemplateInOrgSql(templateColumn: string, orgParameter: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM delegated_role_scope_template_member_groups tg
    JOIN platform_member_groups g ON g.id = tg.group_id
    WHERE tg.template_id = ${templateColumn} AND g.org_id IS DISTINCT FROM ${orgParameter}
    UNION ALL
    SELECT 1 FROM delegated_role_scope_template_departments td
    JOIN directory_departments d ON d.id = td.directory_department_id
    JOIN directory_integrations i ON i.id = d.integration_id
    WHERE td.template_id = ${templateColumn} AND i.org_id IS DISTINCT FROM ${orgParameter}
  ) AND EXISTS (
    SELECT 1 FROM delegated_role_scope_template_member_groups tg WHERE tg.template_id = ${templateColumn}
    UNION ALL
    SELECT 1 FROM delegated_role_scope_template_departments td WHERE td.template_id = ${templateColumn}
    UNION ALL
    SELECT 1 FROM delegated_role_scope_templates own JOIN user_home_org h ON h.user_id = own.created_by
    WHERE own.id = ${templateColumn} AND h.org_id = ${orgParameter}
  )`
}

/**
 * SQL after the last condition of a statement that reads approval instances: those of one organization, given as
 * `fenceOrgOf` answers it. Undefined adds nothing. Null leaves none, and an instance without an organization never matches.
 */
export function approvalInstanceOrgCondition(org: string | null | undefined, alias: string, params: unknown[]): string {
  if (org === undefined) return ''
  params.push(org)
  return ` AND ${alias}.org_id = $${params.length}`
}
