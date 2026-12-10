/**
 * The migration that adds the heartbeat rows of the instances that serve realtime record documents,
 * against PostgreSQL.
 *
 * Each case runs in a schema of its own, on top of the content tables and the control table as their
 * migrations create them.
 *
 *  1. up(): the table, its key and its check; the index of held documents by holder, covering only
 *     rows that have a holder; no foreign key in either direction, no trigger, no function.
 *  2. up() refuses and changes nothing when the control table is missing.
 *  3. down() drops the index and the table and leaves the control table as it was; up() applies again.
 */
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { Kysely, PostgresDialect } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { up as contentTablesUp } from '../../src/db/migrations/zzzz20260501100000_create_yjs_state_tables'
import { up as controlUp } from '../../src/db/migrations/zzzz20261122190000_create_meta_record_yjs_control'
import {
  YJS_HEARTBEAT_PREREQUISITE_CODE,
  down,
  up,
} from '../../src/db/migrations/zzzz20261122210000_create_yjs_instance_heartbeats'

const dbUrl = process.env.DATABASE_URL
const describeDb = dbUrl ? describe : describe.skip
// A run that expects a database fails when none is given, instead of skipping everything and looking green.
const itIfExpectDb = process.env.EXPECT_DB === '1' ? it : it.skip
itIfExpectDb('sentinel: EXPECT_DB lane must have DATABASE_URL (heartbeat migration)', () => {
  expect(process.env.DATABASE_URL).toBeTruthy()
})
const OWN_TABLES = ['yjs_instance_heartbeats', 'meta_record_yjs_control']

describeDb('heartbeat migration (real DB, isolated schema)', () => {
  let adminPool: Pool
  let schema: string
  let testPool: Pool
  let testDb: Kysely<unknown>

  const exists = async (name: string) => (await testPool.query('SELECT to_regclass($1) IS NOT NULL AS present', [`${schema}.${name}`])).rows[0].present === true

  beforeEach(async () => {
    adminPool = new Pool({ connectionString: dbUrl })
    schema = `yjshb_${randomUUID().replace(/-/g, '')}`
    await adminPool.query(`CREATE SCHEMA "${schema}"`)
    testPool = new Pool({ connectionString: dbUrl, options: `-c search_path=${schema}` })
    testDb = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: testPool }) })
    await contentTablesUp(testDb)
  })

  afterEach(async () => {
    await testDb.destroy()
    await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await adminPool.end()
  })

  it('up() creates the heartbeat table and the index of held documents by holder; no foreign key, trigger or function', async () => {
    await controlUp(testDb)
    await up(testDb)

    const columns = await testPool.query(
      `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'yjs_instance_heartbeats' ORDER BY ordinal_position`,
      [schema],
    )
    expect(columns.rows).toEqual([
      { column_name: 'instance_id', data_type: 'text', is_nullable: 'NO', column_default: null },
      { column_name: 'beat_at', data_type: 'timestamp with time zone', is_nullable: 'NO', column_default: null },
    ])
    const index = await testPool.query("SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = 'meta_record_yjs_control_owner_idx'", [schema])
    expect(index.rows).toHaveLength(1)
    expect(index.rows[0].indexdef).toMatch(/ON .*meta_record_yjs_control USING btree \(owner_instance\) WHERE \(owner_instance IS NOT NULL\)/)

    const relations = OWN_TABLES.map((table) => `${schema}.${table}`)
    const foreignKeys = await testPool.query(
      "SELECT c.conname FROM pg_catalog.pg_constraint c WHERE c.contype = 'f' AND (c.conrelid = ANY($1::regclass[]) OR c.confrelid = ANY($1::regclass[]))",
      [relations],
    )
    expect(foreignKeys.rows).toEqual([])
    expect((await testPool.query('SELECT t.tgname FROM pg_catalog.pg_trigger t WHERE t.tgrelid = ANY($1::regclass[])', [relations])).rows).toEqual([])
    expect((await testPool.query('SELECT p.proname FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1', [schema])).rows).toEqual([])

    // A row carries the time its writer takes from the database clock; there is no default to fall back on.
    await testPool.query("INSERT INTO yjs_instance_heartbeats (instance_id, beat_at) VALUES ('i-1', clock_timestamp())")
    await expect(testPool.query("INSERT INTO yjs_instance_heartbeats (instance_id) VALUES ('i-2')")).rejects.toMatchObject({ code: '23502' })
    await expect(testPool.query("INSERT INTO yjs_instance_heartbeats (instance_id, beat_at) VALUES ('', clock_timestamp())")).rejects.toMatchObject({ code: '23514' })
    await expect(testPool.query("INSERT INTO yjs_instance_heartbeats (instance_id, beat_at) VALUES ('i-1', clock_timestamp())")).rejects.toMatchObject({ code: '23505' })
  })

  it('up() refuses and changes nothing when the control table is missing', async () => {
    await expect(up(testDb)).rejects.toMatchObject({ code: YJS_HEARTBEAT_PREREQUISITE_CODE })
    expect(await exists('yjs_instance_heartbeats')).toBe(false)
  })

  it('down() drops the index and the table and leaves the control table as it was; up() applies again', async () => {
    await controlUp(testDb)
    await up(testDb)
    await testPool.query("INSERT INTO yjs_instance_heartbeats (instance_id, beat_at) VALUES ('i-1', clock_timestamp())")
    await testPool.query("INSERT INTO meta_record_yjs_control (record_id, epoch, owner_instance, claim_token) VALUES ('r-1', 'e1', 'i-1', 'c-1')")

    await down(testDb)

    expect(await exists('yjs_instance_heartbeats')).toBe(false)
    expect((await testPool.query("SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname = 'meta_record_yjs_control_owner_idx'", [schema])).rows).toEqual([])
    expect((await testPool.query("SELECT owner_instance FROM meta_record_yjs_control WHERE record_id = 'r-1'")).rows).toEqual([{ owner_instance: 'i-1' }])

    await up(testDb)
    expect(await exists('yjs_instance_heartbeats')).toBe(true)
    expect((await testPool.query('SELECT count(*)::int AS n FROM yjs_instance_heartbeats')).rows[0].n).toBe(0)
  })
})
