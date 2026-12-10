/**
 * What happened to one record between two of its versions: the revisions and the version markers
 * of every version after `afterVersion` up to and including `uptoVersion`, in order.
 *
 * Every write that advances the version of a record leaves a revision, or a version marker for a
 * lock or an unlock, in the transaction of that write. Read inside a transaction that holds the
 * row lock of the record, the range is complete and does not change before that transaction ends.
 *
 * WHEN IT IS READ. The record write service reads it only for a write that finds another version
 * than it expects AND that comes with somebody to ask about it. A write without that gets its
 * version conflict without a read.
 *
 * Nothing here takes a lock. The marker table may not exist yet while a deployment is rolling
 * out: it is probed first, in a way that cannot fail the transaction, and a table that is not
 * there yields no markers. A lock or unlock in the range then shows as a version with neither a
 * revision nor a marker, which a reader has to treat as a gap. The probe remembers a table it has
 * seen: when the table is dropped afterwards while the process runs (a migration rolled back),
 * the read of the markers fails, and with it the write that asked. That is the safe side.
 */
import { hasVersionMarkerTable } from './record-history-service'

export type RecordVersionRangeQuery = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>

export interface RecordVersionRevision {
  version: number
  action: string
  source: string
  changedFieldIds: string[]
}

export interface RecordVersionMarker {
  version: number
  kind: string
}

export interface RecordVersionRange {
  revisions: RecordVersionRevision[]
  markers: RecordVersionMarker[]
}

export const RECORD_VERSION_RANGE_REVISIONS_SQL =
  `SELECT version, action, source, changed_field_ids
     FROM meta_record_revisions
    WHERE sheet_id = $1 AND record_id = $2 AND version > $3 AND version <= $4
    ORDER BY version ASC`

export const RECORD_VERSION_RANGE_MARKERS_SQL =
  `SELECT version, kind
     FROM meta_record_version_markers
    WHERE sheet_id = $1 AND record_id = $2 AND version > $3 AND version <= $4
    ORDER BY version ASC`

export async function readRecordVersionRange(
  query: RecordVersionRangeQuery,
  input: { sheetId: string; recordId: string; afterVersion: number; uptoVersion: number },
): Promise<RecordVersionRange> {
  // An empty range, or one that runs backwards, is read as nothing: no statement is sent.
  if (!(input.uptoVersion > input.afterVersion)) return { revisions: [], markers: [] }
  const params = [input.sheetId, input.recordId, input.afterVersion, input.uptoVersion]
  const revisionRows = (await query(RECORD_VERSION_RANGE_REVISIONS_SQL, params)).rows as Array<{ version?: unknown; action?: unknown; source?: unknown; changed_field_ids?: unknown }>
  const markerRows = (await hasVersionMarkerTable(query as never))
    ? (await query(RECORD_VERSION_RANGE_MARKERS_SQL, params)).rows as Array<{ version?: unknown; kind?: unknown }>
    : []
  return {
    revisions: revisionRows.map((row) => ({
      version: Number(row.version),
      action: String(row.action),
      source: String(row.source),
      changedFieldIds: Array.isArray(row.changed_field_ids) ? row.changed_field_ids.map(String) : [],
    })),
    markers: markerRows.map((row) => ({ version: Number(row.version), kind: String(row.kind) })),
  }
}
