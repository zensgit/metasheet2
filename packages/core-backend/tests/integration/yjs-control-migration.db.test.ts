/**
 * The migration that adds the control row of a realtime record document, against PostgreSQL.
 *
 * Each case runs in a schema of its own: the two content tables are created there by the migration
 * that introduced them, so up() and down() meet the shape they meet in a real upgrade.
 *
 *  1. up() on that shape: the control table, its checks, and the two columns on each content table;
 *     no foreign key in either direction and no trigger on any of the three tables.
 *  2. A content row written before up() keeps its content and has no generation afterwards.
 *  3. up() refuses and changes nothing when a content table is missing.
 *  4. down() with content present: both content tables are empty afterwards, so a reader from before
 *     the migration finds nothing of a retired generation to load; the columns and the table are gone.
 *  5. down() then up() applies again.
 *  6. A writer from before the migration, run on the migrated shape, leaves the generation of a
 *     snapshot row as it was. This is why an older build that served documents on the migrated shape
 *     is followed by a new generation for every control row before a newer build serves again.
 */
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { up as contentTablesUp } from '../../src/db/migrations/zzzz20260501100000_create_yjs_state_tables'
import {
  YJS_CONTROL_PREREQUISITE_CODE,
  down,
  up,
} from '../../src/db/migrations/zzzz20261122190000_create_meta_record_yjs_control'

const dbUrl = process.env.DATABASE_URL
const describeDb = dbUrl ? describe : describe.skip
// A run that expects a database fails when none is given, instead of skipping everything and looking green.
const itIfExpectDb = process.env.EXPECT_DB === '1' ? it : it.skip
itIfExpectDb('sentinel: EXPECT_DB lane must have DATABASE_URL (control row migration)', () => {
  expect(process.env.DATABASE_URL).toBeTruthy()
})
const OWN_TABLES = ['meta_record_yjs_control', 'meta_record_yjs_states', 'meta_record_yjs_updates']

describeDb('control row migration (real DB, isolated schema)', () => {
  let adminPool: Pool
  let schema: string
  let testPool: Pool
  let testDb: Kysely<unknown>

  const columnsOf = async (table: string) => {
    const result = await testPool.query(
      `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
      [schema, table],
    )
    return result.rows as Array<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>
  }
  const tableExists = async (table: string) => {
    const result = await testPool.query('SELECT to_regclass($1) IS NOT NULL AS present', [`${schema}.${table}`])
    return result.rows[0].present === true
  }
  /** What a reader from before the migration loads for a record: every row, whatever its generation. */
  const loadedByAnOlderReader = async (recordId: string) => {
    const snapshot = await testPool.query('SELECT doc_state FROM meta_record_yjs_states WHERE record_id = $1', [recordId])
    const updates = await testPool.query('SELECT update_data FROM meta_record_yjs_updates WHERE record_id = $1 ORDER BY id ASC', [recordId])
    return snapshot.rows.length + updates.rows.length
  }

  beforeEach(async () => {
    adminPool = new Pool({ connectionString: dbUrl })
    schema = `yjsctl_${randomUUID().replace(/-/g, '')}`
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

  it('up() creates the control table with its checks and adds a nullable generation and sequence number to both content tables', async () => {
    await up(testDb)

    expect(await columnsOf('meta_record_yjs_control')).toEqual([
      { column_name: 'record_id', data_type: 'text', is_nullable: 'NO', column_default: null },
      { column_name: 'epoch', data_type: 'text', is_nullable: 'NO', column_default: null },
      { column_name: 'written_seq', data_type: 'bigint', is_nullable: 'NO', column_default: '0' },
      { column_name: 'confirmed_seq', data_type: 'bigint', is_nullable: 'NO', column_default: '0' },
      { column_name: 'base_version', data_type: 'bigint', is_nullable: 'YES', column_default: null },
      { column_name: 'record_binding', data_type: 'text', is_nullable: 'YES', column_default: null },
      { column_name: 'owner_instance', data_type: 'text', is_nullable: 'YES', column_default: null },
      { column_name: 'claim_token', data_type: 'text', is_nullable: 'YES', column_default: null },
    ])
    for (const table of ['meta_record_yjs_states', 'meta_record_yjs_updates']) {
      const added = (await columnsOf(table)).filter((column) => column.column_name === 'epoch' || column.column_name === 'seq')
      expect(added).toEqual([
        { column_name: 'epoch', data_type: 'text', is_nullable: 'YES', column_default: null },
        { column_name: 'seq', data_type: 'bigint', is_nullable: 'YES', column_default: null },
      ])
    }

    // No foreign key from or to any of the three tables, and no trigger on them.
    const foreignKeys = await testPool.query(
      `SELECT c.conname FROM pg_catalog.pg_constraint c
        WHERE c.contype = 'f' AND (c.conrelid = ANY($1::regclass[]) OR c.confrelid = ANY($1::regclass[]))`,
      [OWN_TABLES.map((table) => `${schema}.${table}`)],
    )
    expect(foreignKeys.rows).toEqual([])
    const triggers = await testPool.query(
      'SELECT t.tgname FROM pg_catalog.pg_trigger t WHERE t.tgrelid = ANY($1::regclass[])',
      [OWN_TABLES.map((table) => `${schema}.${table}`)],
    )
    expect(triggers.rows).toEqual([])
    const functions = await testPool.query(
      'SELECT p.proname FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1',
      [schema],
    )
    expect(functions.rows).toEqual([])

    // The checks: a confirmed number above the written one, an empty generation, an empty owner, and a
    // holder without a claim or a claim without a holder are refused.
    await testPool.query("INSERT INTO meta_record_yjs_control (record_id, epoch, written_seq, confirmed_seq) VALUES ('r-ok', 'e1', 2, 2)")
    await expect(testPool.query("INSERT INTO meta_record_yjs_control (record_id, epoch, written_seq, confirmed_seq) VALUES ('r-1', 'e1', 1, 2)")).rejects.toMatchObject({ code: '23514' })
    await expect(testPool.query("INSERT INTO meta_record_yjs_control (record_id, epoch, written_seq, confirmed_seq) VALUES ('r-2', 'e1', 1, -1)")).rejects.toMatchObject({ code: '23514' })
    await expect(testPool.query("INSERT INTO meta_record_yjs_control (record_id, epoch) VALUES ('r-3', '')")).rejects.toMatchObject({ code: '23514' })
    await expect(testPool.query("INSERT INTO meta_record_yjs_control (record_id, epoch, owner_instance, claim_token) VALUES ('r-4', 'e1', '', 'c1')")).rejects.toMatchObject({ code: '23514' })
    await expect(testPool.query("INSERT INTO meta_record_yjs_control (record_id, epoch, owner_instance) VALUES ('r-5', 'e1', 'i-1')")).rejects.toMatchObject({ code: '23514' })
    await expect(testPool.query("INSERT INTO meta_record_yjs_control (record_id, epoch, claim_token) VALUES ('r-6', 'e1', 'c1')")).rejects.toMatchObject({ code: '23514' })
    await expect(testPool.query("INSERT INTO meta_record_yjs_control (record_id, epoch, owner_instance, claim_token) VALUES ('r-7', 'e1', 'i-1', '')")).rejects.toMatchObject({ code: '23514' })
    await testPool.query("INSERT INTO meta_record_yjs_control (record_id, epoch, owner_instance, claim_token) VALUES ('r-held', 'e1', 'i-1', 'c1')")
    await expect(testPool.query("INSERT INTO meta_record_yjs_control (record_id, epoch) VALUES ('r-ok', 'e2')")).rejects.toMatchObject({ code: '23505' })
  })

  it('a content row written before up() keeps its content and carries no generation afterwards', async () => {
    await testPool.query("INSERT INTO meta_record_yjs_states (record_id, doc_state) VALUES ('r-old', '\\x0102')")
    await testPool.query("INSERT INTO meta_record_yjs_updates (record_id, update_data) VALUES ('r-old', '\\x0304')")
    await up(testDb)
    const state = await testPool.query("SELECT doc_state, epoch, seq FROM meta_record_yjs_states WHERE record_id = 'r-old'")
    expect(state.rows).toEqual([{ doc_state: Buffer.from([1, 2]), epoch: null, seq: null }])
    const update = await testPool.query("SELECT update_data, epoch, seq FROM meta_record_yjs_updates WHERE record_id = 'r-old'")
    expect(update.rows).toEqual([{ update_data: Buffer.from([3, 4]), epoch: null, seq: null }])
  })

  it.each(['meta_record_yjs_states', 'meta_record_yjs_updates'])('up() refuses and changes nothing when %s is missing', async (missing) => {
    await testPool.query(`DROP TABLE ${missing}`)
    await expect(up(testDb)).rejects.toMatchObject({ code: YJS_CONTROL_PREREQUISITE_CODE })
    expect(await tableExists('meta_record_yjs_control')).toBe(false)
    const other = missing === 'meta_record_yjs_states' ? 'meta_record_yjs_updates' : 'meta_record_yjs_states'
    expect((await columnsOf(other)).map((column) => column.column_name)).not.toContain('epoch')
  })

  it('down() with content present empties both content tables, so nothing of a retired generation is left to load', async () => {
    await up(testDb)
    // One record whose current generation is e2: a snapshot and an update of e2, an update left from
    // the retired generation e1, and an update from before the migration.
    await testPool.query("INSERT INTO meta_record_yjs_control (record_id, epoch, written_seq, confirmed_seq, base_version, owner_instance, claim_token) VALUES ('r-1', 'e2', 2, 1, 7, 'i-1', 'c-1')")
    await testPool.query("INSERT INTO meta_record_yjs_states (record_id, doc_state, epoch, seq) VALUES ('r-1', '\\x01', 'e2', 1)")
    await testPool.query("INSERT INTO meta_record_yjs_updates (record_id, update_data, epoch, seq) VALUES ('r-1', '\\x02', 'e2', 2), ('r-1', '\\x03', 'e1', 5), ('r-1', '\\x04', NULL, NULL)")
    expect(await loadedByAnOlderReader('r-1')).toBe(4)

    await testDb.transaction().execute((trx) => down(trx))

    expect(await loadedByAnOlderReader('r-1')).toBe(0)
    expect((await testPool.query('SELECT count(*)::int AS n FROM meta_record_yjs_states')).rows[0].n).toBe(0)
    expect((await testPool.query('SELECT count(*)::int AS n FROM meta_record_yjs_updates')).rows[0].n).toBe(0)
    expect(await tableExists('meta_record_yjs_control')).toBe(false)
    for (const table of ['meta_record_yjs_states', 'meta_record_yjs_updates']) {
      const names = (await columnsOf(table)).map((column) => column.column_name)
      expect(names).not.toContain('epoch')
      expect(names).not.toContain('seq')
    }
    // The shape a writer from before the migration needs is intact.
    await testPool.query("INSERT INTO meta_record_yjs_states (record_id, doc_state) VALUES ('r-1', '\\x05')")
    await testPool.query("INSERT INTO meta_record_yjs_updates (record_id, update_data) VALUES ('r-1', '\\x06')")
  })

  it('down() then up() applies again', async () => {
    await up(testDb)
    await testDb.transaction().execute((trx) => down(trx))
    await up(testDb)
    expect(await tableExists('meta_record_yjs_control')).toBe(true)
    expect((await columnsOf('meta_record_yjs_updates')).map((column) => column.column_name)).toEqual(expect.arrayContaining(['epoch', 'seq']))
  })

  it('restores the timeout settings of the session it ran in', async () => {
    await testDb.transaction().execute(async (trx) => {
      await sql`SELECT set_config('lock_timeout', '1234ms', true), set_config('statement_timeout', '4321ms', true)`.execute(trx)
      await up(trx)
      const after = await sql<{ lock_timeout: string; statement_timeout: string }>`
        SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout
      `.execute(trx)
      expect(after.rows[0]).toEqual({ lock_timeout: '1234ms', statement_timeout: '4321ms' })
    })
  })

  it('a snapshot written the way a build from before the migration writes it keeps the generation the row already had', async () => {
    await up(testDb)
    await testPool.query("INSERT INTO meta_record_yjs_control (record_id, epoch, written_seq, confirmed_seq, base_version) VALUES ('r-1', 'e2', 1, 1, 7)")
    await testPool.query("INSERT INTO meta_record_yjs_states (record_id, doc_state, epoch, seq) VALUES ('r-1', '\\x01', 'e2', 1)")
    // The statement of the older build: content replaced by record id, nothing said about the generation.
    await testPool.query(
      `INSERT INTO meta_record_yjs_states (record_id, doc_state, state_vector, updated_at) VALUES ('r-1', '\\x09', '\\x00', now())
       ON CONFLICT (record_id) DO UPDATE SET doc_state = EXCLUDED.doc_state, state_vector = EXCLUDED.state_vector, updated_at = EXCLUDED.updated_at`,
    )
    const row = await testPool.query("SELECT doc_state, epoch, seq::int AS seq FROM meta_record_yjs_states WHERE record_id = 'r-1'")
    // Unconditional content now stands under the current generation and reads as confirmed.
    expect(row.rows).toEqual([{ doc_state: Buffer.from([9]), epoch: 'e2', seq: 1 }])
  })
})
