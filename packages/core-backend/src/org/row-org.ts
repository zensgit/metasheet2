/**
 * MO-H10c: the organization a writer names on a queued automation event, a record of plugin storage and an invitation.
 *
 * Only strict mode names it: compatibility mode writes the statements it wrote before and leaves the column to the
 * database (zzzz20261229238000_org_remaining_columns). What the row points at says whose it is; where it points at nothing,
 * the verified organization of the session; where its objects disagree, nobody, and the column stays empty. A database
 * that does not have the column yet still gets its row.
 */
import { getRequestContext } from '../context/request-context'
import { isMultiOrgStrict } from './multi-org-mode'

/** The verified organization of the session behind the running request; null outside one. */
export function sessionRowOrg(): string | null {
  return getRequestContext()?.authenticatedTenantId ?? null
}

export const textOf = (value: unknown): string | null => typeof value === 'string' && value !== '' ? value : null

export const fieldsOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

/** Placeholders of the statement the expression goes into. */
export interface RowOrgPlaceholders {
  /** An organization the row itself names. */
  tenant: string
  /** A `text[]` of sheets the row points at; the organization of their base counts. */
  sheets: string
  /** An approval the row points at. */
  approval?: string
  /** The verified organization of the session, for a row that points at nothing. */
  session: string
}

/** An SQL expression: the one organization of what the row points at. Only a registered organization is ever named. */
export function rowOrgSql(at: RowOrgPlaceholders): string {
  const approval = at.approval
    ? ` UNION ALL SELECT i.org_id FROM approval_instances i JOIN orgs a ON a.org_id = i.org_id AND a.shape_ok WHERE i.id = ${at.approval}::text`
    : ''
  return `(SELECT o.org_id FROM orgs o WHERE o.org_id = (
       SELECT CASE count(DISTINCT e.org_id) WHEN 0 THEN ${at.session}::text WHEN 1 THEN min(e.org_id) END
         FROM (SELECT t.org_id FROM orgs t WHERE t.org_id = ${at.tenant}::text AND t.shape_ok
               UNION ALL SELECT b.org_id FROM meta_sheets s JOIN meta_bases b ON b.id = s.base_id
                 WHERE s.id = ANY(${at.sheets}::text[])${approval}) e))`
}

/** undefined_column or undefined_table: the schema is older than the organization columns. */
function lacksOrgSchema(error: unknown): boolean {
  const { code, cause } = fieldsOf(error) as { code?: unknown; cause?: { code?: unknown } }
  const state = cause?.code ?? code
  return state === '42703' || state === '42P01'
}

/**
 * A write outside a transaction. `write(true)` names the organization. On an older schema the same row is written again
 * without it, so it is neither lost nor refused; an error of the second write is the caller's, as it always was.
 */
export async function writeNamingRowOrg<T>(write: (named: boolean) => Promise<T>): Promise<T> {
  if (!isMultiOrgStrict()) return write(false)
  try {
    return await write(true)
  } catch (error) {
    if (!lacksOrgSchema(error)) throw error
    return write(false)
  }
}

/**
 * Inside a transaction a failed statement ends the transaction, so the column is looked for first. Strict mode only.
 */
export async function namesRowOrgWithin(
  query: (sql: string, params?: unknown[]) => Promise<{ rows?: unknown[] }>,
  table: 'meta_automation_outbox',
): Promise<boolean> {
  if (!isMultiOrgStrict()) return false
  const found = await query(
    `SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = 'org_id' AND NOT attisdropped`, [table],
  )
  return (found.rows?.length ?? 0) > 0
}
