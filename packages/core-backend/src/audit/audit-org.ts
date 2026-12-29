import { getRequestContext } from '../context/request-context'

/** The verified organization of the session behind the running request; null outside one and for a session without any. */
export function sessionAuditOrg(): string | null {
  return getRequestContext()?.authenticatedTenantId ?? null
}

/** The insert values of org_id and org_attribution, in this order. An organization that is not found stays unnamed. */
const orgValues = (orgId: string): string => `${orgId}, CASE WHEN ${orgId} IS NULL THEN 'legacy' ELSE 'org' END`

/** For an event about a sheet, named by a placeholder of its own: the organization of the sheet's base. */
export function sheetAuditOrg(sheetId: string): string {
  return orgValues(`(SELECT b.org_id FROM meta_sheets s JOIN meta_bases b ON b.id = s.base_id WHERE s.id = ${sheetId})`)
}

/** For an event about a base, named by a placeholder of its own. */
export function baseAuditOrg(baseId: string): string {
  return orgValues(`(SELECT org_id FROM meta_bases WHERE id = ${baseId})`)
}
