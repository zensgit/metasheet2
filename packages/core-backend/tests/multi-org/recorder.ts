/**
 * MO-H0: make a database a two-organization one with isolation enforced, and count the inserts that bring no
 * organization. The count is taken by a trigger that only records (a sequence per table: it survives a rolled-back
 * transaction), so one run of the whole integration suite reaches every writer instead of stopping at the first
 * refusal. The slices' own `mo_org_fill` triggers, once attached, still refuse as in production.
 *
 * The trigger also raises a notice with the statement, which reaches the writing connection at once, rolled back or
 * not: the run's setup file records it with the test file, so a count can be traced to the statement that caused it.
 *
 * It changes the schema of the database it is given: only a disposable one.
 */
import path from 'node:path'
import { Client } from 'pg'
import { TABLE_CLASSES } from '../org-isolation/manifests/table-classes'

export const SECOND_ORG = 'mo-multi-org-second'

/** Tables with an organization column of their own (the manifest's O-direct), and the column. */
export const ORG_COLUMN_TABLES: ReadonlyArray<readonly [table: string, column: string]> = Object.entries(TABLE_CLASSES)
  .flatMap(([table, entry]) => (entry.class === 'O-direct' && entry.orgColumn
    ? [[table, entry.orgColumn.replace(/ \(to add\)$/, '')] as const]
    : []))

/** Database names this may be run against without an explicit opt-in. */
export function isDisposableDatabase(name: string): boolean {
  return /^(ms2t_|ms2_|mo_multiorg_)/.test(name)
}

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
  await client.query(`CREATE OR REPLACE FUNCTION mo_h0.record_missing_org() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF COALESCE(to_jsonb(NEW) ->> TG_ARGV[0], '') = '' THEN
    PERFORM nextval(TG_ARGV[1]::regclass);
    RAISE NOTICE 'mo_h0 %', json_build_object('table', TG_TABLE_NAME, 'statement', left(current_query(), 2000))::text;
  END IF;
  RETURN NEW;
END $$`)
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
      FOR EACH ROW EXECUTE FUNCTION mo_h0.record_missing_org('${column}', '${seq}')`)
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

export interface RecordedWrite { table: string; statement: string }

/** The statement without its values, on one line: inserts of one code path then read the same. */
export function normalizeStatement(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'/g, "'?'").replace(/\b\d+\b/g, '?').replace(/\s+/g, ' ').trim().slice(0, 300)
}

const NOTICE = 'mo_h0 '
const WATCHED = Symbol.for('mo_h0.watched')

/** Hands `record` every notice the recorder's triggers raise on any client connected from now on. Returns the undo. */
export function watchClients(record: (write: RecordedWrite) => void): () => void {
  const prototype = Client.prototype as unknown as { connect: (...args: unknown[]) => unknown }
  const connect = prototype.connect
  prototype.connect = function (this: Client & { [WATCHED]?: boolean }, ...args: unknown[]) {
    if (!this[WATCHED]) {
      this[WATCHED] = true
      this.on('notice', notice => {
        const message = notice.message ?? ''
        if (!message.startsWith(NOTICE)) return
        const seen = JSON.parse(message.slice(NOTICE.length)) as RecordedWrite
        record({ table: seen.table, statement: normalizeStatement(seen.statement) })
      })
    }
    return connect.apply(this, args)
  }
  return () => { prototype.connect = connect }
}

export interface WriteSummary extends RecordedWrite { testFile: string | null; count: number }

/** The recorded lines, one row per table, statement and test file, the most frequent first. */
export function summarizeWrites(lines: readonly string[]): WriteSummary[] {
  const rows = new Map<string, WriteSummary>()
  for (const line of lines) {
    if (!line.trim()) continue
    const { table, statement, testFile = null } = JSON.parse(line) as RecordedWrite & { testFile?: string | null }
    const key = JSON.stringify([table, statement, testFile])
    const row = rows.get(key)
    if (row) row.count += 1
    else rows.set(key, { table, statement, testFile, count: 1 })
  }
  return [...rows.values()].sort((a, b) => b.count - a.count || a.table.localeCompare(b.table) || a.statement.localeCompare(b.statement))
}

