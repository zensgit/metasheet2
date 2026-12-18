import type { Doc } from 'yjs'

export interface YjsRecordIncarnation {
  recordId: string
  incarnation: string | null
  epoch?: string
  claim?: string
  openedVersion?: number
  /** Persisted document epoch observed for a write that can leave the record version unchanged. */
  documentEpoch?: string | null
  committedVersion?: number
  retired?: boolean
}

/** A physical ID alone cannot distinguish two generations of a still-live record. */
export function matchesYjsNotice(target: YjsRecordIncarnation, local?: YjsRecordIncarnation): boolean {
  if (!local || local.recordId !== target.recordId || local.incarnation !== target.incarnation) return false
  if (target.epoch !== undefined) return target.epoch === local.epoch && target.claim === local.claim
  if (target.committedVersion !== undefined) {
    if (local.openedVersion === undefined) return false
    return local.openedVersion < target.committedVersion ||
      (local.openedVersion === target.committedVersion && target.documentEpoch != null && local.epoch === target.documentEpoch)
  }
  return target.retired === true || local.epoch === undefined
}

/** Capture fan-out targets while the transaction that changed them still owns its locks. */
export async function readYjsRecordOwners(
  query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>,
  recordIds: string[],
): Promise<YjsRecordIncarnation[]> {
  if (!recordIds.length) return []
  const result = await query(
    `SELECT id, version, yjs_incarnation,
            (SELECT s.epoch FROM meta_record_yjs_states s WHERE s.record_id = meta_records.id) AS document_epoch
       FROM meta_records WHERE id = ANY($1::text[]) ORDER BY id FOR KEY SHARE`,
    [recordIds],
  )
  return (result.rows as Array<{ id: string; version: number; yjs_incarnation: string | null; document_epoch: string | null }>)
    .map(row => ({ recordId: row.id, incarnation: row.yjs_incarnation, committedVersion: Number(row.version), documentEpoch: row.document_epoch }))
}

/** The authoritative writer must already hold FOR UPDATE on these records. */
export async function retireYjsRecordDocuments(
  query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>,
  owners: YjsRecordIncarnation[],
): Promise<void> {
  if (!owners.length) return
  // The pg driver encodes undefined as NULL. Only an identity actually read as NULL is legacy.
  if (owners.some(owner => owner.incarnation === undefined)) throw new Error('Record identity is unavailable')
  // Rotate ownership and drop both persistence sources before committing the new record data.
  // Delayed invalidations still target the old owners and cannot purge new snapshots.
  // lock-exempt: only Yjs metadata on already locked rows. revision-exempt: record data and history stay intact.
  const rotated = await query(`
    WITH retired AS (
      UPDATE meta_records SET yjs_incarnation = DEFAULT
      FROM unnest($1::text[], $2::uuid[]) AS target(record_id, incarnation)
      WHERE meta_records.id = target.record_id
        AND meta_records.yjs_incarnation IS NOT DISTINCT FROM target.incarnation
      RETURNING meta_records.id
    ), cleared_snapshots AS (
      DELETE FROM meta_record_yjs_states WHERE record_id IN (SELECT id FROM retired)
    )
    SELECT id FROM retired
  `, [owners.map(owner => owner.recordId), owners.map(owner => owner.incarnation)])
  const ids = (rotated.rows as Array<{ id: string }>).map(row => row.id)
  if (ids.length) await query('DELETE FROM meta_record_yjs_updates WHERE record_id = ANY($1::text[])', [ids])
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
