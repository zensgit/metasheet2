import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { CompiledQuery, Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import * as migration from '../../src/db/migrations/zzzz20261229230000_org_multitable_bases'
import {
  basesOfOrg, sheetsOfBase, sheetsOfBases, sheetsOfOrg, type ListPosition, type ListStatement,
} from '../../src/multitable/readable-batches'
import { readOrganizationReadiness } from '../../src/org/readiness'
import { createMigratedScratchDatabase, type MigratedScratchDatabase } from '../helpers/migrated-scratch-database'
import { orgMigrationsAfter } from '../helpers/org-migrations-after'
import { assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome } from '../helpers/scratch-database'

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('org-multitable-bases.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
const plugin = createRequire(import.meta.url)('../../../../plugins/plugin-integration-core/lib/stock-preparation-own-base.cjs') as {
  deriveStockPreparationBaseId: (tenantId: string) => string
}

type Query = (statement: string, params?: unknown[]) => Promise<Record<string, unknown>[]>

const addOrg = (q: Query) => q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ('branch', 'auto', 'test')`)
const enforce = `UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule = 'isolation'`

async function prepareIsolation(q: Query) {
  await q(`UPDATE org_isolation_rules SET mode = 'closed', changed_by = 'test' WHERE rule = 'registry'`)
  await q(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule IN ('single_home', 'directory_sources')`)
}

async function refused(q: Query, statement: string, constraint: string, code = '23514') {
  await q('SAVEPOINT negative_case')
  await expect(q(statement)).rejects.toMatchObject({ code, constraint })
  await q('ROLLBACK TO SAVEPOINT negative_case')
  await q('RELEASE SAVEPOINT negative_case')
}

describe.runIf(baseUrl)('organization ownership of bases and sheets', () => {
  let scratch: MigratedScratchDatabase
  let database: Kysely<unknown>

  beforeAll(async () => {
    scratch = await createMigratedScratchDatabase(baseUrl!, 'org_bases')
    database = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: scratch.url }) }) })
    for (const later of orgMigrationsAfter('20261229230000')) await database.transaction().execute(later.down)
    await database.transaction().execute(migration.down)
  }, 300_000)

  afterAll(async () => {
    await database?.destroy()
    await scratch?.drop()
  }, 60_000)

  // Each seed runs against the preceding schema, even when the previous case latched isolation.
  function scenario(run: (db: Kysely<unknown>, q: Query) => Promise<void>) {
    return () => database.connection().execute(async db => {
      const q: Query = async (statement, params) =>
        (await db.executeQuery<Record<string, unknown>>(CompiledQuery.raw(statement, params))).rows
      await q('BEGIN')
      try { await run(db, q) } finally { await q('ROLLBACK') }
    })
  }

  it('backfills the sole organization and uses its one default base only on enforced inserts', scenario(async (db, q) => {
    await q(`INSERT INTO meta_bases (id, name) VALUES ('other', 'Other')`)
    await migration.up(db)
    expect(await q('SELECT id, org_id, is_org_default FROM meta_bases ORDER BY id')).toEqual([
      { id: 'base_legacy', org_id: 'default', is_org_default: true },
      { id: 'other', org_id: 'default', is_org_default: false },
    ])
    expect(await q(`INSERT INTO meta_bases (id, name) VALUES ('new', 'New') RETURNING org_id`)).toEqual([{ org_id: 'default' }])
    expect(await q(`INSERT INTO meta_sheets (id, name) VALUES ('shadow', 'Shadow') RETURNING base_id`)).toEqual([{ base_id: null }])
    await q(`DELETE FROM meta_sheets WHERE id = 'shadow'`)
    await refused(q, `UPDATE meta_bases SET is_org_default = true WHERE id = 'other'`, 'meta_bases_one_org_default', '23505')
    await prepareIsolation(q)
    await q(enforce)
    expect(await q(`INSERT INTO meta_sheets (id, name) VALUES ('sheet', 'Sheet') RETURNING base_id`)).toEqual([{ base_id: 'base_legacy' }])
    await refused(q, `UPDATE meta_sheets SET base_id = NULL WHERE id = 'sheet'`, 'sheet_base_required', '23502')
    await refused(q, `DELETE FROM meta_bases WHERE id = 'base_legacy'`, 'sheet_base_required', '23502')
  }))

  it('records exact registries, derived bases, homes and distinct child organizations without guessing', scenario(async (db, q) => {
    await addOrg(q)
    await q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ('branch:west', 'auto', 'test'), (' ', 'auto', 'test')`)
    await q(`INSERT INTO user_home_org (user_id, org_id, set_by) VALUES ('u1', 'default', 'test'), ('u2', 'branch', 'test')`)
    const stock = plugin.deriveStockPreparationBaseId('branch')
    const stats = 'base_el_stats_' + 'a'.repeat(32)
    const result = 'base_el_res_' + 'b'.repeat(32)
    const sheet = 'sht_el_res_' + 'b'.repeat(32)
    await q(`INSERT INTO meta_bases (id, name, created_by, owner_id) VALUES
      ($1, 'stock', NULL, NULL), ($2, 'stats', NULL, NULL), ($3, 'result', NULL, NULL),
      ('agree', 'agree', 'u2', 'u2'), ('conflict', 'conflict', 'u1', 'u2'), ('owner', 'owner', NULL, 'u1'),
      ('mixed', 'mixed', 'u1', NULL), ('child', 'child', NULL, NULL), ('children', 'children', NULL, NULL)`,
      [stock, stats, result])
    await q(`INSERT INTO elearning_stats_multitable_sheets (org_id, base_id, sheet_id)
      VALUES ('branch', $1, 'sht_el_stats_' || repeat('a', 32))`, [stats])
    await q(`INSERT INTO meta_sheets (id, name, base_id) VALUES ($1, 'result', $2)`, [sheet, result])
    await q(`INSERT INTO elearning_assignment_result_sheets (org_id, actor_id, assignment_id, base_id, sheet_id, learner_ids)
      VALUES ('default', 'actor', gen_random_uuid(), $1, $2, ARRAY['learner'])`, [result, sheet])
    await q(`INSERT INTO meta_sheets (id, name, base_id) VALUES
      ('a', 'a', 'agree'), ('b', 'b', 'agree'), ('c', 'c', 'mixed'), ('d', 'd', 'child'),
      ('e', 'e', 'children'), ('f', 'f', 'children'), ('g', 'g', 'base_legacy'), ('h', 'h', 'base_legacy')`)
    await q(`INSERT INTO plugin_multitable_object_registry (sheet_id, project_id, object_id, plugin_name) VALUES
      ('a', 'branch:integration-core', 'a', 'plugin-integration-core'), ('b', 'branch:integration-core', 'b', 'plugin-integration-core'),
      ('c', 'branch:attendance', 'c', 'plugin-attendance'), ('d', 'branch:west:after-sales', 'd', 'plugin-after-sales'),
      ('e', 'default:plugin-integration-core', 'e', 'plugin-integration-core'), ('f', 'branch:after-sales', 'f', 'plugin-after-sales'),
      ('g', 'absent:attendance', 'g', 'plugin-attendance'), ('h', 'branch:unknown', 'h', 'plugin-integration-core')`)
    await migration.up(db)
    const bases = await q(`SELECT b.id, b.org_id, b.is_org_default, v.verdict FROM meta_bases b
      LEFT JOIN org_backfill_verdict v ON v.table_name = 'meta_bases' AND v.row_id = b.id`)
    expect(Object.fromEntries(bases.map(b => [b.id, [b.org_id, b.verdict]]))).toEqual({
      base_legacy: [null, null], [stock]: ['branch', 'assigned'], [stats]: ['branch', 'assigned'], [result]: ['default', 'assigned'],
      agree: ['branch', 'assigned'], owner: ['default', 'assigned'], conflict: [null, 'conflict'],
      child: [null, 'unassignable'], children: [null, 'mixed'], mixed: [null, 'mixed'],
    })
    expect(bases.every(b => b.is_org_default === false)).toBe(true)
    expect(await q(`SELECT source, level, org_id FROM org_backfill_evidence WHERE row_id = 'agree' ORDER BY source`)).toEqual([
      { source: 'created_by_home', level: 'direct', org_id: 'branch' },
      { source: 'owner_home', level: 'direct', org_id: 'branch' },
      { source: 'plugin_registry', level: 'child', org_id: 'branch' },
    ])
    expect(await q(`SELECT org_id FROM org_backfill_evidence WHERE row_id = 'child'`)).toEqual([{ org_id: 'branch:west' }])
    // A registered yet malformed id is still an invalid organization anchor.
    await q(`INSERT INTO meta_bases (id, name, org_id) VALUES ('invalid', 'Invalid', ' ')`)
    expect(await q(`SELECT unattributed FROM mo.mo_scoped_table_blockers() WHERE table_name = 'meta_bases'`))
      .toEqual([{ unattributed: '6' }])
  }))

  it('holds sheet writers during backfill without rewriting the sheets or blocking sheet reads', scenario(async (db, q) => {
    await q(`INSERT INTO meta_sheets (id, name, base_id) SELECT 's' || n, 'Sheet', 'base_legacy' FROM generate_series(1, 2000) n`)
    await q(`INSERT INTO plugin_multitable_object_registry (sheet_id, project_id, object_id, plugin_name)
      SELECT id, 'default:integration-core', id, 'plugin-integration-core' FROM meta_sheets`)
    await migration.up(db)
    const locks = await q(`SELECT relation::regclass::text AS name, mode FROM pg_locks
      WHERE pid = pg_backend_pid() AND granted AND relation IN ('meta_bases'::regclass, 'meta_sheets'::regclass, 'orgs'::regclass)`)
    expect(locks).toEqual(expect.arrayContaining([
      { name: 'meta_bases', mode: 'AccessExclusiveLock' },
      { name: 'meta_sheets', mode: 'ShareRowExclusiveLock' },
      { name: 'orgs', mode: 'ShareRowExclusiveLock' },
    ]))
    expect(locks).not.toContainEqual({ name: 'meta_sheets', mode: 'AccessExclusiveLock' })
    expect(await q(`SELECT count(*)::int AS n FROM meta_sheets WHERE base_id = 'base_legacy'`)).toEqual([{ n: 2000 }])
    expect(await q(`SELECT org_id FROM org_backfill_evidence WHERE level = 'child'`)).toEqual([{ org_id: 'default' }])
  }))

  it('preserves shadow writes, including unowned bases, cross-base moves and ON DELETE SET NULL', scenario(async (db, q) => {
    await addOrg(q)
    await migration.up(db)
    expect(await q(`INSERT INTO meta_bases (id, name, org_id) VALUES ('a','A',NULL), ('b','B','branch') RETURNING org_id`))
      .toEqual([{ org_id: null }, { org_id: 'branch' }])
    await q(`UPDATE meta_bases SET org_id = 'default' WHERE id = 'a'`)
    await q(`INSERT INTO meta_sheets (id, name) VALUES ('s', 'Sheet')`)
    await q(`UPDATE meta_sheets SET base_id = 'a' WHERE id = 's'`)
    await q(`UPDATE meta_sheets SET base_id = 'b' WHERE id = 's'`)
    await q(`DELETE FROM meta_bases WHERE id = 'b'`)
    expect(await q(`SELECT base_id FROM meta_sheets WHERE id = 's'`)).toEqual([{ base_id: null }])
    expect(await q(`SELECT table_name, checked, unattributed FROM mo.mo_scoped_table_blockers() ORDER BY table_name`))
      .toEqual([{ table_name: 'meta_bases', checked: true, unattributed: '1' }, { table_name: 'meta_sheets', checked: true, unattributed: '1' }])
  }))

  it('counts both tables, blocks unresolved evidence and drift, and reapplies dispositions to old and empty values', scenario(async (db, q) => {
    await addOrg(q)
    await q(`INSERT INTO user_home_org (user_id, org_id, set_by) VALUES ('a', 'default', 'test'), ('b', 'branch', 'test')`)
    await q(`INSERT INTO meta_bases (id, name, created_by, owner_id) VALUES ('wrong', 'Wrong', 'a', NULL), ('mixed', 'Mixed', 'a', 'b')`)
    await q(`INSERT INTO meta_sheets (id, name) VALUES ('s', 'Sheet')`)
    await migration.up(db)
    const readiness = async () => (await readOrganizationReadiness(async (statement, params) => ({ rows: await q(statement, params) })))!.isolation
    expect(await readiness()).toMatchObject({ scopedTables: 2, blockers: {
      uncheckedTables: 0, unattributedRows: 3, unresolvedEvidenceRows: 1, evidenceDriftRows: 0,
    } })
    await prepareIsolation(q)
    await refused(q, enforce, 'oir_isolation_unattributed')
    await q(`UPDATE meta_bases SET org_id = 'default' WHERE id IN ('base_legacy', 'mixed')`)
    await refused(q, enforce, 'oir_isolation_evidence_unresolved')
    await q(`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by) VALUES
      ('meta_bases', 'wrong', 'branch', 'decision', 'disposition', 'test'),
      ('meta_bases', 'mixed', 'default', 'decision', 'disposition', 'test'),
      ('meta_bases', 'base_legacy', 'default', 'decision', 'disposition', 'test')`)
    expect((await readiness()).blockers).toMatchObject({ unresolvedEvidenceRows: 0, evidenceDriftRows: 1 })
    await refused(q, enforce, 'oir_isolation_evidence_drift')
    await q(`UPDATE meta_bases SET org_id = NULL WHERE id = 'base_legacy'`)
    await migration.applyBaseVerdicts(db)
    await migration.applyBaseVerdicts(db)
    expect(await q('SELECT id, org_id, is_org_default FROM meta_bases ORDER BY id')).toEqual([
      { id: 'base_legacy', org_id: 'default', is_org_default: true },
      { id: 'mixed', org_id: 'default', is_org_default: false },
      { id: 'wrong', org_id: 'branch', is_org_default: false },
    ])
    await refused(q, enforce, 'oir_isolation_unattributed')
    await q(`UPDATE meta_sheets SET base_id = 'mixed' WHERE id = 's'`)
    await q(enforce)
    expect(await readiness()).toMatchObject({ mode: 'enforcing', multiOrgData: 'latched', blockers: {
      uncheckedTables: 0, unattributedRows: 0, unresolvedEvidenceRows: 0, evidenceDriftRows: 0,
    } })
  }))

  it('leaves an organization the default base it has when a decision brings it the legacy base', scenario(async (db, q) => {
    await addOrg(q)
    await q(`INSERT INTO user_home_org (user_id, org_id, set_by) VALUES ('a', 'default', 'test'), ('b', 'branch', 'test')`)
    await q(`UPDATE meta_bases SET created_by = 'a', owner_id = 'b' WHERE id = 'base_legacy'`)
    await migration.up(db)
    // Two homes disagree, so the legacy base waits for a decision while each organization starts a base of its own.
    await q(`INSERT INTO meta_bases (id, name, org_id, is_org_default) VALUES ('first', 'First', 'default', true), ('second', 'Second', 'branch', true)`)
    const decide = async (org: string) => {
      await q(`DELETE FROM org_backfill_evidence WHERE table_name = 'meta_bases' AND row_id = 'base_legacy' AND level = 'disposition'`)
      await q(`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by)
        VALUES ('meta_bases', 'base_legacy', $1, 'decision', 'disposition', 'test')`, [org])
      await migration.applyBaseVerdicts(db)
      return q('SELECT id, org_id, is_org_default FROM meta_bases ORDER BY id')
    }
    expect(await decide('default')).toEqual([
      { id: 'base_legacy', org_id: 'default', is_org_default: false },
      { id: 'first', org_id: 'default', is_org_default: true },
      { id: 'second', org_id: 'branch', is_org_default: true },
    ])
    // Without another default base the legacy base is it, and gives the mark up on the way to an organization that has one.
    await q(`DELETE FROM meta_bases WHERE id = 'first'`)
    expect(await decide('default')).toEqual([
      { id: 'base_legacy', org_id: 'default', is_org_default: true },
      { id: 'second', org_id: 'branch', is_org_default: true },
    ])
    expect(await decide('branch')).toEqual([
      { id: 'base_legacy', org_id: 'branch', is_org_default: false },
      { id: 'second', org_id: 'branch', is_org_default: true },
    ])
  }))

  it('requires open organization ownership and freezes it on both tables under enforcement', scenario(async (db, q) => {
    await migration.up(db)
    await addOrg(q)
    await q(`INSERT INTO orgs (org_id, origin, created_by) VALUES ('closed', 'auto', 'test')`)
    await q(`UPDATE orgs SET status = 'closed', closed_at = now() WHERE org_id = 'closed'`)
    await prepareIsolation(q)
    await q(enforce)
    await refused(q, `INSERT INTO meta_bases (id, name) VALUES ('empty', 'Empty')`, 'org_id_required', '23502')
    await refused(q, `INSERT INTO meta_bases (id, name, org_id) VALUES ('bad', 'Bad', 'unknown')`, 'org_not_registered', '23503')
    await refused(q, `INSERT INTO meta_bases (id, name, org_id) VALUES ('bad', 'Bad', 'closed')`, 'org_closed')
    await q(`INSERT INTO meta_bases (id, name, org_id) VALUES ('a', 'A', 'default'), ('b', 'B', 'branch')`)
    await refused(q, `UPDATE meta_bases SET org_id = 'branch' WHERE id = 'a'`, 'org_id_immutable')
    await refused(q, `UPDATE meta_bases SET org_id = NULL WHERE id = 'a'`, 'org_id_immutable')
    await q(`UPDATE meta_bases SET name = 'Same', org_id = 'default' WHERE id = 'a'`)
    await refused(q, `INSERT INTO meta_sheets (id, name) VALUES ('s', 'Sheet')`, 'sheet_base_required', '23502')
    await q(`INSERT INTO meta_sheets (id, name, base_id) VALUES ('s', 'Sheet', 'base_legacy')`)
    await q(`UPDATE meta_sheets SET base_id = 'a' WHERE id = 's'`)
    await refused(q, `UPDATE meta_sheets SET base_id = 'b' WHERE id = 's'`, 'sheet_base_same_org')
    await refused(q, `DELETE FROM meta_bases WHERE id = 'a'`, 'sheet_base_required', '23502')
    expect(await q(`SELECT base_id FROM meta_sheets WHERE id = 's'`)).toEqual([{ base_id: 'a' }])
    await q(`DELETE FROM meta_sheets WHERE id = 's'`)
    await q(`DELETE FROM meta_bases WHERE id = 'a'`)
    await expect(migration.down(db)).rejects.toMatchObject({ code: '55000', message: expect.stringMatching(/latched/) })
  }))

  it('restores the previous blocker function and leaves unrelated evidence intact on down, then reproduces the rows', scenario(async (db, q) => {
    const definition = () => q(`SELECT pg_get_functiondef('mo.mo_scoped_table_blockers()'::regprocedure) AS body`)
    const original = await definition()
    await q(`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by)
      VALUES ('unrelated', 'row', 'default', 'decision', 'disposition', 'test')`)
    await migration.up(db)
    const snapshot = () => q(`SELECT b.id, b.org_id, b.is_org_default, e.source, e.level FROM meta_bases b
      JOIN org_backfill_evidence e ON e.table_name = 'meta_bases' AND e.row_id = b.id ORDER BY b.id, e.source`)
    const before = await snapshot()
    expect(before).toEqual([{ id: 'base_legacy', org_id: 'default', is_org_default: true, source: 'single_org', level: 'direct' }])
    expect(await definition()).not.toEqual(original)
    await migration.down(db)
    expect(await definition()).toEqual(original)
    expect(await q('SELECT table_name FROM org_backfill_evidence')).toEqual([{ table_name: 'unrelated' }])
    expect(await q('SELECT table_name FROM org_scoped_tables')).toEqual([])
    expect(await q(`SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'meta_bases' AND column_name IN ('org_id', 'is_org_default')`)).toEqual([])
    expect(await q(`SELECT to_regprocedure('mo.mo_sheet_base_guard()') AS guard, (SELECT count(*)::int FROM pg_indexes
      WHERE indexname IN ('meta_bases_one_org_default', 'meta_bases_listed', 'meta_sheets_listed', 'meta_sheets_base_listed')) AS indexes`))
      .toEqual([{ guard: null, indexes: 0 }])
    await migration.up(db)
    expect(await snapshot()).toEqual(before)
  }))

  it('keeps what others noted about bases and sheets through down and up', scenario(async (db, q) => {
    await migration.up(db)
    const evidence = () => q(`SELECT table_name, row_id, source, level, noted_by FROM org_backfill_evidence ORDER BY table_name, source`)
    const own = { table_name: 'meta_bases', row_id: 'base_legacy', source: 'single_org', level: 'direct', noted_by: 'migration:h1' }
    expect(await evidence()).toEqual([own])
    await q(`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by) VALUES
      ('meta_bases', 'base_legacy', 'default', 'inventory', 'direct', 'audit'), ('meta_sheets', 's', 'default', 'inventory', 'child', 'audit')`)
    const others = [
      { table_name: 'meta_bases', row_id: 'base_legacy', source: 'inventory', level: 'direct', noted_by: 'audit' },
      { table_name: 'meta_sheets', row_id: 's', source: 'inventory', level: 'child', noted_by: 'audit' },
    ]
    await migration.down(db)
    expect(await evidence()).toEqual(others)
    await migration.up(db)
    expect(await evidence()).toEqual([others[0], own, others[1]])
    // The same source noted by someone else is not written twice, and is still there after the next down.
    await migration.down(db)
    await q(`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by)
      VALUES ('meta_bases', 'base_legacy', 'default', 'single_org', 'direct', 'audit')`)
    const three = [others[0], { ...own, noted_by: 'audit' }, others[1]]
    await migration.up(db)
    expect(await evidence()).toEqual(three)
    expect(await q('SELECT org_id, is_org_default FROM meta_bases')).toEqual([{ org_id: 'default', is_org_default: true }])
    await migration.down(db)
    expect(await evidence()).toEqual(three)
  }))

  it.each<[string, RegExp, (q: Query) => Promise<unknown>]>([
    ['an organization given by hand', /organization of a base cannot be derived again/,
      q => q(`INSERT INTO meta_bases (id, name, org_id) VALUES ('by-hand', 'By hand', 'branch')`)],
    ['an organization whose evidence has changed since', /organization of a base cannot be derived again/,
      q => q(`UPDATE meta_bases SET created_by = 'b' WHERE id = 'homed'`)],
    ['a default base other than the legacy one', /default base cannot be derived again/,
      q => q(`UPDATE meta_bases SET is_org_default = true WHERE id = 'homed'`)],
    ['a mark on a base deleted since', /default base cannot be derived again/,
      q => q(`UPDATE meta_bases SET is_org_default = true, deleted_at = now() WHERE id = 'homed'`)],
  ])('refuses down where up would not write the rows again: %s', async (_name, message, change) => {
    await scenario(async (db, q) => {
      await addOrg(q)
      await q(`INSERT INTO user_home_org (user_id, org_id, set_by) VALUES ('a', 'default', 'test'), ('b', 'branch', 'test')`)
      await q(`INSERT INTO meta_bases (id, name, created_by) VALUES ('homed', 'Homed', 'a')`)
      await migration.up(db)
      await q('SAVEPOINT unchanged')
      await migration.down(db)
      await q('ROLLBACK TO SAVEPOINT unchanged')
      await change(q)
      await expect(migration.down(db)).rejects.toMatchObject({ code: '55000', message: expect.stringMatching(message) })
    })()
  })

  it('goes back and comes again only where a deleted default base would come back as it was', scenario(async (db, q) => {
    const legacy = () => q(`SELECT org_id, is_org_default, deleted_at IS NOT NULL AS deleted FROM meta_bases WHERE id = 'base_legacy'`)
    const mark = (at: string) => q(`UPDATE meta_bases SET deleted_at = ${at} WHERE id = 'base_legacy'`)
    const refusesDown = async () => {
      await q('SAVEPOINT asked')
      await expect(migration.down(db)).rejects.toMatchObject({ code: '55000', message: expect.stringMatching(/default base cannot be derived again/) })
      await q('ROLLBACK TO SAVEPOINT asked')
    }
    const roundTrip = async () => { await migration.down(db); await migration.up(db) }
    await migration.up(db)
    const live = [{ org_id: 'default', is_org_default: true, deleted: false }]
    expect(await legacy()).toEqual(live)
    // Deleted with its mark: up leaves deleted bases unmarked, so going back would cost it the mark it comes back with.
    await mark('now()')
    await refusesDown()
    await mark('NULL')
    expect(await legacy()).toEqual(live)
    await roundTrip()
    expect(await legacy()).toEqual(live)

    // Deleted before the backfill it never had a mark: the same rows with and without the way back, deleted and restored.
    await migration.down(db)
    await mark('now()')
    await migration.up(db)
    const unmarked = [{ org_id: 'default', is_org_default: false, deleted: true }]
    expect(await legacy()).toEqual(unmarked)
    await roundTrip()
    expect(await legacy()).toEqual(unmarked)
    await mark('NULL')
    expect(await legacy()).toEqual([{ ...unmarked[0], deleted: false }])
    // Now up would mark it. That is no way back either, until the verdicts have been applied again.
    await refusesDown()
    await migration.applyBaseVerdicts(db)
    expect(await legacy()).toEqual(live)
    await roundTrip()
    expect(await legacy()).toEqual(live)
  }))

  it('refuses down while up would give the legacy base an organization, and with it the mark, that it does not have', scenario(async (db, q) => {
    const legacy = () => q(`SELECT org_id, is_org_default FROM meta_bases WHERE id = 'base_legacy'`)
    await addOrg(q)
    await q(`UPDATE meta_bases SET created_by = 'a', owner_id = NULL WHERE id = 'base_legacy'`)
    await migration.up(db)
    const nobodys = [{ org_id: null, is_org_default: false }]
    expect(await legacy()).toEqual(nobodys)
    await q('SAVEPOINT applied')
    // Nothing says whose it is: it goes back and comes again as it was.
    await migration.down(db)
    await migration.up(db)
    expect(await legacy()).toEqual(nobodys)
    await q('ROLLBACK TO SAVEPOINT applied')
    await q(`INSERT INTO user_home_org (user_id, org_id, set_by) VALUES ('a', 'branch', 'test')`)
    await q('SAVEPOINT asked')
    await expect(migration.down(db)).rejects.toMatchObject({ code: '55000', message: expect.stringMatching(/default base cannot be derived again/) })
    await q('ROLLBACK TO SAVEPOINT asked')
    // Deleted it gets no mark either way.
    await q(`UPDATE meta_bases SET deleted_at = now() WHERE id = 'base_legacy'`)
    await migration.down(db)
    await migration.up(db)
    expect(await legacy()).toEqual([{ org_id: 'branch', is_org_default: false }])
  }))

  it('finds the next batch of every strict list by an index, without sorting or looking at the rows before', scenario(async (db, q) => {
    await addOrg(q)
    await migration.up(db)
    // Only the rows matter here: no triggers, no checks of keys. One sheet in ten is in the same base.
    await q('SET LOCAL session_replication_role = replica')
    await q(`INSERT INTO meta_bases (id, name, org_id, created_at)
      SELECT 'b' || n, 'Base', CASE WHEN n % 10 = 0 THEN 'default' ELSE 'branch' END, now() - n * interval '1 second' FROM generate_series(1, 20000) n`)
    await q(`INSERT INTO meta_sheets (id, name, base_id, created_at)
      SELECT 's' || n, 'Sheet', 'b' || CASE WHEN n % 10 = 0 THEN 1 ELSE 2 + n % 19999 END, now() - n * interval '1 millisecond' FROM generate_series(1, 60000) n`)
    await q('SET LOCAL session_replication_role = origin')
    await q('ANALYZE meta_bases')
    await q('ANALYZE meta_sheets')
    const at = async (table: string, where: string, offset: number) => (await q(`SELECT id, created_at::text AS "listedAt" FROM ${table}
      WHERE ${where} ORDER BY created_at, id OFFSET ${offset} LIMIT 1`))[0] as unknown as ListPosition
    interface Plan { 'Node Type': string; 'Index Name'?: string; 'Relation Name'?: string; 'Actual Rows': number; 'Actual Loops': number; 'Rows Removed by Filter'?: number; Plans?: Plan[] }
    const plan = async ({ sql: statement, params }: ListStatement) => {
      const nodes: Plan[] = []
      const visit = (node: Plan): void => { nodes.push(node); node.Plans?.forEach(visit) }
      const [row] = await q('EXPLAIN (ANALYZE, FORMAT JSON) ' + statement, params)
      visit((row!['QUERY PLAN'] as Array<{ Plan: Plan }>)[0]!.Plan)
      const scan = nodes.find(node => node['Index Name']?.endsWith('_listed'))
      return {
        index: scan?.['Index Name'], sorts: nodes.filter(node => node['Node Type'].includes('Sort')).length,
        looked: scan ? (scan['Actual Rows'] + (scan['Rows Removed by Filter'] ?? 0)) * scan['Actual Loops'] : Infinity,
      }
    }
    const hidden = '^nothing-like-this$'
    const bases = await plan(basesOfOrg('branch', hidden, await at('meta_bases', `org_id = 'branch'`, 9000), 200))
    expect(bases).toEqual({ index: 'meta_bases_listed', sorts: 0, looked: 200 })
    // About nine sheets in ten are of this organization: a few of the other are passed on the way.
    const sheets = await plan(sheetsOfOrg('branch', hidden, await at('meta_sheets', 'true', 30_000), 200))
    expect(sheets).toMatchObject({ index: 'meta_sheets_listed', sorts: 0 })
    expect(sheets.looked).toBeLessThan(600)
    const ofBase = await plan(sheetsOfBase('b1', null, await at('meta_sheets', `base_id = 'b1'`, 3000), 200))
    // The one sort is of the rows of the batch itself.
    expect(ofBase).toEqual({ index: 'meta_sheets_base_listed', sorts: 1, looked: 200 })
    const reached = await at('meta_sheets', `base_id = 'b1'`, 3000)
    const ofBases = await plan(sheetsOfBases([{ baseId: 'b1', ...reached }, { baseId: 'b2', listedAt: '-infinity', id: '' }], 100))
    expect(ofBases).toMatchObject({ index: 'meta_sheets_base_listed', sorts: 1 })
    expect(ofBases.looked).toBeLessThanOrEqual(200)
  }), 120_000)

  it('adds two tables and one column to what the switch reads, and nothing else', scenario(async (db, q) => {
    // Both lists are closed inside the function: a name too many would let the switch read a table nobody asked for.
    const lists = async () => {
      const [{ body }] = await q(`SELECT pg_get_functiondef('mo.mo_scoped_table_blockers()'::regprocedure) AS body`) as Array<{ body: string }>
      const names = [...body.matchAll(/'([a-z0-9_]+(?:\.[a-z0-9_]+)?)'/g)].map(match => match[1]!)
      return { columns: names.filter(name => name.includes('.')), tables: names.filter(name => !name.includes('.')) }
    }
    const added = (before: string[], after: string[]) => after.filter(name => !before.includes(name)).sort()
    const before = await lists()
    await migration.up(db)
    const after = await lists()
    expect(added(before.tables, after.tables)).toEqual(['meta_bases', 'meta_sheets'])
    expect(added(before.columns, after.columns)).toEqual(['meta_bases.org_id'])
    expect([added(after.tables, before.tables), added(after.columns, before.columns)]).toEqual([[], []])
    // One entry each, and the lists are there to be read at all.
    expect([after.tables.length - before.tables.length, after.columns.length - before.columns.length]).toEqual([2, 1])
    expect(before.columns.length).toBeGreaterThan(100)
  }))

  it('gives the mark to the legacy base where the only default of its organization is deleted', scenario(async (db, q) => {
    await migration.up(db)
    await q(`UPDATE meta_bases SET is_org_default = false WHERE id = 'base_legacy'`)
    await q(`INSERT INTO meta_bases (id, name, org_id, is_org_default, deleted_at) VALUES ('gone', 'Gone', 'default', true, now())`)
    await migration.applyBaseVerdicts(db)
    expect(await q('SELECT id, org_id, is_org_default, deleted_at IS NOT NULL AS deleted FROM meta_bases ORDER BY id')).toEqual([
      { id: 'base_legacy', org_id: 'default', is_org_default: true, deleted: false },
      { id: 'gone', org_id: 'default', is_org_default: true, deleted: true },
    ])
  }))

  it('takes a deleted base for nobody\'s default', scenario(async (db, q) => {
    await q(`UPDATE meta_bases SET deleted_at = now() WHERE id = 'base_legacy'`)
    await migration.up(db)
    expect(await q('SELECT id, org_id, is_org_default FROM meta_bases')).toEqual([{ id: 'base_legacy', org_id: 'default', is_org_default: false }])
    // One that is deleted with its mark leaves the place, and only one live base can have it.
    await q(`INSERT INTO meta_bases (id, name, org_id, is_org_default, deleted_at) VALUES ('gone', 'Gone', 'default', true, now())`)
    await prepareIsolation(q)
    await q(enforce)
    await refused(q, `INSERT INTO meta_sheets (id, name) VALUES ('s', 'Sheet')`, 'sheet_base_required', '23502')
    await q(`INSERT INTO meta_bases (id, name, org_id, is_org_default) VALUES ('next', 'Next', 'default', true)`)
    await refused(q, `INSERT INTO meta_bases (id, name, org_id, is_org_default) VALUES ('third', 'Third', 'default', true)`, 'meta_bases_one_org_default', '23505')
    await refused(q, `UPDATE meta_bases SET deleted_at = NULL WHERE id = 'gone'`, 'meta_bases_one_org_default', '23505')
    expect(await q(`INSERT INTO meta_sheets (id, name) VALUES ('s', 'Sheet') RETURNING base_id`)).toEqual([{ base_id: 'next' }])
    // The legacy base comes back beside the default the organization has meanwhile.
    await q(`UPDATE meta_bases SET deleted_at = NULL WHERE id = 'base_legacy'`)
    await migration.applyBaseVerdicts(db)
    expect(await q('SELECT id FROM meta_bases WHERE is_org_default AND deleted_at IS NULL')).toEqual([{ id: 'next' }])
  }))

  for (const table of ['meta_bases', 'meta_sheets']) {
    it(`refuses down with a disposition for ${table}`, scenario(async (db, q) => {
      await migration.up(db)
      await q(`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by)
        VALUES ($1, 'row', 'default', 'decision', 'disposition', 'test')`, [table])
      await expect(migration.down(db)).rejects.toMatchObject({ code: '55000', message: expect.stringMatching(/disposition/) })
    }))
  }

  it('refuses down when a rule has left its initial mode even without a latch', scenario(async (db, q) => {
    await migration.up(db)
    await q(`UPDATE org_isolation_rules SET mode = 'enforcing', changed_by = 'test' WHERE rule = 'single_home'`)
    await q('SAVEPOINT changed')
    await expect(migration.down(db)).rejects.toMatchObject({ code: '55000', message: expect.stringMatching(/initial mode/) })
    await q('ROLLBACK TO SAVEPOINT changed')
    await q(`UPDATE org_isolation_rules SET mode = 'shadow', changed_by = 'test' WHERE rule = 'single_home'`)
    await expect(migration.down(db)).rejects.toMatchObject({ code: '55000', message: expect.stringMatching(/initial mode/) })
  }))
})

describe.runIf(baseUrl)('the runner of the migrations and a statement longer than the limit of the client', () => {
  const name = `ms2_migration_limit_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  let admin: Pool

  beforeAll(async () => {
    assertSafeScratchDatabaseName(name)
    admin = new Pool({ connectionString: baseUrl, max: 2 })
    await admin.query(`CREATE DATABASE ${name}`)
  })

  afterEach(() => {
    vi.doUnmock('../../src/db/migration-provider')
    vi.resetModules()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  afterAll(async () => {
    try {
      console.info(formatScratchDropOutcome('migration_limit', await dropScratchDatabase(admin, name)))
    } finally {
      await admin.end()
    }
  }, 60_000)

  it.each([
    ['keeps a client limit that was set', '200', 'Error: Query read timeout', [[1]]],
    ['waits as long as a migration may run when none was set', '', 'migration "slow" was executed successfully', []],
  ] as const)('%s', async (_name, limit, expected, exits) => {
    vi.stubEnv('DATABASE_URL', Object.assign(new URL(baseUrl!), { pathname: `/${name}` }).toString())
    vi.stubEnv('DB_QUERY_TIMEOUT', limit)
    vi.resetModules()
    vi.doMock('../../src/db/migration-provider', () => ({
      createCoreBackendMigrationProvider: () => ({
        getMigrations: async () => ({ slow: { up: (db: Kysely<unknown>) => sql`SELECT pg_sleep(0.6)`.execute(db) } }),
      }),
    }))
    const { pool } = await import('../../src/db/pg')
    // Without the runner this is the pool of a serving process, and its limit stays.
    expect(pool!.options.query_timeout).toBe(Number(limit || 30_000))
    pool!.options.query_timeout = 200
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const said: string[] = []
    for (const level of ['log', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => { said.push(...parts.map(String)) })
    }
    const args = process.argv
    process.argv = ['node', 'migrate.ts']
    try {
      await import('../../src/db/migrate')
    } finally {
      process.argv = args
    }
    await vi.waitFor(() => expect(pool!.ended).toBe(true), { timeout: 30_000, interval: 50 })
    expect(said).toContain(expected)
    expect(exit.mock.calls).toEqual(exits)
  }, 60_000)
})
