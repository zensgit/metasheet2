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

const ORG_COLUMNS = /,\s*org_id,\s*org_attribution(?=\s*\))/
const ORG_VALUES = /, \$(\d+), (?:\$\d+|CASE WHEN \$\d+::text IS NULL THEN '\w+' ELSE 'org' END)(?=\s*\))/

/**
 * Five best-effort audit writers bind org_id and org_attribution last. During a rolling upgrade an older
 * schema may support just the former, or neither. Keep every supported column. Never strip attribution
 * for a different missing column, a trigger error, or a non-PostgreSQL failure.
 */
export async function insertAuditRow<T>(
  send: (sql: string, values: unknown[]) => Promise<T>, sql: string, values: unknown[],
): Promise<T> {
  try {
    return await send(sql, values)
  } catch (error) {
    const pg = error as { code?: unknown; message?: string; column?: string; where?: string } | null
    if (pg?.code !== '42703' || pg.where || !ORG_COLUMNS.test(sql)) throw error
    const missing = pg.column ?? pg.message?.match(/\borg_(?:id|attribution)\b/)?.[0]
    const bound = ORG_VALUES.exec(sql)
    if (!bound || (missing !== 'org_id' && missing !== 'org_attribution')) throw error
    const keepOrg = missing === 'org_attribution'
    // A literal replacement of e.g. "$13" would treat "$1" as a capture and lose the binding.
    const retry = sql.replace(ORG_COLUMNS, keepOrg ? ', org_id' : '').replace(ORG_VALUES, () => keepOrg ? `, $${bound[1]}` : '')
    return send(retry, values.slice(0, Number(bound[1]) - (keepOrg ? 0 : 1)))
  }
}
