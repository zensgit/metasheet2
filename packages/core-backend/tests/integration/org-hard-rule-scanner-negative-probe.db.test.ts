/**
 * MO-H0 negative probe (attack test; not part of the shipped suite — for merge it needs review).
 *
 * The hard-rule scan claims: no stored reference crosses organizations without being counted —
 * "a reference to an object of another organization, or a live capability held by someone who is a
 * member of another organization only" (hard-rule-scanner.ts). The shipped suite proves one planted
 * violation per check. This probe plants violations in shapes the shipped suite does not plant:
 *
 *   1. a reference stored as a JSON NUMBER (every json path and every `$.**` read keeps only
 *      values of jsonb_typeof = 'string'): the same user id that is counted as a string must be
 *      counted as a number — the id is the same, so the crossing is the same;
 *   2. a value that names objects of TWO organizations at once (the lookup folds its branches with
 *      min(l.org)): whichever object the row really refers to, one of the two it could refer to
 *      belongs to another organization, so the safe count is a violation; min() can pick this
 *      organization's instead and the crossing disappears.
 *
 * Each suspect has a control beside it — the same plant with the value spelled the way the shipped
 * suite spells it — proving the plant itself is detectable. The suspects assert the guarantee and
 * turn red wherever the scanner is blind.
 *
 * Synthetic data only: a scratch database migrated with the production `db:migrate`, plants inside
 * a rolled-back transaction, dropped afterwards.
 */
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { Client, Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  HARD_RULE_SPEC, readScanCatalog, runHardRuleCheck, scanKeyColumn,
  type HardRuleCounts, type ScanCatalog,
} from '../../src/org/hard-rule-scanner'
import type { ScanCheck } from '../../src/org/hard-rule-types'
import { assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome } from '../helpers/scratch-database'

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('org-hard-rule-scanner-negative-probe.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip
const backendDir = path.resolve(__dirname, '../..')
const scratchName = `ms2_scan_p${randomUUID().replace(/-/g, '').slice(0, 12)}`

// A sorts before B: the direction in which min() over lookup branches can pick the own organization.
const A = 'mo-h0-a'
const B = 'mo-h0-b'

/** The tables a later slice gives an organization column (the manifest's "org_id (to add)"). */
const COLUMNS_TO_ADD = Object.entries(HARD_RULE_SPEC.tables)
  .flatMap(([table, org]) => (org.via === 'column' && org.addedBy ? [{ table, column: org.column }] : []))

type Row = Record<string, unknown>

/** Plants rows: the minimum a check can see, with every constraint of the scratch database out of the way. */
class Seeder {
  private serial = 0
  constructor(
    private readonly client: Client,
    private readonly catalog: ScanCatalog,
    private readonly keys: ReadonlyMap<string, string[]>,
    private readonly enums: ReadonlyMap<string, string>,
    private readonly generated: ReadonlySet<string>,
  ) {}

  private type(table: string, column: string): string {
    const type = this.catalog.get(table)?.get(column)
    if (!type) throw new Error(`no column ${table}.${column}`)
    return type
  }

  value(type: string): unknown {
    const n = ++this.serial
    if (type === 'uuid') return randomUUID()
    if (type === 'text' || type === 'varchar' || type === 'bpchar') return `h0-${n}`
    if (/^(int[248]|numeric|float[48])$/.test(type)) return n
    if (type === 'bool') return false
    if (type.startsWith('timestamp') || type === 'date') return new Date().toISOString()
    if (type === 'json' || type === 'jsonb') return '{}'
    if (type.startsWith('_')) return []
    const label = this.enums.get(type)
    if (label !== undefined) return label
    throw new Error(`no value for type ${type}`)
  }

  /** Inserts the row and returns it as stored (generated columns included). A row already there is returned as it is. */
  async insert(table: string, row: Row): Promise<Row> {
    for (const column of this.keys.get(table) ?? []) if (!(column in row)) row[column] = this.value(this.type(table, column))
    const columns = Object.keys(row).filter(column => !this.generated.has(`${table}.${column}`))
    const holes = columns.map((column, i) => `$${i + 1}::${this.type(table, column).replace(/^_(.*)$/, '$1[]')}`)
    await this.client.query('SAVEPOINT plant')
    try {
      const stored = await this.client.query(
        `INSERT INTO public."${table}" (${columns.map(c => `"${c}"`).join(', ')}) OVERRIDING SYSTEM VALUE VALUES (${holes.join(', ')}) RETURNING *`,
        columns.map(column => row[column]),
      )
      await this.client.query('RELEASE SAVEPOINT plant')
      return stored.rows[0]
    } catch (error) {
      await this.client.query('ROLLBACK TO SAVEPOINT plant')
      if ((error as { code?: string }).code !== '23505') throw error
      const keys = this.keys.get(table) ?? []
      const there = await this.client.query(
        `SELECT * FROM public."${table}" WHERE ${keys.map((key, i) => `"${key}" = $${i + 1}`).join(' AND ')}`,
        keys.map(key => row[key]),
      )
      return there.rows[0] ?? row
    }
  }

  keyColumn(table: string, referring: string): string {
    const key = scanKeyColumn(this.catalog.get(table)!, table, referring)
    if (!key) throw new Error(`no key for ${table} (${referring})`)
    return key
  }

  /** A row of `table` that belongs to `org`, through its organization column or a parent planted for it. */
  async row(table: string, org: string, over: Row = {}, depth = 0): Promise<Row> {
    const spec = HARD_RULE_SPEC.tables[table]
    const row: Row = {}
    for (const column of this.keys.get(table) ?? []) row[column] = this.value(this.type(table, column))
    if (spec?.via === 'column') row[spec.column] = org
    if (spec?.via === 'parent' && depth < 8) {
      const parentKeys = spec.on.map(([child, column]) => [child, column ?? this.keyColumn(spec.parent, child)] as const)
      const preset: Row = {}
      for (const [child, column] of parentKeys) if (child in over) preset[column] = over[child]
      const parent = await this.row(spec.parent, org, preset, depth + 1)
      for (const [child, column] of parentKeys) {
        if (parent[column] == null) parent[column] = await this.set(spec.parent, parent, column)
        row[child] = parent[column]
      }
    }
    return this.insert(table, { ...row, ...over })
  }

  private async set(table: string, row: Row, column: string): Promise<unknown> {
    const value = this.value(this.type(table, column))
    const keys = this.keys.get(table)!
    await this.client.query(
      `UPDATE public."${table}" SET "${column}" = $1 WHERE ${keys.map((key, i) => `"${key}" = $${i + 2}`).join(' AND ')}`,
      [value, ...keys.map(key => row[key])],
    )
    return value
  }

  async person(orgs: string[]): Promise<string> {
    // Digits only: some legacy columns that hold a user id are integers, and the number probe needs
    // a user id that is also a plausible JSON number.
    const id = String(900_000 + ++this.serial)
    await this.insert('users', { id })
    for (const org of orgs) await this.insert('user_orgs', { user_id: id, org_id: org, is_active: true })
    return id
  }
}

suite('MO-H0 negative probe: the hard-rule scan counts every stored reference', () => {
  let admin: Pool
  let client: Client
  let scratchUrl = ''
  let catalog: ScanCatalog
  let seeder: Seeder

  beforeAll(async () => {
    assertSafeScratchDatabaseName(scratchName)
    admin = new Pool({ connectionString: baseUrl, max: 2 })
    await admin.query(`CREATE DATABASE ${scratchName}`)
    const parsed = new URL(baseUrl!)
    parsed.pathname = `/${scratchName}`
    scratchUrl = parsed.toString()
    const env = { ...process.env, DATABASE_URL: scratchUrl }
    delete env.MIGRATION_EXCLUDE
    const migrate = spawnSync('pnpm', ['run', '--silent', 'db:migrate'], { cwd: backendDir, env, encoding: 'utf8', timeout: 240_000 })
    if (migrate.status !== 0) throw new Error(`scratch migration failed: ${migrate.stderr.slice(-2000)}`)
    client = new Client({ connectionString: scratchUrl })
    await client.connect()
    await client.query('SET jit = off')

    // The planted schema of the shipped suite: the organization columns later slices add, constraints
    // out of the way so one row can be planted anywhere.
    for (const { table, column } of COLUMNS_TO_ADD) await client.query(`ALTER TABLE public."${table}" ADD COLUMN IF NOT EXISTS "${column}" text`)
    for (const table of ['audit_logs', 'operation_audit_logs', 'approval_templates']) {
      await client.query(`ALTER TABLE public."${table}" ADD COLUMN IF NOT EXISTS org_attribution text`)
    }
    const computed = await client.query(`SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND is_generated = 'ALWAYS'`)
    const scanned = new Set(HARD_RULE_SPEC.checks.map(check => `${check.table}.${check.column}`))
    for (const row of computed.rows) {
      if (scanned.has(`${row.table_name}.${row.column_name}`)) await client.query(`ALTER TABLE public."${row.table_name}" ALTER COLUMN "${row.column_name}" DROP EXPRESSION`)
    }
    const checks = await client.query(`SELECT c.conrelid::regclass::text AS tbl, c.conname FROM pg_constraint c
      JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE c.contype IN ('c', 'x') AND n.nspname = 'public' AND r.relkind IN ('r', 'p') AND c.coninhcount = 0`)
    for (const row of checks.rows) await client.query(`ALTER TABLE ${row.tbl} DROP CONSTRAINT "${row.conname}"`)
    const notNull = await client.query(`SELECT r.oid::regclass::text AS tbl, a.attname FROM pg_attribute a
      JOIN pg_class r ON r.oid = a.attrelid JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE n.nspname = 'public' AND r.relkind IN ('r', 'p') AND NOT r.relispartition AND a.attnum > 0 AND a.attnotnull
        AND NOT a.attisdropped AND a.attidentity = ''
        AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = r.oid AND i.indisprimary AND a.attnum = ANY (i.indkey))`)
    for (const row of notNull.rows) await client.query(`ALTER TABLE ${row.tbl} ALTER COLUMN "${row.attname}" DROP NOT NULL`)
    await client.query(`SET session_replication_role = replica`)
    await client.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'backfill', 'test'), ($2, 'backfill', 'test')`, [A, B])
    catalog = await readScanCatalog(sql => client.query(sql))
    const keys = new Map<string, string[]>()
    const primary = await client.query(`SELECT r.relname AS tbl, a.attname FROM pg_index i
      JOIN pg_class r ON r.oid = i.indrelid JOIN pg_namespace n ON n.oid = r.relnamespace
      JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum = ANY (i.indkey)
      WHERE i.indisprimary AND n.nspname = 'public'`)
    for (const row of primary.rows) keys.set(row.tbl, [...(keys.get(row.tbl) ?? []), row.attname])
    const labels = await client.query(`SELECT t.typname, min(e.enumlabel) AS label FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid GROUP BY 1`)
    const generated = await client.query(`SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND is_generated = 'ALWAYS'`)
    seeder = new Seeder(client, catalog, keys, new Map(labels.rows.map(row => [row.typname, row.label])),
      new Set(generated.rows.map(row => `${row.table_name}.${row.column_name}`)))
  }, 300_000)

  afterAll(async () => {
    await client?.end()
    if (admin) {
      console.info(formatScratchDropOutcome('org-hard-rule-scanner-negative-probe', await dropScratchDatabase(admin, scratchName)))
      await admin.end()
    }
  }, 60_000)

  const checkOf = (id: string): ScanCheck => HARD_RULE_SPEC.checks.find(one => one.id === id)!

  async function counts(check: ScanCheck): Promise<HardRuleCounts> {
    const run = await runHardRuleCheck(sql => client.query(sql), HARD_RULE_SPEC, catalog, check)
    if (run.state !== 'ran') throw new Error(`${check.id} did not run: ${run.state === 'pending' ? run.missing : run.state}`)
    expect(run.partial, `${check.id} compared only some kinds`).toBe(false)
    return run.counts
  }

  /** The counts a plant adds, then undone. */
  async function planted(check: ScanCheck, plant: () => Promise<void>): Promise<HardRuleCounts> {
    await client.query('BEGIN')
    try {
      const before = await counts(check)
      await plant()
      const after = await counts(check)
      return {
        violations: after.violations - before.violations, dangling: after.dangling - before.dangling,
        unresolved: after.unresolved - before.unresolved, listed: after.listed - before.listed,
      }
    } finally {
      await client.query('ROLLBACK')
    }
  }

  /** A row of `table` in organization `org` holding the given `over` columns. */
  async function row(table: string, org: string, over: Row): Promise<void> { await seeder.row(table, org, over) }

  /** The id of a row of `table` in organization `org`. */
  async function object(table: string, org: string): Promise<string> {
    const key = seeder.keyColumn(table, 'id')
    const planted = await seeder.row(table, org, { [key]: seeder.value(catalog.get(table)!.get(key)!) })
    return String(planted[key])
  }

  describe('a reference stored as a JSON number', () => {
    it('control: the draft names a member of B as a JSON string — counted', async () => {
      const check = checkOf('json:approval_form_drafts.data')
      const found = await planted(check, async () => {
        const user = await seeder.person([B])
        await row('approval_form_drafts', A, { data: JSON.stringify({ fld_assignee: user }) })
      })
      expect(found.violations).toBeGreaterThanOrEqual(1)
    }, 60_000)

    it('the same id as a JSON NUMBER — a stored reference is a stored reference, whatever its jsonb type', async () => {
      const check = checkOf('json:approval_form_drafts.data')
      const found = await planted(check, async () => {
        const user = await seeder.person([B])
        await row('approval_form_drafts', A, { data: JSON.stringify({ fld_assignee: Number(user) }) })
      })
      expect(found.violations, 'the scan keeps only jsonb_typeof = string values: the same crossing as a number is invisible').toBeGreaterThanOrEqual(1)
    }, 60_000)

    it('control: the view names a member of B in allowedUserIds as a string — counted', async () => {
      const check = checkOf('json:meta_views.config')
      const found = await planted(check, async () => {
        const user = await seeder.person([B])
        await row('meta_views', A, { config: JSON.stringify({ publicForm: { allowedUserIds: [user] } }) })
      })
      expect(found.violations).toBeGreaterThanOrEqual(1)
    }, 60_000)

    it('the same allowedUserIds entry as a JSON NUMBER must be counted too', async () => {
      const check = checkOf('json:meta_views.config')
      const found = await planted(check, async () => {
        const user = await seeder.person([B])
        await row('meta_views', A, { config: JSON.stringify({ publicForm: { allowedUserIds: [Number(user)] } }) })
      })
      expect(found.violations, 'a user id stored as a number crosses organizations just the same').toBeGreaterThanOrEqual(1)
    }, 60_000)
  })

  describe('a value that names objects of two organizations at once (min over the lookup branches)', () => {
    it('control: the audit row names a sheet of B — counted', async () => {
      const check = checkOf('x:audit_logs.resource_id')
      const found = await planted(check, async () => {
        await row('audit_logs', A, { resource_id: await object('meta_sheets', B) })
      })
      expect(found.violations).toBeGreaterThanOrEqual(1)
    }, 60_000)

    it('a sheet of A beside a dashboard of B: the dashboard crosses, whatever min picks', async () => {
      const check = checkOf('x:audit_logs.resource_id')
      const found = await planted(check, async () => {
        await row('meta_sheets', A, { id: 'h0-mask-a' })
        await row('multitable_dashboards', B, { id: 'h0-mask-a' })
        await row('audit_logs', A, { resource_id: 'h0-mask-a' })
      })
      expect(found.violations, 'one of the two objects the value names belongs to another organization').toBeGreaterThanOrEqual(1)
    }, 60_000)

    it('a sheet of B beside a dashboard of A: min(l.org) may not pick this organization and lose the crossing', async () => {
      const check = checkOf('x:audit_logs.resource_id')
      const found = await planted(check, async () => {
        await row('meta_sheets', B, { id: 'h0-mask-b' })
        await row('multitable_dashboards', A, { id: 'h0-mask-b' })
        await row('audit_logs', A, { resource_id: 'h0-mask-b' })
      })
      expect(found.violations, 'the value names another organization\'s sheet; min() over the branches hides it behind this organization\'s dashboard').toBeGreaterThanOrEqual(1)
    }, 60_000)
  })
})
