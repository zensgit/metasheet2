/**
 * MO-A1a 回归基线用例（攻击测试第 4 轮 2026-12-16 交来，从前序会话 4f28d9f7 还原；主干 39a3417a6 上 8/8 全绿），原样收进仓库，
 * 随大小写折叠修复（zzzz20261223090000_org_directory_sources_case_fold）一起守住已修好的行为，包括 12-14 报的空企业号。
 *
 * 覆盖：
 *  1. 影子方式下空企业键（'' 与 '   '）写入 ods_empty_key；
 *  2. 跨组织认领、伪造同步运行归属钉回与删除回收；
 *  3–6. 4 组双会话并发交错竞争；
 *  7. 授权操作栅栏对 MO-A1a 目录增量的防篡改验证（独立全量迁移库）；
 *  8. 管理端只读接口的匿名 401、组织管理员 403 与平台管理员就绪报告脱敏。
 */
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import express from 'express'
import type { Request } from 'express'
import { Client, Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  assertAuthorizationOperationSchema,
  inspectAuthorizationOperationSchema,
} from '../../src/admin/authorization-operation-fence'
import { readDirectorySourcesReadinessSnapshot } from '../../src/org/readiness'
import {
  assertSafeScratchDatabaseName,
  dropScratchDatabase,
  formatScratchDropOutcome,
} from '../helpers/scratch-database'

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') {
  throw new Error('org-directory-sources-regression.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
}
const suite = baseUrl ? describe : describe.skip
const uid = () => randomUUID().slice(0, 8)
const backendDir = path.resolve(__dirname, '../..')

type Row = Record<string, unknown>
type PgError = { code?: string; constraint?: string; message?: string }

suite('MO-A1a recovered isolation regression (green baseline)', () => {
  let pool: Pool
  const q = async (sql: string, params?: unknown[]): Promise<Row[]> => (await pool.query(sql, params)).rows

  async function connection(
    org: string,
    corp: string,
    options: { provider?: string; client?: { query: Pool['query'] } } = {},
  ): Promise<string> {
    const runner = options.client ?? pool
    const result = await runner.query(
      `INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled)
       VALUES ($1, $2, $3, $4, 'active', false) RETURNING id`,
      [org, options.provider ?? 'dingtalk', `conn-${uid()}`, corp],
    )
    return String(result.rows[0].id)
  }

  async function completeSync(integrationId: string): Promise<void> {
    await pool.query(`INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'completed')`, [integrationId])
  }

  const sources = (org: string) => q(
    `SELECT provider, tenant_key, state, slot, tenant_claim, first_synced_at IS NOT NULL AS synced
       FROM org_directory_sources WHERE org_id = $1 ORDER BY provider, slot NULLS LAST, tenant_key`,
    [org],
  )
  const notes = (org: string) => q(
    `SELECT rule, org_id, tenant_key, detail FROM org_directory_source_shadow_log WHERE org_id = $1 ORDER BY id`,
    [org],
  )

  async function client(connectionString = baseUrl): Promise<Client> {
    const c = new Client({ connectionString, application_name: 'mo-a1a-reg' })
    await c.connect()
    return c
  }

  async function expectWaiting(c: Client): Promise<void> {
    const pid = (c as unknown as { processID: number }).processID
    for (let i = 0; i < 100; i++) {
      const waiting = await q(`SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`, [pid])
      if (waiting[0]?.wait_event_type === 'Lock') return
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    throw new Error('the second session never waited on a lock')
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: baseUrl, max: 6 })
    const ready = await q(`SELECT to_regclass('public.org_directory_sources') AS t`)
    if (!ready[0]?.t) throw new Error('org_directory_sources is missing; the temporary database was not migrated with MO-A1a')
  })

  afterAll(async () => {
    await pool?.end()
  })

  it('logs an empty enterprise key and a whitespace key as ods_empty_key', async () => {
    const org = `o-${uid()}`
    const c = await client()
    try {
      await c.query('BEGIN')
      await c.query('ALTER TABLE directory_integrations DROP CONSTRAINT directory_integrations_corp_id_canonical')
      await c.query(
        `INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled)
         VALUES ($1, 'dingtalk', $2, '', 'active', false)`,
        [org, `conn-${uid()}`],
      )
      // MO-A2a holds a source row written directly to the organization registry.
      await c.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'backfill', 'test')`, [`${org}-ws`])
      await c.query(
        `INSERT INTO org_directory_sources (org_id, provider, tenant_key, slot, created_by, updated_by)
         VALUES ($1, 'dingtalk', '   ', 0, 'test', 'test')`,
        [`${org}-ws`],
      )
      const logged = (await c.query(
        `SELECT org_id, rule, tenant_key FROM org_directory_source_shadow_log
          WHERE org_id = ANY($1::text[]) ORDER BY org_id, rule`,
        [[org, `${org}-ws`]],
      )).rows
      expect(logged).toEqual([
        { org_id: org, rule: 'ods_empty_key', tenant_key: '' },
        { org_id: `${org}-ws`, rule: 'ods_empty_key', tenant_key: '   ' },
      ])
    } finally {
      await c.query('ROLLBACK')
      await c.end()
    }
  })

  it('attributes a claim, a sync and a reclaim of B\'s enterprise to the organization that wrote them', async () => {
    const orgA = `oa-${uid()}`
    const orgB = `ob-${uid()}`
    const corp = `corp-${uid()}`
    const held = await connection(orgB, corp)
    await completeSync(held)

    const claim = await connection(orgA, corp)
    expect(await notes(orgA)).toEqual([{ rule: 'ods_tenant_one_org', org_id: orgA, tenant_key: corp, detail: 'claim 1' }])
    expect(await notes(orgB)).toEqual([])
    expect((await sources(orgB))[0]).toMatchObject({ tenant_key: corp, tenant_claim: 0, synced: true })
    expect((await sources(orgA))[0]).toMatchObject({ tenant_key: corp, tenant_claim: 1, synced: false })

    const runOnA = (await q(
      `INSERT INTO directory_sync_runs (integration_id, source_org_id) VALUES ($1, $2)
       RETURNING source_org_id, source_tenant_key`,
      [claim, orgB],
    ))[0]
    expect(runOnA).toMatchObject({ source_org_id: orgA, source_tenant_key: corp })

    const runOnB = (await q(
      `INSERT INTO directory_sync_runs (integration_id, source_org_id) VALUES ($1, $2)
       RETURNING source_org_id`,
      [held, orgA],
    ))[0]
    expect(runOnB.source_org_id).toBe(orgB)

    await pool.query('DELETE FROM directory_integrations WHERE id = $1', [claim])
    expect(await sources(orgA)).toEqual([])
    expect((await sources(orgB)).map(s => [s.tenant_key, s.tenant_claim, s.synced])).toEqual([[corp, 0, true]])
    expect((await notes(orgB)).map(n => n.rule)).toEqual([])
  })

  it('keeps one source when a corp rewrite races the delete of the only connection of that corp', async () => {
    for (const order of ['delete-first', 'update-first'] as const) {
      const org = `o-${uid()}`
      const corp = `corp-${uid()}`
      const other = `other-${uid()}`
      const held = await connection(org, corp)
      const moving = await connection(org, other)
      const a = await client()
      const b = await client()
      try {
        await a.query('BEGIN')
        await b.query('BEGIN')
        if (order === 'delete-first') {
          await a.query('DELETE FROM directory_integrations WHERE id = $1', [held])
          const rewrite = b.query(`UPDATE directory_integrations SET corp_id = $2 WHERE id = $1`, [moving, corp])
            .then(() => null, (error: PgError) => error)
          await expectWaiting(b)
          await a.query('COMMIT')
          expect(await rewrite, order).toBeNull()
          await b.query('COMMIT')
        } else {
          await b.query(`UPDATE directory_integrations SET corp_id = $2 WHERE id = $1`, [moving, corp])
          const remove = a.query('DELETE FROM directory_integrations WHERE id = $1', [held])
            .then(() => null, (error: PgError) => error)
          await expectWaiting(a)
          await b.query('COMMIT')
          expect(await remove, order).toBeNull()
          await a.query('COMMIT')
        }
      } finally {
        await a.query('ROLLBACK').catch(() => undefined)
        await b.query('ROLLBACK').catch(() => undefined)
        await a.end()
        await b.end()
      }
      expect((await sources(org)).map(s => [s.tenant_key, s.state]), order).toEqual([[corp, 'bound']])
      expect(Number((await q(`SELECT count(*) FROM directory_integrations WHERE org_id = $1`, [org]))[0].count), order).toBe(1)
    }
  })

  it('keeps the source when a second connection starts a sync as the first connection is deleted', async () => {
    const org = `o-${uid()}`
    const corp = `corp-${uid()}`
    const first = await connection(org, corp)
    const second = await connection(org, corp)
    const a = await client()
    const b = await client()
    try {
      await a.query('BEGIN')
      await a.query('DELETE FROM directory_integrations WHERE id = $1', [first])
      await b.query('BEGIN')
      const start = b.query('INSERT INTO directory_sync_runs (integration_id) VALUES ($1) RETURNING source_org_id', [second])
        .then(result => result.rows[0], (error: PgError) => error)
      const waited = await expectWaiting(b).then(() => true, () => false)
      await a.query('COMMIT')
      const started = await start
      expect(started, waited ? 'waited, then the surviving connection' : 'no lock, surviving connection').toMatchObject({ source_org_id: org })
      await b.query('COMMIT')
    } finally {
      await a.query('ROLLBACK').catch(() => undefined)
      await b.query('ROLLBACK').catch(() => undefined)
      await a.end()
      await b.end()
    }
    expect((await sources(org)).map(s => s.tenant_key)).toEqual([corp])
    const orphan = await q(
      `SELECT count(*) FROM directory_sync_runs WHERE source_org_id IS NULL AND integration_id = ANY($1::uuid[])`,
      [[first, second]],
    )
    expect(Number(orphan[0].count)).toBe(0)
  })

  it('leaves no running sync with a null source when the connection being deleted starts a run', async () => {
    for (const order of ['delete-first', 'insert-first'] as const) {
      const org = `o-${uid()}`
      const corp = `corp-${uid()}`
      const id = await connection(org, corp)
      const a = await client()
      const b = await client()
      try {
        await a.query('BEGIN')
        await b.query('BEGIN')
        if (order === 'delete-first') {
          await a.query('DELETE FROM directory_integrations WHERE id = $1', [id])
          const start = b.query('INSERT INTO directory_sync_runs (integration_id) VALUES ($1)', [id])
            .then(() => null, (error: PgError) => error)
          await expectWaiting(b)
          await a.query('COMMIT')
          const error = await start
          expect(error, order).toMatchObject({ code: '23503' })
          await b.query('ROLLBACK')
        } else {
          await b.query('INSERT INTO directory_sync_runs (integration_id) VALUES ($1)', [id])
          const remove = a.query('DELETE FROM directory_integrations WHERE id = $1', [id])
            .then(() => null, (error: PgError) => error)
          await expectWaiting(a)
          await b.query('COMMIT')
          expect(await remove, order).toBeNull()
          await a.query('COMMIT')
        }
      } finally {
        await a.query('ROLLBACK').catch(() => undefined)
        await b.query('ROLLBACK').catch(() => undefined)
        await a.end()
        await b.end()
      }
      const dangling = await q(
        `SELECT status, source_org_id FROM directory_sync_runs WHERE integration_id = $1`,
        [id],
      )
      expect(dangling.filter(row => row.source_org_id == null), order).toEqual([])
    }
  })

  it('gives two organizations that claim one enterprise at the same time claims 0 and 1, and notes the writer', async () => {
    const orgA = `oa-${uid()}`
    const orgB = `ob-${uid()}`
    const corp = `corp-${uid()}`
    const a = await client()
    const b = await client()
    try {
      await a.query('BEGIN')
      await connection(orgA, corp, { client: a })
      await b.query('BEGIN')
      const second = connection(orgB, corp, { client: b }).then(() => null, (error: PgError) => error)
      await expectWaiting(b)
      await a.query('COMMIT')
      expect(await second).toBeNull()
      await b.query('COMMIT')
    } finally {
      await a.query('ROLLBACK').catch(() => undefined)
      await b.query('ROLLBACK').catch(() => undefined)
      await a.end()
      await b.end()
    }
    const claims = await q(
      `SELECT org_id, tenant_claim FROM org_directory_sources
        WHERE provider = 'dingtalk' AND tenant_key = $1 ORDER BY tenant_claim`,
      [corp],
    )
    expect(claims).toEqual([
      { org_id: orgA, tenant_claim: 0 },
      { org_id: orgB, tenant_claim: 1 },
    ])
    const logged = await q(
      `SELECT org_id, rule FROM org_directory_source_shadow_log WHERE tenant_key = $1 AND rule = 'ods_tenant_one_org'`,
      [corp],
    )
    expect(logged).toEqual([{ org_id: orgB, rule: 'ods_tenant_one_org' }])
  })

  it('refuses a mutation of the registered directory-sources catalog addition (full migration)', async () => {
    const scratchName = `ms2_odsfence_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    assertSafeScratchDatabaseName(scratchName)
    const admin = new Pool({ connectionString: baseUrl, max: 2 })
    let c: Client | undefined
    try {
      await admin.query(`CREATE DATABASE ${scratchName} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`)
      const parsed = new URL(baseUrl!)
      parsed.pathname = `/${scratchName}`
      const scratchUrl = parsed.toString()
      const setupClient = await client(scratchUrl)
      try {
        await setupClient.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC')
      } finally {
        await setupClient.end()
      }
      const env = { ...process.env, DATABASE_URL: scratchUrl }
      delete env.MIGRATION_EXCLUDE
      const migrate = spawnSync('pnpm', ['run', '--silent', 'db:migrate'], { cwd: backendDir, env, encoding: 'utf8', timeout: 240_000 })
      if (migrate.status !== 0) throw new Error(`scratch migration failed: ${migrate.stderr.slice(-2000)}`)

      c = await client(scratchUrl)
      const query = (sql: string, params?: unknown[]) => c!.query(sql, params as never)
      const mutations = [
        `ALTER TABLE public.directory_sync_runs DROP CONSTRAINT dsr_source_live_fk, DROP COLUMN source_org_id`,
        `CREATE OR REPLACE FUNCTION public.mo_di_source_autocreate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$`,
        `ALTER TABLE public.directory_integrations DROP CONSTRAINT di_source_live_fk`,
      ]
      await c.query('BEGIN')
      await c.query('SET LOCAL search_path TO pg_catalog, public, pg_temp')
      const inspected = await inspectAuthorizationOperationSchema(query)
      console.info('FENCE_BASE', JSON.stringify({
        digest: inspected.digest,
        ordinary: inspected.ordinary,
        baseDigest: inspected.baseDigest,
        d21Ready: inspected.d21Ready,
        tableCount: inspected.tableCount,
      }))
      await assertAuthorizationOperationSchema(query)
      for (const ddl of mutations) {
        await c.query('SAVEPOINT addition')
        await c.query(ddl)
        await expect(assertAuthorizationOperationSchema(query), ddl).rejects.toMatchObject({ code: 'AUTHORIZATION_OPERATION_FENCE_UNAVAILABLE' })
        await c.query('ROLLBACK TO SAVEPOINT addition')
        await assertAuthorizationOperationSchema(query)
      }
    } finally {
      if (c) {
        await c.query('ROLLBACK').catch(() => undefined)
        await c.end().catch(() => undefined)
      }
      console.info(formatScratchDropOutcome('mo-a1a-fence-reg', await dropScratchDatabase(admin, scratchName)))
      await admin.end()
    }
  }, 300_000)

  it('rejects anonymous and organization-admin reads, and the platform readiness report names no enterprise', async () => {
    const org = `o-${uid()}`
    const corp = `corp-secret-${uid()}`
    await connection(org, corp)
    const adminId = `attendance-${uid()}`
    await pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'attendance_admin')`, [adminId])

    const { adminDirectoryRouter } = await import('../../src/routes/admin-directory')
    async function hit(routePath: string, user?: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
      const app = express()
      app.use((req, _res, next) => {
        if (user) (req as Request & { user?: unknown }).user = user
        next()
      })
      app.use(adminDirectoryRouter())
      const server = app.listen(0)
      try {
        const port = (server.address() as AddressInfo).port
        const response = await fetch(`http://127.0.0.1:${port}${routePath}`)
        return { status: response.status, body: await response.json() }
      } finally {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      }
    }

    expect((await hit('/sources')).status).toBe(401)
    expect((await hit('/sources/readiness')).status).toBe(401)
    expect((await hit('/sources', { id: adminId })).status).toBe(403)
    expect((await hit('/sources/readiness', { id: adminId })).status).toBe(403)

    const readiness = await hit('/sources/readiness', { id: `platform-${uid()}`, role: 'admin' })
    expect(readiness.status).toBe(200)
    const encoded = JSON.stringify(readiness.body)
    expect(encoded).not.toContain(corp)
    expect(encoded).not.toContain(org)

    const report = await readDirectorySourcesReadinessSnapshot(async handler => {
      const c = await client()
      try {
        await c.query('BEGIN')
        const result = await handler(c)
        await c.query('COMMIT')
        return result
      } finally {
        await c.end()
      }
    })
    expect(report.blockers.emptyEnterpriseKey).toEqual(expect.any(Number))
    expect(JSON.stringify(report)).not.toContain(corp)
  }, 120_000)
})
