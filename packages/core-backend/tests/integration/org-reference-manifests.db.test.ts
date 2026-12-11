/**
 * MO-S2b closed-world comparison against the migrated schema: a scratch database migrated with the production
 * `db:migrate` (all migrations), read with scripts/org-isolation/schema-facts.sql. Every public table, every
 * `_id`/`_ids` or foreign-key column and every json/jsonb column has exactly one manifest row, and no row is stale.
 */
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { Pool } from 'pg'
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
  fks: Array<{ table: string; columns: string[] }>
}

suite('MO-S2b reference manifests against the migrated schema', () => {
  let admin: Pool
  let facts: Facts

  beforeAll(async () => {
    assertSafeScratchDatabaseName(scratchName)
    admin = new Pool({ connectionString: baseUrl, max: 2 })
    await admin.query(`CREATE DATABASE ${scratchName}`)
    const parsed = new URL(baseUrl!)
    parsed.pathname = `/${scratchName}`
    const env = { ...process.env, DATABASE_URL: parsed.toString() }
    delete env.MIGRATION_EXCLUDE
    const migrate = spawnSync('pnpm', ['run', '--silent', 'db:migrate'], { cwd: backendDir, env, encoding: 'utf8', timeout: 240_000 })
    if (migrate.status !== 0) throw new Error(`scratch migration failed: ${migrate.stderr.slice(-2000)}`)
    const sql = fs.readFileSync(path.join(backendDir, 'scripts/org-isolation/schema-facts.sql'), 'utf8')
      .split('\n').filter(line => !line.startsWith('\\') && !line.startsWith('--')).join('\n').replace(/;\s*$/, '')
    const pool = new Pool({ connectionString: parsed.toString(), max: 1 })
    try { facts = Object.values((await pool.query(sql)).rows[0])[0] as Facts } finally { await pool.end() }
  }, 300_000)

  afterAll(async () => {
    if (admin) {
      console.info(formatScratchDropOutcome('org-reference-manifests', await dropScratchDatabase(admin, scratchName)))
      await admin.end()
    }
  }, 60_000)

  const diff = (actual: string[], registered: string[]) => ({
    unregistered: actual.filter(key => !registered.includes(key)).sort(),
    stale: registered.filter(key => !actual.includes(key)).sort(),
  })

  it('has a table-class row for every public table and none for a table that does not exist', () => {
    expect(diff(facts.tables.map(t => t.table), Object.keys(TABLE_CLASSES))).toEqual({ unregistered: [], stale: [] })
  })

  it('has a reference-column row for every _id/_ids column and every foreign-key column', () => {
    const fkColumns = new Set(facts.fks.flatMap(fk => fk.columns.map(column => `${fk.table}.${column}`)))
    const actual = facts.columns.map(c => `${c.table}.${c.column}`)
      .filter(key => fkColumns.has(key) || /_ids?$/.test(key.split('.')[1]))
    expect(diff(actual, Object.keys(REFERENCE_COLUMNS))).toEqual({ unregistered: [], stale: [] })
  })

  it('has a persisted-reference row for every json/jsonb column', () => {
    const actual = facts.columns.filter(c => /^jsonb?$/.test(c.type)).map(c => `${c.table}.${c.column}`)
    expect(diff(actual, Object.keys(PERSISTED_REFERENCES))).toEqual({ unregistered: [], stale: [] })
  })
})
