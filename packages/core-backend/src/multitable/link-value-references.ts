import { isMultiOrgStrict } from '../org/multi-org-mode'
import type { ObjectOrgQuery } from '../org/object-org'
import { assertSheetReferences, CrossOrgReferenceError } from '../org/reference-wall'
import { mapFieldType, normalizeJson, normalizeLinkIds } from './field-codecs'
import { resolveForeignSheetId } from './link-writer-fence'
import type { RecordChange } from './record-write-service'

/**
 * What a request links to and is not in the linked sheet. In strict mode a wrong reference, the same for a record that
 * another organization has and for one nobody has; in compatibility mode the caller says it in its own words.
 */
export function refuseMissingLinkTargets(missing: readonly string[]): void {
  if (missing.length > 0 && isMultiOrgStrict()) throw new CrossOrgReferenceError()
}

/**
 * Replays and direct cell writes can carry record ids that no longer match the field definition. With `mustExist` each
 * record has to be in the sheet its field links to, as for a value somebody sends.
 */
export async function assertLinkValueReferences(
  query: ObjectOrgQuery,
  sheetId: string,
  values: readonly Record<string, unknown>[],
  edgeFields: Iterable<string> = [],
  selfRecordId?: string,
  mustExist = false,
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
  const linked: Array<readonly [recordId: string, sheetId: string]> = []
  for (const data of values) {
    for (const [id, value] of Object.entries(data)) {
      const foreign = links.get(id)
      if (!foreign && !expected.has(id)) continue
      const ids = normalizeLinkIds(value)
      if (ids.length === 0) continue
      if (foreign?.kind !== 'resolved') throw new CrossOrgReferenceError()
      targets.add(foreign.sheetId)
      for (const recordId of ids) {
        // SQL text cannot hold NUL; mustExist callers refuse that cell in its own row, so good rows still commit.
        if (mustExist && recordId.includes('\0')) continue
        if (recordId === selfRecordId) targets.add(sheetId)
        else recordIds.add(recordId)
        linked.push([recordId, foreign.sheetId])
      }
    }
  }
  const live = new Set<string>()
  const sheetOf = new Map<string, string>()
  if (selfRecordId) live.add(selfRecordId)
  if (recordIds.size) {
    const records = await query(
      'SELECT id, sheet_id FROM meta_records WHERE id = ANY($1::text[])',
      [[...recordIds]],
    )
    for (const row of records.rows as Array<{ id: string; sheet_id: string }>) {
      live.add(row.id)
      sheetOf.set(row.id, row.sheet_id)
      targets.add(row.sheet_id)
    }
  }
  if (mustExist) refuseMissingLinkTargets(linked.filter(([recordId, linkedSheetId]) => sheetOf.get(recordId) !== linkedSheetId).map(([recordId]) => recordId))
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
  await assertLinkValueReferences(query, sheetId, values, [], undefined, source === 'rest')
}
