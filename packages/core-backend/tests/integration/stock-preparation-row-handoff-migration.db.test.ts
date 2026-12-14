import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import { describe, expect, it } from 'vitest'
import { up, down } from '../../src/db/migrations/zzzz20261211123500_create_stock_prep_row_handoffs'

describe.runIf(process.env.DATABASE_URL)('stock-preparation handoff migration rollback on PostgreSQL', () => {
  it('refuses to drop a saved handoff and can roll an empty ledger down and up again', async () => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL })
    const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) })
    const schema = 'handoff_test_' + randomUUID().replaceAll('-', '')
    try {
      await db.transaction().execute(async tx => {
        await sql`CREATE SCHEMA ${sql.id(schema)}`.execute(tx)
        await sql`SELECT set_config('search_path', ${schema + ',pg_catalog'}, true)`.execute(tx)
        await sql`CREATE TABLE meta_records (id text PRIMARY KEY, sheet_id text, data jsonb)`.execute(tx)
        await up(tx)
        const batchId = randomUUID(), operationId = randomUUID()
        await sql`INSERT INTO stock_prep_row_handoffs(id,tenant_id,project_no,sheet_id,view_id,creator,steps,step_index)
          VALUES(${batchId},'tenant','project','sheet','view','actor','[]',0)`.execute(tx)
        await sql`INSERT INTO stock_prep_row_handoff_events(operation_id,batch_id,actor_id,action,step_key,fingerprint,result)
          VALUES(${operationId},${batchId},'actor','save','process','test','retained')`.execute(tx)
        await sql`SAVEPOINT attempted_downgrade`.execute(tx)
        await expect(down(tx)).rejects.toMatchObject({ code: '55000' })
        await sql`ROLLBACK TO SAVEPOINT attempted_downgrade`.execute(tx)
        const retained = await sql<{ result: string }>`SELECT result FROM stock_prep_row_handoff_events WHERE operation_id=${operationId}`.execute(tx)
        expect(retained.rows).toEqual([{ result: 'retained' }])
        await sql`DELETE FROM stock_prep_row_handoff_events WHERE operation_id=${operationId}`.execute(tx)
        await sql`DELETE FROM stock_prep_row_handoffs WHERE id=${batchId}`.execute(tx)
        await down(tx)
        expect((await sql`SELECT to_regclass('stock_prep_row_handoffs') AS ledger`.execute(tx)).rows).toEqual([{ledger:null}])
        await up(tx)
        expect((await sql`SELECT count(*)::int AS total FROM stock_prep_row_handoffs`.execute(tx)).rows).toEqual([{total:0}])
        await down(tx)
        await sql`DROP TABLE meta_records`.execute(tx)
        await sql`DROP SCHEMA ${sql.id(schema)}`.execute(tx)
      })
    } finally {
      await db.destroy()
    }
  })
})
