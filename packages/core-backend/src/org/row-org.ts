/**
 * MO-H10c: the organization a writer names on a queued automation event, a record of plugin storage and an invitation.
 *
 * Only strict mode names it: compatibility mode writes the statements it wrote before and leaves the column to the
 * database (zzzz20261229238000_org_remaining_columns). What the row names says whose it is; where it names nothing, the
 * verified organization of the session. Where something it names cannot be placed, or two disagree, nobody: the column
 * stays empty, which is counted in shadow and refused once isolation is enforced. A database that does not have the
 * column yet still gets its row.
 */
import { randomUUID } from 'node:crypto'
import { getRequestContext, runWithRequestContext } from '../context/request-context'
import { isMultiOrgStrict } from './multi-org-mode'

/** The verified organization of the session behind the running request; null outside one. */
export function sessionRowOrg(): string | null {
  return getRequestContext()?.authenticatedTenantId ?? null
}

/**
 * Work a background task does for the organization it was issued for: what it reads and writes is judged against that
 * organization, as a request's is against its session. Compatibility mode runs it as it is.
 */
export function withTaskOrg<T>(orgId: string, work: () => T): T {
  if (!isMultiOrgStrict()) return work()
  const current = getRequestContext() ?? { correlationId: `task:${randomUUID()}` }
  return runWithRequestContext({ ...current, authenticatedTenantId: orgId }, work)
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
  /** An integration pipeline the row points at. */
  pipeline?: string
  /** A run of that pipeline the row points at: it has to be one of that very pipeline. */
  run?: string
  /** The verified organization of the session, for a row that points at nothing. */
  session: string
}

/**
 * An SQL expression: the one organization of what the row names. Every source the row names has to be found, and all of
 * them in one organization; only a row that names none takes the session's. Only a registered organization is ever named.
 */
export function rowOrgSql(at: RowOrgPlaceholders): string {
  // One line per named source, with an empty organization where it cannot be placed.
  const named = (placeholder: string, found: string) =>
    `SELECT (${found}) AS org_id WHERE ${placeholder}::text IS NOT NULL`
  const sources = [
    named(at.tenant, `SELECT t.org_id FROM orgs t WHERE t.org_id = ${at.tenant}::text AND t.shape_ok`),
    `SELECT (SELECT b.org_id FROM meta_sheets s JOIN meta_bases b ON b.id = s.base_id WHERE s.id = d.sheet_id)
       FROM unnest(${at.sheets}::text[]) AS d(sheet_id)`,
    ...(at.approval ? [named(at.approval, `SELECT i.org_id FROM approval_instances i
       JOIN orgs a ON a.org_id = i.org_id AND a.shape_ok WHERE i.id = ${at.approval}::text`)] : []),
    ...(at.pipeline ? [named(at.pipeline, `SELECT a.org_id FROM integration_pipelines p
       JOIN orgs a ON a.org_id = p.tenant_id AND a.shape_ok WHERE p.id = ${at.pipeline}::text`)] : []),
    ...(at.pipeline && at.run ? [named(at.run, `SELECT a.org_id FROM integration_runs r
       JOIN orgs a ON a.org_id = r.tenant_id AND a.shape_ok WHERE r.id = ${at.run}::text AND r.pipeline_id = ${at.pipeline}::text`)] : []),
  ]
  return `(SELECT o.org_id FROM orgs o WHERE o.org_id = (
       SELECT CASE WHEN count(*) = 0 THEN ${at.session}::text
                   WHEN count(e.org_id) = count(*) AND count(DISTINCT e.org_id) = 1 THEN min(e.org_id) END
         FROM (${sources.join(' UNION ALL ')}) e))`
}

/**
 * Whether a queued event may still be delivered: it has an organization, and everything its payload names is of that
 * one. `row` is the name the statement gives the `meta_automation_outbox` row.
 */
export function eventOrgHoldsSql(row: string): string {
  const named = (path: string) => `NULLIF(${row}.payload#>>'{${path}}', '')`
  return `COALESCE(${rowOrgSql({
    tenant: named('route,tenantId'),
    sheets: `array_remove(ARRAY[${named('sheetId')}], NULL)`,
    approval: named('approval,instanceId'),
    pipeline: named('event,job,pipelineId'),
    // Only an event of a pipeline names a run of the integration; one without a run id names none.
    run: `CASE WHEN ${named('event,job,pipelineId')} IS NOT NULL THEN ${named('event,runId')} END`,
    session: `${row}.org_id`,
  })} = ${row}.org_id, false)`
}

/** undefined_column or undefined_table: the schema is older than the organization columns. */
export function lacksOrgSchema(error: unknown): boolean {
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
  table: 'meta_automation_outbox' | 'user_invites',
): Promise<boolean> {
  if (!isMultiOrgStrict()) return false
  const found = await query(
    `SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = 'org_id' AND NOT attisdropped`, [table],
  )
  return (found.rows?.length ?? 0) > 0
}
