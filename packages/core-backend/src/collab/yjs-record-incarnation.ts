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

const documentOwners = new WeakMap<Doc, YjsRecordIncarnation>()

export function bindYjsRecord(doc: Doc, owner: YjsRecordIncarnation): void {
  documentOwners.set(doc, owner)
}

export function getYjsRecordOwner(doc: Doc): YjsRecordIncarnation | undefined {
  return documentOwners.get(doc)
}

export class YjsRecordRetiredError extends Error {
  constructor() {
    super('The collaborative record was removed or recreated.')
  }
}

export const lockYjsRecordSql = `SELECT 1 FROM meta_records
  WHERE id = $1 AND yjs_incarnation IS NOT DISTINCT FROM $2::uuid FOR KEY SHARE`
