import { isMultiOrgStrict } from '../org/multi-org-mode'
import type { ObjectOrgQuery } from '../org/object-org'
import { assertSheetReferences, CrossOrgReferenceError } from '../org/reference-wall'
import { mapFieldType, normalizeJson, normalizeLinkIds } from './field-codecs'
import { resolveForeignSheetId } from './link-writer-fence'
import { assertPersonCells, type CellField } from './person-cell-wall'
import type { RecordChange } from './record-write-service'

export interface CheckedCells {
  /** The definitions of the written fields, as this check read them. */
  readonly fields: readonly CellField[]
  /** The linked records that still exist. Absent when nothing was checked. */
  readonly live?: ReadonlySet<string>
}

/**
 * What a request links to and is not in the linked sheet. In strict mode a wrong reference, the same for a record that
 * another organization has and for one nobody has; in compatibility mode the caller says it in its own words.
 */
export function refuseMissingLinkTargets(missing: readonly string[]): void {
  if (missing.length > 0 && isMultiOrgStrict()) throw new CrossOrgReferenceError()
}

/**
 * Replays and direct cell writes can carry record ids that no longer match the field definition. `stored` holds the cells
 * a replay leaves alone or brings back: a record they name may be gone, and the sheet with it. No edge is drawn to it.
 * With `mustExist` each record has to be in the sheet its field links to, as for a value somebody sends.
 */
export async function assertLinkValueReferences(
  query: ObjectOrgQuery,
  sheetId: string,
  values: readonly Record<string, unknown>[],
  edgeFields: Iterable<string> = [],
  selfRecordId?: string,
  stored: readonly Record<string, unknown>[] = [],
  mustExist = false,
): Promise<CheckedCells> {
  if (!isMultiOrgStrict() || values.length === 0) return { fields: [] }
  const keys = new Set<string>()
  for (const data of values) for (const key of Object.keys(data)) keys.add(key)
  if (!keys.size) return { fields: [] }
  const definitions = await query(
    `SELECT id, name, type, property FROM meta_fields
      WHERE sheet_id = $1 AND id = ANY($2::text[])`,
    [sheetId, [...keys]],
  )
  const fields = definitions.rows as CellField[]
  // An edge may have been planned from a field that has since moved or changed type.
  const expected = new Set(edgeFields)
  const links = new Map<string, ReturnType<typeof resolveForeignSheetId>>()
  for (const { id, type, property } of fields) {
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
    const kept = new Set(stored.flatMap(data => [...links.keys()].flatMap(id => normalizeLinkIds(data[id]))))
    if ([...recordIds].some(id => !live.has(id) && !kept.has(id))) throw new CrossOrgReferenceError()
  }
  if (mustExist) refuseMissingLinkTargets(linked.filter(([recordId, linkedSheetId]) => sheetOf.get(recordId) !== linkedSheetId).map(([recordId]) => recordId))
  const sheetsOfStored = [...links].flatMap(([id, foreign]) =>
    foreign.kind === 'resolved' && stored.some(data => normalizeLinkIds(data[id]).length) ? [foreign.sheetId] : [])
  await assertSheetReferences(query, { sheetId }, [...targets], sheetsOfStored)
  return { fields, live }
}

/** Automation merges its patch in SQL. People who are in the locked cell already may stay in it. */
export async function assertAutomationPatchReferences(
  query: ObjectOrgQuery,
  sheetId: string,
  recordId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  if (!isMultiOrgStrict()) return
  const { rows } = await query('SELECT data FROM meta_records WHERE id = $1 AND sheet_id = $2 FOR UPDATE', [recordId, sheetId])
  const record = rows[0] as { data: unknown } | undefined
  if (!record) return
  const { fields } = await assertLinkValueReferences(query, sheetId, [patch])
  await assertPersonCells(query, sheetId, [{ data: patch, previous: normalizeJson(record.data) }], fields)
}

/** Partial batches commit per row. Check the whole selection before starting, then each write in its transaction. */
export async function preflightPartialCellWrites(
  query: ObjectOrgQuery,
  sheetId: string,
  changes: ReadonlyMap<string, readonly RecordChange[]>,
  source: 'rest' | 'restore',
): Promise<void> {
  if (!isMultiOrgStrict() || changes.size < 2) return
  const records = await query('SELECT id, data FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])',
    [sheetId, [...changes.keys()]])
  const snapshots = new Map((records.rows as Array<{ id: string; data: unknown }>).map(row => [row.id, normalizeJson(row.data)]))
  const restore = source === 'restore'
  const writes = Array.from(changes, ([recordId, edits]) => {
    const previous = snapshots.get(recordId)
    const checked: Record<string, unknown> = restore ? { ...previous } : {}
    const data: Record<string, unknown> = {}
    for (const change of edits) {
      if (change.op === 'unset') delete checked[change.fieldId]
      else checked[change.fieldId] = data[change.fieldId] = change.value
    }
    return restore ? { checked, data } : { checked, data, previous }
  })
  const { fields } = await assertLinkValueReferences(query, sheetId, writes.map(write => write.checked), [], undefined,
    restore ? [...snapshots.values()] : [], !restore)
  await assertPersonCells(query, sheetId, writes, fields)
}
