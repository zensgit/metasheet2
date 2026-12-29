import { isMultiOrgStrict } from '../org/multi-org-mode'
import type { ObjectOrgQuery } from '../org/object-org'
import { assertSheetReferences, CrossOrgReferenceError } from '../org/reference-wall'
import { mapFieldType, normalizeJson, normalizeLinkIds } from './field-codecs'
import { resolveForeignSheetId } from './link-writer-fence'
import type { RecordChange } from './record-write-service'

/** Replays and direct cell writes can carry record ids that no longer match the field definition. */
export async function assertLinkValueReferences(
  query: ObjectOrgQuery,
  sheetId: string,
  values: readonly Record<string, unknown>[],
  edgeFields: Iterable<string> = [],
  selfRecordId?: string,
): Promise<ReadonlySet<string> | undefined> {
  if (!isMultiOrgStrict() || values.length === 0) return
  const keys = new Set<string>()
  for (const data of values) for (const key of Object.keys(data)) keys.add(key)
  if (!keys.size) return
  const fields = await query(
    `SELECT id, type, property FROM meta_fields
      WHERE sheet_id = $1 AND id = ANY($2::text[])`,
    [sheetId, [...keys]],
  )
  // An edge may have been planned from a field that has since moved or changed type.
  const expected = new Set(edgeFields)
  const links = new Map<string, ReturnType<typeof resolveForeignSheetId>>()
  for (const { id, type, property } of fields.rows as Array<{ id: string; type: string; property: unknown }>) {
    if (mapFieldType(type) === 'link') links.set(id, resolveForeignSheetId(property))
  }
  const targets = new Set<string>()
  const recordIds = new Set<string>()
  for (const data of values) {
    for (const [id, value] of Object.entries(data)) {
      const foreign = links.get(id)
      if (!foreign && !expected.has(id)) continue
      const ids = normalizeLinkIds(value)
      if (ids.length === 0) continue
      if (foreign?.kind !== 'resolved') throw new CrossOrgReferenceError()
      targets.add(foreign.sheetId)
      for (const recordId of ids) {
        if (recordId === selfRecordId) targets.add(sheetId)
        else recordIds.add(recordId)
      }
    }
  }
  const live = new Set<string>()
  if (selfRecordId) live.add(selfRecordId)
  if (recordIds.size) {
    const records = await query(
      'SELECT id, sheet_id FROM meta_records WHERE id = ANY($1::text[])',
      [[...recordIds]],
    )
    for (const row of records.rows as Array<{ id: string; sheet_id: string }>) {
      live.add(row.id)
      targets.add(row.sheet_id)
    }
  }
  await assertSheetReferences(query, { sheetId }, [...targets])
  return live
}

/** Partial batches commit per row. Check the whole selection before starting, then each write in its transaction. */
export async function preflightPartialLinkWrites(
  query: ObjectOrgQuery,
  sheetId: string,
  changes: ReadonlyMap<string, readonly RecordChange[]>,
  source: 'rest' | 'restore',
): Promise<void> {
  if (!isMultiOrgStrict() || changes.size < 2) return
  const snapshots = new Map<string, Record<string, unknown>>()
  if (source === 'restore') {
    const records = await query('SELECT id, data FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])',
      [sheetId, [...changes.keys()]])
    for (const row of records.rows as Array<{ id: string; data: unknown }>) snapshots.set(row.id, normalizeJson(row.data))
  }
  const values = Array.from(changes, ([recordId, edits]) => {
    const data = { ...snapshots.get(recordId) }
    for (const change of edits) {
      if (change.op === 'unset') delete data[change.fieldId]
      else data[change.fieldId] = change.value
    }
    return data
  })
  await assertLinkValueReferences(query, sheetId, values)
}
