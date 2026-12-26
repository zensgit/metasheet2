/**
 * MO-H0: make a database a two-organization one with isolation enforced, and count the inserts that bring no
 * organization. The count is taken by a trigger that only records (a sequence per table: it survives a rolled-back
 * transaction), so one run of the whole integration suite reaches every writer instead of stopping at the first
 * refusal. The slices' own `mo_org_fill` triggers, once attached, still refuse as in production.
 *
 * The trigger also raises a notice with the statement, which reaches the writing connection at once, rolled back or
 * not: the run's setup file records it with the test file, so a count can be traced to the statement that caused it.
 * Who issued that statement is read from the call stack at the time: the application (business) or the test itself
 * (fixture data, which is no writer anyone has to fix).
 *
 * A notice names its database: suites install recorders in scratch databases of their own, the same workers hear
 * them, and only the writes of the run's database are set against that database's counts. Who issued a statement is
 * kept per database for the same reason: a fixture of a scratch database often runs the very statement the
 * application runs on the run's database.
 *
 * It changes the schema of the database it is given: only a disposable one.
 */
import path from 'node:path'
import { Client, Pool } from 'pg'
import { TABLE_CLASSES } from '../org-isolation/manifests/table-classes'

export const SECOND_ORG = 'mo-multi-org-second'

/** Tables with an organization column of their own (the manifest's O-direct), and the column. */
export const ORG_COLUMN_TABLES: ReadonlyArray<readonly [table: string, column: string]> = Object.entries(TABLE_CLASSES)
  .flatMap(([table, entry]) => (entry.class === 'O-direct' && entry.orgColumn
    ? [[table, entry.orgColumn.replace(/ \(to add\)$/, '')] as const]
    : []))

/**
 * The database names this may be run against; there is no override. A suite that insists on a name of its own gets the
 * `_mo_multiorg` suffix after it (tests/multi-org/lanes.ts).
 */
export function isDisposableDatabase(name: string): boolean {
  return /^(ms2t_|ms2_|mo_multiorg_)|_mo_multiorg$/.test(name)
}

/**
 * Counts and reports one insert without an organization. Arguments: the organization column, the sequence, and the
 * table counted (`TG_TABLE_NAME` would name a partition of it).
 */
export const RECORD_MISSING_ORG_FUNCTION = `CREATE OR REPLACE FUNCTION mo_h0.record_missing_org() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF COALESCE(to_jsonb(NEW) ->> TG_ARGV[0], '') = '' THEN
    PERFORM nextval(TG_ARGV[1]::regclass);
    RAISE NOTICE 'mo_h0 %', json_build_object(
      'database', current_database(), 'table', TG_ARGV[2], 'statement', left(current_query(), 2000))::text;
  END IF;
  RETURN NEW;
END $$`

export async function installMultiOrgRecorder(client: Client): Promise<{ recorded: string[]; absent: string[] }> {
  // Under enforced isolation any further organization latches multi-organization data, one way, and the application
  // under test then answers 503 to every business route. The suite is here to count writes, not to run strict mode.
  await client.query(`ALTER TABLE orgs DISABLE TRIGGER orgs_latch`)
  await client.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'backfill', 'test:multi-org') ON CONFLICT (org_id) DO NOTHING`, [SECOND_ORG])
  // The switch's own guards ask for a closed registry and enforcing sources first; closing the registry would refuse
  // every suite that makes up an organization id. Only the mode the fill and immutability functions read is set.
  await client.query(`SET session_replication_role = replica`)
  await client.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test:multi-org' WHERE rule = 'isolation'`)
  await client.query(`SET session_replication_role = origin`)

  await client.query(`CREATE SCHEMA IF NOT EXISTS mo_h0`)
  await client.query(`CREATE TABLE IF NOT EXISTS mo_h0.recorded (table_name text PRIMARY KEY, seq text NOT NULL)`)
  await client.query(RECORD_MISSING_ORG_FUNCTION)
  // Writers running as another role must be able to count.
  await client.query(`GRANT USAGE ON SCHEMA mo_h0 TO PUBLIC`)

  const columns = await client.query(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'`)
  const present = new Set(columns.rows.map(row => `${row.table_name}.${row.column_name}`))
  const recorded: string[] = []
  const absent: string[] = []
  for (const [index, [table, column]] of ORG_COLUMN_TABLES.entries()) {
    if (!present.has(`${table}.${column}`)) { absent.push(table); continue }
    const seq = `mo_h0.missing_${index}`
    await client.query(`CREATE SEQUENCE IF NOT EXISTS ${seq}`)
    await client.query(`GRANT USAGE ON SEQUENCE ${seq} TO PUBLIC`)
    await client.query(`DROP TRIGGER IF EXISTS aaa_mo_h0_record ON public."${table}"`)
    // Named to fire before the slices' own fill triggers, so a refused write is counted too.
    await client.query(`CREATE TRIGGER aaa_mo_h0_record BEFORE INSERT ON public."${table}"
      FOR EACH ROW EXECUTE FUNCTION mo_h0.record_missing_org('${column}', '${seq}', '${table}')`)
    await client.query(`INSERT INTO mo_h0.recorded (table_name, seq) VALUES ($1, $2) ON CONFLICT (table_name) DO NOTHING`, [table, seq])
    recorded.push(table)
  }
  return { recorded, absent }
}

/** Inserts without an organization so far, per table (only tables with at least one). */
export async function readMissingOrgCounts(client: Client): Promise<Record<string, number>> {
  const counts: Record<string, number> = {}
  const rows = await client.query(`SELECT table_name, seq FROM mo_h0.recorded ORDER BY table_name`)
  for (const row of rows.rows) {
    const value = await client.query(`SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS n FROM ${row.seq}`)
    const n = Number(value.rows[0].n)
    if (n > 0) counts[row.table_name] = n
  }
  return counts
}

/** Where each worker of the run appends the writes it saw. */
export const WRITES_DIR = path.resolve(__dirname, '../../artifacts/multi-org/writes')

export type WriteOrigin = 'business' | 'fixture' | 'mixed' | 'unknown'

export interface RecordedWrite { database?: string; table: string; statement: string; origin?: WriteOrigin }

/** The statement without its values, on one line: inserts of one code path then read the same. */
export function normalizeStatement(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'/g, "'?'").replace(/\b\d+\b/g, '?').replace(/\s+/g, ' ').trim().slice(0, 300)
}

const NOTICE = 'mo_h0 '
const WATCHED = Symbol.for('mo_h0.watched')

/** Frames that pass a statement on rather than decide to issue it. */
const PLUMBING = /\/node_modules\/|\/tests\/multi-org\/|\/src\/db\/|\/src\/integration\/db\//

/** Who issued a statement: the first frame of the repository in its call stack that is not database plumbing. */
export function originOfStack(stack: string): Exclude<WriteOrigin, 'mixed'> {
  for (const line of stack.split('\n').slice(1)) {
    const at = /((?:file:\/\/)?\/[^():]+):\d+:\d+\)?\s*$/.exec(line)?.[1]
    if (!at || PLUMBING.test(at)) continue
    if (at.includes('/tests/')) return 'fixture'
    if (at.includes('/src/') || at.includes('/plugins/')) return 'business'
  }
  return 'unknown'
}

/** One statement can be issued from both sides; a call that names neither says nothing. */
export function mergeOrigins(before: WriteOrigin | undefined, seen: WriteOrigin): WriteOrigin {
  if (!before || before === 'unknown') return seen
  return seen === 'unknown' || seen === before ? before : 'mixed'
}

function captureStack(): string {
  const limit = Error.stackTraceLimit
  Error.stackTraceLimit = 60
  try { return new Error().stack ?? '' } finally { Error.stackTraceLimit = limit }
}

type PoolLike = { options?: object; Client?: new (options?: object) => { database?: string } }
const poolDatabases = new WeakMap<object, string>()

/** The database a client, or the clients of a pool, talk to, as pg itself resolves it from their options. */
function databaseOf(target: object): string {
  const own = (target as { database?: string }).database
  if (own) return own
  let known = poolDatabases.get(target)
  if (known === undefined) {
    const pool = target as PoolLike
    // What the pool does for each of its connections; constructing a client does not connect.
    known = new (pool.Client ?? Client)(pool.options).database ?? ''
    poolDatabases.set(target, known)
  }
  return known
}

/**
 * Hands `record` every notice the recorder's triggers raise on any client connected from now on. Returns the undo.
 * A pool hands a statement to its client from a callback that no longer shows the caller, so the pool's `query` is
 * watched too.
 */
export function watchClients(record: (write: RecordedWrite) => void): () => void {
  type Method = (...args: unknown[]) => unknown
  const client = Client.prototype as unknown as { connect: Method; query: Method }
  const pool = Pool.prototype as unknown as { query: Method }
  const connect = client.connect
  const undo: Array<() => void> = [() => { client.connect = connect }]
  const origins = new Map<string, WriteOrigin>()
  for (const target of [client, pool]) {
    const query = target.query
    const own = Object.prototype.hasOwnProperty.call(target, 'query')
    target.query = function (this: object, ...args: unknown[]) {
      const first = args[0] as string | { text?: string } | null | undefined
      const sql = typeof first === 'string' ? first : first?.text
      // Any of these can reach an insert, through its own words or through a trigger or function.
      if (typeof sql === 'string' && /\b(?:insert|update|delete|select)\b/i.test(sql)) {
        const key = JSON.stringify([databaseOf(this), normalizeStatement(sql)])
        const known = origins.get(key)
        if (known !== 'mixed') origins.set(key, mergeOrigins(known, originOfStack(captureStack())))
      }
      return query.apply(this, args)
    }
    undo.push(() => { if (own) target.query = query; else delete (target as { query?: Method }).query })
  }
  client.connect = function (this: Client & { [WATCHED]?: boolean }, ...args: unknown[]) {
    if (!this[WATCHED]) {
      this[WATCHED] = true
      this.on('notice', notice => {
        const message = notice.message ?? ''
        if (!message.startsWith(NOTICE)) return
        const seen = JSON.parse(message.slice(NOTICE.length)) as RecordedWrite
        const statement = normalizeStatement(seen.statement)
        const origin = origins.get(JSON.stringify([seen.database, statement])) ?? 'unknown'
        record({ database: seen.database, table: seen.table, statement, origin })
      })
    }
    return connect.apply(this, args)
  }
  return () => undo.forEach(one => one())
}

export interface WriteSummary extends RecordedWrite { testFile: string | null; count: number }

/** The recorded lines, one row per table, statement, origin and test file, the most frequent first. */
export function summarizeWrites(lines: readonly string[]): WriteSummary[] {
  const rows = new Map<string, WriteSummary>()
  for (const line of lines) {
    if (!line.trim()) continue
    const { table, statement, origin = 'unknown', testFile = null } = JSON.parse(line) as RecordedWrite & { testFile?: string | null }
    const key = JSON.stringify([table, statement, origin, testFile])
    const row = rows.get(key)
    if (row) row.count += 1
    else rows.set(key, { table, statement, origin, testFile, count: 1 })
  }
  return [...rows.values()].sort((a, b) => b.count - a.count || a.table.localeCompare(b.table) || a.statement.localeCompare(b.statement))
}

/**
 * How the attributed writes compare with the counts, table by table: `unattributed` were counted by a sequence but
 * reached no watched client (a child process, a psql script, a connection opened before the watch). A table with more
 * writes attributed than counted is listed in `overcounted`: the report mixes in writes that are not of these counts.
 */
export function reconcileWrites(counts: Readonly<Record<string, number>>, writers: readonly WriteSummary[]) {
  const byOrigin: Record<WriteOrigin, number> = { business: 0, fixture: 0, mixed: 0, unknown: 0 }
  const byTable: Record<string, { inserts: number; attributed: number; unattributed: number }> = {}
  const of = (table: string) => (byTable[table] ??= { inserts: counts[table] ?? 0, attributed: 0, unattributed: counts[table] ?? 0 })
  Object.keys(counts).forEach(of)
  for (const writer of writers) {
    byOrigin[writer.origin ?? 'unknown'] += writer.count
    of(writer.table).attributed += writer.count
    of(writer.table).unattributed -= writer.count
  }
  const inserts = Object.values(counts).reduce((a, b) => a + b, 0)
  const attributed = Object.values(byOrigin).reduce((a, b) => a + b, 0)
  const overcounted = Object.keys(byTable).filter(table => byTable[table].unattributed < 0).sort()
  return { inserts, attributed, unattributed: inserts - attributed, byOrigin, byTable, overcounted }
}

/**
 * The report of one database: its own counts and, of the recorded lines, only the ones it raised. `otherDatabases`
 * is how many lines came from somewhere else.
 */
export function reportOfDatabase(database: string, counts: Readonly<Record<string, number>>, lines: readonly string[]) {
  const recorded = lines.filter(line => line.trim())
  const own = recorded.filter(line => (JSON.parse(line) as RecordedWrite).database === database)
  const writers = summarizeWrites(own)
  return {
    tables: Object.keys(counts).length, ...reconcileWrites(counts, writers),
    otherDatabases: recorded.length - own.length, counts, writers,
  }
}

export type Report = ReturnType<typeof reportOfDatabase>

/** The reports of several databases as one: counts and writes added up; a table overcounted in any stays listed. */
export function mergeReports(reports: readonly Report[]) {
  const counts: Record<string, number> = {}
  for (const report of reports) for (const [table, n] of Object.entries(report.counts)) counts[table] = (counts[table] ?? 0) + n
  const writers = summarizeWrites(reports.flatMap(report => report.writers)
    .flatMap(({ count, ...writer }) => Array.from({ length: count }, () => JSON.stringify(writer))))
  const whole = reconcileWrites(counts, writers)
  return {
    tables: Object.keys(counts).length, ...whole,
    overcounted: [...new Set([...whole.overcounted, ...reports.flatMap(report => report.overcounted)])].sort(),
    otherDatabases: reports.reduce((n, report) => n + report.otherDatabases, 0), counts, writers,
  }
}

interface VitestResults {
  testResults: ReadonlyArray<{
    name: string
    status: string
    message?: string
    assertionResults: ReadonlyArray<{ status: string; failureMessages?: readonly string[] | null }>
  }>
}

/** Vitest's JSON report as counts of files, and each failing file with the first thing it said. */
export function testFileResults(report: VitestResults, root: string) {
  const failures: Array<{ file: string; message: string }> = []
  let passed = 0
  let skipped = 0
  for (const result of report.testResults) {
    const failed = result.assertionResults.find(one => one.status === 'failed')
    if (result.status === 'failed' || failed) {
      const message = result.message || failed?.failureMessages?.[0] || ''
      // A hook of an inner suite leaves neither a failed test nor a file message.
      failures.push({ file: path.relative(root, result.name), message: message.split('\n')[0].slice(0, 160) || 'failed outside a test (a hook): see the log' })
    } else if (result.assertionResults.some(one => one.status === 'passed')) passed += 1
    else skipped += 1
  }
  failures.sort((a, b) => a.file.localeCompare(b.file))
  return { files: report.testResults.length, passed, failed: failures.length, skipped, failures }
}

/**
 * The files a lane was given set against what vitest reports, by name. A file ran when at least one of its cases did:
 * a config can exclude a file it is given, a suite can skip every case, and a hook that fails before the first case
 * leaves them all pending. An ordinary failing case is not listed here; it is reported with the failing files.
 */
export function unaccountedFiles(given: readonly string[], report: VitestResults, root: string): string[] {
  const results = new Map(report.testResults.map(result => [path.relative(root, result.name), result]))
  const ranACase = (result: VitestResults['testResults'][number]): boolean =>
    result.assertionResults.some(one => one.status === 'passed' || one.status === 'failed')
  return [
    ...given.flatMap(file => {
      const result = results.get(file)
      if (!result) return [`${file}: no result`]
      return ranACase(result) ? [] : [`${file}: no case ran`]
    }),
    ...[...results.keys()].filter(file => !given.includes(file)).map(file => `${file}: not given to this lane`),
  ]
}
