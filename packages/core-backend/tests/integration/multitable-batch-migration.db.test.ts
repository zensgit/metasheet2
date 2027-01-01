import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely'
import { Pool } from 'pg'
import { describe, expect, it } from 'vitest'
import { up as upPush, down as downPush } from '../../src/db/migrations/zzzz20261213070000_multitable_batch_push'
import { up as upResults, down as downResults } from '../../src/db/migrations/zzzz20261213080000_multitable_batch_results'
import { up as upWorkflow, down as downWorkflow } from '../../src/db/migrations/zzzz20261213090000_multitable_batch_workflow_config'
import { up as upLinks, down as downLinks } from '../../src/db/migrations/zzzz20261215090000_multitable_batch_workflow_links'
import { up as upHandlers, down as downHandlers } from '../../src/db/migrations/zzzz20261213100000_multitable_batch_handler_results'
import { up as createBatches } from '../../src/db/migrations/zzzz20261229110000_create_automation_batches'
import { up as extendBatches, down as revertBatches } from '../../src/db/migrations/zzzz20261229120000_extend_automation_batches'

if (process.env.EXPECT_DB === '1' && !process.env.DATABASE_URL) throw new Error('Batch migration acceptance requires DATABASE_URL')

async function isolated(work: (tx: Transaction<unknown>) => Promise<void>) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL })
  const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) })
  const schema = 'batch_upgrade_' + randomUUID().replaceAll('-', '')
  const rollback = new Error('rollback isolated batch migration fixture')
  try {
    await db.transaction().execute(async tx => {
      await sql`CREATE SCHEMA ${sql.id(schema)}`.execute(tx)
      await sql`SELECT set_config('search_path', ${schema + ',pg_catalog'}, true)`.execute(tx)
      await sql`CREATE TABLE approval_instances(id text PRIMARY KEY,status text);
        CREATE TABLE meta_records(id text PRIMARY KEY,version integer,data jsonb);
        INSERT INTO approval_instances VALUES('old-pending','pending'),('old-complete','approved');
        INSERT INTO meta_records VALUES('a',7,'{"result":"retained","count":0}'),('b',3,'{"flag":false}')`.execute(tx)
      await work(tx)
      throw rollback
    })
  } catch (error) { if (error !== rollback) throw error }
  finally { await db.destroy() }
}

async function businessSnapshot(tx: Transaction<unknown>) {
  return (await sql`SELECT jsonb_build_object(
    'records',(SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM meta_records r),
    'instances',(SELECT jsonb_agg(to_jsonb(i) ORDER BY id) FROM approval_instances i)) AS snapshot`.execute(tx)).rows
}
async function batchSnapshot(tx: Transaction<unknown>) {
  return (await sql`SELECT jsonb_build_object(
    'plans',(SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM multitable_batch_pushes p),
    'groups',(SELECT jsonb_agg(to_jsonb(g)-'handler_results' ORDER BY id) FROM multitable_batch_push_groups g),
    'configs',(SELECT jsonb_agg(to_jsonb(c)-'handler_results' ORDER BY sheet_id) FROM multitable_batch_result_configs c),
    'receipts',(SELECT jsonb_agg(to_jsonb(r) ORDER BY operation_id,record_id) FROM multitable_batch_results r)) AS snapshot`.execute(tx)).rows
}
async function legacyBatches(tx: Transaction<unknown>) {
  await upPush(tx); await upResults(tx); await upWorkflow(tx)
  const push = randomUUID(); const pending = randomUUID(); const complete = randomUUID()
  await sql`INSERT INTO multitable_batch_pushes(id,sheet_id,actor_id,selection_hash,group_field_ids)
    VALUES(${push},'sheet','sender','legacy','[]')`.execute(tx)
  await sql`INSERT INTO multitable_batch_result_configs(sheet_id,fields,updated_by,workflow)
    VALUES('sheet','[{"id":"result","type":"string","required":true}]','sender','{"templateId":"legacy-template"}')`.execute(tx)
  await sql`INSERT INTO multitable_batch_push_groups(id,push_id,position,group_values,records,instance_id,result_fields)
    VALUES(${pending},${push},0,'[]','[{"id":"a","version":7}]','old-pending','[{"id":"result","type":"string","required":true}]'),
      (${complete},${push},1,'[]','[{"id":"b","version":3}]','old-complete','[{"id":"result","type":"string","required":true}]')`.execute(tx)
  await sql`INSERT INTO multitable_batch_results(operation_id,record_id,group_id,node_key,entry_epoch,actor_id,request)
    VALUES(${randomUUID()},'b',${complete},'handle',2,'handler','{"data":{"result":"retained"}}')`.execute(tx)
}

describe.runIf(process.env.DATABASE_URL)('generic batch migration and downgrade on PostgreSQL', () => {
  it.each(['send_dingtalk_group_message', 'start_approval'])(
    'preserves existing automation batches and refuses downgrade while a %s batch exists',
    async action => {
      await isolated(async tx => {
        await sql`CREATE TABLE meta_sheets(id text PRIMARY KEY);
          INSERT INTO meta_sheets VALUES ('sheet');
          CREATE TABLE automation_rules(action_type text, action_config jsonb, actions jsonb)`.execute(tx)
        await createBatches(tx)
        await sql`INSERT INTO meta_automation_batches(id,sheet_id,rule_id,action_key,action_type,status,due_at,row_count)
            VALUES (gen_random_uuid(),'sheet','rule','a','send_notification','sent',now(),1),
                   (gen_random_uuid(),'sheet','rule','b','send_dingtalk_person_message','sent',now(),1);
          INSERT INTO meta_automation_batch_rows(batch_id,record_id,live_record_id,root_hash)
            SELECT id,action_key,action_key,action_key FROM meta_automation_batches;
          INSERT INTO meta_automation_batch_deliveries(id,batch_id,recipient_id,view_id,status)
            SELECT gen_random_uuid(),id,'recipient','view','sent' FROM meta_automation_batches;
          INSERT INTO meta_automation_batch_delivery_rows(delivery_id,record_id,live_record_id)
            SELECT d.id,r.record_id,r.live_record_id FROM meta_automation_batch_deliveries d
              JOIN meta_automation_batch_rows r USING (batch_id)`.execute(tx)
        const snapshot = async () => (await sql<Record<'batch' | 'delivery' | 'event' | 'link', object>>`
          SELECT to_jsonb(b) AS batch, to_jsonb(d) AS delivery, to_jsonb(r) AS event, to_jsonb(l) AS link
          FROM meta_automation_batches b JOIN meta_automation_batch_rows r ON r.batch_id=b.id
            JOIN meta_automation_batch_deliveries d ON d.batch_id=b.id
            JOIN meta_automation_batch_delivery_rows l ON l.delivery_id=d.id ORDER BY b.action_key`.execute(tx)).rows
        const before = await snapshot()
        expect(before).toHaveLength(2)
        await extendBatches(tx)
        expect(await snapshot()).toEqual(before.map(row => ({
          ...row,
          batch: { ...row.batch, approval_plan_id: null, approval_revision: null, approval_instance_id: null },
          delivery: { ...row.delivery, destination_id: null },
        })))

        const approval = action === 'start_approval'
        await sql`INSERT INTO meta_automation_batches
          (id,sheet_id,rule_id,action_key,action_type,due_at,approval_plan_id,approval_revision)
          VALUES (gen_random_uuid(),'sheet','rule','new',${action},now(),
            ${approval ? randomUUID() : null},${approval ? new Date() : null})`.execute(tx)
        await sql`SAVEPOINT refused_batch_downgrade`.execute(tx)
        await expect(revertBatches(tx)).rejects.toThrow('AUTOMATION_GROUP_OR_APPROVAL_BATCHES_PRESENT')
        await sql`ROLLBACK TO SAVEPOINT refused_batch_downgrade`.execute(tx)
        expect((await sql`DELETE FROM meta_automation_batches WHERE action_type=${action}
          RETURNING action_type`.execute(tx)).rows).toEqual([{ action_type: action }])
        await revertBatches(tx)
        expect(await snapshot()).toEqual(before)
      })
    },
  )
  it('adds all four migrations without changing existing business rows, and removes only empty batch structures', async () => {
    await isolated(async tx => {
      const before = await businessSnapshot(tx)
      await upPush(tx); await upResults(tx); await upWorkflow(tx); await upHandlers(tx)
      expect(await businessSnapshot(tx)).toEqual(before)
      expect((await sql`SELECT count(*)::int AS total FROM multitable_batch_pushes`.execute(tx)).rows).toEqual([{ total: 0 }])
      await downHandlers(tx); await downWorkflow(tx); await downResults(tx); await downPush(tx)
      expect(await businessSnapshot(tx)).toEqual(before)
      expect((await sql`SELECT to_regclass('multitable_batch_pushes') AS batches`.execute(tx)).rows).toEqual([{ batches: null }])
    })
  })
  it('preserves flat pending and completed batches, source versions and receipts across handler-column upgrade and empty override downgrade', async () => {
    await isolated(async tx => {
      await legacyBatches(tx)
      const before = await batchSnapshot(tx); const sources = await businessSnapshot(tx)
      await upHandlers(tx)
      expect(await batchSnapshot(tx)).toEqual(before)
      expect(await businessSnapshot(tx)).toEqual(sources)
      expect((await sql`SELECT handler_results FROM multitable_batch_push_groups ORDER BY position`.execute(tx)).rows).toEqual([{ handler_results: null }, { handler_results: null }])
      await downHandlers(tx); await upHandlers(tx)
      expect(await batchSnapshot(tx)).toEqual(before)
    })
  })
  it.each(['setting', 'snapshot'] as const)('allows an empty link rollback but preserves every workflow %s', async kind => {
    await isolated(async tx => {
      await legacyBatches(tx)
      await upHandlers(tx)
      await sql`CREATE TABLE meta_sheets(id text PRIMARY KEY); INSERT INTO meta_sheets VALUES('sheet')`.execute(tx)
      const before = await batchSnapshot(tx)
      await upLinks(tx)
      await downLinks(tx)
      expect(await batchSnapshot(tx)).toEqual(before)
      await upLinks(tx)
      if (kind === 'setting') {
        await sql`INSERT INTO multitable_batch_workflow_links(sheet_id,version,links,updated_by)
          VALUES('sheet',1,'[{"templateId":"published"}]','sender')`.execute(tx)
      } else {
        await sql`UPDATE multitable_batch_pushes SET workflow_config='{"templateLink":{"templateId":"published"}}'`.execute(tx)
      }
      const current = await batchSnapshot(tx)
      await sql`SAVEPOINT refused_link_downgrade`.execute(tx)
      await expect(downLinks(tx)).rejects.toThrow('Cannot downgrade while associated workflows or their batches exist')
      await sql`ROLLBACK TO SAVEPOINT refused_link_downgrade`.execute(tx)
      expect(await batchSnapshot(tx)).toEqual(current)
      expect((await sql`SELECT * FROM multitable_batch_workflow_links`.execute(tx)).rows).toHaveLength(kind === 'setting' ? 1 : 0)
    })
  })
  it.each(['config', 'group'] as const)('refuses downgrade after a scoped %s without losing any snapshot or receipt', async kind => {
    await isolated(async tx => {
      await legacyBatches(tx); await upHandlers(tx)
      const scoped = JSON.stringify({ definitionId: randomUUID(), byNode: { handle: [] } })
      if (kind === 'config') await sql`UPDATE multitable_batch_result_configs SET handler_results=${scoped}::jsonb`.execute(tx)
      else await sql`UPDATE multitable_batch_push_groups SET handler_results=${scoped}::jsonb WHERE position=0`.execute(tx)
      const before = await batchSnapshot(tx)
      await sql`SAVEPOINT refused_handler_downgrade`.execute(tx)
      await expect(downHandlers(tx)).rejects.toThrow('Cannot downgrade after per-handler batch result configuration or snapshots')
      await sql`ROLLBACK TO SAVEPOINT refused_handler_downgrade`.execute(tx)
      expect(await batchSnapshot(tx)).toEqual(before)
      const values = kind === 'config'
        ? (await sql`SELECT handler_results AS value FROM multitable_batch_result_configs`.execute(tx)).rows
        : (await sql`SELECT handler_results AS value FROM multitable_batch_push_groups WHERE position=0`.execute(tx)).rows
      expect(values).toEqual([{ value: JSON.parse(scoped) }])
    })
  })
})
