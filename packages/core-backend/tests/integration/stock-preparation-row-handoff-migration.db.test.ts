import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely'
import { Pool } from 'pg'
import { describe, expect, it } from 'vitest'
import { up, down } from '../../src/db/migrations/zzzz20261211123500_create_stock_prep_row_handoffs'
import { up as upFlows, down as downFlows } from '../../src/db/migrations/zzzz20261212160000_stock_prep_handoff_flows'

if (process.env.EXPECT_DB === '1' && !process.env.DATABASE_URL) {
  throw new Error('The stock-preparation handoff migration DB gate requires DATABASE_URL')
}

async function withLegacyHandoffs(work: (tx: Transaction<unknown>) => Promise<void>) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL })
  const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) })
  const schema = 'handoff_upgrade_' + randomUUID().replaceAll('-', '')
  // Roll back the entire isolated schema even when an assertion fails.
  const rollback = new Error('rollback isolated migration fixture')
  try {
    await db.transaction().execute(async tx => {
      await sql`CREATE SCHEMA ${sql.id(schema)}`.execute(tx)
      await sql`SELECT set_config('search_path', ${schema + ',pg_catalog'}, true)`.execute(tx)
      await sql`CREATE TABLE meta_records (id text PRIMARY KEY, sheet_id text, data jsonb);
        CREATE TABLE approval_instances (id text PRIMARY KEY);
        CREATE TABLE approval_records (id bigint PRIMARY KEY)`.execute(tx)
      await up(tx)
      for (const status of ['open', 'completed']) {
        const batchId = randomUUID()
        const eventId = randomUUID()
        await sql`INSERT INTO stock_prep_row_handoffs
          (id,tenant_id,project_no,sheet_id,view_id,creator,steps,step_index,status,version)
          VALUES(${batchId},'tenant','project',${status},'view','actor',
            '[{"key":"process","handlerUserIds":["actor"]}]',0,${status},4)`.execute(tx)
        for (const [position, number] of [3, 1, 8].entries()) {
          await sql`INSERT INTO stock_prep_row_handoff_items
            (batch_id,record_id,sheet_id,position,is_manual,outcomes)
            VALUES(${batchId},${status + '-' + number},${status},${position},true,
              '{"process":{"status":"saved","result":"retained result"}}')`.execute(tx)
        }
        await sql`INSERT INTO stock_prep_row_handoff_events
          (operation_id,batch_id,actor_id,action,step_key,fingerprint,result)
          VALUES(${eventId},${batchId},'actor','save','process','legacy','retained result')`.execute(tx)
        await sql`INSERT INTO stock_prep_row_handoff_notices(operation_id,recipient,step_key,status)
          VALUES(${eventId},'actor','process','sent')`.execute(tx)
      }
      await work(tx)
      throw rollback
    })
  } catch (error) {
    if (error !== rollback) throw error
  } finally {
    await db.destroy()
  }
}

async function legacySnapshot(tx: Transaction<unknown>) {
  return (await sql`
    SELECT jsonb_build_object(
      'batches',(SELECT jsonb_agg(to_jsonb(b)-'completion_cc' ORDER BY id) FROM stock_prep_row_handoffs b),
      'items',(SELECT jsonb_agg(to_jsonb(i) ORDER BY batch_id,position) FROM stock_prep_row_handoff_items i),
      'events',(SELECT jsonb_agg(to_jsonb(e) ORDER BY operation_id) FROM stock_prep_row_handoff_events e),
      'notices',(SELECT jsonb_agg(to_jsonb(n) ORDER BY operation_id,recipient) FROM stock_prep_row_handoff_notices n)
    ) AS snapshot`.execute(tx)).rows
}

describe.runIf(process.env.DATABASE_URL)('stock-preparation handoff migration rollback on PostgreSQL', () => {
  it('preserves legacy open and completed handoffs through flow upgrade and empty-flow downgrade', async () => {
    await withLegacyHandoffs(async tx => {
      const before = await legacySnapshot(tx)
      await upFlows(tx)
      expect(await legacySnapshot(tx)).toEqual(before)
      expect((await sql`SELECT completion_cc FROM stock_prep_row_handoffs ORDER BY id`.execute(tx)).rows)
        .toEqual([{ completion_cc: null }, { completion_cc: null }])
      expect((await sql`SELECT count(*)::int AS count FROM stock_prep_row_handoff_flows`.execute(tx)).rows)
        .toEqual([{ count: 0 }])
      await downFlows(tx)
      expect(await legacySnapshot(tx)).toEqual(before)
      await upFlows(tx)
      expect(await legacySnapshot(tx)).toEqual(before)
    })
  })

  it.each(['completion_cc', 'flow'] as const)('refuses flow downgrade after %s is persisted without losing legacy history', async kind => {
    await withLegacyHandoffs(async tx => {
      await upFlows(tx)
      if (kind === 'completion_cc') {
        await sql`UPDATE stock_prep_row_handoffs SET completion_cc=${JSON.stringify({ templateId: randomUUID() })}::jsonb
          WHERE status='open'`.execute(tx)
      } else {
        await sql`INSERT INTO stock_prep_row_handoff_flows
          (id,batch_id,actor_id,phase,attempt_no,config,form_data,template_id,status)
          SELECT ${randomUUID()},id,creator,'entry',1,'{}','{}',${randomUUID()},'blocked'
          FROM stock_prep_row_handoffs WHERE status='open'`.execute(tx)
      }
      const before = await legacySnapshot(tx)
      const flows = (await sql`SELECT * FROM stock_prep_row_handoff_flows ORDER BY id`.execute(tx)).rows
      const configs = (await sql`SELECT completion_cc FROM stock_prep_row_handoffs ORDER BY id`.execute(tx)).rows
      await sql`SAVEPOINT refused_flow_downgrade`.execute(tx)
      await expect(downFlows(tx)).rejects.toThrow('Cannot downgrade after a stock-preparation handoff has a configured flow')
      await sql`ROLLBACK TO SAVEPOINT refused_flow_downgrade`.execute(tx)
      expect(await legacySnapshot(tx)).toEqual(before)
      expect((await sql`SELECT * FROM stock_prep_row_handoff_flows ORDER BY id`.execute(tx)).rows).toEqual(flows)
      expect((await sql`SELECT completion_cc FROM stock_prep_row_handoffs ORDER BY id`.execute(tx)).rows).toEqual(configs)
    })
  })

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
