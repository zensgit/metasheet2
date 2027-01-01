/**
 * MO-H0: the hard-rule readiness scan (ADR v5 A.3, I-09). No stored reference may cross organizations; this counts the
 * ones that do, in any mode, from the specification derived from the reference manifests (hard-rule-spec-generated.ts).
 *
 * Read-only, counts only. A finding names a check (a table and a column) and numbers, never a row, a value, a person or
 * an organization. Per check:
 *   - violations: a reference to an object of another organization, or a live capability (assignee, recipient, grant
 *     subject, owner) held by someone who is a member of another organization only;
 *   - dangling: the referenced row does not exist;
 *   - unresolved: the row or the referenced row has no organization to compare (not yet attributed), or a sibling
 *     column names a kind no case declares;
 *   - listed: a person who is a member of no organization, a historical signature of a non-member, a row that has no
 *     organization by design, or an object that a record of the past names and that is gone, moved or nobody's by now.
 *     Counted, never a violation (who acted then stays attributed to them).
 * A check whose tables or organization columns the database does not have yet is reported as pending, by the slice that
 * adds them; it starts running by itself once they exist.
 *
 * Running it against production reads customer rows and is an owner step (O-1): the readiness route runs it only when
 * asked to.
 */
import { HARD_RULE_SPEC as GENERATED_SPEC } from './hard-rule-spec-generated'
import { KIND_TABLES, OBJECT_TABLES } from './hard-rule-kinds'
import type { ScanCheck, ScanRetired, ScanSpec, ScanTableOrg, ScanTarget } from './hard-rule-types'
import { systemApprovalTemplateSql } from '../db/seeds/system-approval-templates'
import { HARD_RULE_EXTRA_CHECKS, vectorsOfCheck } from './hard-rule-vectors'
import type { IsolationRulesQuery } from './isolation-rules'

export { KIND_TABLES, OBJECT_TABLES }

export interface HardRuleCounts { violations: number; dangling: number; unresolved: number; listed: number }
/** `vectors`: the ADR v5 A.3 vectors the check counts for (empty for a reference outside the 54). */
export interface HardRuleFinding extends HardRuleCounts { id: string; owner: string; vectors: string[] }
export interface HardRuleReport extends HardRuleCounts {
  /** Checks in the specification. */
  checks: number
  /** Checks that ran. */
  ran: number
  /** Checks that did not run, per slice that adds the missing table or organization column. */
  pending: Record<string, number>
  /** Checks that ran although some kind of object cannot be compared yet. */
  partial: number
  /** Checks a time limit cut short, or that the total budget did not reach. */
  incomplete: number
  /** Their ids: what this report says nothing about. */
  unfinished: string[]
  /** True when every check ran in full and nothing is a violation, dangling or unresolved. */
  clean: boolean
  /** The checks with any count above zero. */
  findings: HardRuleFinding[]
}

/** The checks generated from the manifests and the hand-written ones. */
export const HARD_RULE_SPEC: ScanSpec = { ...GENERATED_SPEC, checks: [...GENERATED_SPEC.checks, ...HARD_RULE_EXTRA_CHECKS] }

/** Keys of tables whose identifying column is neither `id` nor the referring column's name. */
const TARGET_KEYS: Readonly<Record<string, string>> = {
  meta_recovery_archives: 'generation_id',
  meta_record_history_operations: 'operation_id',
  multitable_ai_bulk_job: 'job_id',
  integration_sealed_export_generations: 'generation_id',
  integration_sealed_export_ingestion_sessions: 'session_id',
  integration_sealed_export_signer_public_keys: 'signer_key_id',
  integration_yida_draft_operations: 'operation_id',
  integration_yida_send_approvals: 'grant_id',
  integration_yida_approved_target: 'target_ref',
  integration_yida_saved_connections: 'connection_id',
  role_home_org: 'role_id',
}

/** Approvals and onboarding share the sheet inbox (tests/org-isolation/ownership.ts). */
const NOTICES = 'meta_record_subscription_notifications'

const UUID = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
const IDENT = /^[a-z_][a-z0-9_]*$/

const ident = (name: string): string => {
  if (!IDENT.test(name)) throw new Error(`hard-rule scan: "${name}" is not an identifier`)
  return `"${name}"`
}
const literal = (value: string): string => `'${value.replace(/'/g, "''")}'`

/** `table -> column -> udt_name` of the public schema. */
export type ScanCatalog = ReadonlyMap<string, ReadonlyMap<string, string>>

export async function readScanCatalog(query: IsolationRulesQuery): Promise<ScanCatalog> {
  const result = await query(`SELECT table_name, column_name, udt_name FROM information_schema.columns WHERE table_schema = 'public'`)
  const catalog = new Map<string, Map<string, string>>()
  for (const row of result.rows) {
    const table = String(row.table_name)
    let columns = catalog.get(table)
    if (!columns) catalog.set(table, columns = new Map())
    columns.set(String(row.column_name), String(row.udt_name))
  }
  return catalog
}

/**
 * The pairs of a foreign key that identify the referenced row. The other columns of a composite key repeat attributes
 * of that row (its organization, its provider) for the database to keep consistent; a row planted or written without
 * the constraint would then look dangling instead of crossing, so the scan joins on the identifying pair only.
 */
export function scanIdentifyingPairs(
  table: string,
  on: ReadonlyArray<readonly [string, string | null]>,
): ReadonlyArray<readonly [string, string | null]> {
  if (on.length < 2) return on
  const key = on.find(([, remote]) => remote === 'id') ?? on.find(([, remote]) => remote === TARGET_KEYS[table])
  return key ? [key] : on
}

/** The column of `table` a reference column named `referring` identifies a row by, when no foreign key says so. */
export function scanKeyColumn(columns: ReadonlyMap<string, string>, table: string, referring: string): string | null {
  if (TARGET_KEYS[table] && columns.has(referring) && referring !== 'id') return referring
  if (columns.has('id')) return 'id'
  if (TARGET_KEYS[table]) return TARGET_KEYS[table]
  return columns.has(referring) ? referring : null
}

/** Thrown while a check is built: the database lacks a table or column the slice `slice` adds. */
class Pending extends Error {
  constructor(readonly slice: string, what: string) { super(what) }
}

interface Built { sql: string; partial: boolean }

class Builder {
  private alias = 0
  private partial = false
  private sheetlessOnly = false
  /** True for a row of the check's table that has no organization by design: it is not a row yet to be attributed. */
  private rowWithout: string | null = null

  constructor(private readonly spec: ScanSpec, private readonly catalog: ScanCatalog, private readonly check: ScanCheck) {}

  private next(prefix: string): string { return `${prefix}${++this.alias}` }

  private type(table: string, column: string): string {
    const type = this.catalog.get(table)?.get(column)
    if (!type) throw new Pending(this.addedBy(table), `${table}.${column}`)
    return type
  }

  private addedBy(table: string): string {
    const org = this.spec.tables[table]
    return org?.via === 'column' && org.addedBy ? org.addedBy : this.check.owner
  }

  /** The key column of `table` when a reference column does not say. */
  private keyOf(table: string, referring: string): string {
    const columns = this.catalog.get(table)
    if (!columns) throw new Pending(this.addedBy(table), table)
    const key = scanKeyColumn(columns, table, referring)
    if (!key) throw new Error(`hard-rule scan: ${this.check.id}: ${table} has no key for ${referring}`)
    return key
  }

  /** `alias.column` of `table` equals the value of type `type` (a udt name; `text` for JSON values and handles). */
  private equals(alias: string, table: string, column: string, value: string, type: string): string {
    const own = this.type(table, column)
    const at = `${alias}.${ident(column)}`
    if (own === type || (isText(own) && isText(type))) return `${at} = ${value}`
    // Cast the value, not the column, so the key's index is used.
    if (isText(type) && own === 'uuid') return `${at} = (CASE WHEN ${value} ~ ${literal(UUID)} THEN (${value})::uuid END)`
    if (isText(type) && /^int[248]$/.test(own)) return `${at} = (CASE WHEN ${value} ~ '^[0-9]{1,18}$' THEN (${value})::bigint END)`
    return `${at}::text = (${value})::text`
  }

  /**
   * The organization of the row `alias` of `table`, as text: NULL when the row has none. `null` when the table is
   * deployment-global. Throws Pending while the column that would say is not there.
   */
  org(table: string, alias: string, depth = 0): string | null {
    const spec: ScanTableOrg | undefined = this.spec.tables[table]
    if (!spec || spec.via === 'none') return null
    if (depth > 8) throw new Error(`hard-rule scan: ${this.check.id}: parent chain of ${table} does not end`)
    if (spec.via === 'column') {
      if (!this.catalog.get(table)?.has(spec.column)) throw new Pending(this.addedBy(table), `${table}.${spec.column}`)
      const own = `NULLIF(${alias}.${ident(spec.column)}::text, '')`
      const named = spec.through
      if (!named) return own
      // Pending while the named row cannot say yet: an empty column must not read as "nothing to compare".
      const source = this.next('p')
      const inherited = this.org(named.parent, source, depth + 1)
      if (inherited === null) return own
      const on = this.equals(source, named.parent, named.key, `${alias}.${ident(named.column)}`, this.type(table, named.column))
      return `COALESCE(${own}, (SELECT ${inherited} FROM public.${ident(named.parent)} ${source} WHERE ${on} LIMIT 1))`
    }
    const parent = this.next('p')
    const on = spec.on.map(([child, column]) => {
      const key = column ?? this.keyOf(spec.parent, child)
      return this.equals(parent, spec.parent, key, `${alias}.${ident(child)}`, this.type(table, child))
    })
    let through: string
    try {
      const inherited = this.org(spec.parent, parent, depth + 1)
      if (inherited === null) return null
      through = `(SELECT ${inherited} FROM public.${ident(spec.parent)} ${parent} WHERE ${on.join(' AND ')} LIMIT 1)`
    } catch (error) {
      // Until MO-H1 supplies the sheet's organization, only the two checks
      // with sheetless variants can run. All sheet-only checks stay pending.
      if (table !== NOTICES || !(error instanceof Pending) || error.slice !== 'MO-H1'
        || !['p-live:meta_record_subscription_notifications.user_id', 'x:meta_record_subscription_notifications.record_id'].includes(this.check.id)) throw error
      this.partial = this.sheetlessOnly = true
      through = 'NULL::text'
    }
    if (table !== NOTICES) return through
    const instance = this.next('n')
    const instanceOrg = this.org('approval_instances', instance, depth + 1)
    return `(CASE WHEN ${isApprovalNotice(alias)}
      THEN (SELECT ${instanceOrg} FROM public.approval_instances ${instance} WHERE ${instance}.id = ${noticeInstance(alias)})
      WHEN ${isLearningNotice(alias)} THEN (SELECT org FROM (${this.learningNoticeLookup(alias)}) learning)
      ELSE ${through} END)`
  }

  /** Use one resolver for the recipient and record checks. A UUID can exist in both
   *  tables, so a missing target must never fall through to a different kind. */
  private learningNoticeLookup(alias: string): string {
    const spec = this.spec.tables[NOTICES]
    if (spec.via !== 'parent' || !spec.learningVersionMessages?.length) throw new Error('missing learning notice variants')
    const names = learningNoticeTargets(alias, spec.learningVersionMessages)
    const id = `${alias}.record_id`
    const course = this.lookup([{ table: 'elearning_course_versions' }], id, 'text', true)
    const assignment = this.lookup([{ table: 'elearning_assignments' }], id, 'text', true)
    return `${course} AND ${names.elearning_course_versions}
      UNION ALL ${assignment} AND ${names.elearning_assignments}`
  }

  /**
   * True for a row that has no organization by design (`ScanOrgless`), or hangs under one; `null` when its table has
   * no such rows. A row that does name an organization is never one of them.
   */
  orgless(table: string, alias: string, depth = 0): string | null {
    const spec: ScanTableOrg | undefined = this.spec.tables[table]
    if (!spec || spec.via === 'none' || depth > 8) return null
    if (spec.via === 'column') {
      const rule = spec.orgless
      if (!rule) return null
      this.type(table, rule.column)
      this.type(table, spec.column)
      const at = `${alias}.${ident(rule.column)}`
      const marked = 'values' in rule
        ? `${at}::text IN (${rule.values.map(literal).join(', ')})`
        : `starts_with(${at}::text, ${literal(rule.prefix)})`
      return `COALESCE(NULLIF(${alias}.${ident(spec.column)}::text, '') IS NULL AND ${marked}, false)`
    }
    const parent = this.next('b')
    const inherited = this.orgless(spec.parent, parent, depth + 1)
    const on = (): string => spec.on.map(([child, column]) =>
      this.equals(parent, spec.parent, column ?? this.keyOf(spec.parent, child), `${alias}.${ident(child)}`, this.type(table, child))).join(' AND ')
    const through = inherited === null ? null : `EXISTS (SELECT 1 FROM public.${ident(spec.parent)} ${parent} WHERE ${on()} AND ${inherited})`
    if (table !== NOTICES) return through
    const instance = this.next('n')
    const mirror = this.orgless('approval_instances', instance, depth + 1)
    if (mirror === null) return through
    return `(CASE WHEN ${isApprovalNotice(alias)}
      THEN EXISTS (SELECT 1 FROM public.approval_instances ${instance} WHERE ${instance}.id = ${noticeInstance(alias)} AND ${mirror})
      ELSE ${through ?? 'false'} END)`
  }

  /** True when the check's by-design rows may use the rows of `target` only while those belong to no organization. */
  private sharedOnly(target: string): boolean {
    let spec: ScanTableOrg | undefined = 'table' in this.check ? this.spec.tables[this.check.table] : undefined
    for (let depth = 0; spec?.via === 'parent' && depth <= 8; depth += 1) spec = this.spec.tables[spec.parent]
    return spec?.via === 'column' && (spec.orgless?.sharedOnly?.includes(target) ?? false)
  }

  /** `condition` (a row nobody attributed), leaving out the rows of the check's table that need no attribution. */
  private unattributed(condition: string): string {
    return this.rowWithout === null ? condition : `(${condition}) AND NOT ${this.rowWithout}`
  }

  /** A referenced row every organization may point at: a platform built-in, or a row that has none by design. */
  private sharedTarget(table: string, alias: string, org: string | null): string {
    if (org === null) return 'true'
    const builtIn = this.shared(table, alias) ?? 'false'
    const without = this.orgless(table, alias)
    return without === null ? builtIn : `(${builtIn} OR ${without})`
  }

  /**
   * True for a row that is a verified built-in of the platform, or hangs under one: every organization shares it, so
   * it has no organization to miss. Only the built-in identity counts (ADR v5 X.8 E5), never a label on the row.
   */
  shared(table: string, alias: string, depth = 0): string | null {
    if (table === 'approval_templates') {
      this.type(table, 'key')
      return systemApprovalTemplateSql(alias)
    }
    const spec: ScanTableOrg | undefined = this.spec.tables[table]
    if (!spec || spec.via !== 'parent' || depth > 8) return null
    const parent = this.next('b')
    const inherited = this.shared(spec.parent, parent, depth + 1)
    if (inherited === null) return null
    const on = spec.on.map(([child, column]) =>
      this.equals(parent, spec.parent, column ?? this.keyOf(spec.parent, child), `${alias}.${ident(child)}`, this.type(table, child)))
    return `EXISTS (SELECT 1 FROM public.${ident(spec.parent)} ${parent} WHERE ${on.join(' AND ')} AND ${inherited})`
  }

  private member(user: string, org: string | null): string {
    const m = this.next('m')
    const inOrg = org === null ? '' : ` AND ${m}.org_id = ${org}`
    return `EXISTS (SELECT 1 FROM public.user_orgs ${m} WHERE ${m}.user_id = ${user}${inOrg} AND ${m}.is_active)`
  }

  /** `value` rows of a column: one per element of an array or JSON column, the column itself otherwise. */
  private values(table: string, column: string, alias: string): { from: string; value: string; type: string } {
    const type = this.type(table, column)
    const at = `${alias}.${ident(column)}`
    const element = this.next('e')
    if (type.startsWith('_')) return { from: ` CROSS JOIN LATERAL unnest(${at}) AS ${element}(v)`, value: `${element}.v`, type: type.slice(1) }
    if (type === 'jsonb' || type === 'json') {
      return {
        from: ` CROSS JOIN LATERAL (SELECT j #>> '{}' AS v FROM jsonb_path_query(${at}::jsonb, 'lax $.**') AS j WHERE ${MAY_BE_AN_ID}) ${element}`,
        value: `${element}.v`,
        type: 'text',
      }
    }
    return { from: '', value: at, type }
  }

  /**
   * One row per referenced object: `found` and its organization `org` (NULL when it has none). Each branch looks one
   * table up by key.
   */
  private lookup(tables: ReadonlyArray<{ table: string; key?: string }>, value: string, type: string, strict: boolean): string {
    const branches: string[] = []
    for (const { table, key } of tables) {
      const alias = this.next('t')
      try {
        const column = key ?? this.keyOf(table, 'id')
        const where = this.equals(alias, table, column, value, type)
        const org = this.org(table, alias)
        const builtIn = this.sharedTarget(table, alias, org)
        branches.push(`SELECT ${org ?? 'NULL::text'} AS org, ${builtIn} AS shared FROM public.${ident(table)} ${alias} WHERE ${where}`)
      } catch (error) {
        if (!(error instanceof Pending) || strict) throw error
        this.partial = true
      }
    }
    if (branches.length === 0) return 'SELECT NULL::text AS org, false AS shared WHERE false'
    return branches.join(' UNION ALL ')
  }

  /**
   * Counts for a reference whose row organization is `rowOrg` (null: the row's table is deployment-global, so the
   * reference is compared with `siblings`, the organizations of the row's other references).
   */
  private countObjects(source: string, rowOrg: string | null, where: string, lookup: string, siblings: string | null,
    target: string | null = null): string {
    const ref = this.next('o')
    const compared = rowOrg ?? siblings
    // A value can name rows of several kinds, in several organizations: any one that is not the row's is a crossing.
    const other = compared === null
      ? 'false'
      : `${ref}.found AND NOT ${ref}.shared AND ${compared} IS NOT NULL AND (${ref}.low <> ${compared} OR ${ref}.high <> ${compared})`
    // A row of no organization that must take only what is no organization's (a mirrored approval and its template).
    const violation = target !== null && this.rowWithout !== null && this.sharedOnly(target)
      ? `(${other}) OR (${this.rowWithout} AND ${ref}.found AND NOT ${ref}.shared AND ${ref}.low IS NOT NULL)`
      : other
    const unresolved = rowOrg === null
      ? `${ref}.found AND NOT ${ref}.shared AND ${ref}.low IS NULL`
      : `${ref}.found AND NOT ${ref}.shared AND (${ref}.low IS NULL OR ${rowOrg} IS NULL)`
    return `SELECT count(*) FILTER (WHERE ${violation}) AS violations, count(*) FILTER (WHERE NOT ${ref}.found) AS dangling,
      count(*) FILTER (WHERE ${this.unattributed(unresolved)}) AS unresolved, 0 AS listed
      FROM ${source}
      CROSS JOIN LATERAL (SELECT count(*) > 0 AS found, COALESCE(bool_and(l.shared), false) AS shared,
        min(l.org) FILTER (WHERE NOT l.shared) AS low, max(l.org) FILTER (WHERE NOT l.shared) AS high
        FROM (${lookup}) l) ${ref}
      WHERE ${where}`
  }

  /**
   * Every organization shares a built-in row, so whatever it points at must be built-in as well: a built-in template
   * whose active version is a business template's version would hand one organization's content to all of them.
   */
  private countBuiltInPointers(source: string, where: string, lookup: string): string {
    const ref = this.next('o')
    return `SELECT count(*) FILTER (WHERE ${ref}.found AND NOT ${ref}.shared) AS violations,
      count(*) FILTER (WHERE NOT ${ref}.found) AS dangling, 0 AS unresolved, 0 AS listed
      FROM ${source}
      CROSS JOIN LATERAL (SELECT count(*) > 0 AS found, COALESCE(bool_and(l.shared), false) AS shared FROM (${lookup}) l) ${ref}
      WHERE ${where}`
  }

  /** The organizations named by the other `x` references of a row of a deployment-global table. */
  private siblings(table: string, alias: string): string | null {
    const others: string[] = []
    const own = 'column' in this.check ? this.check.column : null
    for (const other of this.spec.checks) {
      if (other.kind !== 'x' || other.table !== table || other.column === own) continue
      if (other.target.kind !== 'table') continue
      try {
        const found = this.tableLookup(table, alias, other.target)
        others.push(`(SELECT min(l.org) FROM (${found.lookup}) l)`)
      } catch (error) {
        if (!(error instanceof Pending)) throw error
        this.partial = true
      }
    }
    return others.length ? `COALESCE(${others.join(', ')})` : null
  }

  private tableLookup(table: string, alias: string, target: Extract<ScanTarget, { kind: 'table' }>): { lookup: string; present: string } {
    const t = this.next('t')
    const present: string[] = []
    const on = scanIdentifyingPairs(target.table, target.on).map(([column, remote]) => {
      const type = this.type(table, column)
      present.push(`${alias}.${ident(column)} IS NOT NULL`)
      if (isText(type)) present.push(`${alias}.${ident(column)} <> ''`)
      return this.equals(t, target.table, remote ?? this.keyOf(target.table, column), `${alias}.${ident(column)}`, type)
    })
    const org = this.org(target.table, t)
    const builtIn = this.sharedTarget(target.table, t, org)
    return {
      lookup: `SELECT ${org ?? 'NULL::text'} AS org, ${builtIn} AS shared FROM public.${ident(target.table)} ${t} WHERE ${on.join(' AND ')}`,
      present: present.join(' AND '),
    }
  }

  private reference(table: string, column: string, alias: string, ownOrg: string | null, target: ScanTarget): string {
    const source = `public.${ident(table)} ${alias}`
    // A deployment-global row with an anchor belongs, in effect, to that person's home organization.
    const anchor = ownOrg === null ? this.spec.anchors[table] : undefined
    const rowOrg = anchor && anchor !== column ? this.homeOf(`${alias}.${ident(anchor)}`) : ownOrg
    const siblings = rowOrg === null ? this.siblings(table, alias) : null
    if (target.kind === 'table') {
      const many = this.values(table, column, alias)
      if (many.from) {
        const key = scanIdentifyingPairs(target.table, target.on)[0][1] ?? this.keyOf(target.table, column)
        const lookup = this.lookup([{ table: target.table, key }], many.value, many.type, true)
        return this.countObjects(source + many.from, rowOrg, `(${many.value})::text <> ''`, lookup, siblings, target.table)
      }
      if (this.sheetlessOnly) {
        return this.countObjects(source, rowOrg, isLearningNotice(alias), this.learningNoticeLookup(alias), siblings)
      }
      const found = this.tableLookup(table, alias, target)
      if (table === NOTICES && column === 'record_id') {
        const learning = isLearningNotice(alias)
        found.lookup = `${found.lookup} AND NOT ${learning}
          UNION ALL SELECT * FROM (${this.learningNoticeLookup(alias)}) learning WHERE ${learning}`
      }
      const builtIn = rowOrg === null ? null : this.shared(table, alias)
      if (!builtIn) return this.countObjects(source, rowOrg, found.present, found.lookup, siblings, target.table)
      // A built-in row has no organization to compare; it is judged by what it points at instead.
      return sum([
        this.countObjects(source, rowOrg, `${found.present} AND NOT ${builtIn}`, found.lookup, siblings, target.table),
        this.countBuiltInPointers(source, `${found.present} AND ${builtIn}`, found.lookup),
      ])
    }
    const many = this.values(table, column, alias)
    const present = `${many.value} IS NOT NULL AND (${many.value})::text <> ''`
    const text = `(${many.value})::text`
    if (target.kind === 'object') {
      const lookup = this.lookup(OBJECT_TABLES.map(name => ({ table: name })), text, 'text', false)
      // An id of no organization-owned kind (a permission key, a role, an external id) is not a dangling object.
      return `SELECT violations, 0 AS dangling, unresolved, listed FROM (${this.countObjects(source + many.from, rowOrg, present, lookup, siblings)}) c`
    }
    if (target.kind === 'project-handle') {
      const org = `(CASE WHEN ${text} ~ '^[^:]+:.+' THEN split_part(${text}, ':', 1) END)`
      return this.countObjects(source + many.from, rowOrg, present,
        `SELECT ${org} AS org, false AS shared WHERE ${org} IS NOT NULL`, siblings)
    }
    if (target.kind === 'object-handle') {
      const registry = this.next('g')
      const sheet = this.next('t')
      this.type('plugin_multitable_object_registry', 'sheet_id')
      const source = 'projectColumn' in target ? target.projectColumn : target.tenantColumn
      this.type(table, source)
      const project = 'projectColumn' in target
        ? `${alias}.${ident(source)}`
        : `${alias}.${ident(source)}::text || ${literal(`:${target.plugin}`)}`
      const sheetOrg = this.org('meta_sheets', sheet)
      const lookup = `SELECT ${sheetOrg ?? 'NULL::text'} AS org, false AS shared
        FROM public.plugin_multitable_object_registry ${registry} JOIN public.meta_sheets ${sheet} ON ${sheet}.id = ${registry}.sheet_id
        WHERE ${registry}.project_id = ${project} AND ${registry}.object_id = ${text}`
      return this.countObjects(`public.${ident(table)} ${alias}` + many.from, rowOrg, present, lookup, siblings)
    }
    if (target.kind === 'shared-handle') {
      if (rowOrg === null) throw new Error(`hard-rule scan: ${this.check.id}: a shared handle needs a row organization`)
      return `SELECT COALESCE(sum(CASE WHEN g.orgs > 1 THEN g.rows ELSE 0 END), 0) AS violations, 0 AS dangling,
        COALESCE(sum(g.unknown), 0) AS unresolved, 0 AS listed
        FROM (SELECT ${text} AS handle, count(*) AS rows, count(DISTINCT ${rowOrg}) AS orgs, count(*) FILTER (WHERE ${rowOrg} IS NULL) AS unknown
          FROM ${source}${many.from} WHERE ${present} GROUP BY 1) g`
    }
    // Polymorphic: one count per case (a `null` case is not organization data), then the values no case declares.
    const by = `${alias}.${ident(target.by)}::text`
    this.type(table, target.by)
    const parts: string[] = []
    const restricted = `public.${ident(table)} ${alias}`
    // Rows their kind does not describe leave it, and are counted on their own below.
    const excepted = (target.except ?? []).map(one => `COALESCE(${Object.entries(one.where).map(([name, values]) => {
      this.type(table, name)
      return `${alias}.${ident(name)}::text IN (${values.map(literal).join(', ')})`
    }).join(' AND ')}, false)`)
    const ordinary = excepted.length ? ` AND NOT (${excepted.join(' OR ')})` : ''
    for (const [value, one] of Object.entries(target.cases)) {
      if (one === null) continue
      const when = `${present} AND ${by} = ${literal(value)}${ordinary}`
      try {
        if (one.kind === 'person') {
          const ended = one.retired?.length ? this.retired(table, alias, one.retired) : null
          parts.push(this.people(restricted + many.from, rowOrg, ended ? `${when} AND NOT ${ended}` : when, text))
          if (ended) parts.push(this.history(restricted + many.from, rowOrg, `${when} AND ${ended}`, text))
        } else if (one.kind === 'table') {
          const key = one.on[0][1] ?? this.keyOf(one.table, column)
          const lookup = this.lookup([{ table: one.table, key }], text, 'text', true)
          parts.push(this.countObjects(restricted + many.from, rowOrg, when, lookup, siblings, one.table))
        } else throw new Error(`hard-rule scan: ${this.check.id}: a polymorphic case cannot be ${one.kind}`)
      } catch (error) {
        if (!(error instanceof Pending)) throw error
        this.partial = true
      }
    }
    for (const [index, one] of (target.except ?? []).entries()) {
      const when = `${present} AND ${excepted[index]}`
      try {
        if ('encoded' in one) {
          this.type(table, one.last)
          parts.push(...this.encodedKey(restricted + many.from, rowOrg, when, text, one.encoded, `${alias}.${ident(one.last)}::text`, siblings))
        }
        else {
          const lookup = this.lookup([{ table: one.table, key: this.keyOf(one.table, column) }], text, 'text', true)
          // No target is passed: naming it from a row without an organization is what the design says, not a crossing.
          parts.push(this.countObjects(restricted + many.from, rowOrg, when, lookup, siblings))
        }
      } catch (error) {
        if (!(error instanceof Pending)) throw error
        this.partial = true
      }
    }
    // A kind the specification does not know cannot be attributed: counted, never passed over.
    const declared = Object.keys(target.cases).map(literal).join(', ')
    parts.push(`SELECT 0 AS violations, 0 AS dangling, count(*) AS unresolved, 0 AS listed
      FROM ${restricted}${many.from} WHERE ${present}${ordinary} AND (${by} IS NULL OR ${by} NOT IN (${declared}))`)
    return sum(parts)
  }

  /**
   * A key put together from several parts (`<bytes>:<value>` each): uuids naming rows, which are of the row's
   * organization, then that organization, then `last`, a value of the row itself, and nothing more. A key that is not
   * whole in that way says nothing about its organization: it is unresolved.
   */
  private encodedKey(source: string, rowOrg: string | null, where: string, key: string, tables: ReadonlyArray<string>,
    last: string, siblings: string | null): string[] {
    if (rowOrg === null) throw new Error(`hard-rule scan: ${this.check.id}: an encoded key needs a row organization`)
    const id = '[0-9a-fA-F-]{36}'
    const part = (index: number): string => `substring(${key} from ${literal(`^${`36:${id}`.repeat(index)}36:(${id})`)})`
    const parts = tables.map((table, index) => {
      const lookup = this.lookup([{ table, key: this.keyOf(table, 'id') }], part(index), 'text', true)
      return this.countObjects(source, rowOrg, `${where} AND ${part(index)} IS NOT NULL`, lookup, siblings, table)
    })
    const written = (value: string): string => `octet_length(${value})::text || ':' || ${value}`
    const rest = `substr(${key}, ${tables.length * 39 + 1})`
    const ending = written(last)
    const organization = `left(${rest}, length(${rest}) - length(${ending}))`
    const whole = `COALESCE(${tables.map((_, index) => `${part(index)} IS NOT NULL`).join(' AND ')}
      AND right(${rest}, length(${ending})) = ${ending} AND ${organization} ~ '^[1-9][0-9]{0,3}:'
      AND split_part(${organization}, ':', 1) = octet_length(substr(${organization}, strpos(${organization}, ':') + 1))::text, false)`
    return [
      ...parts,
      `SELECT count(*) FILTER (WHERE ${whole} AND ${rowOrg} IS NOT NULL AND ${organization} <> ${written(rowOrg)}) AS violations,
        0 AS dangling, count(*) FILTER (WHERE NOT ${whole}) AS unresolved, 0 AS listed FROM ${source} WHERE ${where}`,
    ]
  }

  /** Live capabilities held by the user `user`: violations for members of other organizations only. */
  private people(source: string, rowOrg: string | null, where: string, user: string, siblings: string | null = null): string {
    const anywhere = this.member(user, null)
    const compared = rowOrg ?? siblings
    const violation = compared === null ? 'false' : `${compared} IS NOT NULL AND ${anywhere} AND NOT ${this.member(user, compared)}`
    return `SELECT count(*) FILTER (WHERE ${violation}) AS violations, 0 AS dangling,
      count(*) FILTER (WHERE ${rowOrg === null ? 'false' : this.unattributed(`${rowOrg} IS NULL AND ${anywhere}`)}) AS unresolved,
      count(*) FILTER (WHERE NOT ${anywhere}) AS listed
      FROM ${source} WHERE ${where}`
  }

  private personCheck(check: Extract<ScanCheck, { kind: 'p-live' }>): string {
    const alias = this.next('r')
    const source = `public.${ident(check.table)} ${alias}`
    const many = this.values(check.table, check.column, alias)
    const present = [`${many.value} IS NOT NULL`, `(${many.value})::text <> ''`]
    const anchor = this.spec.anchors[check.table]
    const rowOrg = this.org(check.table, alias)
    if (this.sheetlessOnly) present.push(`(${isApprovalNotice(alias)} OR ${isLearningNotice(alias)})`)
    this.rowWithout = this.orgless(check.table, alias)
    let siblings: string | null = null
    if (rowOrg === null) siblings = anchor && anchor !== check.column ? this.homeOf(`${alias}.${ident(anchor)}`) : this.siblings(check.table, alias)
    let user = `(${many.value})::text`
    if (check.person.kind === 'row') {
      const p = this.next('h')
      const match = this.equals(p, check.person.table, check.person.key, many.value, many.type)
      user = `(SELECT ${p}.${ident(check.person.userColumn)} FROM public.${ident(check.person.table)} ${p} WHERE ${match})`
      this.type(check.person.table, check.person.userColumn)
    }
    const when = check.when ? ` AND ${alias}.${ident(check.when.column)} = ${literal(check.when.value)}` : ''
    if (check.when) this.type(check.table, check.when.column)
    const held = present.join(' AND ') + when
    const ended = check.retired?.length ? this.retired(check.table, alias, check.retired) : null
    const parts = [this.people(source + many.from, rowOrg, ended ? `${held} AND NOT ${ended}` : held, user, siblings)]
    // A row that has ended for good is history: its holder is listed, never a violation.
    if (ended) parts.push(this.history(source + many.from, rowOrg, `${held} AND ${ended}`, user))
    if (check.group && check.when) {
      try {
        const lookup = this.lookup([{ table: 'platform_member_groups' }], `(${many.value})::text`, 'text', true)
        const grouped = `${present.join(' AND ')} AND ${alias}.${ident(check.when.column)} = ${literal(check.group.value)}`
        parts.push(this.countObjects(source + many.from, rowOrg, ended ? `${grouped} AND NOT ${ended}` : grouped, lookup, siblings))
      } catch (error) {
        if (!(error instanceof Pending)) throw error
        this.partial = true
      }
    }
    return sum(parts)
  }

  /** True for a row one of `conditions` has ended (never NULL, so its negation is the live rows). */
  private retired(table: string, alias: string, conditions: ReadonlyArray<ScanRetired>): string {
    const ended = conditions.map(condition => {
      this.type(table, condition.column)
      const at = `${alias}.${ident(condition.column)}`
      if (condition.is === 'superseded') return this.superseded(at, condition)
      const is: Record<Exclude<ScanRetired['is'], 'superseded'>, string> = {
        set: `${at} IS NOT NULL`,
        true: `${at} IS TRUE`,
        false: `${at} IS FALSE`,
        past: `${at} <= now()`,
        'past-ms': `${at} <= (extract(epoch FROM now()) * 1000)`,
      }
      if (!condition.unless) return is[condition.is]
      this.type(table, condition.unless.column)
      const [object, key] = condition.unless.path
      const waiting = `${alias}.${ident(condition.unless.column)} -> ${literal(object)} ->> ${literal(key)}`
      return `(${is[condition.is]} AND (${waiting}) IS DISTINCT FROM ${literal(condition.unless.equals)})`
    })
    return `COALESCE((${ended.join(' OR ')}), false)`
  }

  /** True when the head of the revision `at` names has another current one. A head with none has replaced nothing. */
  private superseded(at: string, condition: ScanRetired): string {
    const { table, parent, head, current } = condition.revision!
    this.type(table, parent)
    this.type(head, current)
    const v = this.next('v')
    const h = this.next('h')
    return `EXISTS (SELECT 1 FROM public.${ident(table)} ${v} JOIN public.${ident(head)} ${h} ON ${h}.id = ${v}.${ident(parent)}
      WHERE ${v}.id = ${at} AND ${h}.${ident(current)} IS NOT NULL AND ${h}.${ident(current)} <> ${v}.id)`
  }

  /** The single active membership of a person, or NULL. */
  private homeOf(user: string): string {
    const h = this.next('m')
    return `(SELECT min(${h}.org_id) FROM public.user_orgs ${h} WHERE ${h}.user_id = ${user} AND ${h}.is_active HAVING count(*) = 1)`
  }

  private orgCheck(check: Extract<ScanCheck, { kind: 'org' }>): string {
    this.type(check.table, check.column)
    const alias = this.next('r')
    const value = `${alias}.${ident(check.column)}::text`
    // A column that is empty by design is listed, not unresolved: the row has no organization, or another row says
    // which (and the checks of that reference compare it).
    const spec = this.spec.tables[check.table]
    const own = spec?.via === 'column' && spec.column === check.column ? spec : null
    const named = own?.through
    if (named) this.type(check.table, named.column)
    let byDesign = named ? null : own ? this.orgless(check.table, alias) : null
    if (named) {
      const where = named.emptyWhere
      if (where) this.type(check.table, where.column)
      const designed = where
        ? `${alias}.${ident(where.column)}::text IN (${where.values.map(literal).join(', ')})`
        : `${alias}.${ident(named.column)} IS NOT NULL`
      byDesign = `COALESCE(${value} IS NULL AND ${designed}, false)`
    }
    const empty = check.optional ? 'false' : byDesign === null ? `${value} IS NULL` : `${value} IS NULL AND NOT (${byDesign})`
    // Onboarding writes a redundant org_id beside its parent key. An import
    // can disagree with that parent even when both organizations are registered.
    // The reference check separately reports a missing parent as dangling.
    const parentOrg = spec?.via === 'parent' && check.table.startsWith('elearning_onboarding_') && check.column === 'org_id'
      ? this.org(check.table, alias) : null
    const mismatch = parentOrg ? ` OR ${value} <> ${parentOrg}` : ''
    return `SELECT count(*) FILTER (WHERE ${value} IS NOT NULL AND (NOT EXISTS (SELECT 1 FROM public.orgs g WHERE g.org_id = ${value})${mismatch})) AS violations,
      0 AS dangling, count(*) FILTER (WHERE ${empty}) AS unresolved, ${byDesign === null ? '0' : `count(*) FILTER (WHERE ${byDesign})`} AS listed
      FROM public.${ident(check.table)} ${alias}`
  }

  private jsonCheck(check: Extract<ScanCheck, { kind: 'json' }>): string {
    this.type(check.table, check.column)
    const alias = this.next('r')
    const column = `${alias}.${ident(check.column)}::jsonb`
    const rowOrg = this.org(check.table, alias)
    this.rowWithout = this.orgless(check.table, alias)
    // Every (value, kind) the paths find, one per row and value.
    const found = check.paths.map(([path, kind]) =>
      // `silent`: a row of an unexpected shape (a `keyvalue()` over a null or a scalar) finds nothing instead of failing.
      `SELECT j #>> '{}' AS v, ${literal(kind)} AS kind FROM jsonb_path_query(${column}, ${literal(`lax ${objectsOnly(path)}`)}, '{}'::jsonb, true) AS j WHERE ${MAY_BE_AN_ID}`)
    // A value two paths find is counted once, under the more telling kind: a typed path over `any`, a live capability
    // over a signature, anything over `anyHistory`.
    const values = `public.${ident(check.table)} ${alias}
      CROSS JOIN LATERAL (SELECT DISTINCT ON (v) v, kind FROM (${found.join(' UNION ALL ')}) u WHERE v <> ''
        ORDER BY v, CASE kind WHEN 'anyHistory' THEN 3 WHEN 'any' THEN 2 WHEN 'actor' THEN 1 ELSE 0 END) x`
    const parts: string[] = []
    const kinds = [...new Set(check.paths.map(([, kind]) => kind))]
    for (const kind of kinds) {
      const only = `x.kind = ${literal(kind)}`
      const person = this.next('u')
      const exists = `EXISTS (SELECT 1 FROM public.users ${person} WHERE ${person}.id = x.v)`
      if (kind === 'user') {
        // A live capability of a user id nobody holds is a broken reference.
        parts.push(this.people(values, rowOrg, `${only} AND ${exists}`, 'x.v'))
        parts.push(`SELECT 0 AS violations, count(*) AS dangling, 0 AS unresolved, 0 AS listed FROM ${values} WHERE ${only} AND NOT ${exists}`)
      } else if (kind === 'pairUser') {
        // A key without a readable person says nothing: unresolved, never passed over.
        // Read back as JSON, so an id with a quote or a backslash in it is the id the writer meant.
        const held = `(CASE WHEN x.v ~ ${literal(STRING_PAIR)} THEN x.v::jsonb ->> 1 END)`
        const user = this.next('u')
        const known = `EXISTS (SELECT 1 FROM public.users ${user} WHERE ${user}.id = ${held})`
        parts.push(this.people(values, rowOrg, `${only} AND ${known}`, held))
        parts.push(`SELECT 0 AS violations, count(*) FILTER (WHERE ${held} IS NOT NULL) AS dangling,
          count(*) FILTER (WHERE ${held} IS NULL) AS unresolved, 0 AS listed FROM ${values} WHERE ${only} AND NOT ${known}`)
      } else if (kind === 'actor') parts.push(this.history(values, rowOrg, `${only} AND ${exists}`, 'x.v'))
      else if (kind === 'org') parts.push(this.namedOrg(values, rowOrg, only))
      else if (kind === 'projectHandle') {
        const org = `(CASE WHEN x.v ~ '^[^:]+:.+' THEN split_part(x.v, ':', 1) END)`
        parts.push(this.countObjects(values, rowOrg, `${only} AND ${org} IS NOT NULL`, `SELECT ${org} AS org, false AS shared`, null))
      } else if (kind === 'any' || kind === 'anyHistory') {
        const lookup = this.lookup(OBJECT_TABLES.map(table => ({ table })), 'x.v', 'text', false)
        const objects = this.countObjects(values, rowOrg, only, lookup, null)
        // A value of no organization-owned kind is just a value.
        parts.push(`SELECT violations, 0 AS dangling, unresolved, listed FROM (${objects}) c`)
        const user = this.next('u')
        const isUser = `${only} AND EXISTS (SELECT 1 FROM public.users ${user} WHERE ${user}.id = x.v)`
        parts.push(kind === 'any' ? this.people(values, rowOrg, isUser, 'x.v') : this.history(values, rowOrg, isUser, 'x.v'))
      } else {
        const table = KIND_TABLES[kind]
        if (!table) throw new Error(`hard-rule scan: ${check.id}: unknown kind ${kind}`)
        try {
          const lookup = this.lookup([{ table }], 'x.v', 'text', true)
          const objects = this.countObjects(values, rowOrg, only, lookup, null, table)
          // A role without an organization is the deployment's, or a made one that `v:V-36` counts.
          parts.push(kind === 'role' ? `SELECT violations, 0 AS dangling, unresolved, listed FROM (${objects}) c` : objects)
        } catch (error) {
          if (!(error instanceof Pending)) throw error
          this.partial = true
        }
      }
    }
    if (parts.length === 0) throw new Pending(check.owner, `${check.id}: no kind of value can be compared yet`)
    // A row of a deployment-global table has no organization of its own: its references must not name two.
    if (rowOrg === null) parts.push(this.mixed(check, values))
    return sum(parts)
  }

  /** Historical signatures: listed when the signer is not a member of the row's organization. */
  private history(source: string, rowOrg: string | null, where: string, user: string): string {
    const listed = rowOrg === null ? `NOT ${this.member(user, null)}` : `${rowOrg} IS NOT NULL AND NOT ${this.member(user, rowOrg)}`
    return `SELECT 0 AS violations, 0 AS dangling, 0 AS unresolved, count(*) FILTER (WHERE ${listed}) AS listed
      FROM ${source} WHERE ${where}`
  }

  /** A payload that names an organization names the row's own, and a registered one. */
  private namedOrg(source: string, rowOrg: string | null, where: string): string {
    const known = 'EXISTS (SELECT 1 FROM public.orgs g WHERE g.org_id = x.v)'
    const other = rowOrg === null ? '' : ` OR (${rowOrg} IS NOT NULL AND x.v <> ${rowOrg})`
    return `SELECT count(*) FILTER (WHERE NOT ${known}${other}) AS violations, 0 AS dangling, 0 AS unresolved, 0 AS listed
      FROM ${source} WHERE ${where}`
  }

  private mixed(check: Extract<ScanCheck, { kind: 'json' }>, values: string): string {
    // Every table the row's typed paths name, and the objects of unknown kind.
    const tables = new Set([...check.paths.flatMap(([, kind]) => KIND_TABLES[kind] ?? []), ...OBJECT_TABLES])
    const lookup = this.lookup([...tables].map(table => ({ table })), 'x.v', 'text', false)
    const key = this.next('k')
    const rows = values.replace(`public.${ident(check.table)} `, `(SELECT row_number() OVER () AS ${key}, t.* FROM public.${ident(check.table)} t) `)
    const alias = rows.match(/\) (r\d+)\b/)![1]
    return `SELECT count(*) FILTER (WHERE m.orgs > 1) AS violations, 0 AS dangling, 0 AS unresolved, 0 AS listed
      FROM (SELECT ${alias}.${key}, count(DISTINCT l.org) AS orgs FROM ${rows}
        CROSS JOIN LATERAL (${lookup}) l GROUP BY ${alias}.${key}) m`
  }

  build(): Built {
    const check = this.check
    let sql: string
    if (check.kind === 'sql') {
      for (const need of check.needs) this.type(need.slice(0, need.indexOf('.')), need.slice(need.indexOf('.') + 1))
      sql = check.sql
    } else if (check.kind === 'org') sql = this.orgCheck(check)
    else if (check.kind === 'p-live') sql = this.personCheck(check)
    else if (check.kind === 'json') sql = this.jsonCheck(check)
    else {
      const alias = this.next('r')
      this.type(check.table, check.column)
      const rowOrg = this.org(check.table, alias)
      this.rowWithout = this.orgless(check.table, alias)
      sql = this.reference(check.table, check.column, alias, rowOrg, check.target)
      if (check.history) {
        sql = `SELECT 0 AS violations, 0 AS dangling, 0 AS unresolved, h.violations + h.dangling + h.unresolved + h.listed AS listed FROM (${sql}) h`
      }
    }
    return { sql, partial: this.partial }
  }
}

/** The notifications of a course, which live in the same table with no sheet and name what they are about as their record. */
export function isLearningNotice(alias: string): string {
  return `COALESCE(${alias}.sheet_id = '' AND ${alias}.record_id <> '' AND ${alias}.event_type = 'notification.sent', false)`
}

/** When a learning notice names a course version, and when an assignment: its message decides. */
export function learningNoticeTargets(
  alias: string, versionMessages: readonly string[] = learningVersionMessages(),
): Record<LearningNoticeTarget, string> {
  const version = `${alias}.message IN (${versionMessages.map(literal).join(', ')})`
  return {
    elearning_course_versions: version,
    elearning_assignments: `NOT (${version}) AND ${alias}.message ~ ${literal('\n/(learn|admin/elearning)$')}`,
  }
}

export type LearningNoticeTarget = 'elearning_course_versions' | 'elearning_assignments'

function learningVersionMessages(): readonly string[] {
  const spec = HARD_RULE_SPEC.tables[NOTICES]
  if (spec?.via !== 'parent' || !spec.learningVersionMessages?.length) throw new Error('missing learning notice variants')
  return spec.learningVersionMessages
}

/** The notifications of an approval, which live in the sheets' notification table with no sheet and no record. */
export function isApprovalNotice(alias: string): string {
  return `${alias}.sheet_id = '' AND ${alias}.record_id = '' AND ${alias}.event_type = 'notification.sent'`
}

/** The approval a notice is about, from the internal route on its last line: the detail page, or the batch filling
 *  page of a pending task (the two forms of tests/org-isolation/ownership.ts). */
export function noticeInstance(alias: string): string {
  const path = `split_part(${alias}.message, E'\\n', -1)`
  const detail = literal('^/approvals/([^/[:space:]]+)$')
  const batch = literal("^/multitable/[A-Za-z0-9%._~!*'()-]+/batch\\?batchInstance=([A-Za-z0-9_-]{1,128})$")
  return `COALESCE(${percentDecoded(`substring(${path} from ${detail})`)}, substring(${path} from ${batch}))`
}

/**
 * `encodeURIComponent` undone for the ASCII characters (`plm%3A…` names `plm:…`). Other escapes stay as written: their
 * notice then finds no approval and is counted unresolved, where decoding half a character would fail the statement.
 */
function percentDecoded(value: string): string {
  const pieces = literal('%(0[1-9A-Fa-f]|[1-7][0-9A-Fa-f])|([^%]+|%)')
  return `(SELECT string_agg(COALESCE(chr(('x' || piece.m[1])::bit(8)::int), piece.m[2]), '' ORDER BY piece.i)
    FROM regexp_matches(${value}, ${pieces}, 'g') WITH ORDINALITY AS piece(m, i))`
}

/** A stored id is a reference whatever its JSON type: a number names the same row or person as its digits. */
const MAY_BE_AN_ID = `jsonb_typeof(j) IN ('string', 'number')`

/**
 * A string as `JSON.stringify` writes one: no raw control character, only JSON's escapes, and no escape for U+0000 or
 * a surrogate. Postgres cannot hold those characters, so the cast of a matching key to jsonb never raises.
 */
const JSON_STRING = String.raw`"(?:[^"\\\x01-\x1f]|\\["\\/bfnrt]|\\u(?!0000|[dD][89a-fA-F])[0-9a-fA-F]{4})*"`
/** A key that is `JSON.stringify([role, person])`. */
const STRING_PAIR = String.raw`^\[${JSON_STRING},${JSON_STRING}\]$`

/** `keyvalue()` raises on anything but an object, and under `silent` that also drops what the other elements hold. */
const objectsOnly = (path: string): string => path.replace(/\.keyvalue\(\)/g, ' ? (@.type() == "object").keyvalue()')

function isText(type: string): boolean { return type === 'text' || type === 'varchar' || type === 'bpchar' }

function sum(parts: string[]): string {
  if (parts.length === 0) return 'SELECT 0 AS violations, 0 AS dangling, 0 AS unresolved, 0 AS listed'
  if (parts.length === 1) return parts[0]
  return `SELECT sum(violations) AS violations, sum(dangling) AS dangling, sum(unresolved) AS unresolved, sum(listed) AS listed
    FROM (${parts.map((part, i) => `SELECT * FROM (${part}) s${i}`).join(' UNION ALL ')}) s`
}

export type HardRuleCheckRun =
  | { state: 'ran'; partial: boolean; counts: HardRuleCounts }
  | { state: 'pending'; slice: string; missing: string }
  | { state: 'incomplete' }

/** The query of one check against this schema, or the slice that has yet to add what it reads. */
export function buildHardRuleCheck(spec: ScanSpec, catalog: ScanCatalog, check: ScanCheck): Built | { pending: string; missing: string } {
  try {
    return new Builder(spec, catalog, check).build()
  } catch (error) {
    if (error instanceof Pending) return { pending: error.slice, missing: error.message }
    throw error
  }
}

export async function runHardRuleCheck(query: IsolationRulesQuery, spec: ScanSpec, catalog: ScanCatalog, check: ScanCheck): Promise<HardRuleCheckRun> {
  const built = buildHardRuleCheck(spec, catalog, check)
  if ('pending' in built) return { state: 'pending', slice: built.pending, missing: built.missing }
  const row = (await query(built.sql)).rows[0] ?? {}
  const n = (value: unknown): number => Number(value ?? 0)
  return {
    state: 'ran',
    partial: built.partial,
    counts: { violations: n(row.violations), dangling: n(row.dangling), unresolved: n(row.unresolved), listed: n(row.listed) },
  }
}

/**
 * Every check, counted. Run inside one read-only snapshot so the counts agree with each other; `execute` lets the
 * runner (hard-rule-scan-run.ts) bound each check.
 */
export async function readHardRuleScan(
  query: IsolationRulesQuery,
  spec: ScanSpec = HARD_RULE_SPEC,
  execute: (check: ScanCheck, catalog: ScanCatalog) => Promise<HardRuleCheckRun> = (check, catalog) => runHardRuleCheck(query, spec, catalog, check),
): Promise<HardRuleReport> {
  const catalog = await readScanCatalog(query)
  const report: HardRuleReport = {
    checks: spec.checks.length, ran: 0, pending: {}, partial: 0, incomplete: 0, unfinished: [], clean: false,
    violations: 0, dangling: 0, unresolved: 0, listed: 0, findings: [],
  }
  for (const check of spec.checks) {
    const run = await execute(check, catalog)
    if (run.state === 'incomplete') {
      report.incomplete += 1
      report.unfinished.push(check.id)
      continue
    }
    if (run.state === 'pending') {
      report.pending[run.slice] = (report.pending[run.slice] ?? 0) + 1
      continue
    }
    report.ran += 1
    if (run.partial) report.partial += 1
    const { violations, dangling, unresolved, listed } = run.counts
    report.violations += violations
    report.dangling += dangling
    report.unresolved += unresolved
    report.listed += listed
    if (violations || dangling || unresolved || listed) {
      report.findings.push({ id: check.id, owner: check.owner, vectors: vectorsOfCheck(check.id), violations, dangling, unresolved, listed })
    }
  }
  report.clean = report.ran === report.checks && report.partial === 0 && report.incomplete === 0
    && report.violations === 0 && report.dangling === 0 && report.unresolved === 0
  return report
}
