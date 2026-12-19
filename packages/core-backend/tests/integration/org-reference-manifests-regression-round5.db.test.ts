/**
 * MO-S2b 修复 (#7296) 负向测试第 5 轮（2026-12-19）交来的归属解析全表绿回归，原样收进仓库。
 *
 * 在不排除 legacy SQL（无 MIGRATION_EXCLUDE）的全量 db:migrate 临时库中，验证 TABLE_CLASSES 里全部
 * O-parent 与 O-direct（非 to add）键列在真实 PG14 中均存在，且类型受 ownership.ts 支持。
 * （说明：带 CI MIGRATION_EXCLUDE 的库排除 008_plugin_infrastructure.sql，plugin_configs.tenant_id 在该类库缺失，属既有排除差异。）
 */
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { TABLE_CLASSES } from '../org-isolation/manifests/table-classes'
import { parentChain } from '../org-isolation/ownership'
import { assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome } from '../helpers/scratch-database'

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') {
  throw new Error('org-reference-manifests-regression-round5.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
}
const suite = baseUrl ? describe : describe.skip
const backendDir = path.resolve(__dirname, '../..')
const scratchName = `ms2_s2breg_${randomUUID().replace(/-/g, '').slice(0, 12)}`

suite('MO-S2b repair (#7296) green regression checks (full db:migrate schema)', () => {
  let admin: Pool
  let pool: Pool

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
    pool = new Pool({ connectionString: parsed.toString(), max: 2 })
  }, 300_000)

  afterAll(async () => {
    await pool?.end()
    if (admin) {
      console.info(formatScratchDropOutcome('mo-fix-s2b-green', await dropScratchDatabase(admin, scratchName)))
      await admin.end()
    }
  }, 60_000)

  it('every O-parent and O-direct key column exists in full PG14 schema with a type supported by ownershipBasis', async () => {
    const supportedTypes = new Set(['text', 'varchar', 'bpchar', 'uuid', 'int2', 'int4', 'int8'])
    const checks: Array<{ table: string; column: string; kind: 'O-parent' | 'O-direct' }> = []
    for (const [table, entry] of Object.entries(TABLE_CLASSES)) {
      if (entry.class === 'O-parent') {
        const chain = parentChain(table)
        expect(chain, `${table} parent chain`).not.toBeNull()
        for (const col of chain!.columns) checks.push({ table, column: col, kind: 'O-parent' })
      } else if (entry.class === 'O-direct' && entry.orgColumn && !/to add/.test(entry.orgColumn)) {
        checks.push({ table, column: entry.orgColumn, kind: 'O-direct' })
      }
    }

    const dbCols = (await pool.query(
      `SELECT c.relname AS table, a.attname AS column, t.typname AS type
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
         JOIN pg_type t ON t.oid = a.atttypid
        WHERE c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped`,
    )).rows as Array<{ table: string; column: string; type: string }>
    const byKey = new Map(dbCols.map(r => [`${r.table}.${r.column}`, r.type]))
    const existingTables = new Set(dbCols.map(r => r.table))

    const unsupported: Array<{ table: string; column: string; kind: string; type: string }> = []
    const missingColumnsOnExistingTables: Array<{ table: string; column: string; kind: string }> = []
    let skippedAbsentTables = 0
    for (const item of checks) {
      if (!existingTables.has(item.table)) { skippedAbsentTables++; continue }
      const type = byKey.get(`${item.table}.${item.column}`)
      if (!type) missingColumnsOnExistingTables.push(item)
      else if (!supportedTypes.has(type)) unsupported.push({ ...item, type })
    }

    console.info('FIX_S2B_3_FULL_SCHEMA', JSON.stringify({
      checked: checks.length,
      skippedAbsentTables,
      missingColumnsOnExistingTables,
      unsupported,
      pluginConfigsTenantType: byKey.get('plugin_configs.tenant_id') ?? null,
    }))

    expect({ missingColumnsOnExistingTables, unsupported }).toEqual({
      missingColumnsOnExistingTables: [],
      unsupported: [],
    })
  })
})
