/**
 * MO-S2b 回归基线用例（攻击测试第 4 轮 2026-12-16 交来，从前序会话 4f28d9f7 还原并移除已知豁免列表；主干 39a3417a6 上 4/4 全绿），
 * 原样收进仓库。
 *
 * 在独立全量迁移临时库（含旧视图与甘特表迁移，不排除 MIGRATION_EXCLUDE）上验证：
 *  1. REFERENCE_COLUMNS 声明的单列外键目标表与真实 pg_constraint 100% 一致（零豁免）；
 *  2. 全库非分区单列外键均已登记且没有指向 O-* 组织表却标成 none 的列；
 *  3. 动态新增未登记表、外键列、_id 列、jsonb 列时，实时扫描立即报出；
 *  4. 所有 plugin_* 表与标 AOI 的考勤表与真实迁移库一致。
 */
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PERSISTED_REFERENCES } from '../org-isolation/manifests/persisted-references'
import { REFERENCE_COLUMNS } from '../org-isolation/manifests/reference-columns'
import { TABLE_CLASSES } from '../org-isolation/manifests/table-classes'
import {
  assertSafeScratchDatabaseName,
  dropScratchDatabase,
  formatScratchDropOutcome,
} from '../helpers/scratch-database'

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') {
  throw new Error('org-reference-manifests-regression.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
}
const suite = baseUrl ? describe : describe.skip
const backendDir = path.resolve(__dirname, '../..')
const scratchName = `ms2_refatk_${randomUUID().replace(/-/g, '').slice(0, 12)}`

// #7188 合入主干时已修完旧版 3 处声明偏差，这里要求零豁免。
const KNOWN_WRONG_TARGETS = new Set<string>()
const NON_TABLE = new Set(['organization', 'external', 'none', 'AOI', 'unclassified'])

type Fk = { table: string; column: string; name: string; target: string; ncols: number; partition: boolean }
type Column = { table: string; column: string; type: string }

suite('MO-S2b recovered reference closure regression (green baseline)', () => {
  let admin: Pool
  let pool: Pool
  let fks: Fk[]
  let columns: Column[]
  let tables: string[]

  beforeAll(async () => {
    assertSafeScratchDatabaseName(scratchName)
    admin = new Pool({ connectionString: baseUrl, max: 2 })
    await admin.query(`CREATE DATABASE ${scratchName}`)
    const parsed = new URL(baseUrl!)
    parsed.pathname = `/${scratchName}`
    const env = { ...process.env, DATABASE_URL: parsed.toString() }
    delete env.MIGRATION_EXCLUDE
    const migrate = spawnSync('pnpm', ['run', '--silent', 'db:migrate'], {
      cwd: backendDir,
      env,
      encoding: 'utf8',
      timeout: 240_000,
    })
    if (migrate.status !== 0) throw new Error(`scratch migration failed: ${migrate.stderr.slice(-2000)}`)
    pool = new Pool({ connectionString: parsed.toString(), max: 2 })
    fks = (await pool.query(`SELECT s.relname AS table, a.attname AS column, k.conname AS name, t.relname AS target,
        cardinality(k.conkey) AS ncols, s.relispartition AS partition
      FROM pg_constraint k
      JOIN pg_class s ON s.oid = k.conrelid
      JOIN pg_namespace n ON n.oid = s.relnamespace AND n.nspname = 'public'
      JOIN pg_class t ON t.oid = k.confrelid
      JOIN unnest(k.conkey) AS att(attnum) ON true
      JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = att.attnum
      WHERE k.contype = 'f'`)).rows as Fk[]
    columns = (await pool.query(`SELECT c.relname AS table, a.attname AS column, t.typname AS type
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
      JOIN pg_type t ON t.oid = a.atttypid
      WHERE c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped`)).rows as Column[]
    tables = (await pool.query(`SELECT c.relname AS table FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
      WHERE c.relkind = 'r'`)).rows.map((row: { table: string }) => row.table)
  }, 300_000)

  afterAll(async () => {
    await pool?.end()
    if (admin) {
      console.info(formatScratchDropOutcome('mo-s2b-reg-green', await dropScratchDatabase(admin, scratchName)))
      await admin.end()
    }
  }, 60_000)

  function isTableTarget(target: string): boolean {
    return !NON_TABLE.has(target) && !target.startsWith('handle:') && !target.startsWith('polymorphic:')
  }

  it('points every declared foreign key at the table the manifest names (zero exemptions)', () => {
    const mismatches: Array<{ key: string; declared: string; actual: string; fk: string }> = []
    const missingFk: string[] = []
    const legacyRename = (declared: string, actual: string) =>
      (declared === 'meta_sheets' && actual === 'sheets') || (declared === 'meta_views' && actual === 'views')
    for (const [key, entry] of Object.entries(REFERENCE_COLUMNS)) {
      if (KNOWN_WRONG_TARGETS.has(key) || !isTableTarget(entry.target)) continue
      const [table, column] = key.split('.')
      const onColumn = fks.filter(fk => fk.table === table && fk.column === column && Number(fk.ncols) === 1 && !fk.partition)
      const named = (entry as { fk?: string }).fk ? onColumn.find(fk => fk.name === (entry as { fk?: string }).fk) : undefined
      if ((entry as { fk?: string }).fk && !fks.some(fk => fk.name === (entry as { fk?: string }).fk && fk.table === table)) {
        missingFk.push(`${key} fk ${(entry as { fk?: string }).fk}`)
        continue
      }
      const actual = named ?? (onColumn.length === 1 ? onColumn[0] : undefined)
      if (!actual || legacyRename(entry.target, actual.target)) continue
      if (actual.target !== entry.target) {
        mismatches.push({ key, declared: entry.target, actual: actual.target, fk: actual.name })
      }
    }
    expect({ mismatches, missingFk }).toEqual({ mismatches: [], missingFk: [] })
  })

  it('has a manifest row for every foreign-key column and does not mark an organization table as none', () => {
    const unregistered = [...new Set(fks.filter(fk => Number(fk.ncols) === 1 && !fk.partition).map(fk => `${fk.table}.${fk.column}`))]
      .filter(key => !REFERENCE_COLUMNS[key])
      .sort()
    const noneButOrg: string[] = []
    for (const [key, entry] of Object.entries(REFERENCE_COLUMNS)) {
      if (entry.rule !== 'none' || entry.owner === 'MO-H13' || entry.target !== 'none') continue
      const [table, column] = key.split('.')
      const hit = fks.find(fk => Number(fk.ncols) === 1 && !fk.partition && fk.table === table && fk.column === column
        && TABLE_CLASSES[fk.target]?.class?.startsWith('O-'))
      if (hit) noneButOrg.push(`${key} -> ${hit.target} (${TABLE_CLASSES[hit.target].class})`)
    }
    expect({ unregistered, noneButOrg }).toEqual({ unregistered: [], noneButOrg: [] })
  })

  it('the live-schema diff flags a new table, a new reference column and a new jsonb column', async () => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(`CREATE TABLE org_attack_plugin_probe (
        id text PRIMARY KEY,
        sheet_id text,
        payload jsonb
      )`)
      await client.query(`ALTER TABLE org_attack_plugin_probe
        ADD CONSTRAINT org_attack_plugin_probe_sheet_fk FOREIGN KEY (sheet_id) REFERENCES meta_sheets (id)`)
      await client.query(`ALTER TABLE users ADD COLUMN attack_home_org_id text, ADD COLUMN attack_extra jsonb`)
      const liveTables = (await client.query(`SELECT c.relname AS table FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public' AND c.relkind = 'r'`)).rows as Array<{ table: string }>
      const liveColumns = (await client.query(`SELECT c.relname AS table, a.attname AS column, t.typname AS type
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
        JOIN pg_type t ON t.oid = a.atttypid
        WHERE c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped`)).rows as Column[]
      const liveFks = (await client.query(`SELECT s.relname AS table, a.attname AS column
        FROM pg_constraint k
        JOIN pg_class s ON s.oid = k.conrelid
        JOIN pg_namespace n ON n.oid = s.relnamespace AND n.nspname = 'public'
        JOIN unnest(k.conkey) AS att(attnum) ON true
        JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = att.attnum
        WHERE k.contype = 'f'`)).rows as Array<{ table: string; column: string }>
      const fkKeys = new Set(liveFks.map(fk => `${fk.table}.${fk.column}`))
      const unregisteredTables = liveTables.map(row => row.table).filter(table => !TABLE_CLASSES[table]).sort()
      const unregisteredRefs = liveColumns.map(row => `${row.table}.${row.column}`)
        .filter(key => (fkKeys.has(key) || /_ids?$/.test(key.split('.')[1])) && !REFERENCE_COLUMNS[key]).sort()
      const unregisteredJson = liveColumns
        .filter(row => row.type === 'json' || row.type === 'jsonb')
        .map(row => `${row.table}.${row.column}`)
        .filter(key => !PERSISTED_REFERENCES[key]).sort()
      expect(unregisteredTables).toContain('org_attack_plugin_probe')
      expect(unregisteredRefs).toEqual(expect.arrayContaining([
        'org_attack_plugin_probe.sheet_id',
        'users.attack_home_org_id',
      ]))
      expect(unregisteredJson).toEqual(expect.arrayContaining([
        'org_attack_plugin_probe.payload',
        'users.attack_extra',
      ]))
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  it('keeps plugin and attendance tables that the manifest already classifies consistent with the live schema', () => {
    const pluginTables = tables.filter(table => table.startsWith('plugin_'))
    const unregisteredPlugin = pluginTables.filter(table => !TABLE_CLASSES[table])
    const attendanceMarked = Object.entries(TABLE_CLASSES)
      .filter(([, row]) => row.class === 'AOI')
      .map(([table]) => table)
      .filter(table => !tables.includes(table))
    expect({ unregisteredPlugin, attendanceMarkedButMissing: attendanceMarked }).toEqual({
      unregisteredPlugin: [],
      attendanceMarkedButMissing: [],
    })
  })
})
