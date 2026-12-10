import { sql } from 'kysely'
import { PostgresYjsDocumentStore } from '../../src/collab/yjs-document-store'
import { YjsSyncService } from '../../src/collab/yjs-sync-service'

/** The caller owns the business record for the lifetime of this fixture. */
export async function createPostgresDocumentFixture(recordId: string) {
  const { db } = await import('../../src/db/db')
  const store = new PostgresYjsDocumentStore(db)
  const service = new YjsSyncService(store)
  return {
    service,
    store,
    async close() {
      await service.stop()
      await db.transaction().execute(async trx => {
        await sql`DELETE FROM meta_record_yjs_control WHERE record_id = ${recordId}`.execute(trx)
        await sql`DELETE FROM meta_record_yjs_states WHERE record_id = ${recordId}`.execute(trx)
        await sql`DELETE FROM meta_record_yjs_updates WHERE record_id = ${recordId}`.execute(trx)
      })
    },
  }
}
