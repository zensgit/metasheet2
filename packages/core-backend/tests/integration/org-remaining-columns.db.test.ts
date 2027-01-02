/**
 * MO-H10c: the organization of queued automation events, plugin storage and invitations: the backfill and its way back,
 * what each writer names and what each reader and the delivery of events hold it to, in strict mode, in compatibility
 * mode and on a database without the columns; and what the database refuses once isolation is enforced.
 *
 * Every case builds the rows it reads, so it can be run on its own.
 */
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as migration from '../../src/db/migrations/zzzz20261229245000_org_remaining_columns'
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

const { buildPipelineRunFinishedSummary } = createRequire(__filename)(
  '../../../../plugins/plugin-integration-core/lib/integration-run-events.cjs',
) as {
  buildPipelineRunFinishedSummary: (run: Record<string, unknown>) =>
    { summary: Record<string, unknown>; route: { tenantId: string } } | null
}
const PLUGIN = 'plugin-integration-core'
const REMINDER = 'stockPrepManualRows:lastPull:v1:'
const TABLES = ['meta_automation_outbox', 'plugin_kv', 'user_invites'] as const
type RuntimeTx = { query: (text: string, params?: unknown[]) => Promise<unknown[]> }
const { deleteRuntime, planRuntime } = createRequire(__filename)(
  '../../../../plugins/plugin-integration-core/lib/stock-preparation-project-delete-runtime.cjs',
) as {
  deleteRuntime: (tx: RuntimeTx,
    scope: { tenantId: string; projectNo: string }, plan: { keys: string[] }, sheetId: string, required?: boolean) => Promise<void>
  planRuntime: (tx: RuntimeTx, scope: { tenantId: string; projectNo: string },
    sheets: { dedicatedSheetId: string; ownedTargetSheetIds: string[] }, confirming: boolean, required?: boolean,
  ) => Promise<{ keys: string[] }>
}

describe.skipIf(!url)('organization columns of events, plugin storage and invitations', () => {
  let fx: MultiOrgFixture
  let db: Kysely<unknown>
  let takeBack: () => Promise<void>
  let apply: () => Promise<void>
  const query = async (statement: string, params?: unknown[]) => (await fx.db.query(statement, params)).rows
  const clear = async () => {
    for (const table of TABLES) await query(`DELETE FROM ${table}`)
    await query('DELETE FROM org_backfill_evidence WHERE table_name = ANY($1)', [[...TABLES]])
  }
  const hasColumns = async () => (await query(`SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'plugin_kv' AND column_name = 'org_id'`)).length > 0
  /** The columns in place and the three tables empty, whatever the case before left behind. */
  const fresh = async () => {
    if (!await hasColumns()) await apply()
    await clear()
  }
  /** Rows of every kind, written before the columns exist, then the migration. */
  const backfill = async () => {
    await fresh()
    await takeBack()
    await seed()
    await apply()
    return stored()
  }
  const orgOf = async (table: string, column: string, value: string) =>
    (await query(`SELECT org_id FROM ${table} WHERE ${column} = $1`, [value]))[0]?.org_id
  const insertEvent = (id: string, payload: unknown, orgId?: string) => query(
    `INSERT INTO meta_automation_outbox (id, event_type, payload, manifest_version, event_id${orgId ? ', org_id' : ''})
     VALUES ($1, 'multitable.form.submitted', $2::jsonb, 1, $1${orgId ? ', $3' : ''})`,
    [id, JSON.stringify(payload), ...(orgId ? [orgId] : [])])
  const insertRecord = (key: string, value: unknown, orgId?: string) => query(
    `INSERT INTO plugin_kv (plugin, key, value${orgId ? ', org_id' : ''}) VALUES ($1, $2, $3::jsonb${orgId ? ', $4' : ''})`,
    [PLUGIN, key, JSON.stringify(value), ...(orgId ? [orgId] : [])])
  const newSheet = async () => {
    const id = `h10c-sheet-${randomUUID()}`
    await query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [id, fx.objects.a.ids.base])
    return id
  }
  const pipelineOf = async (orgId: string) => {
    const id = randomUUID()
    await query(`INSERT INTO integration_external_systems (id, tenant_id, name, kind, role)
      VALUES ($1, $2, $1, 'http', 'bidirectional')`, [id, orgId])
    await query(`INSERT INTO integration_pipelines (id, tenant_id, name, source_system_id, source_object, target_system_id, target_object)
      VALUES ($1, $2, $1, $1, 'item', $1, 'item')`, [id, orgId])
    return id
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
    await fresh()
    await takeBack()
    await query(`INSERT INTO plugin_kv (plugin, key, value, updated_at)
      SELECT $1, 'h10c-bulk:' || $2 || '-' || n, jsonb_build_object('tenantId', $3::text),
             '2026-01-01T00:00:00Z'
        FROM generate_series(1, 50) n`, [PLUGIN, randomUUID(), fx.orgs.a])
    const undo = new Error('keep the schema as it was')
    try {
      await db.transaction().execute(async trx => {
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
        // Only the marker of the rollback is caught: a failed expectation inside is reported as it is.
      }).catch(error => { if (error !== undo) throw error })
    } finally {
      // Whatever happened above, the cases that follow find the columns again.
      await apply()
    }
    expect(await times()).toEqual([{ records: 50, untouched: 50 }])
    await clear()
  })

  it('assigns what the rows point at, and leaves and counts what nothing places or two things place apart', async () => {
    const { a, b } = fx.orgs
    const backfilled = await backfill()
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

  it('names nobody where one named source cannot be placed, whatever the others say', async () => {
    const { a } = fx.orgs
    const sheet = fx.objects.a.ids.sheet!
    await fresh()
    await takeBack()
    await insertEvent('m-sheet', { sheetId: sheet, route: { tenantId: 'no-such-org' } })
    await insertEvent('m-route', { sheetId: 'no-such-sheet', route: { tenantId: a } })
    await insertEvent('m-pipeline', { route: { tenantId: a }, event: { job: { pipelineId: await pipelineOf(fx.orgs.b) } } })
    await insertRecord('m-record', { tenantId: a, sheetId: 'no-such-sheet' })
    await apply()
    expect(await query('SELECT id, org_id FROM meta_automation_outbox ORDER BY id')).toEqual([
      { id: 'm-pipeline', org_id: null }, { id: 'm-route', org_id: null }, { id: 'm-sheet', org_id: null },
    ])
    expect(await orgOf('plugin_kv', 'key', 'm-record')).toBeNull()
  })

  it('corrects assigned rows by a decision when run again, and notices a row that left what it points at', async () => {
    const { a, b } = fx.orgs
    await backfill()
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
    await insertEvent('o-late', { sheetId: fx.objects.b.ids.sheet }, a)
    expect(await blockers()).toEqual([
      counts('meta_automation_outbox', 2, 0, 1), counts('plugin_kv', 4, 1, 1), counts('user_invites', 2, 1, 0),
    ])
    await applyVerdicts()
    expect(await orgOf('plugin_kv', 'key', 'job')).toBe(a)
  })

  it('leaves a row pending when what showed its organization is gone or now disagrees, and keeps a writer’s row', async () => {
    const { a, b } = fx.orgs
    await fresh()
    const sheet = await newSheet()
    await insertEvent('g-event', { sheetId: sheet })
    await insertRecord('g-record', { sheetId: sheet })
    await insertRecord('g-turned', { tenantId: a })
    await applyVerdicts()
    expect([await orgOf('meta_automation_outbox', 'id', 'g-event'), await orgOf('plugin_kv', 'key', 'g-record'),
      await orgOf('plugin_kv', 'key', 'g-turned')]).toEqual([a, a, a])
    // A writer's row: no run of the backfill has noted anything about it.
    await insertEvent('g-writer', {}, a)

    await query('DELETE FROM meta_sheets WHERE id = $1', [sheet])
    await query(`UPDATE plugin_kv SET value = $1::jsonb WHERE key = 'g-turned'`,
      [JSON.stringify({ tenantId: a, sheetId: fx.objects.b.ids.sheet })])
    await applyVerdicts()
    await applyVerdicts()
    expect(await orgOf('meta_automation_outbox', 'id', 'g-event')).toBeNull()
    expect([await orgOf('plugin_kv', 'key', 'g-record'), await orgOf('plugin_kv', 'key', 'g-turned')]).toEqual([null, null])
    expect(await orgOf('meta_automation_outbox', 'id', 'g-writer')).toBe(a)
    expect((await blockers()).slice(0, 2)).toEqual([
      counts('meta_automation_outbox', 1, 0, 0), counts('plugin_kv', 2, 1, 0),
    ])

    // A decision on a pending row holds.
    await dispose('plugin_kv', await recordId('g-turned'), b)
    await applyVerdicts()
    expect(await orgOf('plugin_kv', 'key', 'g-turned')).toBe(b)
  })

  it('does not hand a decision about a deleted record to a new record of the same key', async () => {
    const { a, b } = fx.orgs
    await fresh()
    await insertRecord('k-reused', { tenantId: a })
    await dispose('plugin_kv', await recordId('k-reused'), b)
    await applyVerdicts()
    expect(await orgOf('plugin_kv', 'key', 'k-reused')).toBe(b)

    await query(`DELETE FROM plugin_kv WHERE key = 'k-reused'`)
    expect(await query(`SELECT 1 FROM org_backfill_evidence WHERE table_name = 'plugin_kv' AND row_id = $1`,
      [await recordId('k-reused')])).toEqual([])
    await insertRecord('k-reused', { tenantId: a }, a)
    await applyVerdicts()
    expect(await orgOf('plugin_kv', 'key', 'k-reused')).toBe(a)
    expect((await blockers())[1]).toEqual(counts('plugin_kv', 0, 0, 0))
  })

  it('refuses the way back while something would be lost, and repeats the assignment when it is applied again', async () => {
    const refused = (message: RegExp) => ({ code: '55000', message: expect.stringMatching(message) })
    const { b } = fx.orgs
    const backfilled = await backfill()
    await dispose('meta_automation_outbox', 'o-conflict', b)
    await applyVerdicts()
    await expect(takeBack()).rejects.toMatchObject(refused(/ownership evidence has been recorded/))
    await query(`DELETE FROM org_backfill_evidence WHERE noted_by = 'test'`)
    // The organization somebody decided on is still in the row, and nothing else says it.
    await expect(takeBack()).rejects.toMatchObject(refused(/cannot be derived again/))
    // Without the decision the next run leaves the row pending again.
    await applyVerdicts()
    expect(await orgOf('meta_automation_outbox', 'id', 'o-conflict')).toBeNull()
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

  it('refuses the way back where a record too long for the ledger holds an organization', async () => {
    const { a } = fx.orgs
    // The row id is ["plugin-integration-core", "<key>"]: 31 bytes around the key.
    const fits = 'y'.repeat(1969)
    await fresh()
    await insertRecord(fits, { tenantId: a }, a)
    expect((await query('SELECT octet_length(jsonb_build_array(plugin, key)::text) AS n FROM plugin_kv'))[0].n).toBe(2000)
    await takeBack()
    await apply()
    expect(await orgOf('plugin_kv', 'key', fits)).toBe(a)

    const long = 'y'.repeat(1970)
    await insertRecord(long, { tenantId: a }, a)
    await expect(takeBack()).rejects.toMatchObject({ code: '55000', message: expect.stringMatching(/cannot be derived again/) })
    expect(await orgOf('plugin_kv', 'key', long)).toBe(a)
  })

  it('refuses the way back while an invitation has ended for good, which nothing else would say', async () => {
    await fresh()
    const { a, b } = fx.orgs
    // Sent by somebody who has only ever been of `a`, to an account that has since moved to `b`: its organization can be
    // derived again from the sender, so only the mark of its end would be lost.
    const userId = randomUUID()
    await query(`INSERT INTO users (id, email, name, password_hash) VALUES ($1, $1 || '@s2a.test', 'Moved', 'x')`, [userId])
    await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [userId, a])
    const [{ id }] = await query(`INSERT INTO user_invites (user_id, email, invited_by, invite_token, status, org_id)
      VALUES ($1, $1 || '@s2a.test', $2, $3, 'revoked', $4) RETURNING id`, [userId, fx.users.aAdmin, randomUUID(), a])
    await query('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [userId])
    await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [userId, b])
    await query('UPDATE user_invites SET ended_by_move_at = now() WHERE id = $1', [id])
    try {
      await expect(takeBack()).rejects.toThrow('an invitation has ended for good')
      expect(await query('SELECT status, ended_by_move_at IS NOT NULL AS ended FROM user_invites WHERE id = $1', [id]))
        .toEqual([{ status: 'revoked', ended: true }])
      // One that was only revoked goes there and back.
      await query('UPDATE user_invites SET ended_by_move_at = NULL WHERE id = $1', [id])
      await takeBack()
    } finally {
      if (!await hasColumns()) await apply()
    }
    expect(await query('SELECT status, org_id FROM user_invites WHERE id = $1', [id])).toEqual([{ status: 'revoked', org_id: a }])
    await clear()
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

    /** The plugin's storage as a request of `session` sees it. */
    async function storageOf(session?: string) {
      const { createPluginDurableStorage } = await import('../../src/plugins/plugin-durable-storage')
      const storage = createPluginDurableStorage({ pluginName: PLUGIN, query: record })
      return {
        get: (key: string) => inSession(session, () => storage.get(key)),
        set: (key: string, value: unknown) => inSession(session, () => storage.set(key, value)),
        consume: (key: string) => inSession(session, () => storage.consume(key)),
        delete: (key: string) => inSession(session, () => storage.delete(key)),
        list: (prefix: string) => inSession(session, () => storage.list(prefix)),
      }
    }
    const notOurs = { code: 'PLUGIN_STORAGE_ORG_MISMATCH' }
    const recordRow = async (key: string) =>
      (await query('SELECT org_id, value FROM plugin_kv WHERE plugin = $1 AND key = $2', [PLUGIN, key]))[0]
    const inviteRow = async (id: string) => (await query('SELECT * FROM user_invites WHERE id = $1', [id]))[0]
    const invitesOf = async (userId: string) =>
      query('SELECT id, org_id, status FROM user_invites WHERE user_id = $1 ORDER BY created_at, id', [userId])
    const list = async (actor: 'aAdmin' | 'bAdmin', userId: string) => {
      const reply = await fx.call(actor, 'GET', `/api/admin/invites?userId=${userId}`)
      expect(reply.status, reply.text).toBe(200)
      return { ids: (reply.data.data.items as Array<{ id: string }>).map(item => item.id), total: reply.data.data.total }
    }

    /** An account as an invitation finds it: no sign-in yet, a token to set the password with. */
    async function invited(userId: string, orgId: string) {
      const { issueInviteToken } = await import('../../src/auth/invite-tokens')
      const { recordInvite } = await import('../../src/auth/invite-ledger')
      const email = `${userId}@s2a.test`
      const token = issueInviteToken({ userId, email, presetId: null })
      const entry = await inSession(orgId, () => recordInvite({ userId, email, productMode: 'platform', inviteToken: token }))
      return { id: entry!.id, token }
    }
    const preview = (token: string) => fx.call(null, 'GET', `/api/auth/invite/preview?token=${encodeURIComponent(token)}`)
    const accept = (token: string) =>
      fx.call(null, 'POST', '/api/auth/invite/accept', { body: { token, password: 'MoH10cAccept!2345' } })
    /** A new invitation for an account, by whoever administers the organization; no invite id. */
    const sendTo = (actor: 'aAdmin' | 'bAdmin' | 'bMember', userId: string, body: object = {}) =>
      fx.call(actor, 'POST', `/api/admin/users/${userId}/invite`, { body })

    /** The account leaves `a` for `b`, through the command that changes a home organization. */
    async function moveToB(userId: string) {
      const { setHomeOrg } = await import('../../src/org/home-org')
      await query('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [userId])
      await setHomeOrg({ userId, orgId: fx.orgs.b, actorId: fx.users.bAdmin })
      await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [userId, fx.orgs.b])
    }

    beforeAll(async () => {
      await fresh()
      await query(`INSERT INTO approval_instances (id, status, org_id) VALUES ('h10c-approval', 'pending', $1)
        ON CONFLICT (id) DO NOTHING`, [fx.orgs.b])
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

    it('does not let the session stand in for a source an event names and nobody can place', async () => {
      const { a, b } = fx.orgs
      const sheet = fx.objects.a.ids.sheet!
      expect((await enqueue({ route: { tenantId: 'no-such-org' } }, a)).org_id).toBeNull()
      expect((await enqueue({ sheetId: 'no-such-sheet', route: { tenantId: a } }, a)).org_id).toBeNull()
      expect((await enqueue({ sheetId: sheet, approval: { instanceId: 'no-such-approval' } }, a)).org_id).toBeNull()
      const foreign = await pipelineOf(b)
      expect((await enqueue({ route: { tenantId: a }, event: { job: { pipelineId: foreign } } }, a)).org_id).toBeNull()
      const own = await pipelineOf(a)
      expect((await enqueue({ route: { tenantId: a }, event: { job: { pipelineId: own } } })).org_id).toBe(a)
      // The same for a stored record.
      expect((await write('m-unknown', { tenantId: 'no-such-org' }, a)).org_id).toBeNull()
      expect((await write('m-partial', { tenantId: a, sheetId: 'no-such-sheet' }, a)).org_id).toBeNull()
    })

    it('names the organization of a stored record once, and keeps it when the record is written again', async () => {
      const { a, b } = fx.orgs
      const sheetB = fx.objects.b.ids.sheet!
      expect((await write('w-tenant', { tenantId: a })).org_id).toBe(a)
      expect((await write(REMINDER + sheetB, { at: 'now' })).org_id).toBe(b)
      expect((await write('w-job', { actionSnapshot: { target: { sheetId: sheetB } } })).org_id).toBe(b)
      expect((await write('w-session', { writeScope: 'scope' }, a)).org_id).toBe(a)
      expect((await write('w-conflict', { tenantId: a, target: { sheetId: sheetB } }, a)).org_id).toBeNull()
      expect((await write('w-nothing', 'text')).org_id).toBeNull()
      const again = await write('w-tenant', { tenantId: a, n: 2 }, a)
      expect([again.org_id, again.value]).toEqual([a, { tenantId: a, n: 2 }])
    })

    it('keeps a record and its organization when another organization writes the same key', async () => {
      const { a, b } = fx.orgs
      const ofA = await storageOf(a)
      const ofB = await storageOf(b)
      await ofA.set('b2-key', { tenantId: a, n: 1 })
      const kept = await recordRow('b2-key')
      await expect(ofB.set('b2-key', { tenantId: b, n: 2 })).rejects.toMatchObject(notOurs)
      await expect(ofB.set('b2-key', { n: 2 })).rejects.toMatchObject(notOurs)
      await expect((await storageOf()).set('b2-key', { tenantId: b })).rejects.toMatchObject(notOurs)
      // Nor does an organization write what another one names as its own.
      await expect(ofA.set('b2-key', { tenantId: b })).rejects.toMatchObject(notOurs)
      await expect(ofA.set('b2-new', { sheetId: fx.objects.b.ids.sheet })).rejects.toMatchObject(notOurs)
      expect(await recordRow('b2-key')).toEqual(kept)
      expect(await recordRow('b2-new')).toBeUndefined()
    })

    it('files a first write under what the record points at, also for a writer that acts for no organization', async () => {
      const { a, b } = fx.orgs
      const none = await storageOf()
      await none.set('b2w-tenant', { tenantId: a })
      await none.set('b2w-sheet', { sheetId: fx.objects.b.ids.sheet })
      expect([(await recordRow('b2w-tenant')).org_id, (await recordRow('b2w-sheet')).org_id]).toEqual([a, b])
    })

    it('writes over a stored record only for whoever acts for its organization', async () => {
      const { a, b } = fx.orgs
      const { withTaskOrg } = await import('../../src/org/row-org')
      const { createPluginDurableStorage } = await import('../../src/plugins/plugin-durable-storage')
      const storage = createPluginDurableStorage({ pluginName: PLUGIN, query: record })
      const asTask = (orgId: string, value: unknown) => inSession(undefined, () => withTaskOrg(orgId, () => storage.set('b2x', value)))
      const none = await storageOf()
      await none.set('b2x', { tenantId: a, n: 1 })
      const kept = await recordRow('b2x')
      // Naming the record's organization in the value is not acting for it.
      await expect(none.set('b2x', { tenantId: a, n: 2 })).rejects.toMatchObject(notOurs)
      await expect(asTask(b, { tenantId: a, n: 2 })).rejects.toMatchObject(notOurs)
      expect(await recordRow('b2x')).toEqual(kept)
      // A background task carries the organization it was issued for to the write.
      await asTask(a, { tenantId: a, n: 3 })
      expect((await recordRow('b2x')).value).toEqual({ tenantId: a, n: 3 })
      await (await storageOf(a)).set('b2x', { tenantId: a, n: 4 })
      expect((await recordRow('b2x')).value).toEqual({ tenantId: a, n: 4 })
    })

    it('reads, lists and removes a stored record only for the organization it is of', async () => {
      const { a, b } = fx.orgs
      const ofA = await storageOf(a)
      const ofB = await storageOf(b)
      await ofA.set('b2r-a', { tenantId: a })
      await ofB.set('b2r-b', { tenantId: b })
      for (const other of [ofB, await storageOf()]) {
        await expect(other.get('b2r-a')).rejects.toMatchObject(notOurs)
        await expect(other.consume('b2r-a')).rejects.toMatchObject(notOurs)
        await expect(other.delete('b2r-a')).rejects.toMatchObject(notOurs)
      }
      expect(await ofA.list('b2r-')).toEqual(['b2r-a'])
      expect(await ofB.list('b2r-')).toEqual(['b2r-b'])
      expect(await (await storageOf()).list('b2r-')).toEqual([])
      expect(await ofA.get('b2r-a')).toEqual({ tenantId: a })
      expect(await ofA.consume('b2r-a')).toEqual({ tenantId: a })
      await ofB.delete('b2r-b')
      expect(await ofB.get('b2r-b')).toBeNull()
      expect(await ofB.consume('b2r-b')).toBeNull()
      await ofB.delete('b2r-b')
    })

    it('deletes a project only where every record and the marker it writes are of its organization', async () => {
      const { a, b } = fx.orgs
      const { __internals: { policyGenerationKey } } = createRequire(__filename)(
        '../../../../plugins/plugin-integration-core/lib/stock-preparation-conflict-policies.cjs')
      const tx = { query: async (text: string, params?: unknown[]) => (await fx.db.query(text, params)).rows }
      const sheet = randomUUID()
      const job = 'stock-preparation:large-bom:background:b2d'
      // A record under the project of `b` that says it is `a`'s.
      await insertRecord(job, {
        tenantId: b, status: 'completed', parameters: { projectNo: 'H10C' }, actionSnapshot: { target: { sheetId: sheet } },
      }, a)
      const scope = { tenantId: b, projectNo: 'H10C' }
      const sheets = { dedicatedSheetId: sheet, ownedTargetSheetIds: [sheet] }
      await expect(planRuntime(tx, scope, sheets, false, true)).rejects.toMatchObject({ code: 'STOCK_PREPARATION_PROJECT_DELETE_AMBIGUOUS' })
      await expect(deleteRuntime(tx, scope, { keys: [job] }, sheet, true))
        .rejects.toMatchObject({ code: 'STOCK_PREPARATION_PROJECT_DELETE_STALE' })
      expect((await recordRow(job)).org_id).toBe(a)

      // The marker's key is held by `a`: the deletion is refused as a whole, its other removals included.
      const marker = policyGenerationKey(sheet)
      await insertRecord(marker, { generation: 'of-a' }, a)
      await insertRecord('b2d-own', { tenantId: b }, b)
      const client = await fx.db.connect()
      try {
        await client.query('BEGIN')
        await expect(deleteRuntime({ query: async (text, params) => (await client.query(text, params)).rows },
          scope, { keys: ['b2d-own'] }, sheet, true)).rejects.toMatchObject({ code: 'STOCK_PREPARATION_PROJECT_DELETE_AMBIGUOUS' })
      } finally {
        await client.query('ROLLBACK')
        client.release()
      }
      expect(await recordRow(marker)).toEqual({ org_id: a, value: { generation: 'of-a' } })
      expect((await recordRow('b2d-own')).org_id).toBe(b)
      await query(`DELETE FROM plugin_kv WHERE key = ANY($1)`, [[job, marker, 'b2d-own']])
    })

    it('names the organization that sends an invitation, where the account is of it', async () => {
      const { a, b } = fx.orgs
      const inB = await accountOf(b)
      expect((await invite(inB, b)).org_id).toBe(b)
      expect((await invite(inB, a, b)).org_id).toBe(b)
      expect((await invite(inB)).org_id).toBe(b)
      expect((await invite(inB, a)).org_id).toBeNull()

      const email = `${randomUUID()}@s2a.test`
      const created = await fx.call('aAdmin', 'POST', '/api/admin/users', { body: { email, name: 'Invited', onboardingMode: 'invite' } })
      expect(created.status, created.text).toBeLessThan(300)
      const [row] = await query('SELECT id, org_id, invite_token FROM user_invites WHERE email = $1', [email])
      expect(row.org_id).toBe(a)
      // The new account belongs nowhere yet: its invitation is usable.
      expect((await preview(row.invite_token)).status).toBe(200)
      // Sending again within the organization is the same row.
      const own = await invited(await accountOf(a), a)
      const resent = await fx.call('aAdmin', 'POST', `/api/admin/invites/${own.id}/resend`)
      expect(resent.status, resent.text).toBe(200)
      expect(resent.data.data.item.id).toBe(own.id)
    })

    it('keeps an invitation with its organization when the account moves', async () => {
      const { a } = fx.orgs
      const userId = await accountOf(a)
      const sent = await invited(userId, a)
      expect((await preview(sent.token)).status).toBe(200)
      await moveToB(userId)
      const before = await inviteRow(sent.id)
      expect([before.org_id, before.status]).toEqual([a, 'revoked'])

      expect(await list('bAdmin', userId)).toEqual({ ids: [], total: 0 })
      expect(await list('aAdmin', userId)).toEqual({ ids: [], total: 0 })
      expect((await fx.call('bAdmin', 'POST', `/api/admin/invites/${sent.id}/revoke`)).status).toBe(404)
      expect((await fx.call('aAdmin', 'POST', `/api/admin/invites/${sent.id}/resend`)).status).toBe(404)
      expect(await inviteRow(sent.id)).toEqual(before)
      expect((await preview(sent.token)).status).toBe(409)
    })

    it('takes nothing from another organization’s invitation that is named by its id', async () => {
      const userId = await accountOf(fx.orgs.a)
      const sent = await invited(userId, fx.orgs.a)
      await moveToB(userId)
      const before = await invitesOf(userId)
      const unknown = await fx.call('bAdmin', 'POST', `/api/admin/invites/${randomUUID()}/resend`)
      const named = await fx.call('bAdmin', 'POST', `/api/admin/invites/${sent.id}/resend`)
      expect([named.status, named.text]).toEqual([unknown.status, unknown.text])
      expect([named.status, named.code]).toEqual([404, 'INVITE_NOT_FOUND'])
      expect(await invitesOf(userId)).toEqual(before)
    })

    it('sends an account of its roster an invitation of the organization’s own, without any earlier id', async () => {
      const { a, b } = fx.orgs
      const userId = await accountOf(a)
      // The one of `a` invites to another product, with a preset and a role.
      const earlier = await invited(userId, a)
      await query(`UPDATE user_invites SET product_mode = 'attendance', preset_id = 'attendance-employee',
        role_id = 'attendance_employee' WHERE id = $1`, [earlier.id])
      await moveToB(userId)
      const history = await inviteRow(earlier.id)

      const sent = await sendTo('bAdmin', userId)
      expect(sent.status, sent.text).toBe(200)
      const made = sent.data.data.item
      expect([made.product_mode, made.preset_id, made.role_id, made.invited_by])
        .toEqual(['platform', null, null, fx.users.bAdmin])
      expect(await invitesOf(userId)).toEqual([
        { id: earlier.id, org_id: a, status: 'revoked' }, { id: made.id, org_id: b, status: 'pending' },
      ])
      expect((await preview(sent.data.data.inviteToken)).status).toBe(200)

      // A preset chosen now decides the product, and the invitation before it is no way in any longer.
      const chosen = await sendTo('bAdmin', userId, { presetId: 'attendance-employee' })
      expect(chosen.status, chosen.text).toBe(200)
      expect([chosen.data.data.item.product_mode, chosen.data.data.item.preset_id]).toEqual(['attendance', 'attendance-employee'])
      expect((await preview(sent.data.data.inviteToken)).status).toBe(409)
      expect((await sendTo('bAdmin', userId, { presetId: 'nobody' })).status).toBe(400)
      expect(await inviteRow(earlier.id)).toEqual(history)

      const accepted = await accept(chosen.data.data.inviteToken)
      expect(accepted.status, accepted.text).toBe(200)
      const signedUp = await sendTo('bAdmin', userId)
      expect([signedUp.status, signedUp.code]).toEqual([409, 'INVITE_ACCOUNT_ALREADY_ONBOARDED'])
      expect(await invitesOf(userId)).toHaveLength(3)
    })

    it('sends none for an account that is not of the organization, and has no such entry in compatibility mode', async () => {
      const { a, b } = fx.orgs
      const inA = await accountOf(a)
      const unknown = await sendTo('bAdmin', randomUUID())
      expect([unknown.status, unknown.code]).toEqual([404, 'NOT_FOUND'])
      const foreign = await sendTo('bAdmin', inA)
      expect([foreign.status, foreign.text]).toEqual([unknown.status, unknown.text])
      expect((await sendTo('bMember', await accountOf(b))).status).toBe(403)
      // On the roster of `b`, at home in `a` as its first membership made it.
      expect(await query('SELECT org_id FROM user_home_org WHERE user_id = $1', [inA])).toEqual([{ org_id: a }])
      await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [inA, b])
      const elsewhere = await sendTo('bAdmin', inA)
      expect([elsewhere.status, elsewhere.code]).toEqual([409, 'INVITE_ACCOUNT_OF_OTHER_ORG'])
      expect(await invitesOf(inA)).toEqual([])
      const inB = await accountOf(b)
      mode.strict = false
      try {
        expect((await sendTo('bAdmin', inB)).status).toBe(404)
      } finally {
        mode.strict = true
      }
      expect(await invitesOf(inB)).toEqual([])
    })

    it('keeps the pending invitation of the organization when the new one is not written', async () => {
      const userId = await accountOf(fx.orgs.b)
      const held = await invited(userId, fx.orgs.b)
      const before = await inviteRow(held.id)
      // The write of the new row fails, or writes nothing.
      for (const [body, status] of [["RAISE EXCEPTION 'h10c'", 500], ['RETURN NULL', 409]] as const) {
        await query(`CREATE FUNCTION h10c_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body}; END $$`)
        await query(`CREATE TRIGGER h10c_refuse BEFORE INSERT ON user_invites FOR EACH ROW
          WHEN (NEW.user_id = '${userId}') EXECUTE FUNCTION h10c_refuse()`)
        try {
          const reply = await sendTo('bAdmin', userId)
          expect(reply.status, reply.text).toBe(status)
        } finally {
          await query('DROP TRIGGER h10c_refuse ON user_invites')
          await query('DROP FUNCTION h10c_refuse()')
        }
        expect(await inviteRow(held.id)).toEqual(before)
      }
      expect((await preview(held.token)).status).toBe(200)
    })

    it('reads the account under its lock: one that signs in or leaves meanwhile is sent nothing', async () => {
      for (const [change, status, code] of [
        ['UPDATE users SET last_login_at = now() WHERE id = $1', 409, 'INVITE_ACCOUNT_ALREADY_ONBOARDED'],
        ['UPDATE user_orgs SET is_active = false WHERE user_id = $1', 404, 'NOT_FOUND'],
      ] as const) {
        const userId = await accountOf(fx.orgs.b)
        const held = await invited(userId, fx.orgs.b)
        const other = await fx.db.connect()
        let reply: Awaited<ReturnType<typeof sendTo>>
        try {
          // Another writer holds the account and has made its change, which is not committed yet.
          await other.query('BEGIN')
          await other.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId])
          await other.query(change, [userId])
          let answered = false
          const sending = sendTo('bAdmin', userId).finally(() => { answered = true })
          // The request waits for that writer. One that does not answers here, on what it read before the change.
          await vi.waitFor(async () => {
            const waiting = await query(`SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`)
            expect(answered || waiting.length > 0).toBe(true)
          }, { timeout: 10_000, interval: 100 })
          await other.query('COMMIT')
          reply = await sending
        } finally {
          await other.query('ROLLBACK')
          other.release()
        }
        expect([reply.status, reply.code], reply.text).toEqual([status, code])
        expect((await invitesOf(userId)).map(row => [row.id, row.status])).toEqual([[held.id, 'pending']])
      }
    })

    it('reads an invitation that a move ended as history, and still counts a live one of another organization', async () => {
      const { a } = fx.orgs
      const { runHardRuleScan } = await import('../../src/org/hard-rule-scan-run')
      const { HARD_RULE_SPEC } = await import('../../src/org/hard-rule-spec-generated')
      const { setHomeOrg } = await import('../../src/org/home-org')
      const violations = async () => (await runHardRuleScan({
        spec: { ...HARD_RULE_SPEC, checks: HARD_RULE_SPEC.checks.filter(check => check.id === 'p-live:user_invites.user_id') },
      })).violations
      await query('DELETE FROM user_invites')
      expect(await violations()).toBe(0)

      // Two of `a`: one already taken back, one pending.
      const userId = await accountOf(a)
      const revoked = await invited(userId, a)
      expect((await fx.call('aAdmin', 'POST', `/api/admin/invites/${revoked.id}/revoke`)).status).toBe(200)
      const pending = await invited(userId, a)
      await setHomeOrg({ userId, orgId: a, actorId: fx.users.aAdmin })
      await moveToB(userId)
      expect(await violations()).toBe(0)

      // Back in `a`, what the move ended stays ended: a new invitation is sent instead.
      await query('DELETE FROM user_orgs WHERE user_id = $1', [userId])
      await setHomeOrg({ userId, orgId: a, actorId: fx.users.aAdmin })
      await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [userId, a])
      for (const ended of [revoked, pending]) {
        const again = await fx.call('aAdmin', 'POST', `/api/admin/invites/${ended.id}/resend`)
        expect([again.status, again.code], again.text).toEqual([409, 'INVITE_ENDED_BY_MOVE'])
      }
      // One that was only taken back can be sent again.
      const own = await invited(userId, a)
      expect((await fx.call('aAdmin', 'POST', `/api/admin/invites/${own.id}/revoke`)).status).toBe(200)
      const resent = await fx.call('aAdmin', 'POST', `/api/admin/invites/${own.id}/resend`)
      expect(resent.status, resent.text).toBe(200)

      // Rows of `a` for an account of `b` that no move ended are counted, revoked or not.
      const inB = await accountOf(fx.orgs.b)
      for (const status of ['pending', 'revoked']) {
        await query(`INSERT INTO user_invites (user_id, email, invite_token, status, org_id)
          VALUES ($1, $1 || '@s2a.test', $2, $3, $4)`, [inB, randomUUID(), status, a])
      }
      expect(await violations()).toBe(2)
    })

    it('does not show, change or accept a pending invitation of another organization than its account’s', async () => {
      const { a, b } = fx.orgs
      const userId = await accountOf(b)
      // Pending, and of `a`: what a move in compatibility mode leaves.
      const { issueInviteToken } = await import('../../src/auth/invite-tokens')
      const token = issueInviteToken({ userId, email: `${userId}@s2a.test`, presetId: null })
      const [row] = await query(`INSERT INTO user_invites (user_id, email, invite_token, invited_by, org_id)
        VALUES ($1, $1 || '@s2a.test', $2, $3, $4) RETURNING *`, [userId, token, fx.users.aAdmin, a])

      expect(await list('bAdmin', userId)).toEqual({ ids: [], total: 0 })
      expect((await fx.call('bAdmin', 'POST', `/api/admin/invites/${row.id}/revoke`)).status).toBe(404)
      expect((await preview(token)).status).toBe(409)
      const accepted = await fx.call(null, 'POST', '/api/auth/invite/accept', { body: { token, password: 'MoH10cAccept!2345' } })
      expect(accepted.status, accepted.text).toBe(409)
      expect((await fx.call('bAdmin', 'POST', `/api/admin/invites/${row.id}/resend`)).status).toBe(404)
      expect(await inviteRow(row.id)).toEqual(row)
      expect(await invitesOf(userId)).toHaveLength(1)
    })

    /** An account with no membership anywhere. */
    async function newcomer(activation: 'activated' | 'pending_activation' = 'activated') {
      const id = randomUUID()
      await query(`INSERT INTO users (id, email, name, password_hash, is_active, activation_status)
        VALUES ($1, $1 || '@s2a.test', 'Newcomer', 'x', $2, $3)`, [id, activation === 'activated', activation])
      return id
    }
    const personViolations = async () => {
      const { runHardRuleScan } = await import('../../src/org/hard-rule-scan-run')
      const { HARD_RULE_SPEC } = await import('../../src/org/hard-rule-spec-generated')
      return (await runHardRuleScan({
        spec: { ...HARD_RULE_SPEC, checks: HARD_RULE_SPEC.checks.filter(check => check.id === 'p-live:user_invites.user_id') },
      })).violations
    }
    const endOf = async (id: string) =>
      (await query('SELECT status, ended_by_move_at IS NOT NULL AS ended FROM user_invites WHERE id = $1', [id]))[0]
    const accountRow = async (id: string) =>
      (await query('SELECT is_active, activation_status, password_hash, deleted_at FROM users WHERE id = $1', [id]))[0]
    const bin = async (userId: string, work: 'move' | 'restore') => {
      const recycle = await import('../../src/admin/user-recycle')
      const input = { actorId: fx.users.bAdmin, rows: [{ index: 0, userId }] }
      const [outcome] = await inSession(fx.orgs.b, () => work === 'move'
        ? recycle.moveUsersToRecycleBin(input)
        : recycle.restoreRecycleUsers(input))
      expect(outcome).toMatchObject({ ok: true })
    }

    it('sends none to an account in the recycle bin, and sends again once it is restored', async () => {
      const userId = await accountOf(fx.orgs.b)
      const held = await invited(userId, fx.orgs.b)
      await bin(userId, 'move')
      const before = [await inviteRow(held.id), await accountRow(userId)]
      const reply = await sendTo('bAdmin', userId)
      expect([reply.status, reply.code], reply.text).toEqual([409, 'USER_IN_RECYCLE_BIN'])
      expect([await inviteRow(held.id), await accountRow(userId)]).toEqual(before)
      expect(await invitesOf(userId)).toHaveLength(1)
      await bin(userId, 'restore')
      expect((await sendTo('bAdmin', userId)).status).toBe(200)
    })

    it('accepts no invitation for an account that went to the recycle bin after it was sent', async () => {
      const userId = await accountOf(fx.orgs.b)
      const held = await invited(userId, fx.orgs.b)
      await bin(userId, 'move')
      const before = [await inviteRow(held.id), await accountRow(userId)]
      const reply = await accept(held.token)
      expect([reply.status, reply.code], reply.text).toEqual([409, 'INVITE_TARGET_UPDATE_MISMATCH'])
      expect([await inviteRow(held.id), await accountRow(userId)]).toEqual(before)
    })

    it('sends none to an account that is switched off or still waits to be activated', async () => {
      for (const change of [
        'UPDATE users SET is_active = false WHERE id = $1',
        "UPDATE users SET is_active = false, activation_status = 'pending_activation' WHERE id = $1",
      ]) {
        const userId = await accountOf(fx.orgs.b)
        const held = await invited(userId, fx.orgs.b)
        await query(change, [userId])
        const before = await inviteRow(held.id)
        const reply = await sendTo('bAdmin', userId)
        expect([reply.status, reply.code], reply.text).toEqual([409, 'INVITE_ACCOUNT_NOT_ACTIVE'])
        expect(await inviteRow(held.id)).toEqual(before)
        expect(await invitesOf(userId)).toHaveLength(1)
      }
    })

    it('asks the sender again under the locks: one who lost the role or left meanwhile sends nothing', async () => {
      const sender = fx.users.bAdmin
      const cases = [
        {
          name: 'role taken away', status: 403,
          change: ["DELETE FROM user_roles WHERE user_id = $1 AND role_id = 'admin'", "UPDATE users SET role = 'user', is_admin = false WHERE id = $1"],
          undo: ["INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')", "UPDATE users SET role = 'admin', is_admin = true WHERE id = $1"],
        },
        {
          name: 'left the organization', status: 403,
          change: ['UPDATE user_orgs SET is_active = false WHERE user_id = $1'],
          undo: ['UPDATE user_orgs SET is_active = true WHERE user_id = $1'],
        },
        { name: 'still an administrator', status: 200, change: ['UPDATE users SET name = name WHERE id = $1'], undo: [] },
      ]
      for (const { name, status, change, undo } of cases) {
        const userId = await accountOf(fx.orgs.b)
        const held = await invited(userId, fx.orgs.b)
        const other = await fx.db.connect()
        let reply: Awaited<ReturnType<typeof sendTo>>
        try {
          // Another writer holds the account and has changed the sender, which is not committed yet.
          await other.query('BEGIN')
          await other.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId])
          for (const statement of change) await other.query(statement, [sender])
          let answered = false
          const sending = sendTo('bAdmin', userId).finally(() => { answered = true })
          await vi.waitFor(async () => {
            const waiting = await query(`SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`)
            expect(answered || waiting.length > 0).toBe(true)
          }, { timeout: 10_000, interval: 100 })
          await other.query('COMMIT')
          reply = await sending
        } finally {
          await other.query('ROLLBACK')
          other.release()
        }
        try {
          expect(reply.status, `${name}: ${reply.text}`).toBe(status)
          expect(await invitesOf(userId), name).toHaveLength(status === 200 ? 2 : 1)
          expect((await inviteRow(held.id)).status, name).toBe(status === 200 ? 'revoked' : 'pending')
        } finally {
          for (const statement of undo) await query(statement, [sender])
        }
      }
    })

    it('ends the invitations of other organizations where a first membership names the home, however it comes', async () => {
      const { a, b } = fx.orgs
      const { upsertActiveUserOrgMembership } = await import('../../src/directory/directory-sync')
      const { activatePendingUser } = await import('../../src/auth/user-activate')
      const { setHomeOrg } = await import('../../src/org/home-org')
      /** The directory admits the account into the organization. */
      const admit = async (userId: string, orgId: string) => {
        const client = await fx.db.connect()
        try {
          await client.query('BEGIN')
          await upsertActiveUserOrgMembership(client, { userId, orgId })
          await client.query('COMMIT')
        } finally {
          await client.query('ROLLBACK')
          client.release()
        }
      }
      /** An administrator activates a pending account that a directory connection of the organization holds. */
      const activate = async (userId: string, orgId: string) => {
        const corp = `h10c-${randomUUID()}`
        const [integration] = await query(`INSERT INTO directory_integrations (org_id, provider, name, corp_id, status)
          VALUES ($1, 'dingtalk', $2, $2, 'active') RETURNING id`, [orgId, corp])
        const [account] = await query(`INSERT INTO directory_accounts (integration_id, corp_id, external_user_id, external_key, name, is_active)
          VALUES ($1::uuid, $2, $2, $2, 'held', true) RETURNING id`, [integration.id, corp])
        await query(`INSERT INTO directory_account_links (directory_account_id, local_user_id, link_status, match_strategy)
          VALUES ($1::uuid, $2, 'linked', 'manual')`, [account.id, userId])
        await inSession(orgId, () => activatePendingUser({ userId, mode: 'admin_no_password', adminUserId: fx.users.bAdmin }))
      }
      for (const [how, status, join] of [['admitted', 'activated', admit], ['activated', 'pending_activation', activate]] as const) {
        await query('DELETE FROM user_invites')
        const elsewhere = await newcomer(status)
        const sent = await invited(elsewhere, a)
        await join(elsewhere, b)
        expect(await endOf(sent.id), how).toEqual({ status: 'revoked', ended: true })
        expect(await personViolations(), how).toBe(0)
        // Back in `a` it stays ended.
        await query('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [elsewhere])
        await setHomeOrg({ userId: elsewhere, orgId: a, actorId: fx.users.aAdmin })
        await query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [elsewhere, a])
        const again = await fx.call('aAdmin', 'POST', `/api/admin/invites/${sent.id}/resend`)
        expect([again.status, again.code], `${how} ${again.text}`).toEqual([409, 'INVITE_ENDED_BY_MOVE'])

        // A first membership in the organization that sent it leaves it as it is.
        const own = await newcomer(status)
        const kept = await invited(own, a)
        await join(own, a)
        expect(await endOf(kept.id), how).toEqual({ status: 'pending', ended: false })
      }
    })

    it('does not send again in compatibility mode an invitation that has ended for good', async () => {
      const userId = await accountOf(fx.orgs.a)
      const ended = await invited(userId, fx.orgs.a)
      const live = await invited(userId, fx.orgs.a)
      await query("UPDATE user_invites SET status = 'revoked', ended_by_move_at = now() WHERE id = $1", [ended.id])
      const before = await inviteRow(ended.id)
      mode.strict = false
      try {
        const refused = await fx.call('aAdmin', 'POST', `/api/admin/invites/${ended.id}/resend`)
        expect([refused.status, refused.code], refused.text).toEqual([409, 'INVITE_ENDED_BY_MOVE'])
        expect(await inviteRow(ended.id)).toEqual(before)
        // Without the mark it is sent again, as before.
        expect((await fx.call('aAdmin', 'POST', `/api/admin/invites/${live.id}/revoke`)).status).toBe(200)
        expect((await fx.call('aAdmin', 'POST', `/api/admin/invites/${live.id}/resend`)).status).toBe(200)
      } finally {
        mode.strict = true
      }
    })

    it('refuses to send again or move where the schema names the sender and cannot say that an invitation ended', async () => {
      const { a, b } = fx.orgs
      const { setHomeOrg } = await import('../../src/org/home-org')
      const userId = await accountOf(b)
      // One of `a` for an account of `b`, and one of its own organization.
      const [foreign] = await query(`INSERT INTO user_invites (user_id, email, invite_token, invited_by, org_id)
        VALUES ($1, $1 || '@s2a.test', $2, $3, $4) RETURNING id`, [userId, randomUUID(), fx.users.aAdmin, a])
      const own = await invited(userId, b)
      const mover = await accountOf(a)
      const held = await invited(mover, a)
      await query('ALTER TABLE user_invites DROP COLUMN ended_by_move_at')
      try {
        const before = await query('SELECT * FROM user_invites WHERE user_id = ANY($1) ORDER BY id', [[userId, mover]])
        for (const id of [foreign.id, own.id]) {
          const reply = await fx.call('bAdmin', 'POST', `/api/admin/invites/${id}/resend`)
          expect([reply.status, reply.code], reply.text).toEqual([503, 'INVITE_LEDGER_UNAVAILABLE'])
        }
        await query('UPDATE user_orgs SET is_active = false WHERE user_id = $1', [mover])
        await expect(setHomeOrg({ userId: mover, orgId: b, actorId: fx.users.bAdmin }))
          .rejects.toMatchObject({ code: 'INVITE_LEDGER_UNAVAILABLE' })
        expect(await query('SELECT * FROM user_invites WHERE user_id = ANY($1) ORDER BY id', [[userId, mover]])).toEqual(before)
        expect((await inviteRow(held.id)).status).toBe('pending')
      } finally {
        await query('ALTER TABLE user_invites ADD COLUMN ended_by_move_at timestamptz')
      }
    })

    it('holds the storage that the plugin host hands out to the same rule', async () => {
      const { a, b } = fx.orgs
      const { withTaskOrg } = await import('../../src/org/row-org')
      const { storage } = fx.pluginContext(PLUGIN)
      const noSession = <T>(work: () => Promise<T>) => inSession(undefined, work)
      await noSession(() => storage.set('host-key', { tenantId: a, n: 1 }))
      await expect(noSession(() => storage.set('host-key', { tenantId: a, n: 2 }))).rejects.toMatchObject(notOurs)
      await expect(noSession(() => withTaskOrg(b, () => storage.set('host-key', { tenantId: a, n: 2 }))))
        .rejects.toMatchObject(notOurs)
      expect((await recordRow('host-key')).value).toEqual({ tenantId: a, n: 1 })
      await noSession(() => withTaskOrg(a, () => storage.set('host-key', { tenantId: a, n: 3 })))
      expect((await recordRow('host-key')).value).toEqual({ tenantId: a, n: 3 })
    })

    it('delivers an event only while its organization and everything it names still agree', async () => {
      const { a, b } = fx.orgs
      const { claimDueConsumers } = await import('../../src/multitable/automation-durable-dispatcher')
      await query('DELETE FROM meta_automation_outbox')
      const own = await pipelineOf(a)
      const foreign = await pipelineOf(b)
      const event = (pipelineId: string, tenantId: string) =>
        ({ event: { job: { kind: 'pipeline', pipelineId } }, route: { tenantId } })
      const queue = async (id: string, payload: unknown, orgId?: string) => {
        await insertEvent(id, payload, orgId)
        await query(`INSERT INTO meta_automation_outbox_consumer (outbox_id, consumer_key) VALUES ($1, 'h10c')`, [id])
      }
      await queue('d-good', event(own, a), a)
      await queue('d-route', { route: { tenantId: b } }, a)
      await queue('d-pipeline', event(foreign, a), a)
      // A decision gave the row to `b`; its route still says `a`.
      await queue('d-decided', { route: { tenantId: a } }, b)
      await queue('d-none', { route: { tenantId: a } })
      const stopped: string[] = []
      const claimed = await claimDueConsumers(fx.db, {
        consumerKeys: ['h10c'],
        onClaimTimePoison: info => { stopped.push(`${info.outboxId} ${info.reason}`) },
      })
      expect(claimed.map(row => row.outboxId)).toEqual(['d-good'])
      expect(stopped.sort()).toEqual(
        ['d-decided', 'd-none', 'd-pipeline', 'd-route'].map(id => `${id} org_unverified`))
      expect(await query(`SELECT outbox_id, status, last_error FROM meta_automation_outbox_consumer
        WHERE consumer_key = 'h10c' AND status <> 'in_progress' ORDER BY outbox_id`)).toEqual(
        ['d-decided', 'd-none', 'd-pipeline', 'd-route']
          .map(id => ({ outbox_id: id, status: 'dead_letter', last_error: 'org_unverified' })))

      // Compatibility mode delivers as before.
      await query('DELETE FROM meta_automation_outbox')
      await queue('d-old', { route: { tenantId: b } }, a)
      mode.strict = false
      try {
        expect((await claimDueConsumers(fx.db, { consumerKeys: ['h10c'] })).map(row => row.outboxId)).toEqual(['d-old'])
      } finally {
        mode.strict = true
      }
    })

    const runOf = async (tenantId: string, pipelineId: string) => {
      const id = randomUUID()
      await query(`INSERT INTO integration_runs (id, tenant_id, pipeline_id, mode, triggered_by)
        VALUES ($1, $2, $3, 'manual', 'manual')`, [id, tenantId, pipelineId])
      return id
    }
    /** The payload queued for a finished run, as the integration plugin builds it. */
    const runEvent = (tenantId: string, pipelineId: string, runId: string) => {
      const built = buildPipelineRunFinishedSummary({
        runId, pipelineId, tenantId, status: 'succeeded', metrics: {}, triggeredBy: 'manual',
      })
      return { event: built!.summary, route: built!.route }
    }
    /** A run that agrees with its route and pipeline, three that do not, and two that name no run of a pipeline. */
    async function runEvents(prefix: string): Promise<Array<[string, unknown, string | null]>> {
      const { a, b } = fx.orgs
      const pipeline = await pipelineOf(a)
      const sibling = await pipelineOf(a)
      const noRunId = runEvent(a, pipeline, randomUUID())
      delete noRunId.event.runId
      const cases: Array<[string, unknown, string | null]> = [
        ['own', runEvent(a, pipeline, await runOf(a, pipeline)), a],
        ['missing', runEvent(a, pipeline, randomUUID()), null],
        ['other-org', runEvent(a, pipeline, await runOf(b, pipeline)), null],
        ['other-pipeline', runEvent(a, pipeline, await runOf(a, sibling)), null],
        ['no-run-id', noRunId, a],
        ['not-a-pipeline', { event: { job: { kind: 'stock_prep_pull' }, runId: randomUUID() }, route: { tenantId: a } }, a],
      ]
      return cases.map(([name, payload, orgId]) => [`${prefix}-${name}`, payload, orgId])
    }
    const expectedOf = (events: Array<[string, unknown, string | null]>) =>
      Object.fromEntries(events.map(([name, , orgId]) => [name, orgId]))

    it('names nobody for a run event whose run is not there, or is not of its organization and pipeline', async () => {
      const named: Record<string, unknown> = {}
      const events = await runEvents('queued')
      for (const [name, payload] of events) named[name] = (await enqueue(payload, fx.orgs.a)).org_id
      expect(named).toEqual(expectedOf(events))
    })

    it('does not deliver a run event whose run does not agree with its organization and pipeline', async () => {
      const { claimDueConsumers } = await import('../../src/multitable/automation-durable-dispatcher')
      await query('DELETE FROM meta_automation_outbox')
      const events = await runEvents('claimed')
      // Queued as of `a`, as a row from before this check is.
      for (const [name, payload] of events) {
        await insertEvent(name, payload, fx.orgs.a)
        await query(`INSERT INTO meta_automation_outbox_consumer (outbox_id, consumer_key) VALUES ($1, 'h10c-run')`, [name])
      }
      const claimed = await claimDueConsumers(fx.db, { consumerKeys: ['h10c-run'] })
      expect(claimed.map(row => row.outboxId).sort()).toEqual(events.filter(([, , orgId]) => orgId).map(([name]) => name).sort())
    })

    it('assigns a queued run event only where its run agrees, when the column is filled', async () => {
      await fresh()
      await takeBack()
      let events: Array<[string, unknown, string | null]>
      try {
        events = await runEvents('filled')
        for (const [name, payload] of events) await insertEvent(name, payload)
      } finally {
        await apply()
      }
      const rows = await query(`SELECT id, org_id FROM meta_automation_outbox WHERE id LIKE 'filled-%'`)
      expect(Object.fromEntries(rows.map(row => [row.id, row.org_id]))).toEqual(expectedOf(events))
    })

    it('counts a run event whose route or pipeline, or a record whose tenant, is another organization’s', async () => {
      const { a, b } = fx.orgs
      const { runHardRuleScan } = await import('../../src/org/hard-rule-scan-run')
      const { HARD_RULE_SPEC } = await import('../../src/org/hard-rule-spec-generated')
      const scan = (id: string) => runHardRuleScan({
        spec: { ...HARD_RULE_SPEC, checks: HARD_RULE_SPEC.checks.filter(check => check.id === id) },
      })
      const events = 'json:meta_automation_outbox.payload'
      const records = 'json-open:plugin_kv.value'
      await query('DELETE FROM meta_automation_outbox')
      await query('DELETE FROM plugin_kv')
      await insertEvent('s-own', { event: { job: { pipelineId: await pipelineOf(a) } }, route: { tenantId: a } }, a)
      await insertRecord('s-own', { tenantId: a }, a)
      expect(await scan(events)).toMatchObject({ checks: 1, violations: 0 })
      expect(await scan(records)).toMatchObject({ checks: 1, violations: 0 })
      await insertEvent('s-route', { route: { tenantId: b } }, a)
      expect((await scan(events)).violations).toBeGreaterThan(0)
      await query(`DELETE FROM meta_automation_outbox WHERE id = 's-route'`)
      await insertEvent('s-pipeline', { event: { job: { pipelineId: await pipelineOf(b) } }, route: { tenantId: a } }, a)
      expect((await scan(events)).violations).toBeGreaterThan(0)
      await insertRecord('s-tenant', { tenantId: b }, a)
      expect((await scan(records)).violations).toBeGreaterThan(0)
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
        await write('c-shared', { tenantId: fx.orgs.b }, fx.orgs.b)
        const other = await storageOf(fx.orgs.a)
        await other.set('c-shared', { n: 2 })
        expect(await other.get('c-shared')).toEqual({ n: 2 })
        expect(await other.list('c-shared')).toEqual(['c-shared'])
        expect(await other.consume('c-shared')).toEqual({ n: 2 })
      } finally {
        mode.strict = true
      }
    })

    it('loses no row and raises no error on a database that does not have the columns yet', async () => {
      const { b } = fx.orgs
      await fresh()
      await takeBack()
      try {
        expect(await enqueue({ sheetId: fx.objects.b.ids.sheet }, b)).toBeDefined()
        expect(await write('old-record', { tenantId: b }, b)).toMatchObject({ value: { tenantId: b } })
        const account = await accountOf(b)
        const made = await invite(account, b)
        expect(made.status).toBe('pending')
        const resent = await fx.call('bAdmin', 'POST', `/api/admin/invites/${made.id}/resend`)
        expect(resent.status, resent.text).toBe(200)
        expect((await list('bAdmin', account)).ids).toEqual([made.id])
        expect((await preview(resent.data.data.inviteToken)).status).toBe(200)
        expect((await fx.call('bAdmin', 'POST', `/api/admin/invites/${made.id}/revoke`)).status).toBe(200)
        const storage = await storageOf(b)
        expect(await storage.get('old-record')).toEqual({ tenantId: b })
        expect(await storage.list('old-')).toEqual(['old-record'])
        expect(await storage.consume('old-record')).toEqual({ tenantId: b })
        await storage.delete('old-record')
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

  it('gives a record too long for the ledger back its organization after the way back', async () => {
    const long = 'z'.repeat(2100)
    await pool.query('DELETE FROM plugin_kv')
    await pool.query(`INSERT INTO plugin_kv (plugin, key, value) VALUES ($1, $2, '{}')`, [PLUGIN, long])
    const { takeBack, apply } = orgMigrationAlone(db, migration)
    await takeBack()
    await apply()
    expect((await pool.query('SELECT org_id FROM plugin_kv')).rows).toEqual([{ org_id: 'default' }])
  })

  // Last: it registers a second organization.
  it('keeps what was assigned while there was one organization once there are two', async () => {
    await pool.query('DELETE FROM plugin_kv')
    await pool.query(`INSERT INTO plugin_kv (plugin, key, value) VALUES ($1, 'kept', '{}')`, [PLUGIN])
    const rerun = () => db.transaction().execute(async trx => {
      await sql.raw(migration.APPLY_REMAINING_ORG_VERDICTS).execute(trx)
    })
    await rerun()
    await pool.query(`INSERT INTO user_orgs (user_id, org_id) VALUES ('h10c-second', 'h10c-second')`)
    await rerun()
    expect((await pool.query('SELECT org_id FROM plugin_kv')).rows).toEqual([{ org_id: 'default' }])
  })
})

describe.skipIf(!url)('organization columns once isolation is enforced', () => {
  let drop: () => Promise<void>
  let pool: Pool

  beforeAll(async () => {
    const scratch = await createMigratedScratchDatabase(url!, 'h10c_enforced')
    drop = scratch.drop
    pool = new Pool({ connectionString: scratch.url, max: 2 })
    await pool.query(`INSERT INTO user_orgs (user_id, org_id) VALUES ('h10c-b', 'h10c-b'), ('h10c-c', 'h10c-c')`)
    await pool.query(`UPDATE user_orgs SET is_active = false WHERE org_id = 'h10c-c'`)
    await pool.query(`UPDATE orgs SET status = 'closed', closed_at = now() WHERE org_id = 'h10c-c'`)
    for (const [rule, ruleMode] of [
      ['registry', 'closed'], ['single_home', 'enforcing'], ['directory_sources', 'enforcing'], ['isolation', 'enforcing'],
    ]) {
      await pool.query(`UPDATE org_isolation_rules SET mode = $2, changed_by = 'test' WHERE rule = $1`, [rule, ruleMode])
    }
  }, 600_000)

  afterAll(async () => {
    await pool?.end()
    await drop?.()
  }, 120_000)

  const INSERT: Record<(typeof TABLES)[number], (id: string, orgId: string | null) => [string, unknown[]]> = {
    meta_automation_outbox: (id, orgId) => [`INSERT INTO meta_automation_outbox
      (id, event_type, payload, manifest_version, event_id, org_id)
      VALUES ($1, 'multitable.form.submitted', '{}', 1, $1, $2)`, [id, orgId]],
    plugin_kv: (id, orgId) => [`INSERT INTO plugin_kv (plugin, key, value, org_id) VALUES ($1, $2, '{}', $3)`, [PLUGIN, id, orgId]],
    user_invites: (id, orgId) => [`INSERT INTO user_invites (user_id, email, invite_token, org_id)
      VALUES ('nobody', $1::text || '@s2a.test', $1::text, $2)`, [id, orgId]],
  }

  it.each(TABLES)('refuses a row of %s without an organization or of a closed one', async (table) => {
    const insert = (id: string, orgId: string | null) => pool.query(...INSERT[table](id, orgId))
    await expect(insert('none', null)).rejects.toMatchObject({ code: '23502', constraint: 'org_id_required' })
    await insert('own', 'h10c-b')
    await expect(insert('shut', 'h10c-c')).rejects.toMatchObject({ code: '23514', constraint: 'org_closed' })
    await expect(pool.query(`UPDATE ${table} SET org_id = 'default' WHERE org_id = 'h10c-b'`))
      .rejects.toMatchObject({ code: '23514', constraint: 'org_id_immutable' })
  })
})
