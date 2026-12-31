/**
 * MO-S2b closed-world comparison against the migrated schema: a scratch database migrated with the production
 * `db:migrate` (all migrations), read with scripts/org-isolation/schema-facts.sql. Every public table, every
 * `_id`/`_ids` or foreign-key column and every json/jsonb column has exactly one manifest row, and no row is stale.
 */
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { Client, Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PERSISTED_REFERENCES } from '../org-isolation/manifests/persisted-references'
import { REFERENCE_COLUMNS } from '../org-isolation/manifests/reference-columns'
import { TABLE_CLASSES } from '../org-isolation/manifests/table-classes'
import { assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome } from '../helpers/scratch-database'

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('org-reference-manifests.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip
const backendDir = path.resolve(__dirname, '../..')
const scratchName = `ms2_refm_${randomUUID().replace(/-/g, '').slice(0, 12)}`

type Facts = {
  tables: Array<{ table: string }>
  columns: Array<{ table: string; column: string; type: string }>
  fks: Array<{ table: string; name: string; columns: string[]; target: string; targetColumns: string[] }>
}

suite('MO-S2b reference manifests against the migrated schema', () => {
  let admin: Pool
  let facts: Facts
  let scratchUrl = ''
  let factsSql = ''

  beforeAll(async () => {
    assertSafeScratchDatabaseName(scratchName)
    admin = new Pool({ connectionString: baseUrl, max: 2 })
    await admin.query(`CREATE DATABASE ${scratchName}`)
    const parsed = new URL(baseUrl!)
    parsed.pathname = `/${scratchName}`
    const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: parsed.toString() }
    delete env.MIGRATION_EXCLUDE
    const migrate = spawnSync('pnpm', ['run', '--silent', 'db:migrate'], { cwd: backendDir, env, encoding: 'utf8', timeout: 240_000 })
    if (migrate.status !== 0) throw new Error(`scratch migration failed: ${migrate.stderr.slice(-2000)}`)
    factsSql = fs.readFileSync(path.join(backendDir, 'scripts/org-isolation/schema-facts.sql'), 'utf8')
      .split('\n').filter(line => !line.startsWith('\\') && !line.startsWith('--')).join('\n').replace(/;\s*$/, '')
    scratchUrl = parsed.toString()
    const pool = new Pool({ connectionString: scratchUrl, max: 1 })
    try { facts = Object.values((await pool.query(factsSql)).rows[0])[0] as Facts } finally { await pool.end() }
  }, 300_000)

  afterAll(async () => {
    if (admin) {
      console.info(formatScratchDropOutcome('org-reference-manifests', await dropScratchDatabase(admin, scratchName)))
      await admin.end()
    }
  }, 60_000)

  // One check for all three manifests, used by the guard cases below and by the negative case that plants unregistered
  // objects in the scratch database (mutation round): both sides of each comparison must stay in it.
  const diff = (actual: string[], registered: string[]) => ({
    unregistered: actual.filter(key => !registered.includes(key)).sort(),
    stale: registered.filter(key => !actual.includes(key)).sort(),
  })
  function registrationProblems(f: Facts) {
    const tables = new Set(f.tables.map(t => t.table))
    const fkColumns = new Set(f.fks.filter(fk => tables.has(fk.table)).flatMap(fk => fk.columns.map(column => `${fk.table}.${column}`)))
    const referenceColumns = f.columns.map(c => `${c.table}.${c.column}`)
      .filter(key => fkColumns.has(key) || /_ids?$/.test(key.split('.')[1]) || REFERENCE_COLUMNS[key]?.outsideNaming)
    const jsonColumns = f.columns.filter(c => c.type === 'json' || c.type === 'jsonb').map(c => `${c.table}.${c.column}`)
    return {
      tables: diff(f.tables.map(t => t.table), Object.keys(TABLE_CLASSES)),
      columns: diff(referenceColumns, Object.keys(REFERENCE_COLUMNS)),
      json: diff(jsonColumns, Object.keys(PERSISTED_REFERENCES)),
    }
  }
  const NONE = { unregistered: [], stale: [] }

  it('has a table-class row for every public table and none for a table that does not exist', () => {
    expect(registrationProblems(facts).tables).toEqual(NONE)
  })

  it('has a reference-column row for every _id/_ids column and every foreign-key column', () => {
    expect(registrationProblems(facts).columns).toEqual(NONE)
  })

  it('has a persisted-reference row for every json/jsonb column', () => {
    expect(registrationProblems(facts).json).toEqual(NONE)
  })

  it('reports an unregistered table, reference column, jsonb column and plain json column (negative case)', async () => {
    const client = new Client({ connectionString: scratchUrl })
    await client.connect()
    try {
      await client.query('BEGIN')
      const host = Object.keys(TABLE_CLASSES).find(table => facts.tables.some(t => t.table === table))!
      await client.query('CREATE TABLE mo_s2b_probe_unregistered (id text PRIMARY KEY)')
      await client.query(`ALTER TABLE "${host}" ADD COLUMN mo_s2b_probe_foo_id text, ADD COLUMN mo_s2b_probe_payload jsonb, ADD COLUMN mo_s2b_probe_plain json`)
      const planted = Object.values((await client.query(factsSql)).rows[0])[0] as Facts
      const problems = registrationProblems(planted)
      expect(problems.tables.unregistered).toEqual(['mo_s2b_probe_unregistered'])
      expect(problems.columns.unregistered).toEqual([`${host}.mo_s2b_probe_foo_id`])
      expect(problems.json.unregistered).toEqual([`${host}.mo_s2b_probe_payload`, `${host}.mo_s2b_probe_plain`])
      expect([problems.tables.stale, problems.columns.stale, problems.json.stale]).toEqual([[], [], []])
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      await client.end()
    }
  })

  it('registers both ends of every foreign key, and a different target only explicitly', () => {
    // Review round 1: the guard compares foreign keys, not just column names. Every row of a column that takes part in
    // a foreign key lists each of them exactly (constraint, source columns, target table and columns); the row's target
    // is one of those target tables, unless the row says `logicalTarget` (a composite key that checks the organization,
    // a membership or a parent row) — never for a single-column key, except the row's own organization column.
    const tables = new Set(facts.tables.map(t => t.table))
    const actual = new Map<string, typeof facts.fks>()
    for (const fk of facts.fks.filter(f => tables.has(f.table))) for (const column of fk.columns) {
      const key = `${fk.table}.${column}`
      actual.set(key, [...(actual.get(key) ?? []), fk])
    }
    const describeFk = (fk: Facts['fks'][number]) => `${fk.name}: (${fk.columns.join(',')}) -> ${fk.target}(${fk.targetColumns.join(',')})`
    const wrong: string[] = []
    for (const [key, row] of Object.entries(REFERENCE_COLUMNS)) {
      const fks = actual.get(key) ?? []
      const listed = [...(row.fks ?? [])].sort()
      const real = fks.map(describeFk).sort()
      if (JSON.stringify(listed) !== JSON.stringify(real)) { wrong.push(`${key}: listed ${JSON.stringify(listed)} real ${JSON.stringify(real)}`); continue }
      if (!fks.length || row.rule === 'AOI') continue
      const targets = fks.map(fk => fk.target)
      const singleColumn = fks.some(fk => fk.columns.length === 1)
      if (targets.includes(row.target)) { if (row.logicalTarget) wrong.push(`${key}: logicalTarget on a direct target`); continue }
      if (!row.logicalTarget) wrong.push(`${key}: target ${row.target} is none of ${targets.join(',')}`)
      else if (singleColumn && row.rule !== 'org-column') wrong.push(`${key}: a single-column key decides the target (${targets.join(',')})`)
    }
    expect(wrong).toEqual([])
  })

})
