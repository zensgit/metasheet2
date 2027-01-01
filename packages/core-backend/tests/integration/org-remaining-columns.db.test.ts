/**
 * MO-H10c: the organization of queued automation events, plugin storage and invitations: the backfill and its way back,
 * and what each writer names, in strict mode, in compatibility mode and on a database without the columns.
 */
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as migration from '../../src/db/migrations/zzzz20261229238000_org_remaining_columns'
import { createMigratedScratchDatabase } from '../helpers/migrated-scratch-database'
import { createMultiOrgFixture, type MultiOrgFixture } from '../helpers/multi-org-fixture'
import { expectMigrationGivesUp, orgMigrationAlone } from '../helpers/org-migrations-after'

const mode = vi.hoisted(() => ({ strict: true }))
vi.mock('../../src/org/multi-org-mode', async (original) => ({
  ...await original<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))
vi.mock('../../src/integrations/dingtalk/client', async (original) => {
  const actual = await original<typeof import('../../src/integrations/dingtalk/client')>()
  const { fakeDingTalkClient } = await import('../org-isolation/entry-points/fake-dingtalk')
  return { ...actual, ...fakeDingTalkClient(() => new actual.DingTalkBusinessError('test', null)) }
})

const url = process.env.DATABASE_URL
if (!url && process.env.EXPECT_DB === '1') throw new Error('org-remaining-columns.db.test.ts needs DATABASE_URL')

const PLUGIN = 'plugin-integration-core'
const REMINDER = 'stockPrepManualRows:lastPull:v1:'
const TABLES = ['meta_automation_outbox', 'plugin_kv', 'user_invites'] as const
const { deleteRuntime } = createRequire(__filename)(
  '../../../../plugins/plugin-integration-core/lib/stock-preparation-project-delete-runtime.cjs',
) as {
  deleteRuntime: (tx: { query: (text: string, params?: unknown[]) => Promise<unknown[]> },
    scope: { tenantId: string; projectNo: string }, plan: { keys: string[] }, sheetId: string, required?: boolean) => Promise<void>
}

describe.skipIf(!url)('organization columns of events, plugin storage and invitations', () => {
  let fx: MultiOrgFixture
  let db: Kysely<unknown>
  let takeBack: () => Promise<void>
  let apply: () => Promise<void>
  const query = async (statement: string, params?: unknown[]) => (await fx.db.query(statement, params)).rows
  const clear = async () => {
    for (const table of TABLES) await query(`DELETE FROM ${table}`)
  }
  const blockers = async () => query(
    `SELECT table_name, checked, unattributed::int, unresolved::int, drift::int FROM mo.mo_scoped_table_blockers()
      WHERE table_name = ANY($1) ORDER BY table_name`, [[...TABLES]])
  const counts = (table: string, unattributed: number, unresolved: number, drift: number) =>
    ({ table_name: table, checked: true, unattributed, unresolved, drift })
  const applyVerdicts = () => db.transaction().execute(async trx => {
    await sql.raw(migration.APPLY_REMAINING_ORG_VERDICTS).execute(trx)
  })
  const stored = async () => ({
    events: await query('SELECT id, org_id FROM meta_automation_outbox ORDER BY id'),
    records: await query('SELECT plugin, left(key, 40) AS key, org_id FROM plugin_kv ORDER BY plugin, key'),
    invites: await query('SELECT email, org_id FROM user_invites ORDER BY email'),
  })
  const recordId = async (key: string) =>
    (await query('SELECT jsonb_build_array($1::text, $2::text)::text AS id', [PLUGIN, key]))[0].id as string
  const dispose = async (table: string, rowId: string, orgId: string) => query(
    `INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by)
     VALUES ($1, $2, $3, 'owner', 'disposition', 'test')`, [table, rowId, orgId])

  let backfilled: Awaited<ReturnType<typeof stored>>

  async function seed() {
    const { a, b } = fx.orgs
    const sheetA = fx.objects.a.ids.sheet!
    const sheetB = fx.objects.b.ids.sheet!
    await query(`INSERT INTO approval_instances (id, status, org_id) VALUES ('h10c-approval', 'pending', $1)
      ON CONFLICT (id) DO NOTHING`, [b])
    const event = (id: string, payload: unknown) => query(
      `INSERT INTO meta_automation_outbox (id, event_type, payload, manifest_version, event_id)
       VALUES ($1, 'multitable.form.submitted', $2::jsonb, 1, $1)`, [id, JSON.stringify(payload)])
    await event('o-approval', { approval: { instanceId: 'h10c-approval' } })
    await event('o-conflict', { sheetId: sheetA, approval: { instanceId: 'h10c-approval' } })
    await event('o-none', {})
    await event('o-run', { route: { tenantId: a } })
    await event('o-sheet', { sheetId: sheetA })
    await event('o-unregistered', { route: { tenantId: 'no-such-org' } })

    const record = (key: string, value: unknown, plugin = PLUGIN) => query(
      'INSERT INTO plugin_kv (plugin, key, value) VALUES ($1, $2, $3::jsonb)', [plugin, key, JSON.stringify(value)])
    await record('checkpoint', { tenantId: b, target: { sheetId: sheetB } })
    await record('conflict', { tenantId: a, sheetId: sheetB })
    await record('job', { tenantId: a, actionSnapshot: { target: { sheetId: sheetA } } })
    await record('none', {})
    await record(REMINDER + sheetB, { at: '2026-01-01T00:00:00Z' })
    await record('tenant', { tenantId: a })
    // Longer than a row id of the ledger may be: counted, and no reason for the migration to fail.
    await record('x'.repeat(2100), { tenantId: a })
    await record('tenant', { tenantId: a }, 'other-plugin')

    // Somebody at home in each organization, and somebody who has been a member of the other one before.
    await query(`INSERT INTO user_orgs (user_id, org_id, is_active) VALUES
      ('h10c-in-b', $2, true), ('h10c-moved', $1, false), ('h10c-moved', $2, true) ON CONFLICT DO NOTHING`, [a, b])
    const invite = (name: string, userId: string, invitedBy: string | null) => query(
      `INSERT INTO user_invites (user_id, email, invited_by, invite_token) VALUES ($1, $2, $3, $4)`,
      [userId, `${name}@s2a.test`, invitedBy, randomUUID()])
    await invite('both', fx.users.aMember, fx.users.aAdmin)
    await invite('disagree', 'h10c-in-b', fx.users.aAdmin)
    await invite('invitee', 'h10c-in-b', null)
    await invite('inviter', 'h10c-moved', fx.users.aAdmin)
    await invite('nobody', 'h10c-moved', null)
  }

  beforeAll(async () => {
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'false')
    fx = await createMultiOrgFixture(url!)
    db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: fx.db }) })
    ;({ takeBack, apply } = orgMigrationAlone(db, migration))
    await clear()
  }, 600_000)

  afterAll(async () => {
    await fx?.close()
    vi.unstubAllEnvs()
  }, 120_000)

  it('gives up when another transaction keeps a table', async () => {
    await expectMigrationGivesUp(db, migration, 'plugin_kv')
  }, 90_000)

  it('assigns records without taking a fence lock for each or moving the time of their last write', async () => {
    const times = async () => query(
      `SELECT count(*)::int AS records, count(*) FILTER (WHERE updated_at = '2026-01-01T00:00:00Z')::int AS untouched
         FROM plugin_kv`)
    await takeBack()
    await clear()
    await query(`INSERT INTO plugin_kv (plugin, key, value, updated_at)
      SELECT $1, 'stockPrepManualRows:lastPull:v1:' || $2 || '-' || n, jsonb_build_object('tenantId', $3::text),
             '2026-01-01T00:00:00Z'
        FROM generate_series(1, 50) n`, [PLUGIN, randomUUID(), fx.orgs.a])
    const undo = new Error('keep the schema as it was')
    try {
      await expect(db.transaction().execute(async trx => {
        // What the SQL migration 008 installs, whether or not this database went through it.
        await sql.raw(`
          CREATE FUNCTION h10c_stamp() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
          DROP TRIGGER IF EXISTS update_plugin_kv_updated_at ON plugin_kv;
          CREATE TRIGGER update_plugin_kv_updated_at BEFORE UPDATE ON plugin_kv FOR EACH ROW EXECUTE FUNCTION h10c_stamp()`)
          .execute(trx)
        const held = async () => (await sql<{ held: number }>`SELECT count(*)::int AS held FROM pg_locks
          WHERE locktype = 'advisory' AND classid = 16991 AND pid = pg_backend_pid()`.execute(trx)).rows
        const stored = async () => (await sql<{ assigned: number; untouched: number }>`SELECT
          count(*) FILTER (WHERE org_id = ${fx.orgs.a})::int AS assigned,
          count(*) FILTER (WHERE updated_at = '2026-01-01T00:00:00Z')::int AS untouched FROM plugin_kv`.execute(trx)).rows
        const enabled = async () => (await sql<{ tgname: string; tgenabled: string }>`SELECT tgname, tgenabled FROM pg_trigger
          WHERE tgname IN ('stock_prep_project_delete_kv_update', 'update_plugin_kv_updated_at') ORDER BY tgname`
          .execute(trx)).rows
        const both = [
          { tgname: 'stock_prep_project_delete_kv_update', tgenabled: 'O' },
          { tgname: 'update_plugin_kv_updated_at', tgenabled: 'O' },
        ]

        await migration.up(trx)
        expect(await held()).toEqual([{ held: 0 }])
        expect(await stored()).toEqual([{ assigned: 50, untouched: 50 }])
        expect(await enabled()).toEqual(both)
        // Running the backfill again after an emptied column keeps the times too.
        await sql`UPDATE plugin_kv SET org_id = NULL, updated_at = updated_at`.execute(trx)
        await sql`ALTER TABLE plugin_kv DISABLE TRIGGER update_plugin_kv_updated_at`.execute(trx)
        await sql`UPDATE plugin_kv SET updated_at = '2026-01-01T00:00:00Z'`.execute(trx)
        await sql`ALTER TABLE plugin_kv ENABLE TRIGGER update_plugin_kv_updated_at`.execute(trx)
        await sql.raw(migration.APPLY_REMAINING_ORG_VERDICTS).execute(trx)
        expect(await stored()).toEqual([{ assigned: 50, untouched: 50 }])
        expect(await enabled()).toEqual(both)
        throw undo
      })).rejects.toBe(undo)
    } finally {
      // Whatever happened above, the cases that follow find the columns again.
      await apply()
    }
    expect(await times()).toEqual([{ records: 50, untouched: 50 }])
    await clear()
  })

  it('assigns what the rows point at, and leaves and counts what nothing places or two things place apart', async () => {
    const { a, b } = fx.orgs
    await takeBack()
    await clear()
    await seed()
    await apply()
    backfilled = await stored()
    expect(backfilled.events).toEqual([
      { id: 'o-approval', org_id: b }, { id: 'o-conflict', org_id: null }, { id: 'o-none', org_id: null },
      { id: 'o-run', org_id: a }, { id: 'o-sheet', org_id: a }, { id: 'o-unregistered', org_id: null },
    ])
    expect(Object.fromEntries(backfilled.records.map(row => [`${row.plugin}/${row.key}`, row.org_id]))).toEqual({
      'other-plugin/tenant': null,
      [`${PLUGIN}/checkpoint`]: b,
      [`${PLUGIN}/conflict`]: null,
      [`${PLUGIN}/job`]: a,
      [`${PLUGIN}/none`]: null,
      [`${PLUGIN}/${(REMINDER + fx.objects.b.ids.sheet!).slice(0, 40)}`]: b,
      [`${PLUGIN}/tenant`]: a,
      [`${PLUGIN}/${'x'.repeat(40)}`]: null,
    })
    expect(backfilled.invites.map(row => row.org_id)).toEqual([a, null, b, a, null])
    expect(await blockers()).toEqual([
      counts('meta_automation_outbox', 3, 1, 0), counts('plugin_kv', 4, 1, 0), counts('user_invites', 2, 1, 0),
    ])
  })

  it('corrects assigned rows by a decision when run again, and notices a row that left what it points at', async () => {
    const { a, b } = fx.orgs
    await query(`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by)
      VALUES ('meta_automation_outbox', 'o-sheet', $1, 'seen', 'child', 'test')`, [a])
    await dispose('meta_automation_outbox', 'o-conflict', b)
    await dispose('meta_automation_outbox', 'o-sheet', b)
    await applyVerdicts()
    await applyVerdicts()
    expect(await query(`SELECT id, org_id FROM meta_automation_outbox WHERE id IN ('o-conflict', 'o-sheet') ORDER BY id`))
      .toEqual([{ id: 'o-conflict', org_id: b }, { id: 'o-sheet', org_id: b }])
    expect((await query(`SELECT count(*)::int AS kept FROM org_backfill_evidence WHERE noted_by = 'test'`))[0].kept).toBe(3)
    // The decision settles the event against its sheet.
    expect((await blockers())[0]).toEqual(counts('meta_automation_outbox', 2, 0, 0))

    await query(`UPDATE plugin_kv SET org_id = $1 WHERE key = 'job'`, [b])
    await query(`INSERT INTO meta_automation_outbox (id, event_type, payload, manifest_version, event_id, org_id)
      VALUES ('o-late', 'multitable.form.submitted', $1::jsonb, 1, 'o-late', $2)`,
    [JSON.stringify({ sheetId: fx.objects.b.ids.sheet }), a])
    expect(await blockers()).toEqual([
      counts('meta_automation_outbox', 2, 0, 1), counts('plugin_kv', 4, 1, 1), counts('user_invites', 2, 1, 0),
    ])
    await applyVerdicts()
    expect((await query(`SELECT org_id FROM plugin_kv WHERE key = 'job'`))[0].org_id).toBe(a)
    await query(`DELETE FROM meta_automation_outbox WHERE id = 'o-late'`)
  })

  it('refuses the way back while something would be lost, and repeats the assignment when it is applied again', async () => {
    const refused = (message: RegExp) => ({ code: '55000', message: expect.stringMatching(message) })
    await expect(takeBack()).rejects.toMatchObject(refused(/ownership evidence has been recorded/))
    await query(`DELETE FROM org_backfill_evidence WHERE noted_by = 'test'`)
    // The organization somebody decided on is still in the rows, and nothing else says it.
    await expect(takeBack()).rejects.toMatchObject(refused(/cannot be derived again/))
    await query(`UPDATE meta_automation_outbox SET org_id = NULL WHERE id = 'o-conflict'`)
    await applyVerdicts()
    await expect(db.transaction().execute(async trx => {
      await sql`UPDATE org_isolation_rules SET mode = 'latched' WHERE rule = 'multi_org_data'`.execute(trx)
      await migration.down(trx)
    })).rejects.toMatchObject(refused(/left shadow/))

    await takeBack()
    expect(await query(`SELECT table_name FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name = 'org_id' AND table_name = ANY($1)`, [[...TABLES]])).toEqual([])
    expect(await query('SELECT 1 FROM org_backfill_evidence WHERE table_name = ANY($1)', [[...TABLES]])).toEqual([])
    expect(await query('SELECT 1 FROM org_scoped_tables WHERE table_name = ANY($1)', [[...TABLES]])).toEqual([])
    expect(await blockers()).toEqual([])
    await apply()
    expect(await stored()).toEqual(backfilled)
  })

  describe('writers', () => {
    // The fixture resets the module registry: this is the instance that the writers imported below read.
    async function inSession<T>(orgId: string | undefined, work: () => Promise<T>): Promise<T> {
      const { runWithRequestContext } = await import('../../src/context/request-context')
      return runWithRequestContext({ correlationId: 'h10c', ...(orgId ? { authenticatedTenantId: orgId } : {}) }, work)
    }
    const statements: string[] = []
    const record = (text: string, params?: unknown[]) => {
      statements.push(text)
      return fx.db.query(text, params)
    }

    async function enqueue(payload: unknown, session?: string) {
      const { enqueueOutboxEvent } = await import('../../src/multitable/automation-outbox-enqueue')
      const client = await fx.db.connect()
      try {
        await client.query('BEGIN')
        const event = await inSession(session, () => enqueueOutboxEvent({
          isTransaction: true,
          query: (text: string, params?: unknown[]) => {
            statements.push(text)
            return client.query(text, params)
          },
        }, { eventType: 'approval.approved', eventId: randomUUID(), payload }))
        await client.query('COMMIT')
        return (await client.query('SELECT * FROM meta_automation_outbox WHERE id = $1', [event.outboxId])).rows[0]
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    }

    async function write(key: string, value: unknown, session?: string) {
      const { createPluginDurableStorage } = await import('../../src/plugins/plugin-durable-storage')
      const storage = createPluginDurableStorage({ pluginName: PLUGIN, query: record })
      await inSession(session, () => storage.set(key, value))
      return (await query('SELECT * FROM plugin_kv WHERE plugin = $1 AND key = $2', [PLUGIN, key]))[0]
    }

    async function invite(userId: string, session?: string, orgId?: string) {
      const { recordInvite } = await import('../../src/auth/invite-ledger')
      const entry = await inSession(session, () => recordInvite({
        userId, email: `${userId}@s2a.test`, productMode: 'platform', inviteToken: randomUUID(), orgId,
      }))
      return (await query('SELECT * FROM user_invites WHERE id = $1', [entry!.id]))[0]
    }

    const deletion = (tenantId: string, sheetId: string, required: boolean) => deleteRuntime(
      { query: async (text, params) => (await fx.db.query(text, params)).rows },
      { tenantId, projectNo: 'H10C' }, { keys: [] }, sheetId, required)
    const marker = async () => (await query(
      `SELECT * FROM plugin_kv WHERE key LIKE 'integration:table-action:conflict-generation:%' ORDER BY updated_at DESC LIMIT 1`))[0]

    async function accountOf(orgId: string) {
      const id = randomUUID()
      await query(`INSERT INTO users (id, email, name, password_hash) VALUES ($1, $1 || '@s2a.test', 'Newcomer', 'x')`, [id])
      await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [id, orgId])
      return id
    }

    beforeAll(async () => {
      await clear()
    })

    it('names the organization of what an event points at, the session’s where it points at nothing', async () => {
      const { a, b } = fx.orgs
      const sheetB = fx.objects.b.ids.sheet!
      expect((await enqueue({ sheetId: sheetB }, a)).org_id).toBe(b)
      expect((await enqueue({ approval: { instanceId: 'h10c-approval' } })).org_id).toBe(b)
      expect((await enqueue({ route: { tenantId: b } })).org_id).toBe(b)
      expect((await enqueue({}, a)).org_id).toBe(a)
      expect((await enqueue({ sheetId: fx.objects.a.ids.sheet, approval: { instanceId: 'h10c-approval' } }, a)).org_id).toBeNull()
      expect((await enqueue({})).org_id).toBeNull()
      expect((await enqueue({ route: { tenantId: 'no-such-org' } }, 'no-such-org')).org_id).toBeNull()
    })

    it('names the organization of a stored record once, and keeps it when the record is written again', async () => {
      const { a, b } = fx.orgs
      const sheetB = fx.objects.b.ids.sheet!
      expect((await write('w-tenant', { tenantId: a })).org_id).toBe(a)
      expect((await write(REMINDER + sheetB, { at: 'now' }, a)).org_id).toBe(b)
      expect((await write('w-job', { actionSnapshot: { target: { sheetId: sheetB } } })).org_id).toBe(b)
      expect((await write('w-session', { writeScope: 'scope' }, a)).org_id).toBe(a)
      expect((await write('w-conflict', { tenantId: a, target: { sheetId: sheetB } }, a)).org_id).toBeNull()
      expect((await write('w-nothing', 'text')).org_id).toBeNull()
      const again = await write('w-tenant', { tenantId: b }, b)
      expect([again.org_id, again.value]).toEqual([a, { tenantId: b }])
    })

    it('names the organization that sends an invitation, and the one that sends it again', async () => {
      const { a, b } = fx.orgs
      const inB = await accountOf(b)
      expect((await invite(inB, a)).org_id).toBe(a)
      expect((await invite(inB, a, b)).org_id).toBe(b)
      expect((await invite(inB)).org_id).toBe(b)

      const email = `${randomUUID()}@s2a.test`
      const created = await fx.call('aAdmin', 'POST', '/api/admin/users', { body: { email, name: 'Invited', onboardingMode: 'invite' } })
      expect(created.status, created.text).toBeLessThan(300)
      expect(await query('SELECT org_id FROM user_invites WHERE email = $1', [email])).toEqual([{ org_id: a }])

      // The account came from the other organization with its invitation.
      const moved = await invite(await accountOf(b), a)
      const resent = await fx.call('bAdmin', 'POST', `/api/admin/invites/${moved.id}/resend`)
      expect(resent.status, resent.text).toBe(200)
      expect((await query('SELECT org_id FROM user_invites WHERE id = $1', [moved.id]))[0].org_id).toBe(b)
    })

    it('names the tenant of a deleted project on the record the deletion leaves', async () => {
      const sheet = randomUUID()
      await deletion(fx.orgs.b, sheet, true)
      expect((await marker()).org_id).toBe(fx.orgs.b)
    })

    it('writes the statements of before in compatibility mode and names no organization there', async () => {
      const inB = await accountOf(fx.orgs.b)
      mode.strict = false
      try {
        statements.length = 0
        expect((await enqueue({ sheetId: fx.objects.b.ids.sheet }, fx.orgs.b)).org_id).toBeNull()
        expect((await write('c-record', { tenantId: fx.orgs.b }, fx.orgs.b)).org_id).toBeNull()
        const tidy = statements.map(text => text.replace(/\s+/g, ' ').trim())
        expect(tidy.filter(text => text.startsWith('INSERT INTO meta_automation_outbox ('))).toEqual([
          'INSERT INTO meta_automation_outbox (id, event_type, payload, automation_depth, manifest_version, event_id) VALUES ($1,$2,$3::jsonb,$4,$5,$6)',
        ])
        expect(tidy.filter(text => text.includes('plugin_kv'))).toEqual([
          'INSERT INTO plugin_kv (plugin, key, value, updated_at) VALUES ($1, $2, $3::jsonb, now()) ON CONFLICT (plugin, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
        ])
        expect(tidy.filter(text => text.includes('pg_attribute'))).toEqual([])
        expect((await invite(inB, fx.orgs.b)).org_id).toBeNull()
        const sheet = randomUUID()
        await deletion(fx.orgs.b, sheet, false)
        expect((await marker()).org_id).toBeNull()
      } finally {
        mode.strict = true
      }
    })

    it('loses no row and raises no error on a database that does not have the columns yet', async () => {
      const { b } = fx.orgs
      await clear()
      await takeBack()
      try {
        expect(await enqueue({ sheetId: fx.objects.b.ids.sheet }, b)).toBeDefined()
        expect(await write('old-record', { tenantId: b }, b)).toMatchObject({ value: { tenantId: b } })
        const account = await accountOf(b)
        const made = await invite(account, b)
        expect(made.status).toBe('pending')
        const resent = await fx.call('bAdmin', 'POST', `/api/admin/invites/${made.id}/resend`)
        expect(resent.status, resent.text).toBe(200)
        await deletion(b, randomUUID(), true)
        expect(await marker()).toBeDefined()
      } finally {
        await clear()
        await apply()
      }
    })
  })
})

describe.skipIf(!url)('organization columns where there is one organization', () => {
  let drop: () => Promise<void>
  let pool: Pool
  let db: Kysely<unknown>

  beforeAll(async () => {
    const scratch = await createMigratedScratchDatabase(url!, 'h10c_one')
    drop = scratch.drop
    pool = new Pool({ connectionString: scratch.url, max: 4 })
    db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) })
  }, 600_000)

  afterAll(async () => {
    await db?.destroy()
    await drop?.()
  }, 120_000)

  it('gives it the rows of a writer that names none, and the rows that are there already', async () => {
    const orgs = async () => (await pool.query(`
      SELECT org_id FROM meta_automation_outbox UNION ALL SELECT org_id FROM plugin_kv UNION ALL SELECT org_id FROM user_invites`)).rows
    const write = () => pool.query(`
      INSERT INTO meta_automation_outbox (id, event_type, payload, manifest_version, event_id)
        VALUES ('one', 'multitable.form.submitted', '{}', 1, 'one');
      INSERT INTO plugin_kv (plugin, key, value) VALUES ('${PLUGIN}', 'one', '{}');
      INSERT INTO user_invites (user_id, email, invite_token) VALUES ('nobody', 'one@s2a.test', 'one')`)
    const everywhere = [{ org_id: 'default' }, { org_id: 'default' }, { org_id: 'default' }]
    await write()
    expect(await orgs()).toEqual(everywhere)
    const { takeBack, apply } = orgMigrationAlone(db, migration)
    await takeBack()
    await apply()
    expect(await orgs()).toEqual(everywhere)
  })
})
