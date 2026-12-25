/**
 * MO-A1b (ADR v5 B.2, C.1) on real tables: enforcing mode behind the switch, the source commands, refusal codes.
 *
 * Runs in its own scratch database, created from DATABASE_URL's server and migrated with the production `db:migrate`
 * (all migrations). The routes are the production router, mounted on a pinned server with a platform administrator
 * injected as the session; every service module is imported after DATABASE_URL points at the scratch database.
 * Groups:
 *   - the switch variable: off, the four commands answer 409 MULTI_ORG_DISABLED and change nothing;
 *   - the switch command (T14 through the route): each blocker refused by constraint name, all of them listed, then
 *     cleared one by one until the switch goes through; back to shadow; a stale revision;
 *   - the enforcing group (probe p1 E1-E15, Fable v4 fr1 S1b, S1d, S2c), each through a route where one exists, else
 *     on the table with the refusal mapped by the service: the code a caller sees is asserted;
 *   - unbind, rebind and discard: revisions, the local source, a running sync, live connections, references counted per
 *     table from the system catalog, history kept;
 *   - the manual sync entries (both paths) and connection create / save answer the source rules' codes;
 *   - named two-session cases: two organizations bind one enterprise at once (exactly one wins); unbind and manual sync
 *     interleaved (the sync that starts after the unbind is refused, also when it waits on the unbind's lock);
 *   - the latch (E14): once multi-organization data is latched, enforcing cannot return to shadow. Last: it latches the
 *     scratch database for good.
 *
 * Red first: on main before this slice the routes do not exist (404) and the database refusals reach callers as a
 * generic 500 or a false "sync in progress" (see the PR description for the run).
 */
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import express from 'express'
import { Client, Pool } from 'pg'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome } from '../helpers/scratch-database'
import {
  directorySourcesMode,
  markSourceUnboundForTest,
  retireConnectionsForTest,
  seedDirectorySource,
  withSourceEnforcement,
  type FixtureQuery,
} from '../helpers/directory-source-fixtures'
import { usePinnedServer } from '../utils/pinned-server'

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('org-directory-sources-enforcing.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip

const backendDir = path.resolve(__dirname, '../..')
const scratchName = `ms2_odse_${randomUUID().replace(/-/g, '').slice(0, 12)}`
const uid = () => randomUUID().slice(0, 8)
const SWITCH_ENV = 'MULTI_ORG_DIRECTORY_SOURCES_ENABLED'
const ADMIN = { id: 'mo-a1b-platform-admin', role: 'admin' }
// No legacy admin claim in any of its four shapes, and not an RBAC administrator of the scratch database.
const ORG_USER = { id: 'mo-a1b-org-user', role: 'user', roles: ['org_admin'], permissions: ['directory:admin'] }
const BASE = '/api/admin/directory'

type Row = Record<string, unknown>
type PgError = { code?: string; constraint?: string }
type SourcesModule = typeof import('../../src/directory/org-directory-sources')
type Answer = { status: number; body: { ok?: boolean; data?: Row; error?: { code?: string; message?: string; details?: Row } } }

suite('MO-A1b directory sources: enforcing mode, commands and refusal codes (real tables)', () => {
  const pinned = usePinnedServer()
  let admin: Pool
  let pool: Pool
  let url: string
  let sources: SourcesModule | null = null
  const priorEnv = { databaseUrl: process.env.DATABASE_URL, switchValue: process.env[SWITCH_ENV], rbacBypass: process.env.RBAC_BYPASS }
  let sessionUser: Record<string, unknown> = ADMIN

  const q = async (sql: string, params?: unknown[]): Promise<Row[]> => (await pool.query(sql, params)).rows
  const fq: FixtureQuery = (sql, params) => pool.query(sql, params)
  const api = () => request(pinned.url())
  const codeOf = (res: Answer): string | undefined => res.body.error?.code
  const client = async (): Promise<Client> => { const c = new Client({ connectionString: url }); await c.connect(); return c }

  /** The code a caller would see for a database error, through the service's mapping (null before this slice). */
  async function mapped(error: unknown, target?: { orgId: string; provider: string; tenantKey: string }): Promise<string | null> {
    if (!sources) return null
    const refusal = target ? await sources.resolveDirectorySourceRefusal(error, target) : sources.directorySourceRefusalOf(error)
    return refusal?.code ?? null
  }
  async function failure(run: Promise<unknown>): Promise<PgError> {
    const error = await run.then(() => null, (e: PgError) => e)
    expect(error, 'expected the database to refuse').not.toBeNull()
    return error as PgError
  }
  const source = async (id: string): Promise<Row> => (await q(`SELECT id, org_id, provider, tenant_key, state, slot, tenant_claim, revision,
    first_synced_at IS NOT NULL AS synced FROM org_directory_sources WHERE id = $1`, [id]))[0]
  const setMode = (mode: 'shadow' | 'enforcing') => q(`UPDATE org_isolation_rules SET mode = $1, changed_by = 'test' WHERE rule = 'directory_sources'`, [mode])
  const ruleRevision = async (): Promise<number> => Number((await q(`SELECT revision FROM org_isolation_rules WHERE rule = 'directory_sources'`))[0].revision)
  // A supertest request is sent when it is awaited; `sent` turns it into a promise that is already on its way.
  const sent = (test: request.Test): Promise<Answer> => test.then((res) => res as unknown as Answer)
  const unbind = (id: string, expectedRevision: unknown) => sent(api().post(`${BASE}/sources/${id}/unbind`).send({ expectedRevision }))
  const rebind = (id: string, expectedRevision: unknown) => sent(api().post(`${BASE}/sources/${id}/rebind`).send({ expectedRevision }))
  const discard = (id: string, expectedRevision: unknown) => sent(api().delete(`${BASE}/sources/${id}`).send({ expectedRevision }))
  const enforce = (mode: string, extra: Row = {}) => sent(api().post(`${BASE}/sources/enforcement`).send({ mode, ...extra }))
  const sync = (integrationId: string, body: Row = {}) => sent(api().post(`${BASE}/integrations/${integrationId}/sync`).send(body))
  const createBody = (corp: string, extra: Row = {}) => ({ name: `MO-A1b ${uid()}`, corpId: corp, appKey: `key-${corp}`, appSecret: `secret-${corp}`, ...extra })
  const create = (corp: string, extra: Row = {}) => sent(api().post(`${BASE}/integrations`).send(createBody(corp, extra)))
  const runsOf = async (integrationId: string): Promise<number> => Number((await q('SELECT count(*) AS n FROM directory_sync_runs WHERE integration_id = $1', [integrationId]))[0].n)
  const accountsOf = async (integrationId: string): Promise<number> => Number((await q('SELECT count(*) AS n FROM directory_accounts WHERE integration_id = $1', [integrationId]))[0].n)
  /**
   * A direct source insert needs its organization in the registry once MO-A2a is in (`ods_org_fk`); a connection insert
   * registers it by itself while the registry is open. No-op before MO-A2a.
   */
  let hasRegistry: boolean | undefined
  async function registerOrg(org: string): Promise<string> {
    hasRegistry ??= (await q(`SELECT to_regclass('public.orgs') IS NOT NULL AS has`))[0].has === true
    if (hasRegistry) await q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'auto', 'test') ON CONFLICT (org_id) DO NOTHING`, [org])
    return org
  }
  async function account(integrationId: string, corp: string): Promise<void> {
    const key = `u-${uid()}`
    await q(`INSERT INTO directory_accounts (integration_id, provider, corp_id, external_user_id, external_key, name)
      VALUES ($1, 'dingtalk', $2, $3, $3, 'synthetic')`, [integrationId, corp, key])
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
    // Every service module below binds its pool to DATABASE_URL when it is first imported.
    process.env.DATABASE_URL = url
    process.env[SWITCH_ENV] = 'true'
    // tests/setup.integration.ts turns the RBAC bypass on for every integration file; this suite checks the platform
    // administrator gate itself, so it runs with the bypass off (set before any route module loads, restored after).
    process.env.RBAC_BYPASS = 'false'
    const { adminDirectoryRouter } = await import('../../src/routes/admin-directory')
    sources = await import('../../src/directory/org-directory-sources').catch(() => null)
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => { (req as unknown as { user: unknown }).user = sessionUser; next() })
    app.use(BASE, adminDirectoryRouter())
    pinned.setApp(app)
  }, 300_000)

  afterAll(async () => {
    process.env.DATABASE_URL = priorEnv.databaseUrl
    if (priorEnv.switchValue === undefined) delete process.env[SWITCH_ENV]
    else process.env[SWITCH_ENV] = priorEnv.switchValue
    if (priorEnv.rbacBypass === undefined) delete process.env.RBAC_BYPASS
    else process.env.RBAC_BYPASS = priorEnv.rbacBypass
    try {
      const { poolManager } = await import('../../src/integration/db/connection-pool')
      await poolManager.close()
    } catch { /* the service pool may not exist */ }
    await pool?.end()
    if (admin) {
      console.info(formatScratchDropOutcome('org-directory-sources-enforcing', await dropScratchDatabase(admin, scratchName)))
      await admin.end()
    }
  }, 60_000)

  describe('the platform administrator gate, with the RBAC bypass off', () => {
    it('an organization-level user is refused every command and a per-organization create with 403, and nothing changes', async () => {
      expect(process.env.RBAC_BYPASS).toBe('false')
      const seeded = await seedDirectorySource(fq, `o-${uid()}`, `corp-${uid()}`, { status: 'inactive' })
      const revision = await ruleRevision()
      sessionUser = ORG_USER
      try {
        for (const answer of [await unbind(seeded.sourceId, seeded.revision), await rebind(seeded.sourceId, seeded.revision),
          await discard(seeded.sourceId, seeded.revision), await enforce('enforcing'), await create(`corp-${uid()}`, { orgId: seeded.orgId })]) {
          expect(answer.status).toBe(403)
          expect(codeOf(answer)).toBe('FORBIDDEN')
        }
      } finally {
        sessionUser = ADMIN
      }
      expect(await source(seeded.sourceId)).toMatchObject({ state: 'bound', revision: String(seeded.revision) })
      expect(await ruleRevision()).toBe(revision)
      expect(await q('SELECT count(*) AS n FROM directory_integrations WHERE org_id = $1', [seeded.orgId])).toEqual([{ n: '1' }])
    })
  })

  describe('the switch variable (C.0)', () => {
    it('off or not exactly "true": the four commands answer 409 MULTI_ORG_DISABLED and change nothing', async () => {
      const seeded = await seedDirectorySource(fq, `o-${uid()}`, `corp-${uid()}`, { status: 'inactive' })
      const revision = await ruleRevision()
      for (const value of [undefined, 'TRUE', ' true', '1']) {
        if (value === undefined) delete process.env[SWITCH_ENV]
        else process.env[SWITCH_ENV] = value
        for (const answer of [await unbind(seeded.sourceId, seeded.revision), await rebind(seeded.sourceId, seeded.revision),
          await discard(seeded.sourceId, seeded.revision), await enforce('enforcing')]) {
          expect(answer.status, String(value)).toBe(409)
          expect(codeOf(answer)).toBe('MULTI_ORG_DISABLED')
        }
      }
      process.env[SWITCH_ENV] = 'true'
      expect(await source(seeded.sourceId)).toMatchObject({ state: 'bound', revision: String(seeded.revision) })
      expect(await ruleRevision()).toBe(revision)
      expect(await directorySourcesMode(fq)).toBe('shadow')
    })

    it('refuses a malformed request before reading: no revision, a malformed id, an unknown mode; an unknown source is 404', async () => {
      const seeded = await seedDirectorySource(fq, `o-${uid()}`, `corp-${uid()}`, { status: 'inactive' })
      expect(codeOf(await unbind(seeded.sourceId, undefined))).toBe('DIRECTORY_SOURCE_REVISION_REQUIRED')
      expect(codeOf(await unbind(seeded.sourceId, '1'))).toBe('DIRECTORY_SOURCE_REVISION_REQUIRED')
      expect(codeOf(await unbind('not-a-uuid', 1))).toBe('DIRECTORY_SOURCE_ID_INVALID')
      expect(codeOf(await enforce('latched'))).toBe('DIRECTORY_SOURCES_MODE_INVALID')
      const missing = await unbind(randomUUID(), 1)
      expect(missing.status).toBe(404)
      expect(codeOf(missing)).toBe('DIRECTORY_SOURCE_NOT_FOUND')
    })
  })

  describe('the switch command (T14 through the route)', () => {
    it('refuses each blocker by constraint name and lists every blocker present; clearing them one by one lets the switch through', async () => {
      const shared = `corp-shared-${uid()}`
      const holder = await seedDirectorySource(fq, `o-${uid()}`, shared)
      const second = await seedDirectorySource(fq, `o-${uid()}`, shared.toUpperCase()) // case-folded: the same enterprise
      expect(second.claim).toBe(1)
      const blockersOf = async (): Promise<unknown> => { const a = await enforce('enforcing'); expect(a.status).toBe(409); expect(codeOf(a)).toBe('DIRECTORY_SOURCES_NOT_READY'); return a.body.error?.details?.blockers }
      expect(await blockersOf()).toEqual(['oir_sources_tenant_conflict'])

      const emptyOrg = await registerOrg(`o-${uid()}`)
      await q(`INSERT INTO org_directory_sources (org_id, provider, tenant_key, slot, created_by, updated_by) VALUES ($1, 'dingtalk', '  ', 0, 'test', 'test')`, [emptyOrg])
      const splitOrg = `o-${uid()}`
      const splitCorp = `corp-split-${uid()}`
      const splitA = await seedDirectorySource(fq, splitOrg, splitCorp, { syncEnabled: true })
      const splitB = await seedDirectorySource(fq, splitOrg, splitCorp, { syncEnabled: true })
      const ownOrg = `o-${uid()}`
      const ownCorp = `corp-own-${uid()}`
      const ownA = await seedDirectorySource(fq, ownOrg, ownCorp)
      const ownB = await seedDirectorySource(fq, ownOrg, ownCorp)
      await account(ownA.integrationId, ownCorp)
      await account(ownB.integrationId, ownCorp)
      expect(await blockersOf()).toEqual(['oir_sources_tenant_conflict', 'oir_sources_empty_key', 'oir_sources_sync_split', 'oir_sources_owner_split'])
      expect(await directorySourcesMode(fq)).toBe('shadow')

      // Clear them one at a time; each refusal now starts at the next blocker.
      await q('DELETE FROM directory_integrations WHERE id = $1', [second.integrationId]) // never synced: its source is reclaimed
      expect(await blockersOf()).toEqual(['oir_sources_empty_key', 'oir_sources_sync_split', 'oir_sources_owner_split'])
      await q(`DELETE FROM org_directory_sources WHERE org_id = $1`, [emptyOrg])
      expect(await blockersOf()).toEqual(['oir_sources_sync_split', 'oir_sources_owner_split'])
      await q('UPDATE directory_integrations SET sync_enabled = false WHERE id = $1', [splitB.integrationId])
      expect(await blockersOf()).toEqual(['oir_sources_owner_split'])
      await q('DELETE FROM directory_accounts WHERE integration_id = $1', [ownB.integrationId])
      const switched = await enforce('enforcing')
      expect(switched.status).toBe(200)
      expect(switched.body.data).toMatchObject({ mode: 'enforcing', changed: true })
      expect(await directorySourcesMode(fq)).toBe('enforcing')
      const again = await enforce('enforcing')
      expect(again.body.data).toMatchObject({ mode: 'enforcing', changed: false })

      const stale = await enforce('shadow', { expectedRevision: Number(switched.body.data?.revision) - 1 })
      expect(codeOf(stale)).toBe('DIRECTORY_SOURCES_SWITCH_CHANGED')
      const back = await enforce('shadow', { expectedRevision: Number(switched.body.data?.revision) })
      expect(back.status).toBe(200)
      expect(back.body.data).toMatchObject({ mode: 'shadow', changed: true })
      const audits = await q(`SELECT action_details FROM audit_logs WHERE action = 'switch' AND resource_id = 'directory_sources' ORDER BY created_at, id`)
      expect(audits.map((row) => (row.action_details as Row).mode)).toEqual(['enforcing', 'shadow'])
      // Leave nothing that blocks the later groups.
      await q('UPDATE directory_integrations SET sync_enabled = false WHERE id = ANY($1::uuid[])', [[splitA.integrationId]])
      expect(holder.claim).toBe(0)
    })
  })

  describe('enforcing group (p1 E1-E15, fr1 S1b, S1d, S2c)', () => {
    beforeAll(async () => { await setMode('enforcing') })
    afterAll(async () => { await setMode('shadow') })

    it('E2 / I-02: an enterprise another organization holds (in any letter case) is refused to the default organization: 409 DIRECTORY_CORP_BOUND_ELSEWHERE, nothing written', async () => {
      const held = `corp-held-${uid()}`
      await seedDirectorySource(fq, `o-${uid()}`, held)
      for (const spelling of [held, held.toUpperCase()]) {
        const answer = await create(spelling)
        expect(answer.status, spelling).toBe(409)
        expect(codeOf(answer)).toBe('DIRECTORY_CORP_BOUND_ELSEWHERE')
        expect(await q('SELECT 1 FROM directory_integrations WHERE org_id = $1 AND corp_id = $2', ['default', spelling])).toEqual([])
      }
    })

    it('E1 / I-04: a second enterprise of the same provider is refused while the organization has a live source: 409 DIRECTORY_PROVIDER_SLOT_TAKEN', async () => {
      const first = await create(`corp-default-${uid()}`, { syncEnabled: true })
      expect(first.status).toBe(200)
      const second = await create(`corp-other-${uid()}`)
      expect(second.status).toBe(409)
      expect(codeOf(second)).toBe('DIRECTORY_PROVIDER_SLOT_TAKEN')
    })

    it('E7 / E7b: a second connection of one enterprise cannot take sync (save) or start a run (both manual sync paths): 409 DIRECTORY_SYNC_CONNECTION_TAKEN', async () => {
      const [owner] = await q(`SELECT id, corp_id FROM directory_integrations WHERE org_id = 'default' AND sync_enabled ORDER BY created_at DESC LIMIT 1`)
      const corp = String(owner.corp_id)
      const second = await create(corp) // the same enterprise, not syncing: allowed
      expect(second.status).toBe(200)
      const secondId = String((second.body.data as { integration: { id: string } }).integration.id)
      const save = await sent(api().put(`${BASE}/integrations/${secondId}`).send({ name: `MO-A1b ${uid()}`, corpId: corp, appKey: `key-${corp}`, syncEnabled: true }))
      expect(save.status).toBe(409)
      expect(codeOf(save)).toBe('DIRECTORY_SYNC_CONNECTION_TAKEN')
      await account(String(owner.id), corp)
      for (const body of [{}, { async: true }]) {
        const answer = await sync(secondId, body)
        expect(answer.status, JSON.stringify(body)).toBe(409)
        expect(codeOf(answer)).toBe('DIRECTORY_SYNC_CONNECTION_TAKEN')
      }
      expect(await runsOf(secondId)).toBe(0)
      expect(await accountsOf(secondId)).toBe(0)
    })

    it('E4c / Codex v4 #3 (red first): a manual sync after the source was unbound is refused on both paths: 409 DIRECTORY_SOURCE_UNBOUND, no run, no member', async () => {
      const seeded = await seedDirectorySource(fq, `o-${uid()}`, `corp-${uid()}`)
      await retireConnectionsForTest(fq, seeded.sourceId)
      const unbound = await unbind(seeded.sourceId, seeded.revision)
      expect(unbound.status).toBe(200)
      for (const body of [{}, { async: true }]) {
        const answer = await sync(seeded.integrationId, body)
        expect(answer.status, JSON.stringify(body)).toBe(409)
        expect(codeOf(answer)).toBe('DIRECTORY_SOURCE_UNBOUND')
      }
      expect(await runsOf(seeded.integrationId)).toBe(0)
      expect(await accountsOf(seeded.integrationId)).toBe(0)
      // A connection cannot be made live under it either.
      const live = await failure(pool.query(`UPDATE directory_integrations SET status = 'active' WHERE id = $1`, [seeded.integrationId]))
      expect(live.constraint).toBe('di_source_live_fk')
      expect(await mapped(live)).toBe('DIRECTORY_SOURCE_UNBOUND')
    })

    it('E8: unbind is refused while a run of the source is running (run id and start time given), and while a live connection uses it', async () => {
      const seeded = await seedDirectorySource(fq, `o-${uid()}`, `corp-${uid()}`)
      const live = await unbind(seeded.sourceId, seeded.revision)
      expect(live.status).toBe(409)
      expect(codeOf(live)).toBe('DIRECTORY_SOURCE_CONNECTION_LIVE')
      await retireConnectionsForTest(fq, seeded.sourceId)
      const [run] = await q(`INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'running') RETURNING id, started_at`, [seeded.integrationId])
      const running = await unbind(seeded.sourceId, seeded.revision)
      expect(running.status).toBe(409)
      expect(codeOf(running)).toBe('DIRECTORY_SYNC_RUNNING')
      expect(running.body.error?.details).toEqual({ runId: run.id, startedAt: (run.started_at as Date).toISOString() })
      await q(`UPDATE directory_sync_runs SET status = 'failed' WHERE id = $1`, [run.id])
      // Both at once — a live connection and a running run: the running run is reported, whichever key the database
      // checked first.
      await q(`UPDATE directory_integrations SET status = 'active' WHERE id = $1`, [seeded.integrationId])
      const [run2] = await q(`INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'running') RETURNING id, started_at`, [seeded.integrationId])
      const both = await unbind(seeded.sourceId, seeded.revision)
      expect(both.status).toBe(409)
      expect(codeOf(both)).toBe('DIRECTORY_SYNC_RUNNING')
      expect(both.body.error?.details).toEqual({ runId: run2.id, startedAt: (run2.started_at as Date).toISOString() })
      await q(`UPDATE directory_sync_runs SET status = 'failed' WHERE id = $1`, [run2.id])
      await retireConnectionsForTest(fq, seeded.sourceId)
      const ok = await unbind(seeded.sourceId, seeded.revision)
      expect(ok.status).toBe(200)
      expect(ok.body.data).toMatchObject({ changed: true, source: { state: 'unbound', slot: null, revision: seeded.revision + 1 } })
      expect(await q(`SELECT action_details FROM audit_logs WHERE action = 'unbind' AND resource_id = $1`, [seeded.sourceId]))
        .toEqual([{ action_details: { revision: seeded.revision + 1 } }])
      const stale = await unbind(seeded.sourceId, seeded.revision)
      expect(codeOf(stale)).toBe('DIRECTORY_SOURCE_CHANGED')
      const repeat = await unbind(seeded.sourceId, seeded.revision + 1)
      expect(repeat.body.data).toMatchObject({ changed: false })
    })

    it('E6 / I-03: an unbound source keeps holding its enterprise; another organization is refused it', async () => {
      const corp = `corp-${uid()}`
      const seeded = await seedDirectorySource(fq, `o-${uid()}`, corp)
      await markSourceUnboundForTest(fq, seeded.sourceId)
      const other = `o-${uid()}`
      const error = await failure(seedDirectorySource(fq, other, corp.toUpperCase()))
      expect(['ods_tenant_claim', 'ods_tenant_one_org']).toContain(error.constraint)
      expect(await mapped(error, { orgId: other, provider: 'dingtalk', tenantKey: corp.toUpperCase() })).toBe('DIRECTORY_CORP_BOUND_ELSEWHERE')
    })

    it('E5 / E5b / fr1 S1b: a multi-enterprise organization cannot free slot 0 by unbinding: no newcomer, no return of the unbound one', async () => {
      const org = `o-${uid()}`
      await setMode('shadow')
      const first = await seedDirectorySource(fq, org, `corp-a-${uid()}`)
      const second = await seedDirectorySource(fq, org, `corp-b-${uid()}`)
      await setMode('enforcing')
      expect([first.slot, second.slot]).toEqual([0, 1])
      await retireConnectionsForTest(fq, first.sourceId)
      expect((await unbind(first.sourceId, first.revision)).status).toBe(200)
      const newcomer = `corp-c-${uid()}`
      const error = await failure(seedDirectorySource(fq, org, newcomer))
      expect(error.constraint).toBe('ods_one_live_source')
      expect(await mapped(error, { orgId: org, provider: 'dingtalk', tenantKey: newcomer })).toBe('DIRECTORY_PROVIDER_SLOT_TAKEN')
      const back = await rebind(first.sourceId, first.revision + 1)
      expect(back.status).toBe(409)
      expect(codeOf(back)).toBe('DIRECTORY_PROVIDER_SLOT_TAKEN')
      expect(await source(first.sourceId)).toMatchObject({ state: 'unbound', slot: null })
    })

    it('rebinding a source that is already bound changes nothing: changed false, same revision, no audit row', async () => {
      const seeded = await seedDirectorySource(fq, `o-${uid()}`, `corp-${uid()}`)
      const answer = await rebind(seeded.sourceId, seeded.revision)
      expect(answer.status).toBe(200)
      expect(answer.body.data).toMatchObject({ changed: false, source: { state: 'bound', slot: 0, revision: seeded.revision } })
      expect(await source(seeded.sourceId)).toMatchObject({ state: 'bound', revision: String(seeded.revision) })
      expect(await q(`SELECT 1 FROM audit_logs WHERE action = 'rebind' AND resource_id = $1`, [seeded.sourceId])).toEqual([])
    })

    it('E9: once every source of a provider is unbound, a new enterprise takes slot 0; the old one cannot come back', async () => {
      const org = `o-${uid()}`
      const old = await seedDirectorySource(fq, org, `corp-old-${uid()}`)
      await retireConnectionsForTest(fq, old.sourceId)
      expect((await unbind(old.sourceId, old.revision)).status).toBe(200)
      const fresh = await seedDirectorySource(fq, org, `corp-new-${uid()}`)
      expect(fresh).toMatchObject({ state: 'bound', slot: 0, claim: 0 })
      const back = await rebind(old.sourceId, old.revision + 1)
      expect(codeOf(back)).toBe('DIRECTORY_PROVIDER_SLOT_TAKEN')
      // Unbind the new one too: now the old one may return, at slot 0.
      await retireConnectionsForTest(fq, fresh.sourceId)
      expect((await unbind(fresh.sourceId, fresh.revision)).status).toBe(200)
      const returned = await rebind(old.sourceId, old.revision + 1)
      expect(returned.status).toBe(200)
      expect(returned.body.data).toMatchObject({ changed: true, source: { state: 'bound', slot: 0 } })
    })

    it('E10 / E10b / fr1 S1d: discarding a source frees nothing for a newcomer; a synced source cannot be discarded', async () => {
      const org = `o-${uid()}`
      await setMode('shadow')
      const first = await seedDirectorySource(fq, org, `corp-a-${uid()}`)
      const second = await seedDirectorySource(fq, org, `corp-b-${uid()}`)
      await setMode('enforcing')
      const gone = await discard(first.sourceId, first.revision)
      expect(gone.status).toBe(200)
      expect(gone.body.data).toMatchObject({ connectionsDeleted: 1, runsDeleted: 0 })
      expect(await q('SELECT 1 FROM org_directory_sources WHERE id = $1', [first.sourceId])).toEqual([])
      const error = await failure(seedDirectorySource(fq, org, `corp-c-${uid()}`))
      expect(error.constraint).toBe('ods_one_live_source')
      await q(`INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'completed')`, [second.integrationId])
      const synced = await source(second.sourceId)
      expect(synced.synced).toBe(true)
      const kept = await discard(second.sourceId, Number(synced.revision))
      expect(kept.status).toBe(409)
      expect(codeOf(kept)).toBe('DIRECTORY_SOURCE_HAS_HISTORY')
    })

    it('fr1 S2c / I-03: a synced enterprise cannot change organization by deleting its connections and recreating them elsewhere', async () => {
      const corp = `corp-${uid()}`
      const seeded = await seedDirectorySource(fq, `o-${uid()}`, corp)
      await q(`INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'completed')`, [seeded.integrationId])
      await q('DELETE FROM directory_sync_runs WHERE integration_id = $1', [seeded.integrationId])
      await q('DELETE FROM directory_integrations WHERE id = $1', [seeded.integrationId])
      expect(await source(seeded.sourceId)).toMatchObject({ synced: true, state: 'bound' })
      const removal = await failure(pool.query('DELETE FROM org_directory_sources WHERE id = $1', [seeded.sourceId]))
      expect(removal.constraint).toBe('ods_history_kept')
      expect(await mapped(removal)).toBe('DIRECTORY_SOURCE_HAS_HISTORY')
      const other = `o-${uid()}`
      const error = await failure(seedDirectorySource(fq, other, corp))
      expect(await mapped(error, { orgId: other, provider: 'dingtalk', tenantKey: corp })).toBe('DIRECTORY_CORP_BOUND_ELSEWHERE')
    })

    it('E11: the local source cannot be unbound, rebound or discarded (case-folded provider), and the database keeps it bound', async () => {
      const org = `o-${uid()}`
      const local = await seedDirectorySource(fq, org, `local:${org}`, { provider: 'local', config: {} })
      for (const answer of [await unbind(local.sourceId, local.revision), await rebind(local.sourceId, local.revision), await discard(local.sourceId, local.revision)]) {
        expect(answer.status).toBe(409)
        expect(codeOf(answer)).toBe('DIRECTORY_SOURCE_LOCAL_FIXED')
      }
      const error = await failure(pool.query(`UPDATE org_directory_sources SET state = 'unbound', slot = NULL WHERE id = $1`, [local.sourceId]))
      expect(await mapped(error)).toBe(error.constraint === 'ods_local_bound' ? 'DIRECTORY_SOURCE_LOCAL_FIXED' : 'DIRECTORY_SOURCE_CONNECTION_LIVE')
    })

    it('E3 / E12 / E15: a triple rewrite, a direct source insert and an empty enterprise key are refused by the database and mapped', async () => {
      const org = `o-${uid()}`
      const seeded = await seedDirectorySource(fq, org, `corp-${uid()}`)
      const rewrite = await failure(pool.query('UPDATE directory_integrations SET corp_id = $2 WHERE id = $1', [seeded.integrationId, `corp-${uid()}`]))
      expect(rewrite.constraint).toBe('di_triple_immutable')
      expect(await mapped(rewrite)).toBe('DIRECTORY_SOURCE_TRIPLE_IMMUTABLE')
      const direct = await failure(pool.query(`INSERT INTO org_directory_sources (org_id, provider, tenant_key, slot, created_by, updated_by)
        VALUES ($1, 'dingtalk', $2, 0, 'test', 'test')`, [org, `corp-${uid()}`]))
      expect(direct.constraint).toBe('ods_one_live_source')
      expect(await mapped(direct)).toBe('DIRECTORY_PROVIDER_SLOT_TAKEN')
      const empty = await failure(pool.query(`INSERT INTO org_directory_sources (org_id, provider, tenant_key, slot, created_by, updated_by)
        VALUES ($1, 'dingtalk', ' ', 0, 'test', 'test')`, [await registerOrg(`o-${uid()}`)]))
      expect(empty.constraint).toBe('ods_empty_key')
      expect(await mapped(empty)).toBe('DIRECTORY_SOURCE_EMPTY_KEY')
      const removed = await failure(pool.query(`DELETE FROM org_isolation_rules WHERE rule = 'directory_sources'`))
      expect(removed.constraint).toBe('org_isolation_rules_no_removal')
    })

    it('E13: the migration down refuses while the switch is enforcing or an unbound source exists', async () => {
      const { Kysely, PostgresDialect } = await import('kysely')
      const migration = await import('../../src/db/migrations/zzzz20261211120100_org_directory_sources')
      const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: url, max: 1 }) }) })
      try {
        const error = await failure(migration.down(db))
        expect(error.code).toBe('55000')
      } finally {
        await db.destroy()
      }
    })
  })

  describe('per-organization connection create (MO-A2a registry)', () => {
    const registered = async (status: 'active' | 'closed' = 'active'): Promise<string> => {
      const org = `o-reg-${uid()}`
      await q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'auto', 'test')`, [org])
      if (status === 'closed') await q(`UPDATE orgs SET status = 'closed', closed_at = now() WHERE org_id = $1`, [org])
      return org
    }
    const orgsCount = async (): Promise<number> => Number((await q('SELECT count(*) AS n FROM orgs'))[0].n)

    it('with the switch variable on, a platform administrator creates a connection in a registered organization', async () => {
      const org = await registered()
      const answer = await create(`corp-${uid()}`, { orgId: org })
      expect(answer.status).toBe(200)
      expect((answer.body.data as { integration: { orgId: string } }).integration.orgId).toBe(org)
      expect(await q(`SELECT org_id, state, slot FROM org_directory_sources WHERE org_id = $1`, [org])).toEqual([{ org_id: org, state: 'bound', slot: 0 }])
    })

    it('refuses an organization the registry does not hold (404 ORG_NOT_FOUND) without registering it, and a closed one (409 ORG_CLOSED)', async () => {
      const before = await orgsCount()
      const unknown = `o-unknown-${uid()}`
      const missing = await create(`corp-${uid()}`, { orgId: unknown })
      expect(missing.status).toBe(404)
      expect(codeOf(missing)).toBe('ORG_NOT_FOUND')
      expect(await orgsCount()).toBe(before)
      expect(await q('SELECT 1 FROM directory_integrations WHERE org_id = $1', [unknown])).toEqual([])
      const closed = await registered('closed')
      const refused = await create(`corp-${uid()}`, { orgId: closed })
      expect(refused.status).toBe(409)
      expect(codeOf(refused)).toBe('ORG_CLOSED')
      // The database says the same to a writer that skips the service.
      const direct = await failure(seedDirectorySource(fq, closed, `corp-${uid()}`))
      expect(direct.constraint).toBe('org_closed')
      expect(await mapped(direct)).toBe('ORG_CLOSED')
    })

    it('with the switch variable off, naming an organization is refused (409 MULTI_ORG_DISABLED) and default still works; a malformed id is 400', async () => {
      const org = await registered()
      process.env[SWITCH_ENV] = 'false'
      try {
        const answer = await create(`corp-${uid()}`, { orgId: org })
        expect(answer.status).toBe(409)
        expect(codeOf(answer)).toBe('MULTI_ORG_DISABLED')
        expect(await q('SELECT 1 FROM directory_integrations WHERE org_id = $1', [org])).toEqual([])
      } finally {
        process.env[SWITCH_ENV] = 'true'
      }
      for (const orgId of ['', 42, true, {}, ['x']]) expect(codeOf(await create(`corp-${uid()}`, { orgId }))).toBe('DIRECTORY_ORG_ID_INVALID')
      // A string the registry does not hold, white space included, is looked up as it is and refused, never rewritten.
      const blank = await create(`corp-${uid()}`, { orgId: '   ' })
      expect(codeOf(blank)).toBe('ORG_NOT_FOUND')
    })

    it('uses the organization id exactly as sent: two registered ids that differ only by leading white space stay apart, and a long historical id is accepted', async () => {
      const plain = `review-a-${uid()}`
      const spaced = `\u00a0${plain}`
      for (const org of [plain, spaced]) await q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'backfill', 'test')`, [org])
      const plainBefore = await q('SELECT count(*) AS n FROM directory_integrations WHERE org_id = $1', [plain])
      const corp = `corp-${uid()}`
      const answer = await create(corp, { orgId: spaced })
      expect(answer.status).toBe(200)
      expect((answer.body.data as { integration: { orgId: string } }).integration.orgId).toBe(spaced)
      expect(await q('SELECT org_id FROM directory_integrations WHERE corp_id = $1', [corp])).toEqual([{ org_id: spaced }])
      expect(await q('SELECT org_id FROM org_directory_sources WHERE lower(tenant_key) = lower($1)', [corp])).toEqual([{ org_id: spaced }])
      expect(await q('SELECT count(*) AS n FROM directory_integrations WHERE org_id = $1', [plain])).toEqual(plainBefore)
      expect(await q('SELECT count(*) AS n FROM org_directory_sources WHERE org_id = $1', [plain])).toEqual([{ n: '0' }])
      // A historical id longer than any limit the route used to apply (it is in the registry, so it is usable).
      const long = `o-${'l'.repeat(140)}-${uid()}`
      await q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'backfill', 'test')`, [long])
      const longAnswer = await create(`corp-${uid()}`, { orgId: long })
      expect(longAnswer.status).toBe(200)
      expect((longAnswer.body.data as { integration: { orgId: string } }).integration.orgId).toBe(long)
    })

    it('enforcing: two organizations take one enterprise through the route, the second is told DIRECTORY_CORP_BOUND_ELSEWHERE', async () => {
      const [orgA, orgB] = [await registered(), await registered()]
      const corp = `corp-${uid()}`
      await setMode('enforcing')
      try {
        expect((await create(corp, { orgId: orgA })).status).toBe(200)
        const second = await create(corp.toUpperCase(), { orgId: orgB })
        expect(second.status).toBe(409)
        expect(codeOf(second)).toBe('DIRECTORY_CORP_BOUND_ELSEWHERE')
        const concurrent = `corp-race-${uid()}`
        const answers = await Promise.all([create(concurrent, { orgId: orgA }), create(concurrent, { orgId: orgB })])
        // orgA already has a live source, so its own attempt is refused by the slot rule; orgB may take the enterprise.
        expect(answers.map(codeOf).sort()).toEqual([undefined, 'DIRECTORY_PROVIDER_SLOT_TAKEN'].sort())
      } finally {
        await setMode('shadow')
      }
    })
  })

  describe('discard (shadow mode)', () => {
    it('counts every referencing row per table from the system catalog and deletes nothing while any exists', async () => {
      const seeded = await seedDirectorySource(fq, `o-${uid()}`, `corp-${uid()}`)
      await account(seeded.integrationId, seeded.tenantKey)
      await account(seeded.integrationId, seeded.tenantKey)
      const [failedRun] = await q(`INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'failed') RETURNING id`, [seeded.integrationId])
      await q(`INSERT INTO directory_sync_alerts (integration_id, run_id, level, code, message) VALUES ($1, $2, 'error', 'test', 'synthetic')`, [seeded.integrationId, failedRun.id])
      const answer = await discard(seeded.sourceId, seeded.revision)
      expect(answer.status).toBe(409)
      expect(codeOf(answer)).toBe('DIRECTORY_SOURCE_REFERENCED')
      const references = answer.body.error?.details?.references as Array<{ table: string; constraints: string[]; count: number }>
      expect(references).toContainEqual({ table: 'public.directory_accounts', constraints: ['directory_accounts_integration_id_fkey'], count: 2 })
      // One alert row references both the connection and the run: one table entry, counted once.
      expect(references.filter((reference) => reference.table === 'public.directory_sync_alerts')).toEqual([
        { table: 'public.directory_sync_alerts', constraints: ['directory_sync_alerts_integration_id_fkey', 'directory_sync_alerts_run_id_fkey'], count: 1 },
      ])
      expect(new Set(references.map((reference) => reference.table)).size).toBe(references.length)
      expect(references.every((reference) => reference.count > 0)).toBe(true)
      expect(references.some((reference) => reference.table === 'public.directory_sync_runs')).toBe(false)
      expect(await source(seeded.sourceId)).toBeTruthy()
      expect(await runsOf(seeded.integrationId)).toBe(1)
    })

    it('deletes a never-synced source with its connections and their runs, and refuses while a run is running', async () => {
      const org = `o-${uid()}`
      const corp = `corp-${uid()}`
      const seeded = await seedDirectorySource(fq, org, corp)
      const twin = await seedDirectorySource(fq, org, corp, { status: 'inactive' })
      expect(twin.sourceId).toBe(seeded.sourceId)
      const [run] = await q(`INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'running') RETURNING id`, [seeded.integrationId])
      const busy = await discard(seeded.sourceId, seeded.revision)
      expect(codeOf(busy)).toBe('DIRECTORY_SYNC_RUNNING')
      expect(busy.body.error?.details).toMatchObject({ runId: run.id })
      await q(`UPDATE directory_sync_runs SET status = 'failed' WHERE id = $1`, [run.id])
      const done = await discard(seeded.sourceId, seeded.revision)
      expect(done.status).toBe(200)
      expect(done.body.data).toEqual({ sourceId: seeded.sourceId, connectionsDeleted: 2, runsDeleted: 1, connectionIds: [seeded.integrationId, twin.integrationId].sort() })
      expect(await q('SELECT 1 FROM directory_integrations WHERE org_id = $1', [org])).toEqual([])
      expect(await q('SELECT 1 FROM org_directory_sources WHERE org_id = $1', [org])).toEqual([])
    })

    it('discards an unbound source (the reclaim trigger keeps unbound rows; the command removes it)', async () => {
      const seeded = await seedDirectorySource(fq, `o-${uid()}`, `corp-${uid()}`)
      const { revision } = await markSourceUnboundForTest(fq, seeded.sourceId)
      const done = await discard(seeded.sourceId, revision)
      expect(done.status).toBe(200)
      expect(await q('SELECT 1 FROM org_directory_sources WHERE id = $1', [seeded.sourceId])).toEqual([])
    })

    it('the catalog finds every reference the ADR lists, and the one table deleted with a connection is still a foreign key of the catalog', async () => {
      expect(sources).not.toBeNull()
      const keys = await sources!.foreignKeysReferencingConnections({ query: (sql, params) => pool.query(sql, params) })
      const tables = new Set(keys.map((fk) => fk.table))
      for (const table of ['directory_web_login', 'directory_handovers', 'directory_deprovision_events', 'elearning_admin_scopes',
        'elearning_stats_daily', 'elearning_export_jobs', 'notification_connection_verifications', 'provider_org_transfers',
        'directory_account_owner_reviews', 'directory_accounts', 'directory_sync_runs']) {
        expect(tables.has(table), table).toBe(true)
      }
      const names = keys.map((fk) => `${fk.schema}.${fk.table}.${fk.constraint}`)
      for (const allowed of sources!.DISCARD_DELETED_WITH_CONNECTION) expect(names).toContain(allowed)
      expect(keys.find((fk) => fk.constraint === 'ncv_conn_fk')).toMatchObject({ columns: ['connection_id', 'provider'], referenced: ['id', 'provider'] })
    })
  })

  // Columns that hold a connection id with no foreign key: the catalog cannot see them (DISCARD_SOFT_REFERENCES).
  describe('discard counts the references that have no foreign key', () => {
    const seed = () => seedDirectorySource(fq, `o-${uid()}`, `corp-${uid()}`, { status: 'inactive' })
    const connectionExists = async (id: string) => (await q('SELECT 1 FROM directory_integrations WHERE id = $1', [id])).length === 1
    const referencesOf = (answer: Answer) => answer.body.error?.details?.references as Array<Record<string, unknown>>

    async function todoMirror(integrationId: string, status: string, extra: { taskId?: string | null; redeliverySafe?: boolean } = {}): Promise<void> {
      await q(`INSERT INTO dingtalk_todo_mirrors (org_id, instance_id, node_key, recipient_user_id, integration_id, source_key, dingtalk_task_id, status, redelivery_safe)
        VALUES ('o', 'inst', 'node', 'user', $1, $2, $3, $4, $5)`,
      [integrationId, `key-${randomUUID()}`, extra.taskId === undefined ? 'task' : extra.taskId, status, extra.redeliverySafe ?? false])
    }

    /** A proof row as its writers leave it: inserted as issued (or failed), then possibly consumed or superseded. */
    async function proof(columns: { connectionId?: string; methodConnectionId?: string }, state: 'live' | 'expired' | 'consumed' | 'superseded' | 'failed'): Promise<void> {
      const id = randomUUID()
      const user = `u-${uid()}`
      await q(`INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'synthetic')`, [user, `${user}@example.test`])
      const failed = state === 'failed'
      const external = columns.methodConnectionId !== undefined
      await q(`INSERT INTO security_action_challenges
        (id, user_id, session_id, purpose, connection_id, target_kind, target_witness, method, method_connection_id, assurance, status,
         failure_code, proof_hash, policy_revision, access_generation, credential_witness, privilege_witness, privilege_class, created_at, expires_at)
        VALUES ($1, $2, $3, 'external_identity_bind', $4, 'empty_slot', $5, $6, $7, $8, $9, $10, $11, 1, 0, $5, $5, 'standard',
          now() - $12::interval, ${failed ? 'NULL' : 'now() - $12::interval + interval \'300 seconds\''})`,
      [id, user, `s-${uid()}`, columns.connectionId ?? null, 'a'.repeat(64), external ? 'external_reauth' : 'local_password',
        columns.methodConnectionId ?? null, failed ? null : external ? 'external_platform_asserted' : 'local_password',
        failed ? 'failed' : 'issued', failed ? 'credential_rejected' : null, failed ? null : 'b'.repeat(64),
        state === 'expired' ? '10 minutes' : '1 second'])
      if (state === 'consumed') await q(`UPDATE security_action_challenges SET status = 'consumed', consumed_at = now() WHERE id = $1`, [id])
      if (state === 'superseded') await q(`UPDATE security_action_challenges SET status = 'superseded', superseded_at = now() WHERE id = $1`, [id])
    }

    it('refuses while a DingTalk todo mirror can still need the connection, and deletes nothing', async () => {
      const seeded = await seed()
      await todoMirror(seeded.integrationId, 'created')
      const answer = await discard(seeded.sourceId, seeded.revision)
      expect(answer.status).toBe(409)
      expect(codeOf(answer)).toBe('DIRECTORY_SOURCE_REFERENCED')
      expect(referencesOf(answer)).toEqual([{ table: 'public.dingtalk_todo_mirrors', constraints: [], columns: ['integration_id'], count: 1 }])
      expect(await connectionExists(seeded.integrationId)).toBe(true)
      expect(await source(seeded.sourceId)).toBeTruthy()
    })

    it('counts a todo mirror row by its state: open or requeueable rows block, finished rows stay behind', async () => {
      const seeded = await seed()
      for (const status of ['pending', 'sending', 'created', 'completing']) await todoMirror(seeded.integrationId, status)
      // Failed, definitely not delivered, todo exists: the operator requeue sends it back to `completing`.
      await todoMirror(seeded.integrationId, 'failed', { redeliverySafe: true })
      const [{ n: open }] = await q('SELECT count(*)::int AS n FROM dingtalk_todo_mirrors WHERE integration_id = $1', [seeded.integrationId])
      const openIds = (await q('SELECT id FROM dingtalk_todo_mirrors WHERE integration_id = $1', [seeded.integrationId])).map((row) => row.id)
      for (const status of ['completed', 'superseded', 'skipped', 'outcome_unknown']) await todoMirror(seeded.integrationId, status, { redeliverySafe: true })
      // Failed for good (never requeued), and failed with no todo (a requeue creates afresh and resolves the connection then).
      await todoMirror(seeded.integrationId, 'failed', { redeliverySafe: false })
      await todoMirror(seeded.integrationId, 'failed', { redeliverySafe: true, taskId: null })
      const refused = await discard(seeded.sourceId, seeded.revision)
      expect(codeOf(refused)).toBe('DIRECTORY_SOURCE_REFERENCED')
      expect(open).toBe(5)
      expect(referencesOf(refused)).toEqual([expect.objectContaining({ table: 'public.dingtalk_todo_mirrors', count: 5 })])
      await q('DELETE FROM dingtalk_todo_mirrors WHERE id = ANY($1::uuid[])', [openIds])
      expect((await discard(seeded.sourceId, seeded.revision)).status).toBe(200)
      expect(await q('SELECT count(*)::int AS n FROM dingtalk_todo_mirrors WHERE integration_id = $1', [seeded.integrationId])).toEqual([{ n: 6 }])
    })

    it('refuses while an unexpired security proof names the connection in either column, one row counted once', async () => {
      const seeded = await seed()
      await proof({ connectionId: seeded.integrationId }, 'live')
      await proof({ methodConnectionId: seeded.integrationId }, 'live')
      await proof({ connectionId: seeded.integrationId, methodConnectionId: seeded.integrationId }, 'live')
      const answer = await discard(seeded.sourceId, seeded.revision)
      expect(codeOf(answer)).toBe('DIRECTORY_SOURCE_REFERENCED')
      expect(referencesOf(answer)).toEqual([
        { table: 'public.security_action_challenges', constraints: [], columns: ['connection_id', 'method_connection_id'], count: 3 },
      ])
      expect(await connectionExists(seeded.integrationId)).toBe(true)
    })

    it('does not count spent or expired security proofs', async () => {
      const seeded = await seed()
      for (const state of ['expired', 'consumed', 'superseded', 'failed'] as const) await proof({ connectionId: seeded.integrationId }, state)
      expect((await discard(seeded.sourceId, seeded.revision)).status).toBe(200)
    })

    it('discards past journal rows, which keep the deleted connection id', async () => {
      const seeded = await seed()
      await q(`INSERT INTO directory_integration_capability_history (integration_id, bound_provider, revision, actor_id, changed, directory_enabled, login_enabled, notification_enabled)
        VALUES ($1, 'dingtalk', 1, 'test', ARRAY['directory'], true, false, false)`, [seeded.integrationId])
      await q(`INSERT INTO org_directory_source_shadow_log (rule, org_id, provider, tenant_key, integration_id, detail)
        VALUES ('test', 'o', 'dingtalk', 'x', $1, 'synthetic')`, [seeded.integrationId])
      expect((await discard(seeded.sourceId, seeded.revision)).status).toBe(200)
      expect(await connectionExists(seeded.integrationId)).toBe(false)
      for (const table of ['directory_integration_capability_history', 'org_directory_source_shadow_log']) {
        expect(await q(`SELECT count(*)::int AS n FROM ${table} WHERE integration_id = $1`, [seeded.integrationId]), table).toEqual([{ n: 1 }])
      }
    })

    it('every blocking entry of the list is a uuid column whose condition the migrated table accepts', async () => {
      const listed = Object.entries(sources!.DISCARD_SOFT_REFERENCES)
        .flatMap(([table, columns]) => Object.entries(columns).map(([column, entry]) => ({ table, column, entry })))
      for (const { table, column, entry } of listed) {
        if (entry.blocksWhile === null) continue
        const key = `${table}.${column}`
        expect(await q(`SELECT udt_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`, [table, column]), key)
          .toEqual([{ udt_name: 'uuid' }])
        await q(`SELECT 1 FROM public.${table} c WHERE ${entry.blocksWhile} LIMIT 1`)
      }
    })
  })

  describe('named two-session cases', () => {
    it('two organizations bind one enterprise at the same time in enforcing mode: exactly one wins, the other is told DIRECTORY_CORP_BOUND_ELSEWHERE', async () => {
      await setMode('enforcing')
      const corp = `corp-race-${uid()}`
      const [orgA, orgB] = [`o-${uid()}`, `o-${uid()}`]
      const a = await client()
      const b = await client()
      try {
        await a.query('BEGIN')
        await b.query('BEGIN')
        await seedDirectorySource((sql, params) => a.query(sql, params), orgA, corp)
        const second = seedDirectorySource((sql, params) => b.query(sql, params), orgB, corp.toUpperCase()).then(() => null, (e: PgError) => e)
        await waitForLockWait()
        await a.query('COMMIT')
        const error = await second
        await b.query('ROLLBACK')
        expect(error?.code).toBe('23505')
        expect(await mapped(error, { orgId: orgB, provider: 'dingtalk', tenantKey: corp.toUpperCase() })).toBe('DIRECTORY_CORP_BOUND_ELSEWHERE')
        expect(await q('SELECT org_id FROM org_directory_sources WHERE lower(tenant_key) = lower($1)', [corp])).toEqual([{ org_id: orgA }])
      } finally {
        await a.end(); await b.end()
        await setMode('shadow')
      }
    })

    it('unbind, then a manual sync that was waiting on the unbind\'s lock: the sync is refused with DIRECTORY_SOURCE_UNBOUND and writes no run', async () => {
      const seeded = await seedDirectorySource(fq, `o-${uid()}`, `corp-${uid()}`)
      await retireConnectionsForTest(fq, seeded.sourceId)
      const holder = await client()
      try {
        await holder.query('BEGIN')
        await holder.query(`UPDATE org_directory_sources SET state = 'unbound', slot = NULL, updated_by = 'test' WHERE id = $1`, [seeded.sourceId])
        const started = sync(seeded.integrationId)
        await waitForLockWait()
        await holder.query('COMMIT')
        const answer = await started
        expect(answer.status).toBe(409)
        expect(codeOf(answer)).toBe('DIRECTORY_SOURCE_UNBOUND')
        expect(await runsOf(seeded.integrationId)).toBe(0)
      } finally {
        await holder.end()
      }
    })
  })

  describe('discard removes the schedule jobs of the deleted connections (real scheduler module, in-process jobs)', () => {
    it('after a committed discard the jobs are gone; a refused discard keeps them', async () => {
      const { startDirectorySyncScheduler, stopDirectorySyncScheduler } = await import('../../src/directory/directory-sync-scheduler')
      const jobs = new Map<string, { options?: Row }>()
      const fake = {
        schedule: async (name: string, _cron: string, _handler: unknown, options?: Row) => { jobs.set(name, { options }) },
        reschedule: async () => undefined,
        unschedule: async (name: string) => { jobs.delete(name) },
        getJob: async (name: string) => jobs.get(name) ?? null,
        destroy: () => { jobs.clear() },
      }
      await startDirectorySyncScheduler({ scheduler: fake as never })
      try {
        const org = await registerOrg(`o-${uid()}`)
        const kept = await create(`corp-${uid()}`, { orgId: org, syncEnabled: true, scheduleCron: '0 3 * * *' })
        expect(kept.status).toBe(200)
        const keptId = (kept.body.data as { integration: { id: string } }).integration.id
        expect(jobs.has(`directory-sync:${keptId}`)).toBe(true)
        const [keptSource] = await q('SELECT id, revision FROM org_directory_sources WHERE org_id = $1', [org])
        // Refused (an account refers to the connection): the transaction rolls back and the job stays.
        await account(keptId, String((await q('SELECT corp_id FROM directory_integrations WHERE id = $1', [keptId]))[0].corp_id))
        expect(codeOf(await discard(String(keptSource.id), Number(keptSource.revision)))).toBe('DIRECTORY_SOURCE_REFERENCED')
        expect(jobs.has(`directory-sync:${keptId}`)).toBe(true)
        await q('DELETE FROM directory_accounts WHERE integration_id = $1', [keptId])
        // Committed: the connection and its job are gone.
        const done = await discard(String(keptSource.id), Number(keptSource.revision))
        expect(done.status).toBe(200)
        expect(done.body.data?.connectionIds).toEqual([keptId])
        expect(jobs.has(`directory-sync:${keptId}`)).toBe(false)
      } finally {
        await stopDirectorySyncScheduler()
      }
    })
  })

  describe('the switch command locks the switch rows before it reads them (B.0)', () => {
    it('a switch that waits for a concurrent change of the row reads the committed mode after it: changed false, no second revision', async () => {
      expect(await directorySourcesMode(fq)).toBe('shadow')
      const holder = await client()
      try {
        await holder.query('BEGIN')
        const [held] = (await holder.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule = 'directory_sources'
          RETURNING revision`)).rows
        const waiting = enforce('enforcing')
        await waitForLockWait()
        await holder.query('COMMIT')
        const answer = await waiting
        // Read under the lock, after the commit: the mode already is enforcing. Read without it, the command would see the
        // old `shadow`, write, and report a change that did not happen.
        expect(answer.status).toBe(200)
        expect(answer.body.data).toMatchObject({ mode: 'enforcing', changed: false, revision: Number(held.revision) })
        expect(await ruleRevision()).toBe(Number(held.revision))
      } finally {
        await holder.end()
      }
      expect((await enforce('shadow')).status).toBe(200)
    })
  })

  describe('relaxing while isolation is enforced (MO-A2a oir_isolation_depends)', () => {
    it('answers 409 DIRECTORY_SOURCES_ISOLATION_DEPENDS and leaves the switch and its revision as they were', async () => {
      expect((await enforce('enforcing')).status).toBe(200)
      // Isolation is put to enforcing with the table's triggers bypassed (its own guards need a closed registry and a
      // clean evidence ledger, which this file does not build); the dependency trigger on the switch row is what is tested.
      const setIsolation = async (mode: string) => {
        const c = await client()
        try {
          await c.query(`SET session_replication_role = replica`)
          await c.query(`UPDATE org_isolation_rules SET mode = $1, changed_by = 'test' WHERE rule = 'isolation'`, [mode])
        } finally {
          await c.end()
        }
      }
      await setIsolation('enforcing')
      try {
        const revision = await ruleRevision()
        const refused = await enforce('shadow')
        expect(refused.status).toBe(409)
        expect(codeOf(refused)).toBe('DIRECTORY_SOURCES_ISOLATION_DEPENDS')
        expect(await directorySourcesMode(fq)).toBe('enforcing')
        expect(await ruleRevision()).toBe(revision)
      } finally {
        await setIsolation('shadow')
      }
    })
  })

  describe('the latch (E14, E14b) — last: latches the scratch database', () => {
    it('once multi-organization data is latched, enforcing cannot return to shadow: 409 DIRECTORY_SOURCES_LATCHED', async () => {
      expect((await enforce('enforcing')).status).toBe(200)
      await q(`INSERT INTO org_isolation_rules (rule, mode, changed_by) VALUES ('multi_org_data', 'latched', 'test')
        ON CONFLICT (rule) DO UPDATE SET mode = 'latched', changed_by = 'test'`)
      const back = await enforce('shadow')
      expect(back.status).toBe(409)
      expect(codeOf(back)).toBe('DIRECTORY_SOURCES_LATCHED')
      expect(await directorySourcesMode(fq)).toBe('enforcing')
    })
  })

  /** Waits until some backend of the scratch database waits on a lock (a deterministic interleave, not a sleep). */
  async function waitForLockWait(): Promise<void> {
    for (let i = 0; i < 200; i += 1) {
      const [row] = await q(`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)
      if (Number(row.n) > 0) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error('no session started waiting on a lock')
  }
})
