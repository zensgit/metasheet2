import type { Doc } from 'yjs'

export interface YjsRecordIncarnation {
  recordId: string
  incarnation: string | null
}

/** Capture fan-out targets while the transaction that changed them still owns its locks. */
export async function readYjsRecordOwners(
  query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>,
  recordIds: string[],
): Promise<YjsRecordIncarnation[]> {
  if (!recordIds.length) return []
  const result = await query(
    'SELECT id, yjs_incarnation FROM meta_records WHERE id = ANY($1::text[]) ORDER BY id FOR KEY SHARE',
    [recordIds],
  )
  return (result.rows as Array<{ id: string; yjs_incarnation: string | null }>)
    .map(row => ({ recordId: row.id, incarnation: row.yjs_incarnation }))
}

/** The authoritative writer must already hold FOR UPDATE on these records. */
export async function retireYjsRecordDocuments(
  query: (sql: string, params: unknown[]) => Promise<unknown>,
  recordIds: string[],
): Promise<void> {
  if (!recordIds.length) return
  // Rotate ownership and drop both persistence sources before committing the new record data.
  // Delayed invalidations still target the old owners and cannot purge new snapshots.
  // lock-exempt: only Yjs metadata on already locked rows. revision-exempt: record data and history stay intact.
  await query(`
    WITH retired AS (
      UPDATE meta_records SET yjs_incarnation = DEFAULT
      WHERE id = ANY($1::text[]) RETURNING id
    ), cleared_snapshots AS (
      DELETE FROM meta_record_yjs_states WHERE record_id IN (SELECT id FROM retired)
    )
    DELETE FROM meta_record_yjs_updates WHERE record_id IN (SELECT id FROM retired)
  `, [recordIds])
}

const documentOwners = new WeakMap<Doc, YjsRecordIncarnation>()

export function bindYjsRecord(doc: Doc, owner: YjsRecordIncarnation): void {
  documentOwners.set(doc, owner)
}

export function getYjsRecordOwner(doc: Doc): YjsRecordIncarnation | undefined {
  return documentOwners.get(doc)
}

export class YjsRecordRetiredError extends Error {
  constructor() {
    super('The collaborative document is no longer current.')
  }
}

export const lockYjsRecordSql = `SELECT 1 FROM meta_records
  WHERE id = $1 AND yjs_incarnation IS NOT DISTINCT FROM $2::uuid FOR KEY SHARE`
