/**
 * MO-A1a 攻击测试第 4 轮（2026-12-16）的 4 处红项，原样收进仓库；修复是 zzzz20261217100000_org_directory_sources_case_fold。
 * 用例体与攻击测试交来的一致，只有两处改动：
 *  - 在自己的临时库里跑（db:migrate 全量迁移）：用例要把整库切到 enforcing、断言整库的阻断计数，共用库里别的文件
 *    提交的冲突行会让它们失真；
 *  - 第 2 例：来源现在统一按 lower() 存，所以期望的唯一来源行写成折叠后的 'dingtalk'，重绑也按折叠后的厂商名找行
 *    （原写法按 'DingTalk' 找行，修复后会匹配 0 行而假绿）。
 *
 * 主干（39a3417a6、228dbc14f）上的红：
 *
 *  1. 上一轮遗留红项 1：同组织已同步连接仅改企业号大小写，仍留下旧来源（slot 0, claim 0）与新拼写（slot 1, claim 1），
 *     且因 readiness 报 ready=true，切到 enforcing 后双活并存且解绑后无法重绑；
 *  2. 上一轮遗留红项 2：同组织已同步连接仅改厂商大小写，仍留下旧来源（dingtalk, claim 0）与新拼写（DingTalk, claim 1）；
 *  3. 新增红项：同组织同一企业的两个大小写变体各自开启 sync_enabled 并持有账号时，
 *     mo_di_sync_owner / mo_dsr_pin_source / mo_oir_sources_guard / readiness 全部区分大小写漏判，
 *     能直接切入 enforcing 并在强制模式下并发运行双同步；
 *  4. 新增红项：首认领但未同步的组织 A 删除连接回收后，唯一存活组织 B 带着 tenant_claim = 1，
 *     readiness 与切换守卫将其放行切入 enforcing，一旦停用解绑即被 ods_tenant_one_org 永久卡死无法重绑。
 */
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { Client, Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readDirectorySourcesReadiness } from '../../src/org/readiness'
import { assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome } from '../helpers/scratch-database'

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') {
  throw new Error('org-directory-sources-attacks.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
}
const suite = baseUrl ? describe : describe.skip
const uid = () => randomUUID().slice(0, 8)
const backendDir = path.resolve(__dirname, '../..')
const scratchName = `ms2_odsatk_${randomUUID().replace(/-/g, '').slice(0, 12)}`

type Row = Record<string, unknown>
type PgError = { code?: string; constraint?: string; message?: string }

suite('MO-A1a cross-organization isolation attacks (reproducible reds on main)', () => {
  let admin: Pool
  let pool: Pool
  let url = ''

  async function client(): Promise<Client> {
    const c = new Client({ connectionString: url, application_name: 'mo-a1a-atk-red' })
    await c.connect()
    return c
  }

  async function inRollbackTx(fn: (c: Client) => Promise<void>): Promise<void> {
    const c = await client()
    try {
      await c.query('BEGIN')
      await fn(c)
    } finally {
      await c.query('ROLLBACK').catch(() => undefined)
      await c.end()
    }
  }

  async function connection(
    c: Client,
    org: string,
    corp: string,
    options: { provider?: string; sync?: boolean } = {},
  ): Promise<string> {
    const result = await c.query(
      `INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled)
       VALUES ($1, $2, $3, $4, 'active', $5) RETURNING id`,
      [org, options.provider ?? 'dingtalk', `conn-${uid()}`, corp, options.sync ?? false],
    )
    return String(result.rows[0].id)
  }

  const sourcesOn = async (c: Client, org: string): Promise<Row[]> =>
    (await c.query(
      `SELECT provider, tenant_key, state, slot, tenant_claim, first_synced_at IS NOT NULL AS synced
         FROM org_directory_sources WHERE org_id = $1 ORDER BY provider, slot NULLS LAST, tenant_key`,
      [org],
    )).rows

  const notesOn = async (c: Client, org: string): Promise<Row[]> =>
    (await c.query(
      `SELECT rule, org_id, tenant_key, detail FROM org_directory_source_shadow_log WHERE org_id = $1 ORDER BY id`,
      [org],
    )).rows

  beforeAll(async () => {
    assertSafeScratchDatabaseName(scratchName)
    admin = new Pool({ connectionString: baseUrl, max: 2 })
    await admin.query(`CREATE DATABASE ${scratchName}`)
    const parsed = new URL(baseUrl!)
    parsed.pathname = `/${scratchName}`
    url = parsed.toString()
    const env = { ...process.env, DATABASE_URL: url }
    delete env.MIGRATION_EXCLUDE
    const migrate = spawnSync('pnpm', ['run', '--silent', 'db:migrate'], { cwd: backendDir, env, encoding: 'utf8', timeout: 240_000 })
    if (migrate.status !== 0) throw new Error(`scratch migration failed: ${migrate.stderr.slice(-2000)}`)
    pool = new Pool({ connectionString: url, max: 4 })
    const ready = await pool.query(`SELECT to_regclass('public.org_directory_sources') AS t`)
    if (!ready.rows[0]?.t) throw new Error('org_directory_sources is missing; temporary database not migrated')
  }, 300_000)

  afterAll(async () => {
    await pool?.end()
    if (admin) {
      console.info(formatScratchDropOutcome('org-directory-sources-attacks', await dropScratchDatabase(admin, scratchName)))
      await admin.end()
    }
  }, 60_000)

  it('does not leave a duplicate claim or wedge enforcing rebind after case-only rewrite of a synced enterprise key', async () => {
    await inRollbackTx(async c => {
      const org = `o-${uid()}`
      const corp = `Ding${uid()}`
      const id = await connection(c, org, corp)
      await c.query(`INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'completed')`, [id])
      await c.query(`UPDATE directory_integrations SET corp_id = $2 WHERE id = $1`, [id, corp.toLowerCase()])

      const rows = await sourcesOn(c, org)
      const logged = await notesOn(c, org)
      const readiness = await readDirectorySourcesReadiness((sql, params) => c.query(sql, params))
      await c.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'atk' WHERE rule = 'directory_sources'`)

      await c.query(`UPDATE directory_integrations SET status = 'disabled', sync_enabled = false WHERE id = $1`, [id])
      await c.query(`UPDATE org_directory_sources SET state = 'unbound', slot = NULL WHERE org_id = $1`, [org])
      const rebindError = await c.query(
        `UPDATE org_directory_sources SET state = 'bound', slot = 0 WHERE org_id = $1 AND tenant_key = $2`,
        [org, corp.toLowerCase()],
      ).then(() => null, (e: PgError) => ({ code: e.code, constraint: e.constraint }))

      console.info('A1A_CASE_CORP', JSON.stringify({ rows, logged, ready: readiness.ready, rebindError }))

      expect(rows.map(r => [r.tenant_key, Number(r.tenant_claim)])).toEqual([[corp.toLowerCase(), 0]])
      expect(rebindError).toBeNull()
    })
  })

  it('does not leave a duplicate claim or wedge enforcing rebind after case-only rewrite of a synced provider', async () => {
    await inRollbackTx(async c => {
      const org = `o-${uid()}`
      const corp = `corp-${uid()}`
      const id = await connection(c, org, corp)
      await c.query(`INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'completed')`, [id])
      await c.query(`UPDATE directory_integrations SET provider = 'DingTalk' WHERE id = $1`, [id])

      const rows = await sourcesOn(c, org)
      const logged = await notesOn(c, org)
      await c.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'atk' WHERE rule = 'directory_sources'`)
      await c.query(`UPDATE directory_integrations SET status = 'disabled', sync_enabled = false WHERE id = $1`, [id])
      await c.query(`UPDATE org_directory_sources SET state = 'unbound', slot = NULL WHERE org_id = $1`, [org])
      const rebindError = await c.query(
        // Folded key of 'DingTalk' (was `provider = 'DingTalk'`, which matches no row once sources are folded).
        `UPDATE org_directory_sources SET state = 'bound', slot = 0 WHERE org_id = $1 AND provider = lower('DingTalk')`,
        [org],
      ).then(() => null, (e: PgError) => ({ code: e.code, constraint: e.constraint }))

      console.info('A1A_CASE_PROVIDER', JSON.stringify({ rows, logged, rebindError }))

      // Folded: the one source of the enterprise the connection now spells 'DingTalk' (was [['DingTalk', 0]]).
      expect(rows.map(r => [r.provider, Number(r.tenant_claim)])).toEqual([['dingtalk', 0]])
      expect(rebindError).toBeNull()
    })
  })

  it('blocks same-org case-variant connections from splitting sync/accounts and bypassing enforcing mode', async () => {
    await inRollbackTx(async c => {
      const org = `o-${uid()}`
      const suffix = uid()
      const corpUpper = `Ding${suffix}`
      const corpLower = `ding${suffix}`

      const c1 = await connection(c, org, corpUpper, { sync: true })
      const c2 = await connection(c, org, corpLower, { sync: true })
      await c.query(
        `INSERT INTO directory_accounts (integration_id, provider, corp_id, external_user_id, external_key, name)
         VALUES ($1, 'dingtalk', $2, $3, $3, 'u1'), ($4, 'dingtalk', $5, $6, $6, 'u2')`,
        [c1, corpUpper, `u1-${suffix}`, c2, corpLower, `u2-${suffix}`],
      )

      const logged = await notesOn(c, org)
      const readiness = await readDirectorySourcesReadiness((sql, params) => c.query(sql, params))
      const switchError = await c.query(
        `UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'atk' WHERE rule = 'directory_sources'`,
      ).then(() => null, (e: PgError) => ({ code: e.code, constraint: e.constraint }))

      let secondRunError: { code?: string; constraint?: string } | null = null
      let concurrentRuns = 0
      if (!switchError) {
        await c.query(`INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'running')`, [c1])
        secondRunError = await c.query(
          `INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'running')`,
          [c2],
        ).then(() => null, (e: PgError) => ({ code: e.code, constraint: e.constraint }))
        concurrentRuns = Number((await c.query(
          `SELECT count(*) FROM directory_sync_runs WHERE status = 'running' AND integration_id = ANY($1::uuid[])`,
          [[c1, c2]],
        )).rows[0].count)
      }

      console.info('A1A_CASE_BYPASS_ENFORCING', JSON.stringify({
        logged,
        blockers: readiness.blockers,
        ready: readiness.ready,
        switchError,
        secondRunError,
        concurrentRuns,
      }))

      // Both sync-split and owner-split must block the enforcing switch; in enforcing mode two connections of one
      // enterprise must never run concurrently.
      expect({
        ready: readiness.ready,
        severalSyncConnections: readiness.blockers.severalSyncConnections,
        accountsSplitAcrossConnections: readiness.blockers.accountsSplitAcrossConnections,
        concurrentRunsInEnforcing: concurrentRuns,
      }).toEqual({
        ready: false,
        severalSyncConnections: 1,
        accountsSplitAcrossConnections: 1,
        concurrentRunsInEnforcing: 0,
      })
    })
  })

  it('allows the sole surviving organization to rebind in enforcing mode after an unsynced first claimer reclaims', async () => {
    await inRollbackTx(async c => {
      const orgA = `oa-${uid()}`
      const orgB = `ob-${uid()}`
      const corp = `corp-${uid()}`

      const connA = await connection(c, orgA, corp)
      const connB = await connection(c, orgB, corp)
      await c.query(`DELETE FROM directory_integrations WHERE id = $1`, [connA])

      const survivingBefore = await sourcesOn(c, orgB)
      const readiness = await readDirectorySourcesReadiness((sql, params) => c.query(sql, params))
      const switchError = await c.query(
        `UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'atk' WHERE rule = 'directory_sources'`,
      ).then(() => null, (e: PgError) => ({ code: e.code, constraint: e.constraint }))

      await c.query(`UPDATE directory_integrations SET status = 'disabled', sync_enabled = false WHERE id = $1`, [connB])
      await c.query(`UPDATE org_directory_sources SET state = 'unbound', slot = NULL WHERE org_id = $1`, [orgB])

      const rebindError = await c.query(
        `UPDATE org_directory_sources SET state = 'bound', slot = 0 WHERE org_id = $1`,
        [orgB],
      ).then(() => null, (e: PgError) => ({ code: e.code, constraint: e.constraint }))

      console.info('A1A_RECLAIM_STUCK_CLAIM', JSON.stringify({
        survivingBefore,
        readinessReady: readiness.ready,
        switchError,
        rebindError,
      }))

      expect(rebindError).toBeNull()
    })
  })
})
