/**
 * Persisted isolation switches (ADR v5 B.0, `org_isolation_rules`).
 *
 * One row per switch. Database triggers read the rows themselves (`mo.mo_rule_mode`, with a row lock). The one
 * write is the switch command (MO-A1b, used for `directory_sources`): it locks every switch row in rule order, then
 * updates one; the guard triggers on the table re-check the switch's preconditions while the update holds the row.
 * A rule that has no row yet is reported as absent — later slices insert their rows.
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

/** The switch row changed after the caller read it (another revision than the one it named). */
export class IsolationRuleChangedError extends Error {
  readonly revision: number
  constructor(revision: number) {
    super('The isolation rule changed; reload before retrying.')
    this.name = 'IsolationRuleChangedError'
    this.revision = revision
  }
}

/** The switch row does not exist (yet): the database refuses every rule that has no row (`oir_missing`). */
export class IsolationRuleMissingError extends Error {
  constructor() {
    super('The isolation rule has no row.')
    this.name = 'IsolationRuleMissingError'
  }
}

/**
 * The switch command (B.0): inside the caller's transaction, lock every switch row in rule order, then move `rule` to
 * `mode`. Nothing is written when the rule already has that mode. Whether the move is allowed is the database's
 * decision (`mo_oir_guard` and the rule's own guard trigger raise with fixed constraint names); this function never
 * pre-judges it.
 */
export async function switchIsolationRule(
  client: { query: IsolationRulesQuery },
  change: { rule: IsolationRule; mode: string; actor: string; expectedRevision?: number },
): Promise<{ state: IsolationRuleState; changed: boolean }> {
  const locked = await client.query(
    `SELECT rule, mode, revision, changed_by, changed_at FROM org_isolation_rules ORDER BY rule FOR UPDATE`,
  )
  const row = locked.rows.find(candidate => candidate.rule === change.rule)
  if (!row) throw new IsolationRuleMissingError()
  const current: IsolationRuleState = {
    rule: change.rule,
    mode: String(row.mode),
    revision: Number(row.revision),
    changedBy: String(row.changed_by),
    changedAt: toIso(row.changed_at),
  }
  if (change.expectedRevision !== undefined && change.expectedRevision !== current.revision) {
    throw new IsolationRuleChangedError(current.revision)
  }
  if (current.mode === change.mode) return { state: current, changed: false }
  const updated = await client.query(
    `UPDATE org_isolation_rules SET mode = $2, changed_by = $3 WHERE rule = $1
      RETURNING rule, mode, revision, changed_by, changed_at`,
    [change.rule, change.mode, change.actor],
  )
  const next = updated.rows[0]
  return {
    state: { rule: change.rule, mode: String(next.mode), revision: Number(next.revision), changedBy: String(next.changed_by), changedAt: toIso(next.changed_at) },
    changed: true,
  }
}
