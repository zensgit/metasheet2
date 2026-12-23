/**
 * MO-A1a 修复 (#7296) 负向测试第 5 轮（2026-12-19，旧头 9dcc8ae59）的 5 处红项，用例体与断言原样收进仓库；另收一条当时
 * 已绿的回归（经连接写入制表符/换行符企业号被既有约束拒绝）。两处改动：FIX-A1A-2 的 down 套一个保存点（被拒的 down
 * 会让事务中止，后面的查询才能接着读）；以及在自己的临时库里跑（db:migrate 全量迁移）——
 * 用例要把整库切到 enforcing，FIX-A1A-1 还在提交的数据上切换，共用库里别的文件留下的冲突会让它们失真。
 * 复核 3d7f06146 时二阶探测又测出的 FIX-A1A-5a/5b（运行行的连接 id 可改）也原样收在这里。
 * 修复在 zzzz20261223090000_org_directory_sources_case_fold：认领编号前锁住同企业的其他认领、运行检查覆盖
 * pending→running 与同步连接、空白键按任意空白判断、回退拒绝闩上与强制方式、运行行的连接 id 不可改。
 *
 *  1. FIX-A1A-1 (双会话竞态): 首认领未同步连接回收与第二组织并发认领同一企业，击穿 ods_claim_handover，
 *     留下唯一存活却 tenant_claim=1 的孤儿来源，readiness ready=false 且无法切入 enforcing（oir_sources_tenant_conflict）。
 *  2. FIX-A1A-2: case-fold 迁移 down() 漏检 directory_sources='enforcing' 与 multi_org_data='latched'，
 *     允许落闩后降级删掉 ods_key_folded 与 ods_claim_handover 并恢复旧版大小写漏洞函数。
 *  3. FIX-A1A-3a: enforcing 模式下，先 INSERT 非 running 的 directory_sync_runs 再 UPDATE status='running'，
 *     绕过仅挂在 BEFORE INSERT 的 dsr_pin_source，并发运行数达 2。
 *  4. FIX-A1A-3b: enforcing 模式下，mo_dsr_pin_source 漏检 j.sync_enabled，
 *     非调度连接抢跑同步并写入账号，在强制模式下制造 accountsSplitAcrossConnections=1 分裂。
 *  5. FIX-A1A-4b: 直接写 org_directory_sources 时，btrim(tenant_key) 不拦截 '\t'/'\n' 等纯空白企业键，
 *     shadow 下不计入 emptyEnterpriseKey 且不阻断切换，enforcing 下直接放行写入。
 *     （注：经 directory_integrations 写入 '\t' 已被既有 directory_integrations_corp_id_canonical 拦住，归入绿回归。）
 */
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { Kysely, PostgresDialect } from 'kysely'
import { Client, Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as caseFoldMigration from '../../src/db/migrations/zzzz20261223090000_org_directory_sources_case_fold'
import { readDirectorySourcesReadiness } from '../../src/org/readiness'
import { assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome } from '../helpers/scratch-database'

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') {
  throw new Error('org-directory-sources-attacks-round5.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
}
const suite = baseUrl ? describe : describe.skip
const uid = () => randomUUID().slice(0, 8)
const backendDir = path.resolve(__dirname, '../..')
const scratchName = `ms2_odsatk5_${randomUUID().replace(/-/g, '').slice(0, 12)}`

type PgError = { code?: string; constraint?: string; message?: string }

function errInfo(e: unknown): { code?: string; constraint?: string; message?: string } {
  const err = e as PgError
  return { code: err?.code, constraint: err?.constraint, message: err?.message }
}

function kysely(c: Client): Kysely<unknown> {
  const single = { connect: async () => Object.assign(c, { release: () => undefined }), end: async () => undefined }
  return new Kysely<unknown>({ dialect: new PostgresDialect({ pool: single as never }) })
}

suite('MO-A1a repair (#7296) cross-organization isolation attacks (reproducible reds)', () => {
  let admin: Pool
  let pool: Pool
  let url = ''

  async function client(app = 'mo-fix-a1a-red'): Promise<Client> {
    const c = new Client({ connectionString: url, application_name: app })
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

  async function tryQuery(
    c: Client,
    sp: string,
    sql: string,
    params?: unknown[],
  ): Promise<{ ok: boolean; error: ReturnType<typeof errInfo> | null }> {
    await c.query(`SAVEPOINT ${sp}`)
    try {
      await c.query(sql, params)
      await c.query(`RELEASE SAVEPOINT ${sp}`)
      return { ok: true, error: null }
    } catch (e) {
      await c.query(`ROLLBACK TO SAVEPOINT ${sp}`)
      await c.query(`RELEASE SAVEPOINT ${sp}`)
      return { ok: false, error: errInfo(e) }
    }
  }

  /** MO-A2a holds a source row to the organization registry: register the organization before writing one directly. */
  async function registered(c: Client, org: string): Promise<string> {
    await c.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'backfill', 'atk') ON CONFLICT DO NOTHING`, [org])
    return org
  }

  async function connection(
    c: Client | Pool,
    org: string,
    corp: string,
    options: { provider?: string; sync?: boolean; status?: string } = {},
  ): Promise<string> {
    const res = await c.query(
      `INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [org, options.provider ?? 'dingtalk', `conn-${uid()}`, corp, options.status ?? 'active', options.sync ?? false],
    )
    return String(res.rows[0].id)
  }

  async function waitLockOrTimeout(c: Client, timeoutMs = 400): Promise<boolean> {
    const pid = (c as unknown as { processID: number }).processID
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const rows = (await pool.query(`SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`, [pid])).rows
      if (rows[0]?.wait_event_type === 'Lock') return true
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    return false
  }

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
    pool = new Pool({ connectionString: url, max: 6 })
    const ready = await pool.query(`SELECT conname FROM pg_constraint WHERE conname = 'ods_key_folded'`)
    if (!ready.rows[0]) throw new Error('ods_key_folded missing; scratch DB not migrated with #7296')
  }, 300_000)

  afterAll(async () => {
    await pool?.end()
    if (admin) {
      console.info(formatScratchDropOutcome('org-directory-sources-attacks-round5', await dropScratchDatabase(admin, scratchName)))
      await admin.end()
    }
  }, 60_000)

  // Round 5 green regression (was green on 9dcc8ae59): a whitespace corp_id never reaches a source through a connection.
  it('rejects tab and newline corp_id on directory_integrations via directory_integrations_corp_id_canonical', async () => {
    await inRollbackTx(async c => {
      for (const bad of ['\t', '\n']) {
        const result = await tryQuery(c, 'sp_bad_corp', `INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled)
           VALUES ($1, 'dingtalk', $2, $3, 'active', false)`, [`oa-tab-${uid()}`, `conn-${uid()}`, bad])
        expect({ ok: result.ok, code: result.error?.code, constraint: result.error?.constraint })
          .toEqual({ ok: false, code: '23514', constraint: 'directory_integrations_corp_id_canonical' })
      }
    })
  })

  it('FIX-A1A-2: refuses case-fold down() when directory_sources is enforcing and multi_org_data is latched', async () => {
    await inRollbackTx(async c => {
      await connection(c, `oa-${uid()}`, `corp-${uid()}`)
      await c.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'atk' WHERE rule = 'directory_sources'`)
      await c.query(`INSERT INTO org_isolation_rules (rule, mode, changed_by) VALUES ('multi_org_data', 'latched', 'atk')
        ON CONFLICT (rule) DO UPDATE SET mode = EXCLUDED.mode, changed_by = EXCLUDED.changed_by`)

      // Repository copy: a refused down aborts the transaction, so it runs under a savepoint (the attack ran it on a head
      // whose down went through).
      await c.query('SAVEPOINT case_fold_down')
      const downResult = await caseFoldMigration.down(kysely(c)).then(
        () => ({ ok: true, error: null }),
        e => ({ ok: false, error: errInfo(e) }),
      )
      await c.query('ROLLBACK TO SAVEPOINT case_fold_down')
      const foldedConstraintExists = Boolean((await c.query(
        `SELECT 1 FROM pg_constraint WHERE conname = 'ods_key_folded'`,
      )).rows[0])
      const handoverTriggerExists = Boolean((await c.query(
        `SELECT 1 FROM pg_trigger WHERE tgname = 'ods_claim_handover' AND NOT tgisinternal`,
      )).rows[0])

      console.info('FIX_A1A_2_DOWN_WHILE_LATCHED', JSON.stringify({
        downResult,
        foldedConstraintExists,
        handoverTriggerExists,
      }))

      expect({
        downAllowed: downResult.ok,
        foldedConstraintExists,
        handoverTriggerExists,
      }).toEqual({
        downAllowed: false,
        foldedConstraintExists: true,
        handoverTriggerExists: true,
      })
    })
  })

  it('FIX-A1A-3a: refuses promoting a pending sync run to running on a second connection in enforcing mode', async () => {
    await inRollbackTx(async c => {
      const org = `oa-${uid()}`
      const tag = uid()
      await c.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'atk' WHERE rule = 'directory_sources'`)
      const conn1 = await connection(c, org, `Corp${tag}`, { sync: true })
      const conn2 = await connection(c, org, `corp${tag}`, { sync: false, status: 'active' })

      await c.query(
        `INSERT INTO directory_accounts (integration_id, provider, corp_id, external_user_id, external_key, name)
         VALUES ($1, 'dingtalk', $2, $3, $3, 'u1')`,
        [conn1, `Corp${tag}`, `u1-${tag}`],
      )
      await c.query(`INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'running')`, [conn1])

      const directInsert = await tryQuery(
        c,
        'sp_direct',
        `INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'running')`,
        [conn2],
      )
      const pendingId = String((await c.query(
        `INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'pending') RETURNING id`,
        [conn2],
      )).rows[0].id)
      const promoteUpdate = await tryQuery(
        c,
        'sp_promote',
        `UPDATE directory_sync_runs SET status = 'running' WHERE id = $1`,
        [pendingId],
      )
      const concurrentRunning = Number((await c.query(
        `SELECT count(*)::int AS n FROM directory_sync_runs WHERE status = 'running' AND integration_id = ANY($1::uuid[])`,
        [[conn1, conn2]],
      )).rows[0].n)

      console.info('FIX_A1A_3A_UPDATE_TO_RUNNING', JSON.stringify({
        directInsert,
        promoteUpdate,
        concurrentRunning,
      }))

      expect({
        directInsertAllowed: directInsert.ok,
        promoteUpdateAllowed: promoteUpdate.ok,
        concurrentRunning,
      }).toEqual({
        directInsertAllowed: false,
        promoteUpdateAllowed: false,
        concurrentRunning: 1,
      })
    })
  })

  it('FIX-A1A-3b: refuses running a sync on an unscheduled connection while a case-variant connection holds sync_enabled in enforcing mode', async () => {
    await inRollbackTx(async c => {
      const org = `oa-${uid()}`
      const tag = uid()
      await c.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'atk' WHERE rule = 'directory_sources'`)
      await connection(c, org, `Corp${tag}`, { sync: true })
      const conn2 = await connection(c, org, `corp${tag}`, { sync: false })

      const startRun = await tryQuery(
        c,
        'sp_conn2_run',
        `INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'running')`,
        [conn2],
      )
      if (startRun.ok) {
        await c.query(
          `INSERT INTO directory_accounts (integration_id, provider, corp_id, external_user_id, external_key, name)
           VALUES ($1, 'dingtalk', $2, $3, $3, 'u2')`,
          [conn2, `corp${tag}`, `u2-${tag}`],
        )
        await c.query(
          `UPDATE directory_sync_runs SET status = 'completed' WHERE integration_id = $1 AND status = 'running'`,
          [conn2],
        )
      }
      const readiness = await readDirectorySourcesReadiness((sql, params) => c.query(sql, params))

      console.info('FIX_A1A_3B_SYNC_ENABLED_BYPASS', JSON.stringify({
        startRun,
        ready: readiness.ready,
        blockers: readiness.blockers,
      }))

      expect({
        startRunAllowed: startRun.ok,
        accountsSplitAcrossConnections: readiness.blockers.accountsSplitAcrossConnections,
        ready: readiness.ready,
      }).toEqual({
        startRunAllowed: false,
        accountsSplitAcrossConnections: 0,
        ready: true,
      })
    })
  })

  it('FIX-A1A-4b: rejects tab/newline-only enterprise keys inserted directly into org_directory_sources', async () => {
    let shadowEmptyKeyCount = 0
    let shadowSwitch: { ok: boolean; error: ReturnType<typeof errInfo> | null } = { ok: false, error: null }
    await inRollbackTx(async c => {
      await c.query(
        `INSERT INTO org_directory_sources (org_id, provider, tenant_key, state, slot, created_by, updated_by)
         VALUES ($1, 'dingtalk', '\t', 'bound', 0, 'atk', 'atk')`,
        [await registered(c, `oa-tab-${uid()}`)],
      )
      const readiness = await readDirectorySourcesReadiness((sql, params) => c.query(sql, params))
      shadowEmptyKeyCount = readiness.blockers.emptyEnterpriseKey
      shadowSwitch = await tryQuery(
        c,
        'sp_switch',
        `UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'atk' WHERE rule = 'directory_sources'`,
      )
    })

    let enforcingInsert: { ok: boolean; error: ReturnType<typeof errInfo> | null } = { ok: false, error: null }
    await inRollbackTx(async c => {
      await c.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'atk' WHERE rule = 'directory_sources'`)
      const enforcingOrg = await registered(c, `oa-nl-enf-${uid()}`)
      enforcingInsert = await tryQuery(
        c,
        'sp_nl_ins',
        `INSERT INTO org_directory_sources (org_id, provider, tenant_key, state, slot, created_by, updated_by)
         VALUES ($1, 'dingtalk', '\n', 'bound', 0, 'atk', 'atk')`,
        [enforcingOrg],
      )
    })

    console.info('FIX_A1A_4B_DIRECT_ODS_WHITESPACE', JSON.stringify({
      shadowEmptyKeyCount,
      shadowSwitch,
      enforcingInsert,
    }))

    expect({
      shadowEmptyKeyCount,
      shadowSwitchAllowed: shadowSwitch.ok,
      enforcingInsertAllowed: enforcingInsert.ok,
    }).toEqual({
      shadowEmptyKeyCount: 1,
      shadowSwitchAllowed: false,
      enforcingInsertAllowed: false,
    })
  })

  // Round 5 recheck on 3d7f06146 (second-order probe): a run's connection was not fixed (FIX-A1A-5), verbatim.
  it('FIX-A1A-5a: refuses rebinding a running sync run integration_id across organizations', async () => {
    await inRollbackTx(async c => {
      const orgA = `nr-a-${uid()}`
      const orgB = `nr-b-${uid()}`
      const corpA = `corpa-${uid()}`
      const corpB = `corpb-${uid()}`
      await c.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'atk' WHERE rule = 'directory_sources'`)
      const connA = await connection(c, orgA, corpA, { sync: true })
      const connB = await connection(c, orgB, corpB, { sync: false })
      await c.query(`UPDATE directory_integrations SET status = 'disabled', sync_enabled = false WHERE id = $1`, [connB])
      await c.query(`UPDATE org_directory_sources SET state = 'unbound', slot = NULL WHERE org_id = $1`, [orgB])

      const directB = await tryQuery(c, 'sp_dir_b', `INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'running')`, [connB])
      const run1 = String((await c.query(`INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'running') RETURNING id`, [connA])).rows[0].id)
      const updateRes = await tryQuery(c, 'sp_upd_b', `UPDATE directory_sync_runs SET integration_id = $2 WHERE id = $1`, [run1, connB])

      let mismatch = false
      let syncedA: boolean | null = null
      let syncedB: boolean | null = null
      if (updateRes.ok) {
        const row = (await c.query(`SELECT integration_id, source_org_id FROM directory_sync_runs WHERE id = $1`, [run1])).rows[0]
        mismatch = row?.integration_id === connB && row?.source_org_id === orgA
        await c.query(`UPDATE directory_sync_runs SET status = 'completed' WHERE id = $1`, [run1])
        syncedA = Boolean((await c.query(`SELECT first_synced_at IS NOT NULL AS s FROM org_directory_sources WHERE org_id = $1`, [orgA])).rows[0]?.s)
        syncedB = Boolean((await c.query(`SELECT first_synced_at IS NOT NULL AS s FROM org_directory_sources WHERE org_id = $1`, [orgB])).rows[0]?.s)
      }

      console.info('FIX_A1A_5A_CROSS_ORG_REBIND', JSON.stringify({ directB, updateRes, mismatch, syncedA, syncedB }))

      expect({
        directBAllowed: directB.ok,
        rebindAllowed: updateRes.ok,
        crossOrgMismatch: mismatch,
        constraint: updateRes.error?.constraint ?? null,
      }).toEqual({
        directBAllowed: false,
        rebindAllowed: false,
        crossOrgMismatch: false,
        constraint: 'dsr_source_fixed',
      })
    })
  })

  it('FIX-A1A-5b: refuses rebinding a running sync run integration_id to an unscheduled case-variant connection in the same org', async () => {
    await inRollbackTx(async c => {
      const org = `nr-same-${uid()}`
      const tag = uid()
      await c.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'atk' WHERE rule = 'directory_sources'`)
      const conn1 = await connection(c, org, `Corp${tag}`, { sync: true })
      const conn2 = await connection(c, org, `corp${tag}`, { sync: false })
      await c.query(
        `INSERT INTO directory_accounts (integration_id, provider, corp_id, external_user_id, external_key, name)
         VALUES ($1, 'dingtalk', $2, $3, $3, 'u1')`,
        [conn1, `Corp${tag}`, `u1-${tag}`],
      )

      const direct2 = await tryQuery(c, 'sp_dir_2', `INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'running')`, [conn2])
      const run1 = String((await c.query(`INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'running') RETURNING id`, [conn1])).rows[0].id)
      const updateRes = await tryQuery(c, 'sp_upd_2', `UPDATE directory_sync_runs SET integration_id = $2 WHERE id = $1`, [run1, conn2])

      let conn2Running = false
      if (updateRes.ok) {
        const row = (await c.query(`SELECT integration_id, status FROM directory_sync_runs WHERE id = $1`, [run1])).rows[0]
        conn2Running = row?.integration_id === conn2 && row?.status === 'running'
      }

      console.info('FIX_A1A_5B_SAME_ORG_REBIND', JSON.stringify({ direct2, updateRes, conn2Running }))

      expect({
        direct2Allowed: direct2.ok,
        rebindAllowed: updateRes.ok,
        conn2Running,
        constraint: updateRes.error?.constraint ?? null,
      }).toEqual({
        direct2Allowed: false,
        rebindAllowed: false,
        conn2Running: false,
        constraint: 'dsr_source_fixed',
      })
    })
  })

  // Last: commits two orgs and tests the concurrent reclaim vs second-org claim race on ods_claim_handover.
  it('FIX-A1A-1 (two-session): reclaiming an unsynced first claimer concurrently with a second org leaves no orphaned claim=1', async () => {
    const orgA = `oa-race-${uid()}`
    const orgB = `ob-race-${uid()}`
    const corpX = `CorpRace${uid()}`
    const connA = await connection(pool, orgA, corpX)

    const [s1, s2] = [await client('fix-a1a-reclaim'), await client('fix-a1a-claim')]
    let s2Waited = false
    let s1Err: ReturnType<typeof errInfo> | null = null
    let s2Err: ReturnType<typeof errInfo> | null = null
    try {
      await s1.query('BEGIN')
      await s1.query(`DELETE FROM directory_integrations WHERE id = $1`, [connA])

      await s2.query('BEGIN')
      const s2Insert = connection(s2, orgB, corpX).then(() => null, e => errInfo(e))
      s2Waited = await waitLockOrTimeout(s2, 400)

      if (s2Waited) {
        s1Err = await s1.query('COMMIT').then(() => null, e => errInfo(e))
        s2Err = await s2Insert
        if (!s2Err) s2Err = await s2.query('COMMIT').then(() => null, e => errInfo(e))
        else await s2.query('ROLLBACK').catch(() => undefined)
      } else {
        s2Err = await s2Insert
        if (!s2Err) s2Err = await s2.query('COMMIT').then(() => null, e => errInfo(e))
        else await s2.query('ROLLBACK').catch(() => undefined)
        s1Err = await s1.query('COMMIT').then(() => null, e => errInfo(e))
      }
    } finally {
      await s1.query('ROLLBACK').catch(() => undefined)
      await s2.query('ROLLBACK').catch(() => undefined)
      await s1.end()
      await s2.end()
    }

    const sources = (await pool.query(
      `SELECT org_id, provider, tenant_key, state, slot, tenant_claim FROM org_directory_sources WHERE tenant_key = lower($1) ORDER BY tenant_claim`,
      [corpX],
    )).rows
    const readiness = await readDirectorySourcesReadiness((sql, params) => pool.query(sql, params))
    const switchErr = await pool.query(
      `UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'atk' WHERE rule = 'directory_sources'`,
    ).then(() => null, e => errInfo(e))

    console.info('FIX_A1A_1_HANDOVER_RACE', JSON.stringify({
      s2Waited,
      s1Err,
      s2Err,
      sources,
      ready: readiness.ready,
      blockers: readiness.blockers,
      switchErr,
    }))

    expect({
      claims: sources.map(r => [r.org_id, Number(r.tenant_claim)]),
      ready: readiness.ready,
      switchErr,
    }).toEqual({
      claims: [[orgB, 0]],
      ready: true,
      switchErr: null,
    })
  })
})
