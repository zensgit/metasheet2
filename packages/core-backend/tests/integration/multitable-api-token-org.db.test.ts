import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import express from 'express'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../src/db/types'
import type { ApiTokenCreateInput } from '../../src/multitable/api-tokens'
import * as migration from '../../src/db/migrations/zzzz20261229233000_org_api_tokens'
import * as webhooks from '../../src/db/migrations/zzzz20261229237000_org_webhooks'
import { expectMigrationGivesUp, orgMigrationsAfter } from '../helpers/org-migrations-after'
import { assertSafeScratchDatabaseName, dropScratchDatabase, formatScratchDropOutcome } from '../helpers/scratch-database'
import { usePinnedServer } from '../utils/pinned-server'

const strict = vi.hoisted(() => ({ on: false }))
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => strict.on,
}))

const baseUrl = process.env.DATABASE_URL
if (!baseUrl && process.env.EXPECT_DB === '1') throw new Error('multitable-api-token-org.db.test.ts requires DATABASE_URL')
const suite = baseUrl ? describe : describe.skip
const scratchName = `ms2_token_${randomUUID().replace(/-/g, '').slice(0, 12)}`
const main = '/api/multitable/api-tokens'
const alias = '/api/multitable/tokens'
const input: ApiTokenCreateInput = { name: 'scoped', scopes: ['records:read'] }

suite('multitable API token organizations', () => {
  const pinned = usePinnedServer()
  let admin: Pool
  let pool: Pool
  let db: Kysely<unknown>
  const statements: string[] = []

  beforeAll(async () => {
    assertSafeScratchDatabaseName(scratchName)
    admin = new Pool({ connectionString: baseUrl, max: 2 })
    await admin.query(`CREATE DATABASE ${scratchName}`)
    const url = new URL(baseUrl!)
    url.pathname = `/${scratchName}`
    const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: url.toString() }
    delete env.MIGRATION_EXCLUDE
    const run = spawnSync('pnpm', ['run', '--silent', 'db:migrate'], {
      cwd: path.resolve(__dirname, '../..'), env, encoding: 'utf8', timeout: 240_000,
    })
    if (run.status !== 0) throw new Error(`scratch migration failed: ${run.stderr.slice(-2000)}`)
    pool = new Pool({ connectionString: env.DATABASE_URL, max: 4 })
    db = new Kysely<unknown>({
      dialect: new PostgresDialect({ pool }),
      log: ({ query }) => {
        const statement = query.sql.trim().toLowerCase().replace(/\s+/g, ' ')
        if (!['begin', 'commit', 'rollback'].includes(statement)) statements.push(statement)
      },
    })
    vi.stubEnv('DATABASE_URL', env.DATABASE_URL)
    vi.stubEnv('RBAC_BYPASS', 'false')
    vi.stubEnv('RBAC_TOKEN_TRUST', 'false')
  }, 300_000)

  afterAll(async () => {
    await db?.destroy()
    vi.unstubAllEnvs()
    if (admin) {
      console.info(formatScratchDropOutcome('api-token-org', await dropScratchDatabase(admin, scratchName)))
      await admin.end()
    }
  }, 60_000)

  // Replay the migration and change the database-wide switches in isolation from the HTTP cases.
  async function rolledBack(run: (trx: Kysely<unknown>) => Promise<void>) {
    const rollback = new Error('rollback')
    await db.transaction().execute(async trx => {
      await run(trx)
      throw rollback
    }).catch(error => { if (error !== rollback) throw error })
  }

  const addSecondOrg = sql`INSERT INTO orgs (org_id, origin, created_by) VALUES ('other', 'backfill', 'test')`
  const bases = sql`INSERT INTO meta_bases (id, name, org_id) VALUES ('ba', 'A', 'default'), ('bb', 'B', 'other')`
  const sheets = sql`INSERT INTO meta_sheets (id, name, base_id) VALUES ('sa', 'A', 'ba'), ('sb', 'B', 'bb')`
  const blockers = sql`SELECT checked, unattributed::int, unresolved::int, drift::int FROM mo.mo_scoped_table_blockers()
    WHERE table_name = 'multitable_api_tokens'`
  const legacy = (id: string) => sql`INSERT INTO multitable_api_tokens (id, name, token_hash, token_prefix, created_by)
    VALUES (${id}, 'old', ${id}, 'test', 'unknown') RETURNING org_id`

  const webhookBlockers = sql`SELECT checked, unattributed::int, unresolved::int, drift::int FROM mo.mo_scoped_table_blockers()
    WHERE table_name = 'multitable_webhooks'`

  it('attributes a webhook by its sheet, without one by a creator who never moved, and restores the token check on down', () => rolledBack(async trx => {
    const previous = (await blockers.execute(trx)).rows
    await webhooks.down(trx)
    await addSecondOrg.execute(trx)
    await bases.execute(trx)
    await sheets.execute(trx)
    await sql`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES
      ('creator', 'default', false), ('creator', 'other', true), ('left', 'other', false), ('settled', 'other', true),
      ('dual', 'default', true), ('dual', 'other', true)`.execute(trx)
    await sql`INSERT INTO multitable_webhooks (id, name, url, created_by, sheet_id) VALUES
      ('bound', 'old', 'fake', 'creator', 'sa'), ('unbound', 'old', 'fake', 'creator', null),
      ('dual', 'old', 'fake', 'dual', null), ('left', 'old', 'fake', 'left', null), ('settled', 'old', 'fake', 'settled', null)`.execute(trx)
    await webhooks.up(trx)
    expect((await sql`SELECT id, org_id FROM multitable_webhooks ORDER BY id`.execute(trx)).rows)
      .toEqual([
        { id: 'bound', org_id: 'default' }, { id: 'dual', org_id: null },
        { id: 'left', org_id: null }, { id: 'settled', org_id: 'other' }, { id: 'unbound', org_id: null },
      ])
    expect((await webhookBlockers.execute(trx)).rows).toEqual([{ checked: true, unattributed: 3, unresolved: 0, drift: 0 }])
    await sql`UPDATE multitable_webhooks SET org_id = 'other' WHERE id = 'bound'`.execute(trx)
    expect((await webhookBlockers.execute(trx)).rows).toMatchObject([{ drift: 1 }])
    await sql`SAVEPOINT changed`.execute(trx)
    await expect(webhooks.down(trx)).rejects.toMatchObject({ code: '55000' })
    await sql`ROLLBACK TO changed`.execute(trx)
    await sql`UPDATE multitable_webhooks SET org_id = 'default' WHERE id = 'bound'`.execute(trx)
    // Evidence that somebody added is not derived again: it keeps the row unresolved and stops the way back.
    await sql`SAVEPOINT recorded`.execute(trx)
    await sql`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, noted_by)
      VALUES ('multitable_webhooks', 'bound', 'other', 'owner', 'owner')`.execute(trx)
    expect((await webhookBlockers.execute(trx)).rows).toMatchObject([{ unresolved: 1 }])
    await expect(webhooks.down(trx)).rejects.toThrow('ownership evidence has been recorded')
    await sql`ROLLBACK TO recorded`.execute(trx)
    await webhooks.down(trx)
    expect((await webhookBlockers.execute(trx)).rows).toEqual([])
    expect((await blockers.execute(trx)).rows).toEqual(previous)
    expect((await sql`SELECT 1 FROM org_backfill_evidence WHERE table_name = 'multitable_webhooks'`.execute(trx)).rows).toEqual([])
  }))

  it('blocks enforcement for unattributed webhooks and then requires immutable ownership', () => rolledBack(async trx => {
    await addSecondOrg.execute(trx)
    const legacyWebhook = sql`INSERT INTO multitable_webhooks (id, name, url, created_by) VALUES ('old', 'old', 'fake', 'unknown')`
    await legacyWebhook.execute(trx)
    await sql`UPDATE org_isolation_rules SET mode = 'closed' WHERE rule = 'registry'`.execute(trx)
    await sql`UPDATE org_isolation_rules SET mode = 'enforcing' WHERE rule IN ('single_home', 'directory_sources')`.execute(trx)
    const enforce = sql`UPDATE org_isolation_rules SET mode = 'enforcing' WHERE rule = 'isolation'`
    await sql`SAVEPOINT attempt`.execute(trx)
    await expect(enforce.execute(trx)).rejects.toMatchObject({ constraint: 'oir_isolation_unattributed' })
    await sql`ROLLBACK TO attempt`.execute(trx)
    await sql`UPDATE multitable_webhooks SET id = 'assigned', org_id = 'other' WHERE id = 'old'`.execute(trx)
    await enforce.execute(trx)
    await sql`SAVEPOINT enforced`.execute(trx)
    await expect(legacyWebhook.execute(trx)).rejects.toMatchObject({ constraint: 'org_id_required' })
    await sql`ROLLBACK TO enforced`.execute(trx)
    await expect(sql`UPDATE multitable_webhooks SET org_id = 'default' WHERE id = 'assigned'`.execute(trx))
      .rejects.toMatchObject({ constraint: 'org_id_immutable' })
    await sql`ROLLBACK TO enforced`.execute(trx)
    await expect(webhooks.down(trx)).rejects.toThrow('isolation has left shadow')
  }))

  it('refuses a webhook in a closed organization even in shadow', () => rolledBack(async trx => {
    await addSecondOrg.execute(trx)
    await sql`UPDATE orgs SET status = 'closed', closed_at = now() WHERE org_id = 'other'`.execute(trx)
    await expect(sql`INSERT INTO multitable_webhooks (id, name, url, created_by, org_id)
      VALUES ('closed', 'old', 'fake', 'unknown', 'other')`.execute(trx)).rejects.toMatchObject({ constraint: 'org_closed' })
  }))

  /** Each refusal has the same code, so a case says which one it met. */
  const downRefused = (reason: string) => ({ code: '55000', message: `API token down refused: ${reason}` })

  it('refuses to go back once isolation has left shadow or the switch was made, whatever the tokens say', () => rolledBack(async trx => {
    // Nothing else stands in the way: one organization, no token.
    const refused = async (...leave: string[]) => {
      await sql`SAVEPOINT in_shadow`.execute(trx)
      for (const statement of leave) await sql.raw(statement).execute(trx)
      await expect(migration.down(trx)).rejects.toMatchObject(downRefused('isolation has left shadow'))
      await sql`ROLLBACK TO in_shadow`.execute(trx)
    }
    await refused(
      "UPDATE org_isolation_rules SET mode = 'closed' WHERE rule = 'registry'",
      "UPDATE org_isolation_rules SET mode = 'enforcing' WHERE rule IN ('single_home', 'directory_sources')",
      "UPDATE org_isolation_rules SET mode = 'enforcing' WHERE rule = 'isolation'",
    )
    await refused(
      'SET LOCAL session_replication_role = replica',
      "UPDATE org_isolation_rules SET mode = 'latched' WHERE rule = 'multi_org_data'",
      'SET LOCAL session_replication_role = origin',
    )
  }))

  it('fills the other tokens in when one lists a base or a sheet that no organization has', () => rolledBack(async trx => {
    for (const later of orgMigrationsAfter('20261229233000')) await later.down(trx)
    await migration.down(trx)
    await addSecondOrg.execute(trx)
    await bases.execute(trx)
    await sheets.execute(trx)
    await sql`INSERT INTO meta_bases (id, name) VALUES ('bn', 'of nobody')`.execute(trx)
    await sql`INSERT INTO meta_sheets (id, name, base_id) VALUES ('sn', 'of nobody', 'bn')`.execute(trx)
    expect((await sql`SELECT org_id FROM meta_bases WHERE id = 'bn'`.execute(trx)).rows).toEqual([{ org_id: null }])
    await sql`INSERT INTO multitable_api_tokens (id, name, token_hash, token_prefix, created_by, base_ids, sheet_ids) VALUES
      ('base', 'old', 'base', 'test', 'unknown', ARRAY['bb'], NULL),
      ('base-of-nobody', 'old', 'base-of-nobody', 'test', 'unknown', ARRAY['bn'], NULL),
      ('both-bases', 'old', 'both-bases', 'test', 'unknown', ARRAY['bn', 'bb'], NULL),
      ('both-sheets', 'old', 'both-sheets', 'test', 'unknown', NULL, ARRAY['sn', 'sa']),
      ('sheet-of-nobody', 'old', 'sheet-of-nobody', 'test', 'unknown', NULL, ARRAY['sn'])`.execute(trx)
    await migration.up(trx)
    // It gives no vote: neither against the others of the token nor to hold the rest of the backfill up.
    expect((await sql`SELECT t.id, t.org_id, v.verdict FROM multitable_api_tokens t
      LEFT JOIN org_backfill_verdict v ON v.table_name = 'multitable_api_tokens' AND v.row_id = t.id ORDER BY t.id`.execute(trx)).rows).toEqual([
      { id: 'base', org_id: 'other', verdict: 'assigned' },
      { id: 'base-of-nobody', org_id: null, verdict: null },
      { id: 'both-bases', org_id: 'other', verdict: 'assigned' },
      { id: 'both-sheets', org_id: 'default', verdict: 'assigned' },
      { id: 'sheet-of-nobody', org_id: null, verdict: null },
    ])
  }))

  it('backfills and fills a lone registered organization, and restores the prior guard on down', () => rolledBack(async trx => {
    for (const later of orgMigrationsAfter('20261229233000')) await later.down(trx)
    await migration.down(trx)
    await sql`INSERT INTO multitable_api_tokens (id, name, token_hash, token_prefix, created_by)
      VALUES ('sole', 'old', 'sole', 'test', 'unknown')`.execute(trx)
    await sql`INSERT INTO org_scoped_tables VALUES ('user_orgs', 'org_id', 'forbidden', 'user_id')`.execute(trx)
    const previous = sql`SELECT * FROM mo.mo_scoped_table_blockers() WHERE table_name = 'user_orgs'`
    const before = (await previous.execute(trx)).rows
    expect(before).toMatchObject([{ checked: true }])
    await migration.up(trx)
    expect((await previous.execute(trx)).rows).toEqual(before)
    expect((await sql`SELECT org_id FROM multitable_api_tokens WHERE id = 'sole'`.execute(trx)).rows).toEqual([{ org_id: 'default' }])
    expect((await legacy('filled').execute(trx)).rows).toEqual([{ org_id: 'default' }])
    await migration.down(trx)
    expect((await previous.execute(trx)).rows).toEqual(before)
    expect((await blockers.execute(trx)).rows).toEqual([])
    expect((await sql`SELECT 1 FROM org_backfill_evidence WHERE table_name = 'multitable_api_tokens'`.execute(trx)).rows).toEqual([])
  }))

  it('gives up when another transaction keeps the table', () => expectMigrationGivesUp(db, migration, 'multitable_api_tokens'), 60_000)

  it('uses creator home, bases and sheets independently and reports conflicts, missing evidence and drift', () => rolledBack(async trx => {
    for (const later of orgMigrationsAfter('20261229233000')) await later.down(trx)
    await migration.down(trx)
    await addSecondOrg.execute(trx)
    await bases.execute(trx)
    await sheets.execute(trx)
    await sql`INSERT INTO user_home_org (user_id, org_id, set_by) VALUES ('creator', 'other', 'test')`.execute(trx)
    // Where somebody who changed organizations is today says nothing about the tokens from before.
    await sql`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES
      ('both', 'default', false), ('both', 'other', true)`.execute(trx)
    expect((await sql`SELECT org_id FROM user_home_org WHERE user_id = 'both'`.execute(trx)).rows).toEqual([{ org_id: 'other' }])
    await sql`INSERT INTO multitable_api_tokens (id, name, token_hash, token_prefix, created_by, base_ids, sheet_ids)
      SELECT id, 'old', id, 'test', creator, bases, sheets FROM (VALUES
        ('home', 'creator', NULL, NULL),
        ('both', 'both', NULL, NULL),
        ('both-sheet', 'both', NULL, ARRAY['sa']),
        ('base', 'unknown', ARRAY['bb', 'bb'], NULL),
        ('sheet', 'unknown', NULL, ARRAY['sa']),
        ('mixed', 'creator', ARRAY['bb'], ARRAY['sa']),
        ('split', 'unknown', ARRAY['ba', 'bb'], NULL),
        ('none', 'unknown', NULL, ARRAY['missing'])
      ) AS t(id, creator, bases, sheets)`.execute(trx)
    await migration.up(trx)
    const rows = await sql`SELECT t.id, t.org_id, v.verdict FROM multitable_api_tokens t
      LEFT JOIN org_backfill_verdict v ON v.table_name = 'multitable_api_tokens' AND v.row_id = t.id ORDER BY t.id`.execute(trx)
    expect(rows.rows).toEqual([
      { id: 'base', org_id: 'other', verdict: 'assigned' },
      { id: 'both', org_id: null, verdict: null },
      { id: 'both-sheet', org_id: 'default', verdict: 'assigned' },
      { id: 'home', org_id: 'other', verdict: 'assigned' },
      { id: 'mixed', org_id: null, verdict: 'conflict' },
      { id: 'none', org_id: null, verdict: null },
      { id: 'sheet', org_id: 'default', verdict: 'assigned' },
      { id: 'split', org_id: null, verdict: 'conflict' },
    ])
    await sql`UPDATE multitable_api_tokens SET org_id = 'default' WHERE id = 'home'`.execute(trx)
    expect((await blockers.execute(trx)).rows).toEqual([{ checked: true, unattributed: 4, unresolved: 2, drift: 1 }])
    await expect(migration.down(trx)).rejects.toMatchObject(downRefused('ownership cannot be derived again'))
  }))

  it('holds the switch up while a token lists a base of another organization, and corrects it from evidence read anew', () => rolledBack(async trx => {
    const owners = sql`SELECT id, org_id FROM multitable_api_tokens ORDER BY id`
    // Written while there is one organization.
    await sql`INSERT INTO user_orgs (user_id, org_id) VALUES ('stayer', 'default'), ('leaver', 'default')`.execute(trx)
    await sql`INSERT INTO multitable_api_tokens (id, name, token_hash, token_prefix, created_by, base_ids, sheet_ids) VALUES
      ('all-leaver', 'old', 'all-leaver', 'test', 'leaver', NULL, NULL), ('all-stayer', 'old', 'all-stayer', 'test', 'stayer', NULL, NULL),
      ('base', 'old', 'base', 'test', 'leaver', ARRAY['ba'], NULL), ('sheet', 'old', 'sheet', 'test', 'unknown', NULL, ARRAY['sa']),
      ('split', 'old', 'split', 'test', 'stayer', ARRAY['ba'], NULL)`.execute(trx)
    await addSecondOrg.execute(trx)
    await bases.execute(trx)
    await sheets.execute(trx)
    expect((await blockers.execute(trx)).rows).toEqual([{ checked: true, unattributed: 0, unresolved: 0, drift: 0 }])

    await sql`UPDATE user_orgs SET is_active = false WHERE user_id = 'leaver'`.execute(trx)
    await sql`UPDATE user_home_org SET org_id = 'other' WHERE user_id = 'leaver'`.execute(trx)
    await sql`INSERT INTO user_orgs (user_id, org_id) VALUES ('leaver', 'other')`.execute(trx)
    await sql`UPDATE meta_bases SET org_id = 'other' WHERE id = 'ba'`.execute(trx)
    expect((await blockers.execute(trx)).rows).toEqual([{ checked: true, unattributed: 0, unresolved: 0, drift: 3 }])

    // A token without a list stays where it was made: its holder does not follow the person who made it.
    const read = [
      { id: 'all-leaver', org_id: 'default' }, { id: 'all-stayer', org_id: 'default' }, { id: 'base', org_id: 'other' },
      { id: 'sheet', org_id: 'other' }, { id: 'split', org_id: 'default' },
    ]
    for (let run = 0; run < 2; run++) {
      await sql.raw(migration.APPLY_API_TOKEN_VERDICTS).execute(trx)
      expect((await owners.execute(trx)).rows).toEqual(read)
      expect((await blockers.execute(trx)).rows).toEqual([{ checked: true, unattributed: 0, unresolved: 1, drift: 1 }])
    }

    // The list of a token cannot be changed. A recorded decision settles it, and the token is refused at use.
    await sql`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by)
      VALUES ('multitable_api_tokens', 'split', 'default', 'review', 'disposition', 'owner')`.execute(trx)
    await sql.raw(migration.APPLY_API_TOKEN_VERDICTS).execute(trx)
    expect((await owners.execute(trx)).rows).toEqual(read)
    expect((await blockers.execute(trx)).rows).toEqual([{ checked: true, unattributed: 0, unresolved: 0, drift: 0 }])
  }))

  it('permits shadow repairs, blocks enforcement until assigned, then requires immutable ownership', () => rolledBack(async trx => {
    await addSecondOrg.execute(trx)
    expect((await legacy('legacy').execute(trx)).rows).toEqual([{ org_id: null }])
    await sql`UPDATE org_isolation_rules SET mode = 'closed' WHERE rule = 'registry'`.execute(trx)
    await sql`UPDATE org_isolation_rules SET mode = 'enforcing' WHERE rule IN ('single_home', 'directory_sources')`.execute(trx)
    const enforce = sql`UPDATE org_isolation_rules SET mode = 'enforcing' WHERE rule = 'isolation'`
    await sql`SAVEPOINT attempt`.execute(trx)
    await expect(enforce.execute(trx)).rejects.toMatchObject({ constraint: 'oir_isolation_unattributed' })
    await sql`ROLLBACK TO attempt`.execute(trx)
    await sql`UPDATE multitable_api_tokens SET org_id = 'other' WHERE id = 'legacy'`.execute(trx)
    await enforce.execute(trx)
    const insert = sql`INSERT INTO multitable_api_tokens (id, name, token_hash, token_prefix, created_by, org_id)
      VALUES ('new', 'new', 'new', 'test', 'creator', 'other')`
    await insert.execute(trx)
    await sql`SAVEPOINT enforced`.execute(trx)
    await expect(legacy('invalid').execute(trx)).rejects.toMatchObject({ constraint: 'org_id_required' })
    await sql`ROLLBACK TO enforced`.execute(trx)
    await expect(sql`UPDATE multitable_api_tokens SET org_id = 'default' WHERE id = 'new'`.execute(trx))
      .rejects.toMatchObject({ constraint: 'org_id_immutable' })
    await sql`ROLLBACK TO enforced`.execute(trx)
    await expect(migration.down(trx)).rejects.toMatchObject(downRefused('isolation has left shadow'))
  }))

  it('keeps an approved disposition even when the same assignment could be derived', () => rolledBack(async trx => {
    await legacy('decided').execute(trx)
    await sql`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by)
      VALUES ('multitable_api_tokens', 'decided', 'default', 'review', 'disposition', 'test')`.execute(trx)
    await expect(migration.down(trx)).rejects.toMatchObject(downRefused('ownership evidence has been recorded'))
  }))

  it('refuses new tokens of a closed organization even in shadow', () => rolledBack(async trx => {
    await addSecondOrg.execute(trx)
    await sql`UPDATE orgs SET status = 'closed', closed_at = now() WHERE org_id = 'other'`.execute(trx)
    await expect(sql`INSERT INTO multitable_api_tokens (id, name, token_hash, token_prefix, created_by, org_id)
      VALUES ('closed', 'old', 'closed', 'test', 'unknown', 'other')`.execute(trx)).rejects.toMatchObject({ constraint: 'org_closed' })
  }))

  describe('token routes with verified sessions', () => {
    let auth: typeof import('../../src/auth/AuthService').authService
    const api = () => request(pinned.url())
    // The migration cases use older schemas. The HTTP and service cases run only after rollback.
    const currentSchema = () => db.withTables<{ [K in keyof Database]: Database[K] }>()
    const session = (id: string, tenantId?: string) => `Bearer ${auth.createToken({
      id, name: id, email: null, tenantId, role: id === 'admin-b' ? 'admin' : 'user',
      permissions: [], created_at: new Date(), updated_at: new Date(),
    })}`
    const memberCredential = async () => {
      const { issuanceCredentialFromSessionClaims } = await import('../../src/multitable/api-token-issuance')
      const bearer = session('member', 'default').slice('Bearer '.length)
      const user = await auth.verifyToken(bearer)
      if (user?.id !== 'member' || typeof user.access_generation !== 'number') {
        throw new Error('Expected verified member for the issuance test')
      }
      return issuanceCredentialFromSessionClaims(auth.readTokenPayload(bearer), user.id, user.access_generation)
    }
    const stored = async (id: string) => (await pool.query(
      'SELECT org_id, revoked, base_ids, sheet_ids FROM multitable_api_tokens WHERE id = $1', [id],
    )).rows[0]
    const create = (bearer: string, body: Record<string, unknown> = {}) => api().post(main).set('Authorization', bearer).send({ ...input, ...body })

    beforeAll(async () => {
      await addSecondOrg.execute(db)
      await bases.execute(db)
      await sheets.execute(db)
      await pool.query(`INSERT INTO users (id, email, name, password_hash, role, is_admin, is_active, activation_status)
        SELECT id, id || '@example.test', id, 'x', CASE WHEN id = 'admin-b' THEN 'admin' ELSE 'user' END,
               id = 'admin-b', true, 'activated'
          FROM unnest(ARRAY['member', 'mover', 'admin-b', 'no-org', 'compat']) AS id`)
      await pool.query(`INSERT INTO user_orgs (user_id, org_id) VALUES
        ('member', 'default'), ('mover', 'default'), ('admin-b', 'other'), ('compat', 'default')`)
      auth = (await import('../../src/auth/AuthService')).authService
      const { apiTokensRouter } = await import('../../src/routes/api-tokens')
      const app = express()
      app.use(express.json())
      app.use(apiTokensRouter())
      pinned.setApp(app)
    })

    afterAll(async () => {
      const { poolManager } = await import('../../src/integration/db/connection-pool')
      await poolManager.close()
    })
    beforeEach(() => { strict.on = true })

    it('uses only the verified organization, normalizes both lists and preserves them on rotation', async () => {
      const bearer = session('admin-b', 'other')
      const created = await api().post(`${alias}?orgId=default`).set('Authorization', bearer).set('x-tenant-id', 'default')
        .send({ ...input, orgId: 'default', baseIds: [' bb ', 'bb'], sheetIds: ['sb', ' sb '] }).expect(201)
      const id = created.body.data.token.id
      const expected = { org_id: 'other', revoked: false, base_ids: ['bb'], sheet_ids: ['sb'] }
      expect.soft(await stored(id)).toEqual(expected)
      const list = await api().get(main).set('Authorization', bearer).expect(200)
      expect(list.body.data.tokens).toMatchObject([{ id, baseIds: ['bb'], sheetIds: ['sb'] }])
      const rotated = await api().post(`${main}/${id}/rotate`).set('Authorization', bearer).expect(200)
      const next = rotated.body.data.token.id
      expect(await stored(id)).toEqual({ ...expected, revoked: true })
      expect(await stored(next)).toEqual(expected)
      await api().delete(`${alias}/${next}`).set('Authorization', bearer).expect(204)
      expect((await stored(next)).revoked).toBe(true)
      expect((await api().get(alias).set('Authorization', bearer)).body.data.tokens).toEqual([])
    })

    it.each([
      ['baseIds', 'bb', 'ba', 'Base not found'],
      ['sheetIds', 'sb', 'sa', 'Sheet not found'],
    ])('rejects any foreign entry in %s like an unknown id, including for an administrator', async (key, local, foreign, message) => {
      const bearer = session('admin-b', 'other')
      const missing = await create(bearer, { [key]: [local, 'missing'] })
      const denied = await create(bearer, { [key]: [local, ` ${foreign} `] })
      expect([missing.status, denied.status]).toEqual([404, 404])
      const blank = await create(bearer, { [key]: ['  '] }).expect(404)
      expect(blank.body).toEqual(missing.body)
      expect(denied.body).toEqual(missing.body)
      expect(denied.body.error).toEqual({ code: 'NOT_FOUND', message })
    })

    it('does not infer a missing organization from request selectors', async () => {
      const bearer = session('no-org')
      const res = await api().post(`${main}?orgId=default`).set('Authorization', bearer).set('x-tenant-id', 'default')
        .send({ ...input, orgId: 'default' })
      expect(res.status).toBe(403)
      expect(res.body.error.code).toBe('SESSION_ORG_REQUIRED')
      expect((await pool.query("SELECT id FROM multitable_api_tokens WHERE created_by = 'no-org'")).rows).toEqual([])
    })

    it('hides earlier tokens after a move and from the other administrator, including on both mutations', async () => {
      const a = session('mover', 'default')
      const old = (await create(a).expect(201)).body.data.token.id
      expect((await api().get(alias).set('Authorization', a)).body.data.tokens).toMatchObject([{ id: old }])
      await pool.query("UPDATE user_orgs SET is_active = false WHERE user_id = 'mover'")
      await pool.query("UPDATE user_home_org SET org_id = 'other' WHERE user_id = 'mover'")
      await pool.query("INSERT INTO user_orgs (user_id, org_id) VALUES ('mover', 'other')")
      const b = session('mover', 'other')
      const current = (await create(b).expect(201)).body.data.token.id
      for (const bearer of [session('admin-b', 'other'), b]) {
        const list = await api().get(main).set('Authorization', bearer).expect(200)
        expect.soft(list.body.data.tokens.map((t: { id: string }) => t.id)).toEqual(bearer === b ? [current] : [])
        for (const id of ['missing', old]) {
          const del = await api().delete(`${main}/${id}`).set('Authorization', bearer)
          const rotate = await api().post(`${alias}/${id}/rotate`).set('Authorization', bearer)
          expect.soft([del.status, del.body?.error]).toEqual([404, { code: 'NOT_FOUND', message: 'Token not found' }])
          expect.soft([rotate.status, rotate.body?.error]).toEqual([404, { code: 'NOT_FOUND', message: 'Token not found' }])
        }
      }
      expect((await stored(old)).revoked).toBe(false)
      expect((await stored(current)).org_id).toBe('other')
      // Somebody else of the same organization: the token is there, and not theirs.
      const colleague = session('admin-b', 'other')
      for (const refused of [api().delete(`${main}/${current}`), api().post(`${alias}/${current}/rotate`)]) {
        const reply = await refused.set('Authorization', colleague)
        expect([reply.status, reply.body.error.code]).toEqual([403, 'FORBIDDEN'])
      }
      expect((await stored(current)).revoked).toBe(false)
    })

    it.each([['of another organization', { org_id: 'default' }], ['of somebody else', { created_by: 'member' }]])(
      'neither revokes nor rotates a token that became one %s after it was read', async (_name, moved) => {
        const { ApiTokenService } = await import('../../src/multitable/api-token-service')
        const { issuanceCredentialFromSessionClaims } = await import('../../src/multitable/api-token-issuance')
        const bearer = session('admin-b', 'other').slice('Bearer '.length)
        const user = await auth.verifyToken(bearer)
        const credential = issuanceCredentialFromSessionClaims(auth.readTokenPayload(bearer), 'admin-b', user!.access_generation as number)
        const id = (await create(`Bearer ${bearer}`).expect(201)).body.data.token.id
        const service = new ApiTokenService(currentSchema())
        const parts = service as unknown as { tokensForManagement(org?: string): { where(...args: unknown[]): { executeTakeFirst(): Promise<unknown> } } }
        const tokens = parts.tokensForManagement.bind(service)
        const [column, value] = Object.entries(moved)[0]!
        const change = (to: string) => pool.query(`UPDATE multitable_api_tokens SET ${column} = $2 WHERE id = $1`, [id, to])
        vi.spyOn(parts, 'tokensForManagement').mockImplementation(org => ({
          where: (...args) => ({
            executeTakeFirst: async () => {
              const row = await tokens(org).where(...args).executeTakeFirst()
              await change(value)
              return row
            },
          }),
        }))
        const count = async () => (await pool.query('SELECT count(*)::int AS n FROM multitable_api_tokens')).rows[0].n
        const before = await count()
        try {
          await expect.soft(service.revokeToken(id, 'admin-b', 'other')).rejects.toThrow('revoked concurrently')
          await pool.query('UPDATE multitable_api_tokens SET revoked = false, org_id = $2, created_by = $3 WHERE id = $1', [id, 'other', 'admin-b'])
          await expect.soft(service.rotateToken(id, 'admin-b', credential, 'other')).rejects.toThrow('revoked concurrently')
          expect((await stored(id)).revoked).toBe(false)
          expect(await count()).toBe(before)
        } finally {
          vi.restoreAllMocks()
          await pool.query('DELETE FROM multitable_api_tokens WHERE id = $1', [id])
        }
      })

    it('lists tokens a page at a time, newest first, without their hashes', async () => {
      const bearer = session('admin-b', 'other')
      await pool.query(`INSERT INTO multitable_api_tokens (id, name, token_hash, token_prefix, scopes, created_by, created_at, revoked, org_id)
        SELECT 'paged-' || lpad(n::text, 3, '0'), 'paged', 'hash-of-' || n, 'mst_page', '["records:read"]', 'admin-b',
               '2020-01-01'::timestamptz + n * interval '1 minute', false, 'other' FROM generate_series(1, 201) n`)
      try {
        const page = async (query = '') => (await api().get(main + query).set('Authorization', bearer).expect(200)).body.data
        const first = await page()
        expect([first.tokens.length, first.hasMore, first.tokens[0].id]).toEqual([200, true, 'paged-201'])
        expect((await page('?pageSize=100000')).tokens.length).toBe(200)
        const rest = await page('?page=2')
        expect([rest.tokens.map((t: { id: string }) => t.id), rest.hasMore]).toEqual([['paged-001'], false])
        expect(JSON.stringify([first, rest])).not.toMatch(/hash-of-|tokenHash/)
      } finally {
        await pool.query("DELETE FROM multitable_api_tokens WHERE name = 'paged'")
      }
    })

    it('requires a session organization at the service boundary, including for unscoped tokens', async () => {
      const { ApiTokenService } = await import('../../src/multitable/api-token-service')
      const service = new ApiTokenService(currentSchema())
      const credential = await memberCredential()
      statements.length = 0
      await expect(service.createToken('member', input, credential)).rejects.toThrow('Session organization is required')
      expect(statements).toEqual([])
    })

    it('keeps the compatibility statement sequence without any scope lookups', async () => {
      strict.on = false
      const { ApiTokenService } = await import('../../src/multitable/api-token-service')
      const service = new ApiTokenService(currentSchema())
      const credential = await memberCredential()
      statements.length = 0
      const { token } = await service.createToken('member', {
        name: 'direct', scopes: ['records:read'], baseIds: ['bb'], sheetIds: ['missing'],
      }, credential, 'default')
      await service.listTokens('member')
      const rotated = await service.rotateToken(token.id, 'member', credential)
      await service.revokeToken(rotated.token.id, 'member')
      // Both create and rotate still fence the verified member. Neither operation
      // should look up a base or sheet in compatibility mode.
      const issuanceFence = [
        'set transaction isolation level read committed',
        expect.stringMatching(/^select current_setting\('transaction_isolation'\)/),
        expect.stringMatching(/^select setting as previous, .*from pg_catalog\.pg_settings/),
        expect.stringMatching(/^select pg_advisory_xact_lock_shared\(/),
        expect.stringMatching(/^select pg_advisory_xact_lock_shared\(/),
        expect.stringMatching(/^select .* from users where id = \$1 for share$/),
        expect.stringMatching(/^select set_config\('lock_timeout'/),
        expect.stringMatching(/^select exists \( select 1 from user_session_revocations /),
      ]
      const read = expect.stringMatching(/^select .* from "multitable_api_tokens" /)
      const insert = expect.stringMatching(/^insert into "multitable_api_tokens" /)
      const update = expect.stringMatching(/^update "multitable_api_tokens" /)
      expect(statements).toEqual([
        ...issuanceFence, insert, read, read, ...issuanceFence, update, insert, read, update,
      ])
      expect(statements.join(' ')).not.toMatch(/\bmeta_(?:bases|sheets)\b/)
      expect((await stored(rotated.token.id)).org_id).toBe('default')
    })

    it('keeps compatibility scope acceptance, creator-only management and the original organization on rotation', async () => {
      strict.on = false
      const a = session('compat', 'default')
      const created = await create(a, { baseIds: ['bb', '  '], sheetIds: ['missing'], orgId: 'other' }).expect(201)
      const id = created.body.data.token.id
      expect.soft((await stored(id)).org_id).toBe('default')
      await pool.query("UPDATE user_orgs SET is_active = false WHERE user_id = 'compat'")
      await pool.query("INSERT INTO user_orgs (user_id, org_id) VALUES ('compat', 'other')")
      const b = session('compat', 'other')
      const list = await api().get(alias).set('Authorization', b).expect(200)
      expect(list.body.data.tokens).toMatchObject([{ id, baseIds: ['bb'], sheetIds: ['missing'] }])
      expect(list.body.data.tokens[0]).not.toHaveProperty('orgId')
      const rotated = await api().post(`${alias}/${id}/rotate`).set('Authorization', b).expect(200)
      const next = rotated.body.data.token.id
      expect.soft(await stored(next)).toEqual({ org_id: 'default', revoked: false, base_ids: ['bb'], sheet_ids: ['missing'] })
      // Somebody else gets the answer they always got.
      for (const [send, code] of [
        [() => api().delete(`${main}/${next}`), 'REVOKE_FAILED'], [() => api().post(`${alias}/${next}/rotate`), 'ROTATE_FAILED'],
      ] as const) {
        const reply = await send().set('Authorization', session('admin-b', 'other'))
        expect([reply.status, reply.body.error.code]).toEqual([500, code])
      }
      expect((await stored(next)).revoked).toBe(false)
      await api().delete(`${main}/${next}`).set('Authorization', b).expect(204)
      const unbound = await create(session('no-org')).set('x-tenant-id', 'other').expect(201)
      expect((await stored(unbound.body.data.token.id)).org_id).toBeNull()
    })
  })
})
