/**
 * MO-A2a (ADR v5 B.1, appendix X.8 E5) on real tables: the organization registry, the column pattern, the evidence
 * ledger, the isolation switch guard and the latch — in shadow mode.
 *
 * Runs in its own scratch database, created from DATABASE_URL's server and migrated with the production `db:migrate`
 * (all migrations, no exclusions). Every case that leaves a mark the later cases must not see runs in its own
 * rolled-back transaction; the few that commit use ids of their own and clean up. Groups, in order:
 *   - a single-organization deployment (only `default` registered): the four switch rows, the fill rule, the latch
 *     when the first API organization is created under enforced isolation;
 *   - shadow mode with several organizations (probe p2a / p2b replayed on real tables): today's writes register
 *     unknown ids as `auto`, malformed and case-conflicting ids are counted and block only closing the registry,
 *     rows for a closed organization are refused, the registry and organization guards;
 *   - the column pattern and the evidence ledger (E5): fill, immutability, the switch guard per table, verdict drift;
 *   - the isolation switch guard and the latch (p2a A3a–A3d, A5);
 *   - the readiness report reads the same counts;
 *   - the backfill through the migration's own down/up (every manifest organization column, never aborting), the
 *     interleaving with an older image's writes, and when down is refused;
 *   - named two-session cases: registration vs closing an organization, two spellings registered together,
 *     registration vs a switch command (lock order), a directory source bound again vs closing its organization,
 *     registration vs closing the registry (it closes the registry for good), evidence vs the isolation switch (last:
 *     it enforces isolation for good).
 * Cases marked "round 5" replay the negative review of 12-19 (A2A-1a … A2A-7) on this suite's own scratch database.
 */
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { Kysely, PostgresDialect } from 'kysely'
import { Client, Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as migration from '../../src/db/migrations/zzzz20261217100000_org_registry'
import * as rootTables from '../../src/db/migrations/zzzz20261229232000_org_root_tables'
import * as memberGroups from '../../src/db/migrations/zzzz20261229231000_org_member_groups'
import * as bases from '../../src/db/migrations/zzzz20261229230000_org_multitable_bases'
import * as homeOrganization from '../../src/db/migrations/zzzz20261223220000_org_home_organization'
import * as refreshBlockers from '../../src/db/migrations/zzzz20261227180000_refresh_org_scoped_table_blockers'
import * as apiTokens from '../../src/db/migrations/zzzz20261229233000_org_api_tokens'
import { MO_A2A_COLUMNS_CREATED_AFTER_BACKFILL, MO_A2A_ORGANIZATION_ID_COLUMNS as ORGANIZATION_ID_COLUMNS } from '../../src/db/migrations/_org-registry-columns'
import { REFERENCE_COLUMNS } from '../org-isolation/manifests/reference-columns'
import { readOrganizationReadiness, readReadinessSnapshot } from '../../src/org/readiness'
import { assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome } from '../helpers/scratch-database'

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('org-registry.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip

const backendDir = path.resolve(__dirname, '../..')
const scratchName = `ms2_reg_${randomUUID().replace(/-/g, '').slice(0, 12)}`
const uid = () => randomUUID().slice(0, 8)

type Row = Record<string, unknown>
type PgError = { code?: string; constraint?: string; message?: string; table?: string; column?: string }
type Runner = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Row[] }> }

suite('MO-A2a organization registry on real tables (shadow mode)', () => {
  let admin: Pool
  let pool: Pool
  let url: string
  const q = async (sql: string, params?: unknown[]): Promise<Row[]> => (await pool.query(sql, params)).rows

  async function refused(run: Promise<unknown>, constraint: string, code?: string): Promise<void> {
    const error = await run.then(() => null, (failure: PgError) => failure)
    expect(error, `expected ${constraint}`).not.toBeNull()
    expect(error?.constraint, error?.message).toBe(constraint)
    if (code) expect(error?.code).toBe(code)
  }

  const member = (runner: Runner, org: string, user = `u-${uid()}`) =>
    runner.query('INSERT INTO user_orgs (user_id, org_id) VALUES ($1, $2)', [user, org])
  const connection = async (runner: Runner, org: string, corp = `corp-${uid()}`, provider = 'dingtalk'): Promise<string> =>
    String((await runner.query(`INSERT INTO directory_integrations (org_id, provider, name, corp_id)
      VALUES ($1, $2, $3, $4) RETURNING id`, [org, provider, `conn-${uid()}`, corp])).rows[0].id)
  const org = async (runner: Runner, id: string): Promise<Row | undefined> =>
    (await runner.query('SELECT org_id, origin, status, ci_rank, shape_ok, created_by FROM orgs WHERE org_id = $1', [id])).rows[0]
  const close = (runner: Runner, id: string) =>
    runner.query(`UPDATE orgs SET status = 'closed', closed_at = now() WHERE org_id = $1`, [id])
  const setRule = (runner: Runner, rule: string, mode: string) =>
    runner.query(`UPDATE org_isolation_rules SET mode = $2, changed_by = 'test' WHERE rule = $1`, [rule, mode])
  /** Registry closed and the two rules isolation stands on enforcing: what the switch needs besides clean tables. */
  async function isolationPreconditions(runner: Runner): Promise<void> {
    await setRule(runner, 'registry', 'closed')
    await setRule(runner, 'single_home', 'enforcing')
    await setRule(runner, 'directory_sources', 'enforcing')
  }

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
    // The registry rollback requires removing the dependent base and home organization migrations first.
    const later = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: url, max: 1 }) }) })
    try {
      await later.transaction().execute(apiTokens.down)
      await later.transaction().execute(rootTables.down)
      await later.transaction().execute(memberGroups.down)
      await later.transaction().execute(bases.down)
      await later.transaction().execute(homeOrganization.down)
    } finally {
      await later.destroy()
    }
  }, 300_000)

  afterAll(async () => {
    await pool?.end()
    if (admin) {
      console.info(formatScratchDropOutcome('org-registry', await dropScratchDatabase(admin, scratchName)))
      await admin.end()
    }
  }, 60_000)

  describe('a single-organization deployment: only default is registered', () => {
    it('adds the four switch rows at their initial modes and registers default from the backfill', async () => {
      expect(await q(`SELECT rule, mode, revision, changed_by FROM org_isolation_rules ORDER BY rule`)).toEqual([
        { rule: 'directory_sources', mode: 'shadow', revision: '1', changed_by: 'migration:mo-a1a' },
        { rule: 'isolation', mode: 'shadow', revision: '1', changed_by: 'migration:mo-a2a' },
        { rule: 'multi_org_data', mode: 'absent', revision: '1', changed_by: 'migration:mo-a2a' },
        { rule: 'registry', mode: 'open', revision: '1', changed_by: 'migration:mo-a2a' },
        { rule: 'single_home', mode: 'shadow', revision: '1', changed_by: 'migration:mo-a2a' },
      ])
      expect(await q('SELECT org_id, origin, status, ci_rank, shape_ok, created_by FROM orgs')).toEqual([
        { org_id: 'default', origin: 'backfill', status: 'active', ci_rank: 0, shape_ok: true, created_by: 'migration:backfill' },
      ])
    })

    it('fills default for a writer that sends no organization, as today (mo_org_fill)', async () => {
      await inTransaction(async c => {
        const table = await scopedTable(c, 'forbidden', { fill: ['forbidden'] })
        await c.query(`INSERT INTO ${table} (id) VALUES ('r1')`)
        expect((await c.query(`SELECT org_id FROM ${table}`)).rows).toEqual([{ org_id: 'default' }])
      })
    })

    it('never fills an empty organization that means a system row, and needs a null policy (round 5 A2A-6)', async () => {
      await inTransaction(async c => {
        const system = await scopedTable(c, 'system_rows', { fill: ['system_rows'] })
        const attributed = await scopedTable(c, 'attributed', { fill: ['attributed'] })
        await c.query(`INSERT INTO ${system} (id) VALUES ('s1')`)
        await c.query(`INSERT INTO ${attributed} (id, org_attribution) VALUES ('sys', 'system'), ('leg', 'legacy'), ('own', 'org')`)
        expect((await c.query(`SELECT org_id FROM ${system}`)).rows).toEqual([{ org_id: null }])
        expect((await c.query(`SELECT id, org_id FROM ${attributed} ORDER BY id`)).rows).toEqual([
          { id: 'leg', org_id: 'default' }, { id: 'own', org_id: 'default' }, { id: 'sys', org_id: null },
        ])
        // Still empty once a second organization exists and isolation is enforced: a system row, not a refused write.
        await isolationPreconditions(c)
        await setRule(c, 'isolation', 'enforcing')
        await c.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'api', 'test')`, [`sys-api-${uid()}`])
        await c.query(`INSERT INTO ${system} (id) VALUES ('s2')`)
        expect((await c.query(`SELECT id, org_id FROM ${system} ORDER BY id`)).rows).toEqual([{ id: 's1', org_id: null }, { id: 's2', org_id: null }])
      })
      // A fill trigger without a known null policy fails every write, even one that names its organization.
      for (const args of [[], ['sometimes']]) {
        await inTransaction(async c => {
          const table = await scopedTable(c, 'forbidden', { fill: args })
          await refused(c.query(`INSERT INTO ${table} (id, org_id) VALUES ('r1', 'default')`), 'org_fill_policy', '22023')
        })
      }
    })

    it('enforces isolation without latching, then latches when the first API organization is created (A5)', async () => {
      await inTransaction(async c => {
        await isolationPreconditions(c)
        await setRule(c, 'isolation', 'enforcing')
        expect(await rules(c)).toMatchObject({ isolation: 'enforcing', multi_org_data: 'absent' })
        // Not latched, and still the rules isolation stands on cannot be relaxed while it is enforced.
        for (const rule of ['single_home', 'directory_sources']) {
          await c.query('SAVEPOINT s')
          await refused(setRule(c, rule, 'shadow'), 'oir_isolation_depends', '23514')
          await c.query('ROLLBACK TO SAVEPOINT s')
        }
        // An API organization is held to the strict shape.
        await c.query('SAVEPOINT s')
        await refused(c.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ('has space', 'api', 'test')`), 'orgs_api_shape', '23514')
        await c.query('ROLLBACK TO SAVEPOINT s')
        await c.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ('second-org', 'api', 'test')`)
        expect(await rules(c)).toMatchObject({ multi_org_data: 'latched' })
        // Latched: no rule goes back to shadow, isolation's rules cannot be relaxed, no organization row goes away.
        for (const rule of ['single_home', 'directory_sources', 'isolation']) {
          await c.query('SAVEPOINT s')
          await refused(setRule(c, rule, 'shadow'), 'oir_latched', '23514')
          await c.query('ROLLBACK TO SAVEPOINT s')
        }
        await refused(c.query(`DELETE FROM orgs WHERE org_id = 'second-org'`), 'orgs_no_delete', '23514')
      })
    })
  })

  describe('shadow mode with several organizations: today\'s writes pass, ids are registered and measured', () => {
    it('registers an unknown organization of a membership or a connection as auto, and leaves known ones alone', async () => {
      const a = `acme-${uid()}`, b = `beta-${uid()}`
      await member(pool, a)
      await member(pool, a)
      await connection(pool, b)
      expect(await org(pool, a)).toEqual({ org_id: a, origin: 'auto', status: 'active', ci_rank: 0, shape_ok: true, created_by: 'system:auto' })
      expect(await org(pool, b)).toMatchObject({ origin: 'auto', status: 'active', ci_rank: 0 })
      // Moving a membership to another unknown organization registers that one as well.
      const user = `u-${uid()}`, c = `gamma-${uid()}`
      await member(pool, 'default', user)
      await pool.query(`UPDATE user_orgs SET org_id = $2 WHERE user_id = $1`, [user, c])
      expect(await org(pool, c)).toMatchObject({ origin: 'auto' })
      expect((await q(`SELECT count(*)::int AS n FROM orgs WHERE org_id = 'default'`))[0].n).toBe(1)
    })

    it('leaves a write without an organization to its own NOT NULL, and gives up on a case rank after five collisions', async () => {
      // Registration does not run for an empty organization: the membership fails on its own column, no empty
      // organization is registered.
      await inTransaction(async c => {
        const error = await member(c, null as unknown as string).then(() => null, (e: PgError) => e)
        expect(error).toMatchObject({ code: '23502', table: 'user_orgs', column: 'org_id' })
      })
      // A case rank another spelling keeps taking: counted again four times, then the collision is raised (no endless loop).
      await inTransaction(async c => {
        const id = `taken-${uid()}`
        await c.query('CREATE SEQUENCE mo_a2a_rank_attempts')
        await c.query(`CREATE FUNCTION mo_a2a_rank_taken() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN PERFORM nextval('mo_a2a_rank_attempts'); RAISE unique_violation USING MESSAGE = 'case rank taken'; END $$`)
        await c.query(`CREATE TRIGGER mo_a2a_rank_taken BEFORE INSERT ON orgs FOR EACH ROW WHEN (NEW.org_id = '${id}')
          EXECUTE FUNCTION mo_a2a_rank_taken()`)
        await c.query('SAVEPOINT s')
        expect(await member(c, id).then(() => null, (e: PgError) => e)).toMatchObject({ code: '23505' })
        await c.query('ROLLBACK TO SAVEPOINT s')
        expect((await c.query('SELECT last_value::int AS n FROM mo_a2a_rank_attempts')).rows[0].n).toBe(5)
      })
    })

    it('counts ids that are malformed or differ only by letter case instead of refusing them (p2b B3a, B3b)', async () => {
      await inTransaction(async c => {
        const base = `Case-${uid()}`
        for (const id of [base, base.toUpperCase(), base.toLowerCase(), ' padded ', '', 'x'.repeat(513), 'Default']) await member(c, id)
        const ranks = (await c.query(`SELECT org_id, ci_rank, shape_ok FROM orgs WHERE lower(org_id) IN (lower($1), 'default')
                                       OR NOT shape_ok ORDER BY lower(org_id) COLLATE "C", ci_rank`, [base])).rows
        expect(ranks.map(r => [r.org_id === 'x'.repeat(513) ? 'x*513' : r.org_id, r.ci_rank, r.shape_ok])).toEqual([
          ['', 0, false], [' padded ', 0, false],
          [base, 0, true], [base.toUpperCase(), 1, true], [base.toLowerCase(), 2, true],
          ['default', 0, true], ['Default', 1, true],
          ['x*513', 0, false],
        ])
        const report = (await readOrganizationReadiness(runnerOf(c)))!
        expect(report.registry.blockers).toEqual({ malformedIds: 3, caseConflicts: 3 })
        expect(report.registry.closeReady).toBe(false)
        // Closing the registry is refused while they remain: malformed first, then case conflicts.
        await c.query('SAVEPOINT s')
        await refused(setRule(c, 'registry', 'closed'), 'oir_registry_malformed', '23514')
        await c.query('ROLLBACK TO SAVEPOINT s')
        await c.query(`DELETE FROM user_orgs WHERE org_id IN (' padded ', '', $1)`, ['x'.repeat(513)])
        await c.query(`DELETE FROM orgs WHERE org_id IN (' padded ', '', $1)`, ['x'.repeat(513)])
        await c.query('SAVEPOINT s')
        await refused(setRule(c, 'registry', 'closed'), 'oir_registry_case_conflict', '23514')
        await c.query('ROLLBACK TO SAVEPOINT s')
        // An owner-approved merge: the extra spellings' rows move, the stray ids go, the registry can close.
        await c.query(`DELETE FROM user_orgs WHERE org_id IN ($1, $2, 'Default')`, [base.toUpperCase(), base.toLowerCase()])
        await c.query(`DELETE FROM orgs WHERE org_id IN ($1, $2, 'Default')`, [base.toUpperCase(), base.toLowerCase()])
        await setRule(c, 'registry', 'closed')
        expect(await rules(c)).toMatchObject({ registry: 'closed' })
      })
    })

    it('normalises a case rank only to zero, once the other spelling is gone', async () => {
      await inTransaction(async c => {
        const base = `Norm-${uid()}`
        await member(c, base); await member(c, base.toUpperCase())
        await refused(c.query(`UPDATE orgs SET ci_rank = 5 WHERE org_id = $1`, [base.toUpperCase()]), 'orgs_ci_rank_fixed', '23514')
      })
      await inTransaction(async c => {
        const base = `Norm-${uid()}`
        await member(c, base); await member(c, base.toUpperCase())
        await c.query('DELETE FROM user_orgs WHERE org_id = $1', [base])
        await c.query('DELETE FROM orgs WHERE org_id = $1', [base])
        await c.query(`UPDATE orgs SET ci_rank = 0 WHERE org_id = $1`, [base.toUpperCase()])
        expect(await org(c, base.toUpperCase())).toMatchObject({ ci_rank: 0 })
      })
    })

    it('refuses memberships and connections for a closed organization, and nothing else (p2a A8b)', async () => {
      await inTransaction(async c => {
        const id = `closing-${uid()}`
        await member(c, id)
        await close(c, id)
        await c.query('SAVEPOINT s')
        await refused(member(c, id), 'org_closed', '23514')
        await c.query('ROLLBACK TO SAVEPOINT s')
        await refused(connection(c, id), 'org_closed', '23514')
      })
      await inTransaction(async c => {
        const id = `closing-${uid()}`, user = `u-${uid()}`
        await member(c, 'default', user)
        await member(c, id)
        await close(c, id)
        await refused(c.query('UPDATE user_orgs SET org_id = $2 WHERE user_id = $1', [user, id]), 'org_closed', '23514')
      })
    })

    it('brings nothing of a closed organization back: no source bound or inserted bound, no live connection, no sync, no reactivated membership (round 5 A2A-1a)', async () => {
      await inTransaction(async c => {
        const id = `revive-${uid()}`, user = `u-${uid()}`
        await member(c, id, user)
        const conn = await connection(c, id)
        await c.query(`UPDATE directory_integrations SET status = 'disabled', sync_enabled = false WHERE id = $1`, [conn])
        await c.query(`UPDATE org_directory_sources SET state = 'unbound', slot = NULL WHERE org_id = $1`, [id])
        await c.query(`UPDATE user_orgs SET is_active = false WHERE org_id = $1`, [id])
        await close(c, id)
        const attempts: Array<[string, string, string, unknown[]]> = [
          ['org_closed', '23514', `UPDATE org_directory_sources SET state = 'bound', slot = 0 WHERE org_id = $1`, [id]],
          ['org_closed', '23514', `INSERT INTO org_directory_sources (org_id, provider, tenant_key, state, slot, created_by, updated_by)
             VALUES ($1, 'dingtalk', $2, 'bound', 0, 'test', 'test')`, [id, `corp-new-${uid()}`]],
          ['di_source_live_fk', '23503', `UPDATE directory_integrations SET status = 'active', sync_enabled = true WHERE id = $1`, [conn]],
          ['dsr_source_live_fk', '23503', `INSERT INTO directory_sync_runs (integration_id, status) VALUES ($1, 'running')`, [conn]],
          ['org_closed', '23514', `UPDATE user_orgs SET is_active = true WHERE org_id = $1`, [id]],
        ]
        for (const [constraint, code, statement, params] of attempts) {
          await c.query('SAVEPOINT s')
          await refused(c.query(statement, params), constraint, code)
          await c.query('ROLLBACK TO SAVEPOINT s')
        }
        // What does not bring it back still passes: an unbound source, a membership that stays inactive.
        await c.query(`INSERT INTO org_directory_sources (org_id, provider, tenant_key, state, created_by, updated_by)
          VALUES ($1, 'dingtalk', $2, 'unbound', 'test', 'test')`, [id, `corp-cold-${uid()}`])
        await c.query(`UPDATE user_orgs SET is_active = false WHERE org_id = $1`, [id])
      })
      // A suspended organization is not closed: its source binds again and its membership comes back.
      await inTransaction(async c => {
        const id = `pause-${uid()}`
        await member(c, id)
        const conn = await connection(c, id)
        await c.query(`UPDATE directory_integrations SET status = 'disabled', sync_enabled = false WHERE id = $1`, [conn])
        await c.query(`UPDATE org_directory_sources SET state = 'unbound', slot = NULL WHERE org_id = $1`, [id])
        await c.query(`UPDATE user_orgs SET is_active = false WHERE org_id = $1`, [id])
        await c.query(`UPDATE orgs SET status = 'suspended' WHERE org_id = $1`, [id])
        await c.query(`UPDATE org_directory_sources SET state = 'bound', slot = 0 WHERE org_id = $1`, [id])
        await c.query(`UPDATE user_orgs SET is_active = true WHERE org_id = $1`, [id])
      })
    })

    it('registers nothing but API organizations once the registry is closed, and the switch reads the registry again (round 5 A2A-2)', async () => {
      await inTransaction(async c => {
        await setRule(c, 'registry', 'closed')
        for (const [id, origin, rank] of [['  bad  ', 'auto', 0], ['Default', 'auto', 1], [`fresh-${uid()}`, 'backfill', 0]] as const) {
          await c.query('SAVEPOINT s')
          await refused(c.query(`INSERT INTO orgs (org_id, origin, ci_rank, created_by) VALUES ($1, $2, $3, 'test')`, [id, origin, rank]), 'orgs_registry_closed', '23514')
          await c.query('ROLLBACK TO SAVEPOINT s')
        }
        await c.query('SAVEPOINT s')
        await refused(c.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'api', 'test')`, [`api-${uid()}`]), 'orgs_api_needs_isolation', '23514')
        await c.query('ROLLBACK TO SAVEPOINT s')
        // Were a malformed or case-conflicting id there anyway (the insert guard lifted here), the switch refuses it.
        await setRule(c, 'single_home', 'enforcing')
        await setRule(c, 'directory_sources', 'enforcing')
        for (const [id, rank, constraint] of [['  bad  ', 0, 'oir_registry_malformed'], ['Default', 1, 'oir_registry_case_conflict']] as const) {
          await c.query('ALTER TABLE orgs DISABLE TRIGGER orgs_insert_guard')
          await c.query(`INSERT INTO orgs (org_id, origin, ci_rank, created_by) VALUES ($1, 'auto', $2, 'test')`, [id, rank])
          await c.query('ALTER TABLE orgs ENABLE TRIGGER orgs_insert_guard')
          await c.query('SAVEPOINT s')
          await refused(setRule(c, 'isolation', 'enforcing'), constraint, '23514')
          await c.query('ROLLBACK TO SAVEPOINT s')
          await c.query('DELETE FROM orgs WHERE org_id = $1', [id])
        }
        await setRule(c, 'isolation', 'enforcing')
      })
    })

    it('measures white space of every kind and control characters as malformed (round 5 A2A-7)', async () => {
      await inTransaction(async c => {
        const ids = ['\t', '\torg-a\n', 'in\tside', 'tail\r', `ok-${uid()}`]
        for (const id of ids) await member(c, id)
        const shape = Object.fromEntries((await c.query(`SELECT org_id, shape_ok FROM orgs WHERE org_id = ANY ($1)`, [ids])).rows.map(r => [r.org_id, r.shape_ok]))
        expect(ids.map(id => shape[id])).toEqual([false, false, false, false, true])
        expect((await readOrganizationReadiness(runnerOf(c)))!.registry.blockers.malformedIds).toBe(4)
        await refused(setRule(c, 'registry', 'closed'), 'oir_registry_malformed', '23514')
      })
    })

    it('refuses an unregistered organization once the registry is closed, and still accepts a registered one', async () => {
      await inTransaction(async c => {
        const known = `known-${uid()}`
        await member(c, known)
        await setRule(c, 'registry', 'closed')
        await member(c, known)
        await c.query('SAVEPOINT s')
        await refused(member(c, `unknown-${uid()}`), 'org_not_registered', '23503')
        await c.query('ROLLBACK TO SAVEPOINT s')
        await refused(connection(c, `unknown-${uid()}`), 'org_not_registered', '23503')
      })
      // Closing the registry is one way.
      await inTransaction(async c => {
        await setRule(c, 'registry', 'closed')
        await refused(setRule(c, 'registry', 'open'), 'oir_one_way', '23514')
      })
    })

    it('keeps the organization rows: identity, lifecycle, deletion (p2a A6–A8, fr2 R-b–R-e)', async () => {
      const cases: Array<[string, (c: Client, id: string) => Promise<unknown>, string]> = [
        ['orgs_identity_immutable', (c, id) => c.query(`UPDATE orgs SET org_id = $2 WHERE org_id = $1`, [id, `${id}-renamed`]), '23514'],
        ['orgs_identity_immutable', (c, id) => c.query(`UPDATE orgs SET origin = 'api' WHERE org_id = $1`, [id]), '23514'],
        ['orgs_closed_final', async (c, id) => { await close(c, id); return c.query(`UPDATE orgs SET status = 'active', closed_at = NULL WHERE org_id = $1`, [id]) }, '23514'],
        ['orgs_no_delete', async (c, id) => { await close(c, id); await c.query('DELETE FROM user_orgs WHERE org_id = $1', [id]); return c.query('DELETE FROM orgs WHERE org_id = $1', [id]) }, '23514'],
        ['orgs_no_delete', c => c.query(`DELETE FROM orgs WHERE org_id = 'default'`), '23514'],
        ['orgs_no_removal', c => c.query('TRUNCATE orgs CASCADE'), '23514'],
        ['orgs_default_open', c => c.query(`UPDATE orgs SET status = 'suspended' WHERE org_id = 'default'`), '23514'],
        ['orgs_closed_shape', (c, id) => c.query(`UPDATE orgs SET status = 'closed' WHERE org_id = $1`, [id]), '23514'],
        ['orgs_insert_active', c => c.query(`INSERT INTO orgs (org_id, origin, status, created_by) VALUES ($1, 'backfill', 'suspended', 'test')`, [`s-${uid()}`]), '23514'],
        ['orgs_api_needs_isolation', c => c.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'api', 'test')`, [`api-${uid()}`]), '23514'],
        ['orgs_origin_chk', c => c.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'guess', 'test')`, [`g-${uid()}`]), '23514'],
        ['orgs_status_chk', (c, id) => c.query(`UPDATE orgs SET status = 'dormant' WHERE org_id = $1`, [id]), '23514'],
        ['orgs_ci_rank_chk', c => c.query(`INSERT INTO orgs (org_id, origin, ci_rank, created_by) VALUES ($1, 'backfill', -1, 'test')`, [`neg-${uid()}`]), '23514'],
      ]
      for (const [constraint, run, code] of cases) {
        await inTransaction(async c => {
          const id = `life-${uid()}`
          await member(c, id)
          await refused(run(c, id), constraint, code)
        })
      }
      // A stray id nothing references may still be removed in shadow; a referenced one is held by the foreign keys.
      await inTransaction(async c => {
        const id = `stray-${uid()}`
        await member(c, id)
        await c.query('SAVEPOINT s')
        await refused(c.query('DELETE FROM orgs WHERE org_id = $1', [id]), 'user_orgs_org_fk', '23503')
        await c.query('ROLLBACK TO SAVEPOINT s')
        await c.query('DELETE FROM user_orgs WHERE org_id = $1', [id])
        await c.query('DELETE FROM orgs WHERE org_id = $1', [id])
        expect(await org(c, id)).toBeUndefined()
        // Suspending and resuming is allowed (the commands are MO-A2b's).
        const other = `susp-${uid()}`
        await member(c, other)
        await c.query(`UPDATE orgs SET status = 'suspended' WHERE org_id = $1`, [other])
        await c.query(`UPDATE orgs SET status = 'active' WHERE org_id = $1`, [other])
      })
    })

    it('refuses closing an organization that still holds a bound directory source; a local anchor does not count (p2a A8a)', async () => {
      await inTransaction(async c => {
        const id = `dir-${uid()}`
        await connection(c, id)
        await refused(close(c, id), 'orgs_close_sources_bound', '23514')
      })
      await inTransaction(async c => {
        const id = `local-${uid()}`
        await connection(c, id, `local:${id}`, 'local')
        await close(c, id)
        expect(await org(c, id)).toMatchObject({ status: 'closed' })
      })
    })

    it('holds the foreign keys of memberships, connections and directory sources to the registry', async () => {
      const fks = await q(`SELECT conrelid::regclass::text AS source, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE confrelid = 'orgs'::regclass AND contype = 'f' ORDER BY 1, 2`)
      expect(fks).toEqual([
        { source: 'directory_integrations', conname: 'di_org_fk', def: 'FOREIGN KEY (org_id) REFERENCES orgs(org_id)' },
        { source: 'org_backfill_evidence', conname: 'org_backfill_evidence_org_id_fkey', def: 'FOREIGN KEY (org_id) REFERENCES orgs(org_id)' },
        { source: 'org_directory_sources', conname: 'ods_org_fk', def: 'FOREIGN KEY (org_id) REFERENCES orgs(org_id)' },
        { source: 'user_orgs', conname: 'user_orgs_org_fk', def: 'FOREIGN KEY (org_id) REFERENCES orgs(org_id)' },
      ])
      await inTransaction(async c => {
        await refused(c.query(`INSERT INTO org_directory_sources (org_id, provider, tenant_key, state, created_by, updated_by)
          VALUES ($1, 'dingtalk', 'corp-x', 'unbound', 'test', 'test')`, [`nowhere-${uid()}`]), 'ods_org_fk', '23503')
      })
      await inTransaction(async c => {
        await refused(c.query(`INSERT INTO org_directory_sources (org_id, provider, tenant_key, slot, created_by, updated_by)
          VALUES ($1, 'dingtalk', 'corp-x', 0, 'test', 'test')`, [`nowhere-${uid()}`]), 'org_not_registered', '23503')
      })
    })

    it('keeps a closed organization from growing new root rows (mo_org_open on a root table)', async () => {
      await inTransaction(async c => {
        const table = await scopedTable(c, 'forbidden', { open: true })
        const id = `root-${uid()}`
        await member(c, id)
        await c.query(`INSERT INTO ${table} (id, org_id) VALUES ('before', $1)`, [id])
        await c.query(`INSERT INTO ${table} (id, org_id) VALUES ('none', NULL)`)
        await c.query('SAVEPOINT s')
        await refused(c.query(`INSERT INTO ${table} (id, org_id) VALUES ('ghost', $1)`, [`ghost-${uid()}`]), 'org_not_registered', '23503')
        await c.query('ROLLBACK TO SAVEPOINT s')
        await close(c, id)
        await refused(c.query(`INSERT INTO ${table} (id, org_id) VALUES ('after', $1)`, [id]), 'org_closed', '23514')
      })
    })
  })

  describe('directory coverage on an already migrated database', () => {
    const ddl = migration.MO_A2A_UP_STATEMENTS.find(s => /^CREATE FUNCTION mo\.mo_scoped_table_blockers\(\)/.test(s))!
      .replace(/^CREATE /, 'CREATE OR REPLACE ')
    const definition = async (c: Client) => (await c.query(
      "SELECT oid, proowner, prosrc, proacl FROM pg_proc WHERE oid = 'mo.mo_scoped_table_blockers()'::regprocedure",
    )).rows[0]

    // Reconstruct the three previously shipped bodies, removing both the table and its organization column.
    const phones = ['directory_phone_changes.org_id', 'directory_phone_policies.org_id']
    const directory = [...phones, 'directory_member_contacts.org_id']
    it.each([
      { revision: '7292', missing: [...directory, 'integration_connection_shares.tenant_id'] },
      { revision: '7437', missing: directory },
      { revision: '7221', missing: phones },
    ])('matches a fresh installation after upgrading #$revision', async ({ missing }) => {
      await inTransaction(async c => {
        await c.query('REVOKE EXECUTE ON FUNCTION mo.mo_scoped_table_blockers() FROM PUBLIC')
        const fresh = await definition(c)
        const old = missing.reduce((source, column) => source
          .replace(`'${column.split('.')[0]}', `, '').replace(`'${column}', `, ''), ddl)
        await c.query(old)
        await c.query(`INSERT INTO org_scoped_tables (table_name, anchor_column, null_policy, key_column) VALUES
          ('directory_member_contacts', 'org_id', 'forbidden', 'user_id'),
          ('directory_phone_changes', 'org_id', 'forbidden', 'version'),
          ('directory_phone_policies', 'org_id', 'forbidden', 'org_id')`)
        await c.query(`INSERT INTO directory_phone_policies (org_id, version, default_level)
          VALUES ('default', 1, 'hidden'), ($1, 1, 'hidden')`, [`unknown-${uid()}`])
        expect((await blockers(c, 'directory_phone_policies')).checked).toBe(false)
        const before = await rules(c)
        await refreshBlockers.up(kysely(c))
        expect(await definition(c)).toEqual(fresh)
        for (const table of ['directory_member_contacts', 'directory_phone_changes', 'directory_phone_policies']) {
          expect(await blockers(c, table)).toEqual({
            checked: true, unattributed: table === 'directory_phone_policies' ? '1' : '0', unresolved: '0', drift: '0',
          })
        }
        await refreshBlockers.up(kysely(c))
        await refreshBlockers.down(kysely(c))
        expect(await definition(c)).toEqual(fresh)
        expect(await rules(c)).toEqual(before)
      })
    })

    it('refuses an unknown body even when its signature matches', async () => {
      await inTransaction(async c => {
        await c.query(ddl.replace('DECLARE t record', 'DECLARE /* unknown */ t record'))
        const altered = await definition(c)
        await expect(refreshBlockers.up(kysely(c))).rejects.toThrow('ORG_SCOPED_BLOCKERS_UNRECOGNIZED')
        expect(await definition(c)).toEqual(altered)
      })
    })

    it('refuses to overwrite local function settings', async () => {
      await inTransaction(async c => {
        await c.query('ALTER FUNCTION mo.mo_scoped_table_blockers() SET search_path = pg_catalog, public')
        await expect(refreshBlockers.up(kysely(c))).rejects.toThrow('ORG_SCOPED_BLOCKERS_UNRECOGNIZED')
      })
    })
  })

  describe('the column pattern and the evidence ledger (E5)', () => {
    it('refuses registering a table or column that does not exist (ost_shape)', async () => {
      const cases: Array<[string, unknown[]]> = [
        [`INSERT INTO org_scoped_tables VALUES ('no_such_table', 'org_id', 'forbidden')`, []],
        [`INSERT INTO org_scoped_tables VALUES ('user_orgs', 'no_such_column', 'forbidden')`, []],
        [`INSERT INTO org_scoped_tables (table_name, anchor_column, null_policy, key_column) VALUES ('user_orgs', 'org_id', 'forbidden', 'no_key')`, []],
        [`INSERT INTO org_scoped_tables VALUES ('user_orgs', 'org_id', 'attributed')`, []],
      ]
      for (const [statement] of cases) await inTransaction(async c => { await refused(c.query(statement), 'ost_shape', '23514') })
      await inTransaction(async c => { await refused(c.query(`INSERT INTO org_scoped_tables VALUES ('user_orgs', 'org_id', 'sometimes', 'user_id')`), 'ost_policy_chk', '23514') })
    })

    it('fills by the null policy with several organizations: old default or empty in shadow, refused once enforced unless system rows', async () => {
      await inTransaction(async c => {
        await member(c, `fill-${uid()}`)
        const legacy = await scopedTable(c, 'forbidden', { fill: ['forbidden', 'default'] })
        const bare = await scopedTable(c, 'forbidden', { fill: ['forbidden'] })
        const system = await scopedTable(c, 'system_rows', { fill: ['system_rows'] })
        await c.query(`INSERT INTO ${legacy} (id) VALUES ('r1')`)
        await c.query(`INSERT INTO ${bare} (id) VALUES ('r1')`)
        expect((await c.query(`SELECT org_id FROM ${legacy}`)).rows).toEqual([{ org_id: 'default' }])
        expect((await c.query(`SELECT org_id FROM ${bare}`)).rows).toEqual([{ org_id: null }])
        await c.query(`DELETE FROM ${bare}`); await c.query(`DELETE FROM ${legacy}`)
        await isolationPreconditions(c)
        await setRule(c, 'isolation', 'enforcing')
        await c.query('SAVEPOINT s')
        await refused(c.query(`INSERT INTO ${bare} (id) VALUES ('r2')`), 'org_id_required', '23502')
        await c.query('ROLLBACK TO SAVEPOINT s')
        await c.query(`INSERT INTO ${system} (id) VALUES ('r2')`)
        expect((await c.query(`SELECT org_id FROM ${system}`)).rows).toEqual([{ org_id: null }])
      })
    })

    it('lets a disposition change a row\'s organization in shadow and freezes it once isolation is enforced (mo_org_immutable)', async () => {
      await inTransaction(async c => {
        const [a, b] = [`imm-a-${uid()}`, `imm-b-${uid()}`]
        await member(c, a); await member(c, b)
        const table = await scopedTable(c, 'forbidden', { immutable: true })
        await c.query(`INSERT INTO ${table} (id, org_id) VALUES ('r1', $1)`, [a])
        await c.query(`UPDATE ${table} SET org_id = $1`, [b])
        await isolationPreconditions(c)
        await setRule(c, 'isolation', 'enforcing')
        await refused(c.query(`UPDATE ${table} SET org_id = $1`, [a]), 'org_id_immutable', '23514')
      })
    })

    it('gives a verdict per row: disposition first, conflict, mixed, unassignable (p2b B4)', async () => {
      await inTransaction(async c => {
        const [a, b] = [`ev-a-${uid()}`, `ev-b-${uid()}`]
        await member(c, a); await member(c, b)
        const t = `ev_${uid()}`
        const ev = (row: string, o: string, source: string, level = 'direct') => c.query(
          `INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by) VALUES ($1, $2, $3, $4, $5, 'test')`, [t, row, o, source, level])
        await ev('one', a, 'creator')
        await ev('agree', a, 'creator'); await ev('agree', a, 'owner')
        await ev('conflict', a, 'creator'); await ev('conflict', b, 'owner')
        await ev('mixed', a, 'child-1', 'child'); await ev('mixed', b, 'child-2', 'child')
        await ev('direct-and-child', a, 'creator'); await ev('direct-and-child', b, 'child-1', 'child')
        await ev('child-only', a, 'child-1', 'child')
        await ev('settled', a, 'creator'); await ev('settled', b, 'owner'); await ev('settled', b, 'owner-approved', 'disposition')
        await ev('two-dispositions', a, 'approved-1', 'disposition'); await ev('two-dispositions', b, 'approved-2', 'disposition')
        const verdicts = Object.fromEntries((await c.query(`SELECT row_id, verdict, org_id FROM org_backfill_verdict WHERE table_name = $1`, [t])).rows
          .map(r => [r.row_id, [r.verdict, r.org_id === a ? 'A' : r.org_id === b ? 'B' : r.org_id]]))
        expect(verdicts).toEqual({
          one: ['assigned', 'A'], agree: ['assigned', 'A'], conflict: ['conflict', null], mixed: ['mixed', null],
          'direct-and-child': ['mixed', null], 'child-only': ['unassignable', null], settled: ['assigned', 'B'],
          'two-dispositions': ['conflict', null],
        })
        await c.query('SAVEPOINT s')
        await refused(ev('one', a, 'hearsay', 'rumour'), 'obe_level_chk', '23514')
        await c.query('ROLLBACK TO SAVEPOINT s')
        await refused(ev('one', `nowhere-${uid()}`, 'x'), 'org_backfill_evidence_org_id_fkey', '23503')
      })
    })

    it('E5: filled from evidence as A, then settled as B — the switch is refused until the backfill is run again', async () => {
      await inTransaction(async c => {
        const [a, b] = [`e5-a-${uid()}`, `e5-b-${uid()}`]
        await member(c, a); await member(c, b)
        const table = await scopedRealTable(c, 'forbidden')
        await c.query(`INSERT INTO ${table} (scope_key, generation_token) VALUES ('r1', 't'), ('r2', 't')`)
        await evidence(c, table, 'r1', a, 'creator')
        await evidence(c, table, 'r2', b, 'creator')
        expect(await backfill(c)).toBe(2)
        expect((await c.query(`SELECT scope_key, tenant_id FROM ${table} ORDER BY scope_key`)).rows).toEqual([{ scope_key: 'r1', tenant_id: a }, { scope_key: 'r2', tenant_id: b }])
        // The owner decides r1 belongs to B: the verdict moves, the materialized row does not.
        await evidence(c, table, 'r1', b, 'owner-approved', 'disposition')
        expect(await blockers(c, table)).toEqual({ checked: true, unattributed: '0', unresolved: '0', drift: '1' })
        await isolationPreconditions(c)
        await c.query('SAVEPOINT s')
        await refused(setRule(c, 'isolation', 'enforcing'), 'oir_isolation_evidence_drift', '23514')
        await c.query('ROLLBACK TO SAVEPOINT s')
        // Re-running the backfill corrects old values, not only empty ones; then the switch goes through.
        expect(await backfill(c)).toBe(1)
        expect((await c.query(`SELECT tenant_id FROM ${table} WHERE scope_key = 'r1'`)).rows[0].tenant_id).toBe(b)
        expect(await blockers(c, table)).toEqual({ checked: true, unattributed: '0', unresolved: '0', drift: '0' })
        await setRule(c, 'isolation', 'enforcing')
      })
    })

    it('E5: unsettled evidence and rows without an organization block the switch per table; deleted rows do not', async () => {
      const cases: Array<[string, string, (c: Client, table: string, a: string, b: string) => Promise<void>]> = [
        ['forbidden', 'oir_isolation_unattributed', async (c, table) => { await c.query(`INSERT INTO ${table} (scope_key, generation_token) VALUES ('r1', 't')`) }],
        ['attributed', 'oir_isolation_unattributed', async (c, table, a) => {
          await c.query(`INSERT INTO ${table} (scope_key, generation_token, tenant_id, org_attribution) VALUES ('r1', 't', $1, 'org'), ('r2', 't', NULL, 'legacy')`, [a])
        }],
        ['forbidden', 'oir_isolation_evidence_unresolved', async (c, table, a, b) => {
          await c.query(`INSERT INTO ${table} (scope_key, generation_token, tenant_id) VALUES ('r1', 't', $1)`, [a])
          await evidence(c, table, 'r1', a, 'creator'); await evidence(c, table, 'r1', b, 'owner')
        }],
        ['system_rows', 'oir_isolation_evidence_drift', async (c, table, a, b) => {
          await c.query(`INSERT INTO ${table} (scope_key, generation_token, tenant_id) VALUES ('r1', 't', $1)`, [a])
          await evidence(c, table, 'r1', b, 'creator')
        }],
      ]
      for (const [policy, constraint, setup] of cases) {
        await inTransaction(async c => {
          const [a, b] = [`blk-a-${uid()}`, `blk-b-${uid()}`]
          await member(c, a); await member(c, b)
          const table = await scopedRealTable(c, policy)
          await setup(c, table, a, b)
          await isolationPreconditions(c)
          await c.query('SAVEPOINT s')
          await refused(setRule(c, 'isolation', 'enforcing'), constraint, '23514')
          await c.query('ROLLBACK TO SAVEPOINT s')
          // The same blocker in the readiness report.
          const report = (await readOrganizationReadiness(runnerOf(c)))!
          const total = report.isolation.blockers.unattributedRows + report.isolation.blockers.unresolvedEvidenceRows + report.isolation.blockers.evidenceDriftRows
          expect(total, constraint).toBeGreaterThan(0)
          // Rows that are gone do not count; with the table empty the switch passes.
          await c.query(`DELETE FROM ${table}`)
          await setRule(c, 'isolation', 'enforcing')
        })
      }
      // A system row of an attributed table is not compared with a verdict.
      await inTransaction(async c => {
        const a = `sys-${uid()}`
        await member(c, a)
        const table = await scopedRealTable(c, 'attributed')
        await c.query(`INSERT INTO ${table} (scope_key, generation_token, tenant_id, org_attribution) VALUES ('r1', 't', NULL, 'system')`)
        await evidence(c, table, 'r1', a, 'creator')
        expect(await blockers(c, table)).toEqual({ checked: true, unattributed: '0', unresolved: '0', drift: '0' })
      })
    })

    it('counts rows whose anchor names no registered organization or disagrees with their attribution (round 5 A2A-3a, A2A-3b)', async () => {
      const ghost = `ghost-${uid()}`
      const cases: Array<[string, string, string, Array<[string, string | null, string?]>, number]> = [
        // policy, anchor, label, rows (key, anchor, attribution), rows counted
        ['forbidden', 'tenant_id', 'organization id', [['none', null], ['empty', ''], ['ghost', ghost], ['ok', 'A']], 3],
        ['attributed', 'tenant_id', 'organization id', [['org-none', null, 'org'], ['org-ghost', ghost, 'org'], ['org-empty', '', 'org'],
          ['system-owned', 'A', 'system'], ['legacy', 'A', 'legacy'], ['org-ok', 'A', 'org'], ['system-ok', null, 'system']], 5],
        ['system_rows', 'tenant_id', 'organization id', [['system', null], ['ghost', ghost], ['empty', ''], ['ok', 'A']], 2],
        // An anchor that is a parent key only has to be there.
        ['forbidden', 'generation_reason', 'parent key', [['none', null], ['parent', 'p-1']], 1],
        ['attributed', 'generation_reason', 'parent key', [['org-none', null, 'org'], ['system', null, 'system'], ['org', 'p-1', 'org'], ['legacy', 'p-1', 'legacy']], 2],
      ]
      for (const [policy, anchor, label, rows, counted] of cases) {
        await inTransaction(async c => {
          const a = `anc-${uid()}`
          await member(c, a)
          const table = 'integration_stock_prep_project_write_lock'
          await c.query(`DELETE FROM ${table}`)
          if (policy === 'attributed') {
            await c.query(`ALTER TABLE ${table} ADD COLUMN org_attribution text NOT NULL DEFAULT 'legacy' CHECK (org_attribution IN ('org', 'system', 'legacy'))`)
          }
          await c.query(`INSERT INTO org_scoped_tables (table_name, anchor_column, null_policy, key_column) VALUES ($1, $2, $3, 'scope_key')`, [table, anchor, policy])
          for (const [key, value, attribution] of rows) {
            const v = value === 'A' ? a : value
            if (attribution) await c.query(`INSERT INTO ${table} (scope_key, generation_token, ${anchor}, org_attribution) VALUES ($1, 't', $2, $3)`, [key, v, attribution])
            else await c.query(`INSERT INTO ${table} (scope_key, generation_token, ${anchor}) VALUES ($1, 't', $2)`, [key, v])
          }
          const name = `${policy} over ${label}`
          expect(await blockers(c, table), name).toEqual({ checked: true, unattributed: String(counted), unresolved: '0', drift: '0' })
          expect((await readOrganizationReadiness(runnerOf(c)))!.isolation.blockers.unattributedRows, name).toBe(counted)
          await isolationPreconditions(c)
          await c.query('SAVEPOINT s')
          await refused(setRule(c, 'isolation', 'enforcing'), 'oir_isolation_unattributed', '23514')
          await c.query('ROLLBACK TO SAVEPOINT s')
          expect(await rules(c), name).toMatchObject({ isolation: 'shadow', multi_org_data: 'absent' })
        })
      }
    })

    it('closes the evidence ledger once isolation is enforced, and then registers a table only checked and clean (round 5 A2A-4)', async () => {
      await inTransaction(async c => {
        const a = `led-${uid()}`
        await member(c, a)
        const table = await scopedRealTable(c, 'forbidden')
        await c.query(`INSERT INTO ${table} (scope_key, generation_token, tenant_id) VALUES ('r1', 't', $1)`, [a])
        await evidence(c, table, 'r1', a, 'creator')
        const unchecked = await scopedTable(c, 'forbidden')
        await isolationPreconditions(c)
        await setRule(c, 'isolation', 'enforcing')
        const closed: Array<[string, string]> = [
          ['obe_isolation_enforced', `INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by) VALUES ('${table}', 'r1', 'default', 'late', 'disposition', 'test')`],
          ['obe_isolation_enforced', `UPDATE org_backfill_evidence SET noted_by = 'late' WHERE table_name = '${table}'`],
          ['obe_isolation_enforced', `DELETE FROM org_backfill_evidence WHERE table_name = '${table}'`],
          ['obe_isolation_enforced', 'TRUNCATE org_backfill_evidence'],
          ['ost_isolation_enforced', `UPDATE org_scoped_tables SET null_policy = 'system_rows' WHERE table_name = '${table}'`],
          ['ost_isolation_enforced', `DELETE FROM org_scoped_tables WHERE table_name = '${table}'`],
          ['ost_isolation_enforced', 'TRUNCATE org_scoped_tables'],
          // a table the guard does not check (below: one it checks, with a row of no registered organization)
          ['ost_isolation_enforced', `INSERT INTO org_scoped_tables VALUES ('${unchecked}', 'org_id', 'forbidden')`],
        ]
        for (const [constraint, statement] of closed) {
          await c.query('SAVEPOINT s')
          await refused(c.query(statement), constraint, '23514')
          await c.query('ROLLBACK TO SAVEPOINT s')
        }
        await c.query('DELETE FROM elearning_credit_balances')
        await c.query(`INSERT INTO elearning_credit_balances (org_id, user_id) VALUES ($1, 'u-ghost')`, [`ghost-${uid()}`])
        await c.query('SAVEPOINT s')
        await refused(c.query(`INSERT INTO org_scoped_tables VALUES ('elearning_credit_balances', 'org_id', 'forbidden', 'user_id')`), 'ost_isolation_enforced', '23514')
        await c.query('ROLLBACK TO SAVEPOINT s')
        await c.query(`UPDATE elearning_credit_balances SET org_id = $1`, [a])
        await c.query(`INSERT INTO org_scoped_tables VALUES ('elearning_credit_balances', 'org_id', 'forbidden', 'user_id')`)
      })
    })

    it('refuses the switch over a scoped table its guard does not check (registered outside the tables it reads)', async () => {
      await inTransaction(async c => {
        const table = await scopedTable(c, 'forbidden', { register: true })
        expect(await blockers(c, table)).toEqual({ checked: false, unattributed: null, unresolved: null, drift: null })
        expect((await readOrganizationReadiness(runnerOf(c)))!.isolation.blockers.uncheckedTables).toBe(1)
        await isolationPreconditions(c)
        await refused(setRule(c, 'isolation', 'enforcing'), 'oir_isolation_table_unchecked', '23514')
      })
    })
  })

  describe('the isolation switch guard and the latch (p2a A3a–A3d)', () => {
    it('needs the registry closed, then single_home and directory_sources enforcing', async () => {
      await inTransaction(async c => {
        await c.query('SAVEPOINT s')
        await refused(setRule(c, 'isolation', 'enforcing'), 'oir_isolation_registry_open', '23514')
        await c.query('ROLLBACK TO SAVEPOINT s')
        await setRule(c, 'registry', 'closed')
        for (const [rule, mode] of [['single_home', 'shadow'], ['directory_sources', 'shadow']] as const) {
          await c.query('SAVEPOINT s')
          await setRule(c, rule === 'single_home' ? 'directory_sources' : 'single_home', 'enforcing')
          await refused(setRule(c, 'isolation', 'enforcing'), 'oir_isolation_rules_shadow', '23514')
          await c.query('ROLLBACK TO SAVEPOINT s')
          expect((await rules(c))[rule]).toBe(mode)
        }
      })
    })

    it('latches when isolation is enforced over several organizations, and then nothing relaxes (A3d, A5b)', async () => {
      await inTransaction(async c => {
        await member(c, `latch-${uid()}`)
        await isolationPreconditions(c)
        await setRule(c, 'isolation', 'enforcing')
        expect(await rules(c)).toMatchObject({ isolation: 'enforcing', multi_org_data: 'latched' })
        await c.query('SAVEPOINT s')
        await refused(setRule(c, 'single_home', 'shadow'), 'oir_latched', '23514')
        await c.query('ROLLBACK TO SAVEPOINT s')
        await refused(setRule(c, 'multi_org_data', 'absent'), 'oir_one_way', '23514')
      })
    })

  })

  describe('the readiness report', () => {
    it('counts the registry, ids only business tables carry, and the latch warning — no organization id', async () => {
      await inTransaction(async c => {
        const id = `biz-${uid()}`
        await c.query(`INSERT INTO elearning_credit_balances (org_id, user_id) VALUES ($1, 'u-1')`, [id])
        await c.query(`INSERT INTO orgs (org_id, origin, created_by) VALUES ($1, 'backfill', 'test')`, [id])
        const report = (await readOrganizationReadiness(runnerOf(c)))!
        const total = Number((await c.query('SELECT count(*) AS n FROM orgs')).rows[0].n)
        expect(report.registry).toMatchObject({ mode: 'open', closeReady: true, enablingIsolationLatches: true })
        expect(report.registry.organizations.total).toBe(total)
        expect(report.registry.onlyInBusinessTables).toBeGreaterThanOrEqual(1)
        await c.query(`INSERT INTO org_profiles (org_id, name) VALUES ($1, 'synthetic')`, [id])
        expect((await readOrganizationReadiness(runnerOf(c)))!.registry.onlyInBusinessTables).toBe(report.registry.onlyInBusinessTables - 1)
        expect(JSON.stringify(report)).not.toContain(id)
        expect(report.isolation).toEqual({ mode: 'shadow', multiOrgData: 'absent', scopedTables: 0,
          blockers: { uncheckedTables: 0, unattributedRows: 0, unresolvedEvidenceRows: 0, evidenceDriftRows: 0 } })
      })
    })

    it('serves the whole report from one read-only snapshot', async () => {
      const report = await readReadinessSnapshot(handler => withClient(handler))
      expect(report.registry?.mode).toBe('open')
      expect(report.isolation?.mode).toBe('shadow')
      expect(report.mode).toBe('shadow')
    })
  })

  describe('backfill through the migration, and when down is refused', () => {
    it('refuses down once a switch left its initial mode, after the latch, with a later rule, scoped table, evidence, or an organization suspended or closed (round 5 A2A-5)', async () => {
      const cases: Array<[string, (c: Client) => Promise<unknown>]> = [
        ['registry closed', c => setRule(c, 'registry', 'closed')],
        ['single_home enforcing', c => setRule(c, 'single_home', 'enforcing')],
        ['directory_sources enforcing', c => setRule(c, 'directory_sources', 'enforcing')],
        ['latched', c => setRule(c, 'multi_org_data', 'latched')],
        ['later rule', c => c.query(`INSERT INTO org_isolation_rules (rule, mode, changed_by) VALUES ('grant_scope', 'global', 'test')`)],
        ['scoped table', c => c.query(`INSERT INTO org_scoped_tables VALUES ('user_orgs', 'org_id', 'forbidden', 'user_id')`)],
        ['evidence', c => c.query(`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, noted_by) VALUES ('x', 'y', 'default', 'z', 'test')`)],
        // round 5 A2A-5: down and up would bring the organization back active
        ['closed organization', async c => { const id = `down-${uid()}`; await member(c, id); await close(c, id) }],
        ['suspended organization', async c => { const id = `down-${uid()}`; await member(c, id); await c.query(`UPDATE orgs SET status = 'suspended' WHERE org_id = $1`, [id]) }],
      ]
      for (const [name, setup] of cases) {
        await inTransaction(async c => {
          await setup(c)
          await expect(migration.down(kysely(c)), name).rejects.toMatchObject({ code: '55000' })
        })
      }
    })

    it('refuses down when a later object depends on the registry', async () => {
      await inTransaction(async c => {
        await c.query('CREATE TABLE not_this_slice_ref (org_id text REFERENCES orgs (org_id))')
        await expect(migration.down(kysely(c))).rejects.toMatchObject({ code: '2BP01' })
      })
    })

    it('re-derives the registry from every manifest organization column on up, measuring and never aborting (p2b)', async () => {
      await inTransaction(async c => {
        await migration.down(kysely(c))
        expect((await c.query(`SELECT to_regclass('public.orgs') AS t, (SELECT count(*)::int FROM org_isolation_rules) AS rules,
          (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE p.proname IN ('mo_org_autoregister', 'mo_org_fill', 'mo_scoped_table_blockers')) AS functions`)).rows[0])
          .toEqual({ t: null, rules: 1, functions: 0 })
        // Ids as an older image left them: memberships, a connection, a profile, and ids only business tables carry —
        // text and varchar columns, org_id and tenant_id — in every shape the registry has to measure.
        const u = uid()
        await c.query(`INSERT INTO user_orgs (user_id, org_id) VALUES ('u1', $1), ('u2', $2), ('u3', $3), ('u4', 'Default')`, [`Mem-${u}`, `MEM-${u}`, ` pad-${u}`])
        await c.query(`INSERT INTO directory_integrations (org_id, provider, name, corp_id) VALUES ($1, 'dingtalk', 'c', $2)`, [`conn-${u}`, `corp-${u}`])
        await c.query(`INSERT INTO org_profiles (org_id, name) VALUES ($1, 'p')`, [`prof-${u}`])
        await c.query(`INSERT INTO elearning_credit_balances (org_id, user_id) VALUES ($1, 'u')`, [`elearn-${u}`])
        await c.query(`INSERT INTO task_user_settings (user_id, org_id) VALUES ('u', $1)`, [`mem-${u}`])
        await c.query(`INSERT INTO integration_stock_prep_project_write_lock (scope_key, tenant_id, generation_token) VALUES
          ($1, '', 't'), ($2, $3, 't'), ($4, NULL, 't')`, [`k1-${u}`, `k2-${u}`, `L${'o'.repeat(600)}-${u}`, `k3-${u}`])
        await c.query(`INSERT INTO bpmn_process_definitions (key, name, version, bpmn_xml, tenant_id) VALUES ($1, 'n', 1, '<x/>', $2)`, [`k-${u}`, `bpmn-${u}`])
        // A database upgraded from main: this table's migration sorts after the slice and has run already.
        await c.query(`INSERT INTO stock_prep_execution_checks (id, tenant_id, project_no, sheet_id, registration_id, snapshot_batch_id,
          snapshot_version, record_id, record_version, demand_id, component_spec, total_quantity, design_unit, owners_digest, revision, role,
          actor_id, action, quantity) VALUES ($1, $2, 'p', 's', 'r', 'b', 1, 'm', 1, 'd', 'spec', 1, 'pc', $3, 1, 'warehouse', 'a', 'confirm', 1)`,
        [randomUUID(), `check-${u}`, '0'.repeat(64)])

        await migration.up(kysely(c))

        const rows = (await c.query(`SELECT org_id, origin, ci_rank, shape_ok, created_by FROM orgs
          WHERE org_id LIKE '%' || $1 OR lower(org_id) = 'default' OR org_id = '' ORDER BY lower(org_id) COLLATE "C", ci_rank`, [u])).rows
        const show = (id: string) => id.length > 100 ? `long(${id.length})` : id
        expect(rows.map(r => [show(String(r.org_id)), r.origin, r.ci_rank, r.shape_ok])).toEqual([
          ['', 'backfill', 0, false],
          [` pad-${u}`, 'backfill', 0, false],
          [`bpmn-${u}`, 'backfill', 0, true],
          [`check-${u}`, 'backfill', 0, true],
          [`conn-${u}`, 'backfill', 0, true],
          ['default', 'backfill', 0, true],
          ['Default', 'backfill', 1, true],
          [`elearn-${u}`, 'backfill', 0, true],
          [show(`L${'o'.repeat(600)}-${u}`), 'backfill', 0, false],
          [`MEM-${u}`, 'backfill', 0, true],
          [`Mem-${u}`, 'backfill', 1, true],
          [`mem-${u}`, 'backfill', 2, true],
          [`prof-${u}`, 'backfill', 0, true],
        ])
        expect(rows.every(r => r.created_by === 'migration:backfill')).toBe(true)
        // The union read every manifest organization column this database has.
        const existing = (await c.query(`SELECT count(*)::int AS n FROM unnest($1::text[]) m(name)
          JOIN pg_class t ON t.relname = split_part(m.name, '.', 1) AND t.relkind IN ('r', 'p')
          JOIN pg_namespace n ON n.oid = t.relnamespace AND n.nspname = 'public'
          JOIN pg_attribute a ON a.attrelid = t.oid AND a.attname = split_part(m.name, '.', 2) AND NOT a.attisdropped`, [[...ORGANIZATION_ID_COLUMNS]])).rows[0].n
        expect(existing).toBeGreaterThan(150)
        expect(existing).toBeLessThanOrEqual(ORGANIZATION_ID_COLUMNS.length)
        const report = (await readOrganizationReadiness(runnerOf(c)))!
        expect(report.registry.blockers).toEqual({ malformedIds: 3, caseConflicts: 3 })
        // elearn-, bpmn-, check-, mem- (task settings only), the long id and '' are carried by business tables only; the
        // padded one and Default have memberships, conn- a connection, prof- a profile.
        expect(report.registry.onlyInBusinessTables).toBe(6)
      })
    })

    it('holds memberships an older image writes during the backfill: written meanwhile, the id is registered', async () => {
      const reset = await client()
      try { await reset.query('BEGIN'); await migration.down(kysely(reset)); await reset.query('COMMIT') } finally { await reset.end() }
      const id = `online-${uid()}`
      const [a, b] = [await client(), await client()]
      try {
        await a.query('BEGIN')
        const steps = migration.MO_A2A_UP_STATEMENTS
        const backfill = steps.findIndex(statement => statement.trimStart().startsWith('DO $$') && statement.includes('INSERT INTO public.orgs'))
        expect(backfill).toBeGreaterThan(0)
        for (const statement of steps.slice(0, backfill + 1)) await a.query(statement)
        // The older image writes a membership after the registry was derived and before the foreign keys exist.
        const written = b.query('INSERT INTO user_orgs (user_id, org_id) VALUES ($1, $2)', [`u-${uid()}`, id]).then(() => null, (e: PgError) => e)
        await expectWaiting(b)
        for (const statement of steps.slice(backfill + 1)) await a.query(statement)
        await a.query('COMMIT')
        expect(await written).toBeNull()
      } finally {
        await a.query('ROLLBACK').catch(() => undefined)
        await a.end(); await b.end()
      }
      expect(await org(pool, id)).toMatchObject({ origin: 'auto', created_by: 'system:auto' })
    })
  })

  describe('named two-session cases', () => {
    // Organizations the round-5 two-session cases start from, registered here while the registry is still open: each of
    // those cases then runs on its own (vitest -t) and in any order relative to the case that closes the registry.
    const fixture = { rebind: `rebind-${uid()}`, owner: `e5-own-${uid()}`, other: `e5-oth-${uid()}` }
    beforeAll(async () => {
      expect(await rules(pool)).toMatchObject({ registry: 'open', isolation: 'shadow' })
      for (const id of Object.values(fixture)) await member(pool, id)
    })

    it('membership vs closing its organization: the close waits for the write; a write after the close is refused', async () => {
      const first = `race-${uid()}`, second = `race-${uid()}`
      await member(pool, first); await member(pool, second)
      const [a, b] = [await client(), await client()]
      try {
        // (1) The membership is written first and holds the organization row: closing waits, then succeeds.
        await a.query('BEGIN'); await member(a, first)
        await b.query('BEGIN')
        const closing = close(b, first).then(() => null, (e: PgError) => e)
        await expectWaiting(b)
        await a.query('COMMIT')
        expect(await closing).toBeNull()
        await b.query('COMMIT')
        // (2) The organization is closed first: the membership waits, then sees it closed.
        await b.query('BEGIN'); await close(b, second)
        await a.query('BEGIN')
        const writing = member(a, second).then(() => null, (e: PgError) => e)
        await expectWaiting(a)
        await b.query('COMMIT')
        expect(await writing).toMatchObject({ code: '23514', constraint: 'org_closed' })
        await a.query('ROLLBACK')
      } finally {
        await a.query('ROLLBACK').catch(() => undefined); await b.query('ROLLBACK').catch(() => undefined)
        await a.end(); await b.end()
      }
      expect((await q(`SELECT org_id, status FROM orgs WHERE org_id IN ($1, $2) ORDER BY org_id`, [first, second])).map(r => r.status))
        .toEqual(['closed', 'closed'])
    })

    it('two spellings of one new id registered together: the second waits and takes the next case rank', async () => {
      const base = `Twin-${uid()}`
      const [a, b] = [await client(), await client()]
      try {
        await a.query('BEGIN'); await member(a, base)
        await b.query('BEGIN')
        const second = member(b, base.toUpperCase()).then(() => null, (e: PgError) => e)
        await expectWaiting(b)
        await a.query('COMMIT')
        expect(await second).toBeNull()
        await b.query('COMMIT')
        // The same spelling twice: the second waits and finds it registered.
        await a.query('BEGIN'); await member(a, `${base}-same`)
        await b.query('BEGIN')
        const same = member(b, `${base}-same`).then(() => null, (e: PgError) => e)
        await expectWaiting(b)
        await a.query('COMMIT')
        expect(await same).toBeNull()
        await b.query('COMMIT')
      } finally {
        await a.query('ROLLBACK').catch(() => undefined); await b.query('ROLLBACK').catch(() => undefined)
        await a.end(); await b.end()
      }
      expect((await q(`SELECT org_id, ci_rank FROM orgs WHERE lower(org_id) LIKE lower($1) || '%' ORDER BY ci_rank, org_id`, [base])))
        .toEqual([{ org_id: base, ci_rank: 0 }, { org_id: `${base}-same`, ci_rank: 0 }, { org_id: base.toUpperCase(), ci_rank: 1 }])
      // Clean up the case conflict this left, as an owner-approved merge would.
      await pool.query('DELETE FROM user_orgs WHERE org_id = $1', [base.toUpperCase()])
      await pool.query('DELETE FROM orgs WHERE org_id = $1', [base.toUpperCase()])
    })

    it('registration takes the switch rows in name order: a command holding isolation finds registry free while the writer waits', async () => {
      const id = `order-${uid()}`
      const [a, b] = [await client(), await client()]
      try {
        // A switch command locks every switch row in name order; it holds `isolation` and is about to take `registry`.
        await b.query('BEGIN')
        await b.query(`SELECT 1 FROM org_isolation_rules WHERE rule = 'isolation' FOR UPDATE`)
        await a.query('BEGIN')
        const writing = member(a, id).then(() => null, (e: PgError) => e)
        await expectWaiting(a)
        // The writer waits on `isolation` before it touches `registry`, so the command goes on instead of deadlocking.
        const next = await b.query(`SELECT 1 FROM org_isolation_rules WHERE rule = 'registry' FOR UPDATE NOWAIT`).then(() => null, (e: PgError) => e)
        expect(next).toBeNull()
        await b.query('ROLLBACK')
        expect(await writing).toBeNull()
        await a.query('ROLLBACK')
      } finally {
        await a.query('ROLLBACK').catch(() => undefined); await b.query('ROLLBACK').catch(() => undefined)
        await a.end(); await b.end()
      }
    })

    it('a directory source bound again vs closing its organization: the close waits and is refused; after the close the binding waits and is refused (round 5 A2A-1b)', async () => {
      const id = fixture.rebind
      const conn = await connection(pool, id)
      await pool.query(`UPDATE directory_integrations SET status = 'disabled', sync_enabled = false WHERE id = $1`, [conn])
      const unbind = () => pool.query(`UPDATE org_directory_sources SET state = 'unbound', slot = NULL WHERE org_id = $1`, [id])
      const rebind = (runner: Runner) => runner.query(`UPDATE org_directory_sources SET state = 'bound', slot = 0 WHERE org_id = $1`, [id])
      await unbind()
      const [a, b] = [await client(), await client()]
      try {
        // (1) The binding is written first and holds the organization row: closing waits, then finds a bound source.
        await a.query('BEGIN'); await rebind(a)
        await b.query('BEGIN')
        const closing = close(b, id).then(() => null, (e: PgError) => e)
        await expectWaiting(b)
        await a.query('COMMIT')
        expect(await closing).toMatchObject({ code: '23514', constraint: 'orgs_close_sources_bound' })
        await b.query('ROLLBACK')
        // (2) The organization is closed first: the binding waits, then sees it closed.
        await unbind()
        await b.query('BEGIN'); await close(b, id)
        await a.query('BEGIN')
        const binding = rebind(a).then(() => null, (e: PgError) => e)
        await expectWaiting(a)
        await b.query('COMMIT')
        expect(await binding).toMatchObject({ code: '23514', constraint: 'org_closed' })
        await a.query('ROLLBACK')
      } finally {
        await a.query('ROLLBACK').catch(() => undefined); await b.query('ROLLBACK').catch(() => undefined)
        await a.end(); await b.end()
      }
      expect(await org(pool, id)).toMatchObject({ status: 'closed' })
      expect((await q(`SELECT count(*)::int AS n FROM org_directory_sources WHERE org_id = $1 AND accepts_live`, [id]))[0].n).toBe(0)
    })

    // It closes the registry of the scratch database for good.
    it('registration vs closing the registry: the close waits for a writer that saw it open; a later writer is refused', async () => {
      const early = `early-${uid()}`, late = `late-${uid()}`
      const [a, b] = [await client(), await client()]
      try {
        // (1) A writer registers an unknown id first: closing the registry waits for it, then closes over it.
        await a.query('BEGIN'); await member(a, early)
        await b.query('BEGIN')
        const closing = setRule(b, 'registry', 'closed').then(() => null, (e: PgError) => e)
        await expectWaiting(b)
        await a.query('COMMIT')
        expect(await closing).toBeNull()
        await b.query('ROLLBACK')
        expect(await org(pool, early)).toMatchObject({ origin: 'auto' })
        // (2) The registry closes first: a writer with an unknown id waits for it, then is refused.
        await b.query('BEGIN'); await setRule(b, 'registry', 'closed')
        await a.query('BEGIN')
        const writing = member(a, late).then(() => null, (e: PgError) => e)
        await expectWaiting(a)
        await b.query('COMMIT')
        expect(await writing).toMatchObject({ code: '23503', constraint: 'org_not_registered' })
        await a.query('ROLLBACK')
      } finally {
        await a.query('ROLLBACK').catch(() => undefined); await b.query('ROLLBACK').catch(() => undefined)
        await a.end(); await b.end()
      }
      expect(await org(pool, late)).toBeUndefined()
      expect(await rules(pool)).toMatchObject({ registry: 'closed' })
    })

    // Last: it enforces isolation on the scratch database for good (and latches it).
    it('evidence vs the isolation switch: the switch waits for a disposition in flight and sees it; evidence after the switch waits and is refused (round 5 A2A-4, E5)', async () => {
      const { owner, other } = fixture
      const table = 'integration_stock_prep_project_write_lock'
      await pool.query(`DELETE FROM ${table}`)
      await pool.query(`INSERT INTO org_scoped_tables (table_name, anchor_column, null_policy, key_column) VALUES ($1, 'tenant_id', 'forbidden', 'scope_key')`, [table])
      await pool.query(`INSERT INTO ${table} (scope_key, generation_token, tenant_id) VALUES ('r1', 't', $1)`, [owner])
      await evidence(pool, table, 'r1', owner, 'creator')
      expect(await rules(pool)).toMatchObject({ isolation: 'shadow', multi_org_data: 'absent' })
      // The switch command takes what it stands on in its own transaction (registry closed — unless an earlier case
      // already closed it — and the two rules enforcing), then the switch itself: the session waits only on that.
      const switchOn = async (runner: Runner) => {
        await runner.query(`UPDATE org_isolation_rules SET mode = 'closed', changed_by = 'test' WHERE rule = 'registry' AND mode = 'open'`)
        await setRule(runner, 'single_home', 'enforcing')
        await setRule(runner, 'directory_sources', 'enforcing')
        return { switched: setRule(runner, 'isolation', 'enforcing') }
      }
      const [a, b] = [await client(), await client()]
      try {
        // (1) A disposition is written first: the switch waits for it, then compares with it and is refused.
        await a.query('BEGIN'); await evidence(a, table, 'r1', other, 'owner-approved', 'disposition')
        await b.query('BEGIN')
        const switching = (await switchOn(b)).switched.then(() => null, (e: PgError) => e)
        await expectWaiting(b)
        await a.query('COMMIT')
        expect(await switching).toMatchObject({ code: '23514', constraint: 'oir_isolation_evidence_drift' })
        await b.query('ROLLBACK')
        expect(await rules(pool)).toMatchObject({ isolation: 'shadow', multi_org_data: 'absent' })
        // The backfill run again materializes the verdict; now the switch goes first and evidence waits for it.
        await pool.query(`UPDATE ${table} SET tenant_id = $1 WHERE scope_key = 'r1'`, [other])
        await b.query('BEGIN'); await (await switchOn(b)).switched
        await a.query('BEGIN')
        const writing = evidence(a, table, 'r1', owner, 'late-approval', 'disposition').then(() => null, (e: PgError) => e)
        await expectWaiting(a)
        await b.query('COMMIT')
        expect(await writing).toMatchObject({ code: '23514', constraint: 'obe_isolation_enforced' })
        await a.query('ROLLBACK')
      } finally {
        await a.query('ROLLBACK').catch(() => undefined); await b.query('ROLLBACK').catch(() => undefined)
        await a.end(); await b.end()
      }
      expect(await rules(pool)).toMatchObject({ registry: 'closed', isolation: 'enforcing', multi_org_data: 'latched' })
      expect(await blockers(pool, table)).toEqual({ checked: true, unattributed: '0', unresolved: '0', drift: '0' })
    })
  })

  describe('the frozen column list against the schema the backfill runs on', () => {
    // A database migrated with every migration before this slice is the schema the backfill reads. Each organization
    // column of the manifest that exists there must be in the frozen list (final review: the old guard let a column go
    // missing whenever a later migration merely named its table); a column declared as created after the backfill must
    // not exist there.
    const beforeName = `ms2_regcols_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    let before: Pool

    beforeAll(async () => {
      assertSafeScratchDatabaseName(beforeName)
      await admin.query(`CREATE DATABASE ${beforeName}`)
      const parsed = new URL(baseUrl!)
      parsed.pathname = `/${beforeName}`
      const env = { ...process.env, DATABASE_URL: parsed.toString() }
      delete env.MIGRATION_EXCLUDE
      const run = spawnSync(path.join(backendDir, 'node_modules/.bin/tsx'), [path.join(backendDir, 'tests/helpers/migrate-before.ts'), 'zzzz20261217100000_org_registry'],
        { cwd: backendDir, env, encoding: 'utf8', timeout: 240_000 })
      if (run.status !== 0 || !/MIGRATED_BEFORE zzzz20261217100000_org_registry AT /.test(run.stdout)) {
        throw new Error(`migrating up to the slice failed: ${run.stderr.slice(-2000)}`)
      }
      before = new Pool({ connectionString: parsed.toString(), max: 2 })
    }, 300_000)

    afterAll(async () => {
      await before?.end()
      console.info(formatScratchDropOutcome('org-registry-columns', await dropScratchDatabase(admin, beforeName)))
    }, 60_000)

    it('lists every organization column of the manifest that exists when the backfill runs', async () => {
      expect((await before.query(`SELECT to_regclass('public.orgs') AS registry`)).rows[0].registry).toBeNull()
      const existing = new Set((await before.query(`SELECT table_name || '.' || column_name AS name FROM information_schema.columns
        WHERE table_schema = 'public'`)).rows.map(row => String(row.name)))
      const manifest = Object.entries(REFERENCE_COLUMNS).filter(([, entry]) => entry.target === 'organization').map(([key]) => key)
      const present = manifest.filter(column => existing.has(column))
      const listed = new Set(ORGANIZATION_ID_COLUMNS)
      expect(present.filter(column => !listed.has(column)), 'organization columns the backfill would not read').toEqual([])
      expect(Object.keys(MO_A2A_COLUMNS_CREATED_AFTER_BACKFILL).filter(column => existing.has(column)), 'declared as created later, yet present').toEqual([])
      // The three columns the old guard could have let go missing are among them.
      for (const column of ['tasks.org_id', 'integration_yida_delivery_ledger.tenant_id', 'integration_yida_setting_operations.tenant_id']) {
        expect(present, column).toContain(column)
      }
      expect(present.length).toBeGreaterThan(150)
    })
  })

  // ---- helpers bound to the scratch database ----
  /**
   * A real table among those the switch guard reads (the stock-preparation write lock: a nullable tenant_id, a text
   * key), emptied and registered in this transaction; an attributed one gains the org_attribution column here.
   */
  async function scopedRealTable(c: Client, policy: string): Promise<string> {
    const table = 'integration_stock_prep_project_write_lock'
    expect(ORGANIZATION_ID_COLUMNS).toContain(`${table}.tenant_id`)
    await c.query(`DELETE FROM ${table}`)
    if (policy === 'attributed') {
      await c.query(`ALTER TABLE ${table} ADD COLUMN org_attribution text NOT NULL DEFAULT 'legacy' CHECK (org_attribution IN ('org', 'system', 'legacy'))`)
    }
    await c.query(`INSERT INTO org_scoped_tables (table_name, anchor_column, null_policy, key_column) VALUES ($1, 'tenant_id', $2, 'scope_key')`, [table, policy])
    return table
  }
  /** The E5 backfill as a slice writes it: settled verdicts applied wherever the row differs, not only where empty. */
  async function backfill(c: Client): Promise<number> {
    return (await c.query(`UPDATE integration_stock_prep_project_write_lock r SET tenant_id = v.org_id FROM org_backfill_verdict v
      WHERE v.table_name = 'integration_stock_prep_project_write_lock' AND v.row_id = r.scope_key::text AND v.verdict = 'assigned'
        AND r.tenant_id IS DISTINCT FROM v.org_id`)).rowCount ?? 0
  }
  /** A throwaway table with an org_id column for the shared trigger functions; registered only when asked. */
  async function scopedTable(c: Client, policy: string, options: { fill?: string[]; immutable?: boolean; open?: boolean; register?: boolean } = {}): Promise<string> {
    const table = `mo_a2a_t_${uid().replace(/-/g, '')}`
    const attribution = policy === 'attributed'
      ? `, org_attribution text NOT NULL DEFAULT 'legacy' CHECK (org_attribution IN ('org', 'system', 'legacy'))` : ''
    await c.query(`CREATE TABLE ${table} (id text PRIMARY KEY, org_id text REFERENCES orgs (org_id)${attribution})`)
    if (options.register) await c.query(`INSERT INTO org_scoped_tables VALUES ($1, 'org_id', $2)`, [table, policy])
    if (options.fill) {
      const args = options.fill.map(arg => `'${arg}'`).join(', ')
      await c.query(`CREATE TRIGGER ${table}_org_fill BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION mo.mo_org_fill(${args})`)
    }
    if (options.immutable) await c.query(`CREATE TRIGGER ${table}_org_immutable BEFORE UPDATE OF org_id ON ${table} FOR EACH ROW EXECUTE FUNCTION mo.mo_org_immutable()`)
    if (options.open) await c.query(`CREATE TRIGGER ${table}_org_open BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION mo.mo_org_open()`)
    return table
  }
  function evidence(c: Runner, table: string, row: string, o: string, source: string, level = 'direct') {
    return c.query(`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by) VALUES ($1, $2, $3, $4, $5, 'test')`,
      [table, row, o, source, level])
  }
  async function blockers(c: Runner, table: string): Promise<Row> {
    return (await c.query(`SELECT checked, unattributed::text, unresolved::text, drift::text FROM mo.mo_scoped_table_blockers() WHERE table_name = $1`, [table])).rows[0]
  }
  async function rules(runner: Runner): Promise<Record<string, string>> {
    return Object.fromEntries((await runner.query('SELECT rule, mode FROM org_isolation_rules')).rows.map(r => [String(r.rule), String(r.mode)]))
  }
  function runnerOf(c: Client) { return (sql: string, params?: unknown[]) => c.query(sql, params) }
  async function client(): Promise<Client> {
    const c = new Client({ connectionString: url, application_name: 'mo-a2a-race' })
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
