/**
 * MO-A2b (ADR v5 B.1, C.1 MO-A2b) on real tables: the organization registry commands against the MO-A2a database rules.
 *
 * Runs in its own scratch database, migrated with the production `db:migrate` (all migrations, no exclusions). Every
 * case runs in its own rolled-back transaction, through the same functions the routes call:
 *   - creating an organization is refused while isolation is in shadow, and nothing is written;
 *   - with isolation enforced it creates the organization and its profile row, adds no membership, and latches
 *     multi-organization data; ids that exist, differ only by case, are malformed or reserved are refused;
 *   - suspend, resume and close move only from the right state; default stays open; a bound directory source blocks
 *     closing; a closed organization stays closed and cannot be deleted;
 *   - closing the registry locks every switch row, is refused by malformed or case-conflicting ids, and is one way.
 */
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { Client, Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  OrgRegistryError,
  changeOrganizationStatus,
  closeRegistry,
  createOrganization,
  listOrganizations,
  readOrganization,
} from '../../src/org/org-registry'
import { assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome } from '../helpers/scratch-database'

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('org-lifecycle.db.test.ts: DATABASE_URL is required when EXPECT_DB=1')
const suite = baseUrl ? describe : describe.skip

const backendDir = path.resolve(__dirname, '../..')
const scratchName = `ms2_life_${randomUUID().replace(/-/g, '').slice(0, 12)}`
const uid = () => randomUUID().slice(0, 8)

type Row = Record<string, unknown>

suite('MO-A2b organization lifecycle on real tables', () => {
  let admin: Pool
  let url: string

  async function refused(run: Promise<unknown>, status: number, code: string): Promise<void> {
    const error = await run.then(() => null, (failure: unknown) => failure)
    expect(error, `expected ${code}`).toBeInstanceOf(OrgRegistryError)
    expect((error as OrgRegistryError).code).toBe(code)
    expect((error as OrgRegistryError).status).toBe(status)
  }
  const member = (c: Client, org: string) => c.query('INSERT INTO user_orgs (user_id, org_id) VALUES ($1, $2)', [`u-${uid()}`, org])
  const setRule = (c: Client, rule: string, mode: string) => c.query(`UPDATE org_isolation_rules SET mode = $2, changed_by = 'test' WHERE rule = $1`, [rule, mode])
  const rules = async (c: Client): Promise<Record<string, string>> =>
    Object.fromEntries((await c.query('SELECT rule, mode FROM org_isolation_rules')).rows.map((r: Row) => [String(r.rule), String(r.mode)]))
  /** Isolation enforced the way MO-S3's command will: registry closed (by this slice's command), then the rules. */
  async function enforceIsolation(c: Client): Promise<void> {
    await closeRegistry(c, 'test-admin')
    await setRule(c, 'single_home', 'enforcing')
    await setRule(c, 'directory_sources', 'enforcing')
    await setRule(c, 'isolation', 'enforcing')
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
  }, 300_000)

  afterAll(async () => {
    if (admin) {
      console.info(formatScratchDropOutcome('org-lifecycle', await dropScratchDatabase(admin, scratchName)))
      await admin.end()
    }
  }, 60_000)

  async function inTransaction(run: (c: Client) => Promise<void>): Promise<void> {
    const c = new Client({ connectionString: url, application_name: 'mo-a2b-lifecycle' })
    await c.connect()
    try { await c.query('BEGIN'); await run(c) } finally { await c.query('ROLLBACK').catch(() => undefined); await c.end() }
  }

  describe('creating an organization', () => {
    it('is refused while isolation is in shadow, and writes nothing', async () => {
      await inTransaction(async c => {
        await c.query('SAVEPOINT s')
        await refused(createOrganization(c, { orgId: 'second-co', name: 'Second Co', actorId: 'admin-1' }), 409, 'ORG_CREATE_NEEDS_ISOLATION')
        await c.query('ROLLBACK TO SAVEPOINT s')
        expect(await readOrganization(c, 'second-co')).toBeNull()
        expect((await c.query(`SELECT count(*)::int AS n FROM org_profiles WHERE org_id = 'second-co'`)).rows[0].n).toBe(0)
        expect(await rules(c)).toMatchObject({ multi_org_data: 'absent' })
      })
    })

    it('with isolation enforced creates it with its profile, adds no member, and latches multi-organization data', async () => {
      await inTransaction(async c => {
        await enforceIsolation(c)
        const created = await createOrganization(c, { orgId: 'second-co', name: 'Second Co', actorId: 'admin-1' })
        expect(created).toMatchObject({ orgId: 'second-co', origin: 'api', status: 'active', caseRank: 0, shapeOk: true, closedAt: null })
        expect((await c.query(`SELECT name, updated_by FROM org_profiles WHERE org_id = 'second-co'`)).rows).toEqual([{ name: 'Second Co', updated_by: 'admin-1' }])
        expect((await c.query(`SELECT created_by FROM orgs WHERE org_id = 'second-co'`)).rows[0].created_by).toBe('user:admin-1')
        expect((await c.query(`SELECT count(*)::int AS n FROM user_orgs WHERE org_id = 'second-co'`)).rows[0].n).toBe(0)
        expect(await rules(c)).toMatchObject({ multi_org_data: 'latched' })
        expect((await listOrganizations(c)).map(o => o.orgId)).toEqual(expect.arrayContaining(['default', 'second-co']))
      })
    })

    it('refuses an id that exists, differs only by case, is malformed or is reserved', async () => {
      await inTransaction(async c => {
        await enforceIsolation(c)
        await createOrganization(c, { orgId: 'Acme', name: 'Acme', actorId: 'admin-1' })
        for (const [orgId, status, code] of [['Acme', 409, 'ORG_EXISTS'], ['ACME', 409, 'ORG_EXISTS_OTHER_CASE'], ['has space', 400, 'ORG_ID_INVALID'], ['registry', 400, 'ORG_ID_INVALID']] as const) {
          await c.query('SAVEPOINT s')
          await refused(createOrganization(c, { orgId, name: 'X', actorId: 'admin-1' }), status, code)
          await c.query('ROLLBACK TO SAVEPOINT s')
        }
      })
    })
  })

  describe('suspend, resume, close', () => {
    it('moves only from the right state, and a closed organization stays closed and cannot be deleted', async () => {
      await inTransaction(async c => {
        const id = `life-${uid()}`
        await member(c, id)
        expect((await changeOrganizationStatus(c, id, 'suspend')).after.status).toBe('suspended')
        for (const [transition, code] of [['suspend', 'ORG_NOT_ACTIVE']] as const) {
          await c.query('SAVEPOINT s'); await refused(changeOrganizationStatus(c, id, transition), 409, code); await c.query('ROLLBACK TO SAVEPOINT s')
        }
        expect((await changeOrganizationStatus(c, id, 'resume')).after.status).toBe('active')
        await c.query('SAVEPOINT s'); await refused(changeOrganizationStatus(c, id, 'resume'), 409, 'ORG_NOT_SUSPENDED'); await c.query('ROLLBACK TO SAVEPOINT s')
        const closed = await changeOrganizationStatus(c, id, 'close')
        expect(closed).toMatchObject({ before: 'active', after: { status: 'closed' } })
        expect(closed.after.closedAt).not.toBeNull()
        for (const transition of ['resume', 'suspend', 'close'] as const) {
          await c.query('SAVEPOINT s'); await refused(changeOrganizationStatus(c, id, transition), 409, 'ORG_CLOSED'); await c.query('ROLLBACK TO SAVEPOINT s')
        }
        // The database keeps it closed even against a direct write, and never deletes it.
        await c.query('SAVEPOINT s')
        await expect(c.query(`UPDATE orgs SET status = 'active', closed_at = NULL WHERE org_id = $1`, [id])).rejects.toMatchObject({ constraint: 'orgs_closed_final' })
        await c.query('ROLLBACK TO SAVEPOINT s')
        await c.query('DELETE FROM user_orgs WHERE org_id = $1', [id])
        await expect(c.query('DELETE FROM orgs WHERE org_id = $1', [id])).rejects.toMatchObject({ constraint: 'orgs_no_delete' })
      })
    })

    it('keeps default open, refuses an unknown organization, and refuses closing one with a bound directory source', async () => {
      await inTransaction(async c => {
        for (const transition of ['suspend', 'close'] as const) {
          await c.query('SAVEPOINT s'); await refused(changeOrganizationStatus(c, 'default', transition), 409, 'ORG_DEFAULT_OPEN'); await c.query('ROLLBACK TO SAVEPOINT s')
        }
        await c.query('SAVEPOINT s'); await refused(changeOrganizationStatus(c, `nowhere-${uid()}`, 'suspend'), 404, 'ORG_NOT_FOUND'); await c.query('ROLLBACK TO SAVEPOINT s')
        const bound = `dir-${uid()}`
        await c.query(`INSERT INTO directory_integrations (org_id, provider, name, corp_id) VALUES ($1, 'dingtalk', $2, $3)`, [bound, `conn-${uid()}`, `corp-${uid()}`])
        await refused(changeOrganizationStatus(c, bound, 'close'), 409, 'ORG_SOURCES_BOUND')
      })
    })
  })

  describe('closing the registry', () => {
    it('is refused by malformed or case-conflicting ids, then closes once and only once', async () => {
      await inTransaction(async c => {
        await member(c, ' padded ')
        await c.query('SAVEPOINT s'); await refused(closeRegistry(c, 'admin-1'), 409, 'REGISTRY_MALFORMED_IDS'); await c.query('ROLLBACK TO SAVEPOINT s')
        // MO-A3a: a stray organization is removed after its memberships and the home rows that still name it.
        await c.query(`DELETE FROM user_orgs WHERE org_id = ' padded '`); await c.query(`DELETE FROM user_home_org WHERE org_id = ' padded '`)
        await c.query(`DELETE FROM orgs WHERE org_id = ' padded '`)
        const base = `Case-${uid()}`
        await member(c, base); await member(c, base.toUpperCase())
        await c.query('SAVEPOINT s'); await refused(closeRegistry(c, 'admin-1'), 409, 'REGISTRY_CASE_CONFLICTS'); await c.query('ROLLBACK TO SAVEPOINT s')
        await c.query('DELETE FROM user_orgs WHERE org_id = $1', [base.toUpperCase()]); await c.query('DELETE FROM user_home_org WHERE org_id = $1', [base.toUpperCase()])
        await c.query('DELETE FROM orgs WHERE org_id = $1', [base.toUpperCase()])
        const closed = await closeRegistry(c, 'admin-1')
        expect(closed.revision).toBe(2)
        expect((await c.query(`SELECT mode, changed_by FROM org_isolation_rules WHERE rule = 'registry'`)).rows).toEqual([{ mode: 'closed', changed_by: 'user:admin-1' }])
        await c.query('SAVEPOINT s'); await refused(closeRegistry(c, 'admin-1'), 409, 'REGISTRY_ALREADY_CLOSED'); await c.query('ROLLBACK TO SAVEPOINT s')
        // Closed: an unregistered id is refused by the database (MO-A2a), a registered one still works.
        await expect(member(c, `unknown-${uid()}`)).rejects.toMatchObject({ constraint: 'org_not_registered' })
      })
    })
  })
})
