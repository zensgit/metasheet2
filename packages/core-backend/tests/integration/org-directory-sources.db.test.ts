/**
 * MO-A1a (ADR v5 B.0 + B.2) on real tables: directory sources in shadow mode.
 *
 * Runs in its own scratch database, created from DATABASE_URL's server and migrated with the production
 * `db:migrate` (all migrations), so readiness counts and the switch guard see exactly the rows this file writes.
 * Groups:
 *   - switch table: one-way rows, no removal, missing rule refused;
 *   - shadow group (probe p1 T1-T14 replayed on real tables): today's legal writes pass, what enforcing mode would
 *     refuse goes to the shadow log, runs pin their source, history is kept;
 *   - the switch guard (T14) and the readiness report read the same four blockers;
 *   - named two-session cases: unbind vs manual sync start, two connections of one enterprise starting together,
 *     reclaim vs an insert of the same triple;
 *   - backfill of the seven shapes through the migration's own down/up, and when down is refused.
 * Later slices share the switch table and hold the sources to the organization registry (MO-A2a): this file asserts
 * only its own switch row, registers an organization before writing a source row directly, and rolls MO-A2a back
 * first where it rolls MO-A1a back.
 */
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { Kysely, PostgresDialect } from 'kysely'
import { Client, Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as migration from '../../src/db/migrations/zzzz20261211120100_org_directory_sources'
import * as registry from '../../src/db/migrations/zzzz20261217100000_org_registry'
import { listDirectorySourcesSnapshot, readDirectorySourcesReadinessSnapshot } from '../../src/org/readiness'
import { assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome } from '../helpers/scratch-database'

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('org-directory-sources.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip

const backendDir = path.resolve(__dirname, '../..')
const scratchName = `ms2_ods_${randomUUID().replace(/-/g, '').slice(0, 12)}`
const uid = () => randomUUID().slice(0, 8)

type Row = Record<string, unknown>
type PgError = { code?: string; constraint?: string }

suite('MO-A1a directory sources on real tables (shadow mode)', () => {
  let admin: Pool
  let pool: Pool
  let url: string
  const q = async (sql: string, params?: unknown[]): Promise<Row[]> => (await pool.query(sql, params)).rows

  async function refused(run: Promise<unknown>, constraint: string, code?: string): Promise<void> {
    const error = await run.then(() => null, (failure: PgError) => failure)
    expect(error, `expected ${constraint}`).not.toBeNull()
    expect(error?.constraint).toBe(constraint)
    if (code) expect(error?.code).toBe(code)
  }

  async function connection(org: string, corp: string, options: { provider?: string; status?: string; sync?: boolean; client?: { query: Pool['query'] } } = {}): Promise<string> {
    const runner = options.client ?? pool
    const result = await runner.query(
      `INSERT INTO directory_integrations (org_id, provider, name, corp_id, status, sync_enabled)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [org, options.provider ?? 'dingtalk', `conn-${uid()}`, corp, options.status ?? 'active', options.sync ?? false],
    )
    return String(result.rows[0].id)
  }

  async function account(integrationId: string, corp: string): Promise<void> {
    const key = `u-${uid()}`
    await pool.query(
      `INSERT INTO directory_accounts (integration_id, provider, corp_id, external_user_id, external_key, name)
       VALUES ($1, 'dingtalk', $2, $3, $3, 'synthetic')`, [integrationId, corp, key])
  }

  const sources = (org: string) => q(
    `SELECT provider, tenant_key, state, slot, tenant_claim, first_synced_at IS NOT NULL AS synced, created_by
       FROM org_directory_sources WHERE org_id = $1 ORDER BY provider, slot NULLS LAST, tenant_key`, [org])
  const notes = (org: string) => q(
    `SELECT rule, tenant_key, detail FROM org_directory_source_shadow_log WHERE org_id = $1 ORDER BY id`, [org])

  beforeAll(async () => {
    assertSafeScratchDatabaseName(scratchName)
    admin = new Pool({ connectionString: baseUrl, max: 2 })
    await admin.query(`CREATE DATABASE ${scratchName}`)
    const parsed = new URL(baseUrl!)
    parsed.pathname = `/${scratchName}`
    url = parsed.toString()
    // The production migration path, all migrations (no exclusions), as a release would run it.
    const env = { ...process.env, DATABASE_URL: url }
    delete env.MIGRATION_EXCLUDE
    const migrate = spawnSync('pnpm', ['run', '--silent', 'db:migrate'], { cwd: backendDir, env, encoding: 'utf8', timeout: 240_000 })
    if (migrate.status !== 0) throw new Error(`scratch migration failed: ${migrate.stderr.slice(-2000)}`)
    pool = new Pool({ connectionString: url, max: 6 })
  }, 300_000)

  afterAll(async () => {
    await pool?.end()
    if (admin) {
      console.info(formatScratchDropOutcome('org-directory-sources', await dropScratchDatabase(admin, scratchName)))
      await admin.end()
    }
  }, 60_000)

  describe('the switch table (B.0)', () => {
    it('starts with directory_sources in shadow at revision 1', async () => {
      expect(await q(`SELECT rule, mode, revision, changed_by FROM org_isolation_rules WHERE rule = 'directory_sources'`))
        .toEqual([{ rule: 'directory_sources', mode: 'shadow', revision: '1', changed_by: 'migration:mo-a1a' }])
    })

    it('refuses removing, truncating or renaming a rule, and a rule that has no row', async () => {
      await refused(pool.query(`DELETE FROM org_isolation_rules WHERE rule = 'directory_sources'`), 'org_isolation_rules_no_removal', '23514')
      await refused(pool.query('TRUNCATE org_isolation_rules'), 'org_isolation_rules_no_removal', '23514')
      await refused(pool.query(`UPDATE org_isolation_rules SET rule = 'isolation' WHERE rule = 'directory_sources'`), 'oir_rule_immutable', '23514')
      await refused(pool.query(`SELECT mo.mo_rule_mode('no_such_rule')`), 'oir_missing', '23514')
      await refused(pool.query(`INSERT INTO org_isolation_rules (rule, mode, changed_by) VALUES ('directory_sources', 'enforcing', 'x')`), 'org_isolation_rules_pkey', '23505')
      await refused(pool.query(`INSERT INTO org_isolation_rules (rule, mode, changed_by) VALUES ('registry', 'shadow', 'x')`), 'oir_rule_mode', '23514')
    })
  })

  describe('switch guard and readiness on the clean database (T14)', () => {
    it('reports ready with every blocker at zero, and the guard accepts shadow -> enforcing', async () => {
      const report = await readDirectorySourcesReadinessSnapshot(handler => withClient(handler))
      expect(report).toMatchObject({
        mode: 'shadow', ready: true,
        blockers: { enterpriseInSeveralOrganizations: 0, emptyEnterpriseKey: 0, severalSyncConnections: 0, accountsSplitAcrossConnections: 0 },
      })
      await inTransaction(async client => {
        const switched = await client.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test'
          WHERE rule = 'directory_sources' RETURNING mode, revision`)
        expect(switched.rows).toEqual([{ mode: 'enforcing', revision: '2' }])
      })
    })

    it('refuses the switch on each blocker, and the report counts the same rows', async () => {
      const blockers: Array<[string, (client: Client) => Promise<void>, keyof Awaited<ReturnType<typeof readDirectorySourcesReadinessSnapshot>>['blockers']]> = [
        ['oir_sources_tenant_conflict', async client => {
          await connection(`o-${uid()}`, 'corp-shared', { client }); await connection(`o-${uid()}`, 'corp-shared', { client })
        }, 'enterpriseInSeveralOrganizations'],
        ['oir_sources_empty_key', async client => {
          const org = await registered(client, `o-${uid()}`)
          await client.query(`INSERT INTO org_directory_sources (org_id, provider, tenant_key, slot, created_by, updated_by)
            VALUES ($1, 'dingtalk', '  ', 0, 'test', 'test')`, [org])
        }, 'emptyEnterpriseKey'],
        ['oir_sources_sync_split', async client => {
          const org = `o-${uid()}`; await connection(org, 'corp-split', { client, sync: true }); await connection(org, 'corp-split', { client, sync: true })
        }, 'severalSyncConnections'],
        ['oir_sources_owner_split', async client => {
          const org = `o-${uid()}`; const a = await connection(org, 'corp-own', { client }); const b = await connection(org, 'corp-own', { client })
          for (const id of [a, b]) await client.query(`INSERT INTO directory_accounts (integration_id, provider, corp_id, external_user_id, external_key, name)
            VALUES ($1, 'dingtalk', 'corp-own', $2, $2, 'synthetic')`, [id, `u-${uid()}`])
        }, 'accountsSplitAcrossConnections'],
      ]
      for (const [constraint, seed, blocker] of blockers) {
        await inTransaction(async client => {
          await seed(client)
          const report = await readDirectorySourcesReadinessSnapshotOn(client)
          expect(report.ready, constraint).toBe(false)
          expect(report.blockers[blocker], constraint).toBe(1)
          await refused(client.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule = 'directory_sources'`), constraint, '23514')
        })
      }
    })

    // Attack round: a synced connection whose enterprise key or provider changes only in case. Its earlier spelling has
    // history and stays; the new spelling is a row of its own and takes the next claim number (claim numbers stay unique
    // per case-folded enterprise). No other organization holds the enterprise, so nothing may block the switch.
    it('a case-only rewrite of a synced connection is not another organization: ready, and the switch goes through', async () => {
      await inTransaction(async c => {
        await rewriteSyncedInCase(c)
        const report = await readDirectorySourcesReadinessSnapshotOn(c)
        expect(report.blockers.enterpriseInSeveralOrganizations).toBe(0)
        expect(report.organizationsWithSeveralEnterprises).toBe(0)
        expect(report.ready).toBe(true)
        const switched = await c.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test'
          WHERE rule = 'directory_sources' RETURNING mode`)
        expect(switched.rows).toEqual([{ mode: 'enforcing' }])
      })
    })

    it('another organization taking that enterprise is still one conflict, and the switch is refused', async () => {
      await inTransaction(async c => {
        const { corp } = await rewriteSyncedInCase(c)
        await connection(`o-${uid()}`, corp, { client: c })
        const report = await readDirectorySourcesReadinessSnapshotOn(c)
        expect(report.blockers.enterpriseInSeveralOrganizations).toBe(1)
        await refused(c.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule = 'directory_sources'`), 'oir_sources_tenant_conflict', '23514')
      })
    })
  })

  // Mutation round (review): the enforcing branches, the row-shape constraints and the switch table's one-way and latch
  // rules. Each case runs in its own rolled-back transaction on the still clean database, so the guard lets the switch
  // to enforcing through and later groups start from the same state.
  describe('enforcing mode refuses what shadow mode only notes (MO-A1b switches it on; the database already enforces)', () => {
    const enforce = (c: Client) => c.query(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule = 'directory_sources'`)
    const insertSource = (c: Client, org: string, key: string, extra: { state?: string; slot?: number | null; claim?: number } = {}) => c.query(
      `INSERT INTO org_directory_sources (org_id, provider, tenant_key, state, slot, tenant_claim, created_by, updated_by)
       VALUES ($1, 'dingtalk', $2, $3, $4, $5, 'test', 'test')`,
      [org, key, extra.state ?? 'bound', extra.slot === undefined ? 0 : extra.slot, extra.claim ?? 0])

    it('refuses a bound source whose enterprise another organization holds (claim above 0)', async () => {
      await inTransaction(async c => {
        await enforce(c)
        await refused(insertSource(c, `o-${uid()}`, `corp-${uid()}`, { claim: 1 }), 'ods_tenant_one_org', '23505')
      })
    })

    it('refuses a second live source of one provider in one organization', async () => {
      await inTransaction(async c => {
        await enforce(c)
        const org = `o-${uid()}`
        await connection(org, `corp-${uid()}`, { client: c })
        await refused(insertSource(c, org, `corp-${uid()}`, { slot: 1 }), 'ods_one_live_source', '23505')
      })
    })

    it('refuses a second spelling of an enterprise the organization holds: key (second live source), provider (claim index)', async () => {
      const org = `o-${uid()}`, corp = `Ding${uid()}`
      await inTransaction(async c => {
        await enforce(c)
        await connection(org, corp, { client: c })
        await refused(connection(org, corp.toLowerCase(), { client: c }), 'ods_one_live_source', '23505')
      })
      await inTransaction(async c => {
        await enforce(c)
        await connection(org, corp, { client: c })
        await refused(connection(org, corp, { client: c, provider: 'DingTalk' }), 'ods_tenant_claim', '23505')
      })
    })

    it('refuses a source with an empty enterprise key', async () => {
      await inTransaction(async c => {
        await enforce(c)
        await refused(insertSource(c, `o-${uid()}`, '   '), 'ods_empty_key', '23514')
      })
    })

    it('refuses an unbound source that still carries a claim number', async () => {
      await inTransaction(async c => {
        await enforce(c)
        await refused(insertSource(c, `o-${uid()}`, `corp-${uid()}`, { state: 'unbound', slot: null, claim: 1 }), 'ods_tenant_one_org', '23505')
      })
    })

    it('refuses a second sync-enabled connection of one enterprise, and notes nothing', async () => {
      await inTransaction(async c => {
        await enforce(c)
        const org = `o-${uid()}`, corp = `corp-${uid()}`
        await connection(org, corp, { client: c, sync: true })
        await refused(connection(org, corp, { client: c, sync: true }), 'di_one_sync_connection', '23505')
      })
    })

    it('refuses rewriting a connection\'s source triple in place', async () => {
      await inTransaction(async c => {
        await enforce(c)
        const id = await connection(`o-${uid()}`, `corp-${uid()}`, { client: c })
        await refused(c.query(`UPDATE directory_integrations SET corp_id = $2 WHERE id = $1`, [id, `corp-${uid()}`]), 'di_triple_immutable', '23514')
      })
    })

    it('refuses claiming a run while another connection of the enterprise owns its accounts', async () => {
      await inTransaction(async c => {
        await enforce(c)
        const org = `o-${uid()}`, corp = `corp-${uid()}`
        const owner = await connection(org, corp, { client: c })
        await c.query(`INSERT INTO directory_accounts (integration_id, provider, corp_id, external_user_id, external_key, name)
          VALUES ($1, 'dingtalk', $2, $3, $3, 'synthetic')`, [owner, corp, `u-${uid()}`])
        const other = await connection(org, corp, { client: c })
        await refused(c.query('INSERT INTO directory_sync_runs (integration_id) VALUES ($1)', [other]), 'ods_one_sync_connection', '23505')
      })
    })

    it('refuses down once the switch has left shadow', async () => {
      await inTransaction(async c => {
        await enforce(c)
        await expect(migration.down(kysely(c))).rejects.toMatchObject({ code: '55000' })
      })
    })

    it('refuses relaxing a rule back to shadow once multi-organization data is latched', async () => {
      await inTransaction(async c => {
        await enforce(c)
        await upsertRule(c, 'multi_org_data', 'latched')
        await refused(c.query(`UPDATE org_isolation_rules SET mode = 'shadow' WHERE rule = 'directory_sources'`), 'oir_latched', '23514')
      })
    })

    it('keeps one-way rules one-way (closed, latched, per_org, multi)', async () => {
      for (const [rule, from, to] of [['registry', 'closed', 'open'], ['multi_org_data', 'latched', 'absent'], ['grant_scope', 'per_org', 'global'], ['single_home', 'multi', 'enforcing']]) {
        await inTransaction(async c => {
          await upsertRule(c, rule, from)
          await refused(c.query(`UPDATE org_isolation_rules SET mode = $2 WHERE rule = $1`, [rule, to]), 'oir_one_way', '23514')
        })
      }
    })

    it('enforces the row shapes of a source in either mode', async () => {
      const cases: Array<[string, { state?: string; slot?: number | null; claim?: number }]> = [
        ['ods_slot_shape', { state: 'bound', slot: null }],
        ['ods_slot_shape', { state: 'unbound', slot: 0 }],
        ['ods_claim_shape', { claim: -1 }],
      ]
      for (const [constraint, extra] of cases) {
        // The organization is registered: MO-A2a refuses a bound source of an unknown one before any check runs.
        await inTransaction(async c => { await refused(insertSource(c, await registered(c, `o-${uid()}`), `corp-${uid()}`, extra), constraint, '23514') })
      }
      // A state other than bound / unbound: ods_state_chk names it, and ods_slot_shape (CASE ... ELSE false) refuses it
      // as well — PostgreSQL reports whichever check it evaluates first, so either name is the same refusal.
      await inTransaction(async c => {
        const error = await insertSource(c, await registered(c, `o-${uid()}`), `corp-${uid()}`, { state: 'closed', slot: null }).then(() => null, (e: PgError) => e)
        expect(error?.code).toBe('23514')
        expect(['ods_state_chk', 'ods_slot_shape']).toContain(error?.constraint)
      })
    })
  })

  describe('readiness report content', () => {
    it('lists the shadow log as a count per rule and serializes no enterprise, organization or detail', async () => {
      await inTransaction(async c => {
        const org = `o-leak-${uid()}`, corp = `corp-leak-${uid()}`
        await connection(org, corp, { client: c })
        await connection(org, `${corp}-second`, { client: c })
        const report = await readDirectorySourcesReadinessSnapshotOn(c)
        expect(report.shadowLog).toEqual([{ rule: 'ods_one_live_source', count: 1 }])
        expect(Object.keys(report).sort()).toEqual(['blockers', 'mode', 'neverSyncedSources', 'organizationsWithSeveralEnterprises',
          'ready', 'shadowLog', 'sources', 'unfinishedEnterpriseTransfers'])
        for (const item of report.shadowLog) expect(Object.keys(item).sort()).toEqual(['count', 'rule'])
        const text = JSON.stringify(report)
        for (const leaked of [org, corp, 'slot 1', 'detail', 'tenant', 'org_id']) expect(text).not.toContain(leaked)
      })
    })
  })

  describe('shadow group: today\'s legal writes pass (p1 T1-T13 on real tables)', () => {
    it('T1: a new connection gets a bound source in slot 0 with claim 0, and no shadow note', async () => {
      const org = `o-${uid()}`
      await connection(org, 'corp-t1')
      expect(await sources(org)).toEqual([{ provider: 'dingtalk', tenant_key: 'corp-t1', state: 'bound', slot: 0, tenant_claim: 0, synced: false, created_by: 'system:auto' }])
      expect(await notes(org)).toEqual([])
    })

    it('T4: a second enterprise of one organization takes the next slot and is noted', async () => {
      const org = `o-${uid()}`
      await connection(org, 'corp-t4a'); await connection(org, 'corp-t4b')
      expect((await sources(org)).map(s => [s.tenant_key, s.slot, s.tenant_claim])).toEqual([['corp-t4a', 0, 0], ['corp-t4b', 1, 0]])
      expect(await notes(org)).toEqual([{ rule: 'ods_one_live_source', tenant_key: 'corp-t4b', detail: 'slot 1' }])
    })

    it('T5: the same enterprise in a second organization takes claim 1 and is noted, case-folded', async () => {
      const a = `o-${uid()}`, b = `o-${uid()}`, c = `o-${uid()}`, corp = `Corp-${uid()}`
      await connection(a, corp); await connection(b, corp); await connection(c, corp.toLowerCase())
      expect((await sources(b))[0]).toMatchObject({ slot: 0, tenant_claim: 1 })
      expect((await sources(c))[0]).toMatchObject({ slot: 0, tenant_claim: 2 })
      expect(await notes(b)).toEqual([{ rule: 'ods_tenant_one_org', tenant_key: corp, detail: 'claim 1' }])
    })

    it('T7: rewriting the triple in place follows the repair: new source, unsynced old one reclaimed, noted', async () => {
      const org = `o-${uid()}`
      const id = await connection(org, 'corp-t7-old')
      await pool.query(`UPDATE directory_integrations SET corp_id = 'corp-t7-new' WHERE id = $1`, [id])
      expect((await sources(org)).map(s => [s.tenant_key, s.slot])).toEqual([['corp-t7-new', 0]])
      expect(await notes(org)).toEqual([{ rule: 'di_triple_immutable', tenant_key: 'corp-t7-new', detail: 'rewritten in place' }])
    })

    it('T7b: a name-only update leaves no ghost source and no note', async () => {
      const org = `o-${uid()}`
      const id = await connection(org, 'corp-t7b')
      await pool.query(`UPDATE directory_integrations SET name = $2, status = 'active' WHERE id = $1`, [id, `renamed-${uid()}`])
      expect((await sources(org)).map(s => s.tenant_key)).toEqual(['corp-t7b'])
      expect(await notes(org)).toEqual([])
    })

    // Attack round: what a case-only rewrite of a synced connection leaves behind. Enforcing refuses the rewrite itself
    // (di_triple_immutable), so shadow mode notes it once; the earlier spelling is no other organization and no other source.
    it('T7c: a case-only rewrite of a synced enterprise key is noted once, as a rewrite, not as another organization', async () => {
      const org = `o-${uid()}`, corp = `Ding${uid()}`
      const id = await syncedConnection(pool, org, corp)
      await pool.query(`UPDATE directory_integrations SET corp_id = $2 WHERE id = $1`, [id, corp.toLowerCase()])
      expect((await sources(org)).map(s => [s.tenant_key, s.slot, s.tenant_claim, s.synced]))
        .toEqual([[corp, 0, 0, true], [corp.toLowerCase(), 1, 1, false]])
      expect(await notes(org)).toEqual([{ rule: 'di_triple_immutable', tenant_key: corp.toLowerCase(), detail: 'rewritten in place' }])
    })

    it('T7d: a case-only rewrite of a synced provider is noted once, as a rewrite, not as another organization', async () => {
      const org = `o-${uid()}`, corp = `corp-${uid()}`
      const id = await syncedConnection(pool, org, corp)
      await pool.query(`UPDATE directory_integrations SET provider = 'DingTalk' WHERE id = $1`, [id])
      const rows = (await sources(org)).map(s => [s.provider, s.slot, s.tenant_claim, s.synced]).sort((x, y) => (String(x[0]) < String(y[0]) ? -1 : 1))
      expect(rows).toEqual([['DingTalk', 0, 1, false], ['dingtalk', 0, 0, true]])
      expect(await notes(org)).toEqual([{ rule: 'di_triple_immutable', tenant_key: corp, detail: 'rewritten in place' }])
    })

    it('T5b: a new connection spelling an enterprise its organization holds is noted as enforcing refuses it, never as another organization', async () => {
      const keyOrg = `o-${uid()}`, providerOrg = `o-${uid()}`, corp = `Ding${uid()}`, other = `Ding${uid()}`
      await connection(keyOrg, corp); await connection(keyOrg, corp.toLowerCase())
      expect(await notes(keyOrg)).toEqual([{ rule: 'ods_one_live_source', tenant_key: corp.toLowerCase(), detail: 'slot 1' }])
      await connection(providerOrg, other); await connection(providerOrg, other, { provider: 'DingTalk' })
      expect(await notes(providerOrg)).toEqual([{ rule: 'ods_tenant_claim', tenant_key: other, detail: 'claim 1, same organization' }])
    })

    // Attack round: an empty enterprise key passes in shadow mode and is noted, as enforcing refuses it (ods_empty_key).
    it('notes an empty enterprise key, from a connection and from a direct write', async () => {
      await inTransaction(async c => {
        const direct = await registered(c, `o-${uid()}`), viaConnection = `o-${uid()}`
        const logged = async (org: string) => (await c.query(
          `SELECT rule, tenant_key, detail FROM org_directory_source_shadow_log WHERE org_id = $1 ORDER BY id`, [org])).rows
        await c.query(`INSERT INTO org_directory_sources (org_id, provider, tenant_key, slot, created_by, updated_by)
          VALUES ($1, 'dingtalk', '   ', 0, 'test', 'test')`, [direct])
        expect(await logged(direct)).toEqual([{ rule: 'ods_empty_key', tenant_key: '   ', detail: 'empty enterprise key' }])
        await c.query('ALTER TABLE directory_integrations DROP CONSTRAINT directory_integrations_corp_id_canonical')
        await connection(viaConnection, '', { client: c })
        expect(await logged(viaConnection)).toEqual([{ rule: 'ods_empty_key', tenant_key: '', detail: 'empty enterprise key' }])
      })
    })

    it('T8/T8c: a run that writes only its connection id is pinned; completion records first sync once', async () => {
      const org = `o-${uid()}`
      const id = await connection(org, 'corp-t8')
      const run = (await q(`INSERT INTO directory_sync_runs (integration_id) VALUES ($1)
        RETURNING id, source_org_id, source_provider, source_tenant_key, source_run_live`, [id]))[0]
      expect(run).toMatchObject({ source_org_id: org, source_provider: 'dingtalk', source_tenant_key: 'corp-t8', source_run_live: true })
      await pool.query(`UPDATE directory_sync_runs SET status = 'completed', finished_at = now() WHERE id = $1`, [run.id])
      const first = (await q(`SELECT first_synced_at FROM org_directory_sources WHERE org_id = $1`, [org]))[0].first_synced_at
      expect(first).not.toBeNull()
      const second = (await q(`INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'completed') RETURNING source_run_live`, [id]))[0]
      expect(second.source_run_live).toBeNull()
      expect((await q(`SELECT first_synced_at FROM org_directory_sources WHERE org_id = $1`, [org]))[0].first_synced_at).toEqual(first)
      await refused(pool.query(`UPDATE org_directory_sources SET first_synced_at = now() + interval '1 day' WHERE org_id = $1`, [org]), 'ods_first_synced_once', '23514')
      await refused(pool.query(`UPDATE directory_sync_runs SET source_org_id = 'elsewhere' WHERE id = $1`, [run.id]), 'dsr_source_fixed', '23514')
    })

    it('T9/T9b: an unsynced source goes with its last connection; a synced one and a local anchor are kept', async () => {
      const org = `o-${uid()}`
      const fresh = await connection(org, 'corp-t9')
      await pool.query('DELETE FROM directory_integrations WHERE id = $1', [fresh])
      expect(await sources(org)).toEqual([])

      const synced = await connection(org, 'corp-t9b')
      await pool.query(`INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'completed')`, [synced])
      await pool.query('DELETE FROM directory_integrations WHERE id = $1', [synced])
      expect((await sources(org)).map(s => [s.tenant_key, s.synced])).toEqual([['corp-t9b', true]])
      await refused(pool.query(`DELETE FROM org_directory_sources WHERE org_id = $1`, [org]), 'ods_history_kept', '23514')

      const localOrg = `o-${uid()}`
      const local = await connection(localOrg, `local:${localOrg}`, { provider: 'local' })
      await refused(pool.query(`UPDATE org_directory_sources SET state = 'unbound', slot = NULL WHERE org_id = $1`, [localOrg]), 'ods_local_bound', '23514')
      await pool.query('DELETE FROM directory_integrations WHERE id = $1', [local])
      expect((await sources(localOrg)).map(s => s.provider)).toEqual(['local'])
    })

    it('T12/T13: a second syncing connection of one enterprise, and a run claimed beside an account owner, are noted', async () => {
      const org = `o-${uid()}`
      const owner = await connection(org, 'corp-t12', { sync: true })
      await account(owner, 'corp-t12')
      const second = await connection(org, 'corp-t12', { sync: true })
      const third = await connection(org, 'corp-t12')
      await pool.query('UPDATE directory_integrations SET sync_enabled = true WHERE id = $1', [third])
      await pool.query('INSERT INTO directory_sync_runs (integration_id) VALUES ($1)', [second])
      expect((await notes(org)).map(n => n.rule)).toEqual(['di_one_sync_connection', 'di_one_sync_connection', 'ods_one_sync_connection'])
      // A source row is the serialisation point: every claim and every enabling bumps its sequence.
      expect(Number((await q('SELECT claim_seq FROM org_directory_sources WHERE org_id = $1', [org]))[0].claim_seq)).toBe(4)
    })

    it('keeps the source triple, the slot and the claim number fixed outside a state change', async () => {
      const org = `o-${uid()}`
      await connection(org, 'corp-fixed'); await connection(org, 'corp-fixed-2')
      await refused(pool.query(`UPDATE org_directory_sources SET tenant_key = 'other' WHERE org_id = $1 AND slot = 0`, [org]), 'ods_triple_immutable', '23514')
      await refused(pool.query(`UPDATE org_directory_sources SET slot = 7 WHERE org_id = $1 AND slot = 1`, [org]), 'ods_slot_fixed', '23514')
      await refused(pool.query(`UPDATE org_directory_sources SET tenant_claim = 3 WHERE org_id = $1 AND slot = 1`, [org]), 'ods_claim_fixed', '23514')
    })

    it('holds a live connection and a running sync to a source that accepts (unbind is MO-A1b; the database already pins it)', async () => {
      const org = `o-${uid()}`
      const id = await connection(org, 'corp-live')
      const unbind = `UPDATE org_directory_sources SET state = 'unbound', slot = NULL, updated_by = 'test' WHERE org_id = $1`
      await refused(pool.query(unbind, [org]), 'di_source_live_fk', '23503')
      await pool.query(`UPDATE directory_integrations SET status = 'disabled', sync_enabled = false WHERE id = $1`, [id])
      expect((await q(`${unbind} RETURNING state, slot, revision`, [org]))).toEqual([{ state: 'unbound', slot: null, revision: '2' }])
      await refused(pool.query('INSERT INTO directory_sync_runs (integration_id) VALUES ($1)', [id]), 'dsr_source_live_fk', '23503')
      // A non-running run under an unbound source is history, not live work.
      await pool.query(`INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'failed')`, [id])
      // Rebinding in shadow mode takes a slot again.
      await pool.query(`UPDATE org_directory_sources SET state = 'bound', slot = 0 WHERE org_id = $1`, [org])
      await pool.query(`UPDATE directory_integrations SET status = 'active' WHERE id = $1`, [id])
      // Leave this database's `down` allowed for the backfill group below.
    })
  })

  describe('readiness counts', () => {
    it('counts an organization with several enterprises once, even under two providers', async () => {
      const org = `o-${uid()}`
      await inTransaction(async client => {
        const before = (await readDirectorySourcesReadinessSnapshotOn(client)).organizationsWithSeveralEnterprises
        for (const [provider, corp] of [['dingtalk', 'corp-p1a'], ['dingtalk', 'corp-p1b'], ['feishu', 'corp-p2a'], ['feishu', 'corp-p2b']]) {
          await connection(org, corp, { provider, client })
        }
        expect((await readDirectorySourcesReadinessSnapshotOn(client)).organizationsWithSeveralEnterprises - before).toBe(1)
      })
    })
  })

  describe('named two-session cases', () => {
    it('unbind and a manual sync start: whichever commits first wins, the other is refused', async () => {
      const org = `o-${uid()}`
      const id = await connection(org, 'corp-race-unbind')
      await pool.query(`UPDATE directory_integrations SET status = 'disabled', sync_enabled = false WHERE id = $1`, [id])
      const [a, b] = [await client(), await client()]
      try {
        // Unbind first: the run start waits on the source row, then fails its foreign key.
        await a.query('BEGIN')
        await a.query(`UPDATE org_directory_sources SET state = 'unbound', slot = NULL WHERE org_id = $1`, [org])
        await b.query('BEGIN')
        const start = b.query('INSERT INTO directory_sync_runs (integration_id) VALUES ($1)', [id]).then(() => null, (e: PgError) => e)
        await expectWaiting(b)
        await a.query('COMMIT')
        expect(await start).toMatchObject({ code: '23503', constraint: 'dsr_source_live_fk' })
        await b.query('ROLLBACK')

        // Run first: the unbind waits, then fails because a running sync pins the source.
        await pool.query(`UPDATE org_directory_sources SET state = 'bound', slot = 0 WHERE org_id = $1`, [org])
        await b.query('BEGIN')
        await b.query('INSERT INTO directory_sync_runs (integration_id) VALUES ($1)', [id])
        await a.query('BEGIN')
        const unbind = a.query(`UPDATE org_directory_sources SET state = 'unbound', slot = NULL WHERE org_id = $1`, [org]).then(() => null, (e: PgError) => e)
        await expectWaiting(a)
        await b.query('COMMIT')
        expect(await unbind).toMatchObject({ code: '23503', constraint: 'dsr_source_live_fk' })
        await a.query('ROLLBACK')
      } finally { await a.end(); await b.end() }
    })

    it('two connections of one enterprise starting a sync together are serialised on the source row', async () => {
      const org = `o-${uid()}`
      const first = await connection(org, 'corp-race-sync')
      const second = await connection(org, 'corp-race-sync')
      const [a, b] = [await client(), await client()]
      try {
        await a.query('BEGIN')
        await a.query('INSERT INTO directory_sync_runs (integration_id) VALUES ($1)', [first])
        await b.query('BEGIN')
        const claim = b.query('INSERT INTO directory_sync_runs (integration_id) VALUES ($1)', [second])
        await expectWaiting(b)
        await a.query('COMMIT')
        await claim
        await b.query('COMMIT')
      } finally { await a.end(); await b.end() }
      // The second claim saw the first one running: what enforcing mode refuses is noted, exactly once.
      expect((await notes(org)).map(n => n.rule)).toEqual(['ods_one_sync_connection'])
    })

    it('reclaiming a source and inserting a connection with the same triple: the insert never fails in shadow mode', async () => {
      for (const order of ['delete-first', 'insert-first'] as const) {
        const org = `o-${uid()}`
        const old = await connection(org, 'corp-race-reclaim')
        const [a, b] = [await client(), await client()]
        try {
          await a.query('BEGIN'); await b.query('BEGIN')
          if (order === 'delete-first') {
            await a.query('DELETE FROM directory_integrations WHERE id = $1', [old])
            const insert = connection(org, 'corp-race-reclaim', { client: b })
            await expectWaiting(b)
            await a.query('COMMIT')
            await insert
            await b.query('COMMIT')
          } else {
            await connection(org, 'corp-race-reclaim', { client: b })
            const remove = a.query('DELETE FROM directory_integrations WHERE id = $1', [old])
            await expectWaiting(a)
            await b.query('COMMIT')
            await remove
            await a.query('COMMIT')
          }
        } finally { await a.end(); await b.end() }
        expect((await sources(org)).map(s => [s.tenant_key, s.state]), order).toEqual([['corp-race-reclaim', 'bound']])
        expect(Number((await q(`SELECT count(*) FROM directory_integrations WHERE org_id = $1`, [org]))[0].count), order).toBe(1)
      }
    })
  })

  describe('backfill through the migration (seven shapes) and when down is refused', () => {
    it('lists sources and reports with the real queries', async () => {
      const listed = await listDirectorySourcesSnapshot(handler => withClient(handler))
      expect(listed.mode).toBe('shadow')
      expect(listed.items.length).toBeGreaterThan(10)
      expect(listed.items.every(item => typeof item.integrationCount === 'number')).toBe(true)
    })

    it('refuses down while a source is unbound, a later slice owns a rule, or the data is latched', async () => {
      const org = `o-${uid()}`
      const id = await connection(org, 'corp-down')
      await pool.query(`UPDATE directory_integrations SET status = 'disabled' WHERE id = $1`, [id])
      const cases: Array<[string, string]> = [
        ['unbound source', `UPDATE org_directory_sources SET state = 'unbound', slot = NULL WHERE org_id = '${org}'`],
        ['later rule', `INSERT INTO org_isolation_rules (rule, mode, changed_by) VALUES ('registry', 'open', 'test')`],
        ['latched', `INSERT INTO org_isolation_rules (rule, mode, changed_by) VALUES ('multi_org_data', 'latched', 'test')`],
      ]
      for (const [name, setup] of cases) {
        await inTransaction(async c => {
          await registry.down(kysely(c))
          await c.query(setup)
          await expect(migration.down(kysely(c)), name).rejects.toMatchObject({ code: '55000' })
        })
      }
      await pool.query(`UPDATE directory_integrations SET status = 'active' WHERE id = $1`, [id])
    })

    it('refuses down when an object it does not own lives in its schema or depends on its tables', async () => {
      const cases: Array<[string, string]> = [
        ['a function in schema mo', `CREATE FUNCTION mo.not_this_slice() RETURNS integer LANGUAGE sql AS 'SELECT 1'`],
        ['a view on the sources', 'CREATE VIEW not_this_slice_sources AS SELECT org_id FROM org_directory_sources'],
      ]
      for (const [name, setup] of cases) {
        await inTransaction(async c => {
          await registry.down(kysely(c))
          await c.query(setup)
          await expect(migration.down(kysely(c)), name).rejects.toMatchObject({ code: '2BP01' })
        })
      }
    })

    it('holds connection writes of an older image during the backfill: a connection created meanwhile gets its source', async () => {
      // Start from the schema an older image sees: this slice rolled back (committed).
      const reset = await client()
      try {
        await reset.query('BEGIN'); await registry.down(kysely(reset)); await migration.down(kysely(reset)); await reset.query('COMMIT')
      } finally { await reset.end() }
      const org = `o-${uid()}`
      const [a, b] = [await client(), await client()]
      try {
        await a.query('BEGIN')
        const steps = migration.MO_A1A_UP_STATEMENTS
        const backfill = steps.findIndex(statement => statement.trimStart().startsWith('INSERT INTO org_directory_sources'))
        expect(backfill).toBeGreaterThan(0)
        for (const statement of steps.slice(0, backfill + 1)) await a.query(statement)
        // The older image creates a connection after the sources were derived and before the foreign keys exist.
        const created = b.query(`INSERT INTO directory_integrations (org_id, provider, name, corp_id) VALUES ($1, 'dingtalk', $2, 'corp-online')`, [org, `online-${uid()}`])
          .then(() => null, (e: PgError) => e)
        await expectWaiting(b)
        for (const statement of steps.slice(backfill + 1)) await a.query(statement)
        await a.query('COMMIT')
        expect(await created).toBeNull()
      } finally {
        await a.query('ROLLBACK').catch(() => undefined)
        await a.end(); await b.end()
      }
      expect((await sources(org)).map(s => [s.tenant_key, s.state, s.created_by])).toEqual([['corp-online', 'bound', 'system:auto']])
    })

    it('re-derives the sources of the seven shapes on up, never aborting', async () => {
      await inTransaction(async client => {
        await migration.down(kysely(client))
        expect((await client.query(`SELECT to_regclass('public.org_directory_sources') AS t, to_regnamespace('mo') AS s`)).rows[0]).toEqual({ t: null, s: null })
        await client.query('DELETE FROM directory_integrations')
        const ins = async (org: string, corp: string, extra: { provider?: string; created?: string; success?: string | null } = {}) => (await client.query(
          `INSERT INTO directory_integrations (org_id, provider, name, corp_id, created_at, last_success_at)
           VALUES ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz) RETURNING id`,
          [org, extra.provider ?? 'dingtalk', `b-${uid()}`, corp, extra.created ?? '2026-01-01T00:00:00Z', extra.success ?? null])).rows[0].id as string
        // 1 single enterprise; 2 one organization with two enterprises; 3 one enterprise in two organizations;
        // 4 an empty enterprise key left by an old row; 5 a local anchor; 6 an unfinished enterprise transfer;
        // 7 a row with sync evidence (last success and an older first account).
        await ins('single', 'corp-1')
        await ins('multi', 'corp-2b', { created: '2026-02-01T00:00:00Z' }); await ins('multi', 'corp-2a', { created: '2026-01-15T00:00:00Z' })
        await ins('first', 'corp-3', { created: '2026-01-01T00:00:00Z' }); await ins('second', 'CORP-3', { created: '2026-03-01T00:00:00Z' })
        await client.query('ALTER TABLE directory_integrations DROP CONSTRAINT directory_integrations_corp_id_canonical')
        await ins('empty', '')
        await client.query(`ALTER TABLE directory_integrations ADD CONSTRAINT directory_integrations_corp_id_canonical CHECK (corp_id ~ '^[!-~]+$') NOT VALID`)
        await ins('anchor', 'local:anchor', { provider: 'local' })
        const source = await ins('transfer', 'corp-6a'), target = await ins('transfer', 'corp-6b', { created: '2026-01-02T00:00:00Z' })
        await client.query(`INSERT INTO provider_org_transfers (org_id, provider, source_integration_id, target_integration_id) VALUES ('transfer', 'dingtalk', $1, $2)`, [source, target])
        const evidence = await ins('evidence', 'corp-7', { success: '2026-05-01T00:00:00Z' })
        await client.query(`INSERT INTO directory_accounts (integration_id, provider, corp_id, external_user_id, external_key, name, created_at)
          VALUES ($1, 'dingtalk', 'corp-7', 'u-7', 'u-7', 'synthetic', '2026-04-01T00:00:00Z')`, [evidence])
        await client.query(`INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'running')`, [evidence])

        await migration.up(kysely(client))

        const rows = (await client.query(`SELECT org_id, provider, tenant_key, state, slot, tenant_claim, first_synced_at, created_by
          FROM org_directory_sources ORDER BY org_id, slot`)).rows
        const pick = (org: string) => rows.filter(r => r.org_id === org).map(r => [r.tenant_key, r.slot, r.tenant_claim])
        expect(rows.every(r => r.state === 'bound' && r.created_by === 'migration:backfill')).toBe(true)
        expect(pick('single')).toEqual([['corp-1', 0, 0]])
        expect(pick('multi')).toEqual([['corp-2a', 0, 0], ['corp-2b', 1, 0]])
        expect([...pick('first'), ...pick('second')]).toEqual([['corp-3', 0, 0], ['CORP-3', 0, 1]])
        expect(pick('empty')).toEqual([['', 0, 0]])
        expect(rows.filter(r => r.org_id === 'anchor').map(r => r.provider)).toEqual(['local'])
        expect(pick('transfer')).toEqual([['corp-6a', 0, 0], ['corp-6b', 1, 0]])
        expect(rows.find(r => r.org_id === 'evidence')?.first_synced_at).toEqual(new Date('2026-04-01T00:00:00Z'))
        expect((await client.query(`SELECT source_org_id, source_tenant_key, source_run_live FROM directory_sync_runs`)).rows)
          .toEqual([{ source_org_id: 'evidence', source_tenant_key: 'corp-7', source_run_live: true }])
        // The backfill reports instead of refusing: the readiness report shows exactly what to resolve.
        const report = await readDirectorySourcesReadinessSnapshotOn(client)
        expect(report).toMatchObject({
          ready: false,
          blockers: { enterpriseInSeveralOrganizations: 1, emptyEnterpriseKey: 1, severalSyncConnections: 0, accountsSplitAcrossConnections: 0 },
          organizationsWithSeveralEnterprises: 2, unfinishedEnterpriseTransfers: 1, sources: { total: 10, bound: 10, unbound: 0 },
        })
        expect(report.neverSyncedSources).toBe(9)
      })
    })
  })

  // ---- helpers bound to the scratch database ----
  async function syncedConnection(runner: { query: Pool['query'] }, org: string, corp: string, provider = 'dingtalk'): Promise<string> {
    const id = await connection(org, corp, { client: runner, provider })
    await runner.query(`INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'completed')`, [id])
    return id
  }

  /** One organization rewrites a synced connection's enterprise key in case, another its provider. */
  async function rewriteSyncedInCase(c: Client): Promise<{ corp: string }> {
    const corp = `Ding${uid()}`
    const keyRewrite = await syncedConnection(c, `o-${uid()}`, corp)
    await c.query(`UPDATE directory_integrations SET corp_id = $2 WHERE id = $1`, [keyRewrite, corp.toLowerCase()])
    const providerRewrite = await syncedConnection(c, `o-${uid()}`, `corp-${uid()}`)
    await c.query(`UPDATE directory_integrations SET provider = 'DingTalk' WHERE id = $1`, [providerRewrite])
    return { corp }
  }

  /** MO-A2a holds a source row to the organization registry: register the organization before writing one directly. */
  async function registered(runner: { query: Pool['query'] }, org: string): Promise<string> {
    if ((await runner.query(`SELECT to_regclass('public.orgs') IS NOT NULL AS present`)).rows[0].present) {
      await runner.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'backfill', 'test') ON CONFLICT DO NOTHING`, [org])
    }
    return org
  }
  /** A later slice may already own the rule's row (MO-A2a inserts registry, single_home, isolation, multi_org_data). */
  function upsertRule(c: Client, rule: string, mode: string) {
    return c.query(`INSERT INTO org_isolation_rules (rule, mode, changed_by) VALUES ($1, $2, 'test')
      ON CONFLICT (rule) DO UPDATE SET mode = EXCLUDED.mode, changed_by = EXCLUDED.changed_by`, [rule, mode])
  }
  async function client(): Promise<Client> {
    const c = new Client({ connectionString: url, application_name: 'mo-a1a-race' })
    await c.connect()
    return c
  }
  async function inTransaction(run: (client: Client) => Promise<void>): Promise<void> {
    const c = await client()
    try { await c.query('BEGIN'); await run(c) } finally { await c.query('ROLLBACK').catch(() => undefined); await c.end() }
  }
  async function withClient<T>(handler: (c: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Row[] }> }) => Promise<T>): Promise<T> {
    const c = await client()
    try { await c.query('BEGIN'); const result = await handler(c); await c.query('COMMIT'); return result } finally { await c.end() }
  }
  async function readDirectorySourcesReadinessSnapshotOn(c: Client) {
    // Already inside a transaction: read the report on this connection (the snapshot helper opens its own).
    const { readDirectorySourcesReadiness } = await import('../../src/org/readiness')
    return readDirectorySourcesReadiness((sql, params) => c.query(sql, params))
  }
  function kysely(c: Client): Kysely<unknown> {
    const single = { connect: async () => Object.assign(c, { release: () => undefined }), end: async () => undefined }
    return new Kysely<unknown>({ dialect: new PostgresDialect({ pool: single as never }) })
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
})
