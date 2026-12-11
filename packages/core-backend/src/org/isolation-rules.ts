/**
 * Persisted isolation switches (ADR v5 B.0, `org_isolation_rules`), read side only.
 *
 * One row per switch. Database triggers read the rows themselves (`mo.mo_rule_mode`, with a row lock); the
 * application only reports them. Switching is a later slice's command (MO-A1b for `directory_sources`), so this
 * module never writes. A rule that has no row yet is reported as absent — later slices insert their rows.
 */

export const ISOLATION_RULES = Object.freeze([
  'directory_sources', 'grant_scope', 'isolation', 'multi_org_data', 'registry', 'single_home',
] as const)

export type IsolationRule = typeof ISOLATION_RULES[number]

export interface IsolationRuleState {
  rule: IsolationRule
  mode: string
  revision: number
  changedBy: string
  changedAt: string
}

export type IsolationRulesQuery = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>

function toIso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value)
}

/** Every switch row, in rule order. Rules without a row are left out. */
export async function readIsolationRules(query: IsolationRulesQuery): Promise<IsolationRuleState[]> {
  const result = await query(
    `SELECT rule, mode, revision, changed_by, changed_at FROM org_isolation_rules
      WHERE rule = ANY($1::text[]) ORDER BY rule`,
    [[...ISOLATION_RULES]],
  )
  return result.rows.map(row => ({
    rule: String(row.rule) as IsolationRule,
    mode: String(row.mode),
    revision: Number(row.revision),
    changedBy: String(row.changed_by),
    changedAt: toIso(row.changed_at),
  }))
}

/** One switch; `null` when its row does not exist (yet). */
export async function readIsolationRule(query: IsolationRulesQuery, rule: IsolationRule): Promise<IsolationRuleState | null> {
  return (await readIsolationRules(query)).find(state => state.rule === rule) ?? null
}
