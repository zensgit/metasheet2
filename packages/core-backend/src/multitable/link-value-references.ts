import { isMultiOrgStrict } from '../org/multi-org-mode'
import type { ObjectOrgQuery } from '../org/object-org'
import { assertPrincipals } from '../org/principal-wall'
import { assertSheetReferences, CrossOrgReferenceError, ORG_OF_SHEET, orgOfSheetSql } from '../org/reference-wall'
import { mapFieldType, normalizeJson, normalizeJsonArray, normalizeLinkIds } from './field-codecs'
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

/** The definitions of the fields the values name, and the sheet each link among them points to. */
async function loadLinkFields(query: ObjectOrgQuery, sheetId: string, values: readonly Record<string, unknown>[]) {
  const links = new Map<string, ReturnType<typeof resolveForeignSheetId>>()
  const keys = new Set<string>()
  for (const data of values) for (const key of Object.keys(data)) keys.add(key)
  if (!keys.size) return { fields: [], links }
  const definitions = await query(
    `SELECT id, name, type, property FROM meta_fields
      WHERE sheet_id = $1 AND id = ANY($2::text[])`,
    [sheetId, [...keys]],
  )
  const fields = definitions.rows as CellField[]
  for (const { id, type, property } of fields) {
    if (mapFieldType(type) === 'link') links.set(id, resolveForeignSheetId(property))
  }
  return { fields, links }
}

/**
 * Cells that come back from the bin may name records that are gone. What this organization has, or had and has in its bin,
 * stays in the cell. Any other id is left out, whether another organization has the record or nobody does: neither the
 * answer nor the row tells the two apart. `live` are the linked records that exist now: only to them an edge may be drawn.
 * A field that itself links to a sheet of another organization is left as it is, for the wall to refuse.
 */
export async function withoutUnknownLinks(
  query: ObjectOrgQuery,
  sheetId: string,
  values: readonly Record<string, unknown>[],
  selfRecordId?: string,
): Promise<{ values: readonly Record<string, unknown>[]; live?: ReadonlySet<string> }> {
  if (!isMultiOrgStrict()) return { values }
  const live = new Set(selfRecordId ? [selfRecordId] : [])
  const { links } = await loadLinkFields(query, sheetId, values)
  const targets = [...links.values()].flatMap(foreign => foreign.kind === 'resolved' ? [foreign.sheetId] : [])
  if (!targets.length) return { values, live }
  const outside = await query(
    `SELECT s.id FROM meta_sheets s WHERE s.id = ANY($1::text[]) AND ${orgOfSheetSql('s.id')} IS DISTINCT FROM ${ORG_OF_SHEET}`,
    [targets, sheetId],
  )
  const refused = new Set((outside.rows as Array<{ id: string }>).map(row => row.id))
  const fieldIds = [...links].flatMap(([id, foreign]) => foreign.kind === 'resolved' && !refused.has(foreign.sheetId) ? [id] : [])
  const recordIds = [...new Set(values.flatMap(data => fieldIds.flatMap(id => normalizeLinkIds(data[id]))))]
  if (!recordIds.length) return { values, live }
  const { rows } = await query(
    `SELECT known.id, known.live FROM (
       SELECT id, sheet_id, true AS live FROM meta_records WHERE id = ANY($1::text[])
       UNION ALL
       SELECT t.record_id, t.sheet_id, false FROM meta_records_trash t
        WHERE t.record_id = ANY($1::text[]) AND NOT EXISTS (SELECT 1 FROM meta_records r WHERE r.id = t.record_id)
     ) known
     WHERE ${orgOfSheetSql('known.sheet_id')} = ${ORG_OF_SHEET}`,
    [recordIds, sheetId],
  )
  const known = new Set(live)
  for (const row of rows as Array<{ id: string; live: boolean }>) {
    known.add(row.id)
    if (row.live) live.add(row.id)
  }
  return {
    live,
    values: values.map(data => {
      const changed: Record<string, unknown> = {}
      for (const fieldId of fieldIds) {
        const ids = normalizeLinkIds(data[fieldId])
        const kept = ids.filter(id => known.has(id))
        if (kept.length < ids.length) changed[fieldId] = kept
      }
      return Object.keys(changed).length ? { ...data, ...changed } : data
    }),
  }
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
  if (!values.some(data => Object.keys(data).length)) return { fields: [] }
  const { fields, links } = await loadLinkFields(query, sheetId, values)
  // An edge may have been planned from a field that has since moved or changed type.
  const expected = new Set(edgeFields)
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

/** A value that a setting writes into a field, or compares the field with. */
export interface NamedValue { readonly fieldId: string; readonly value?: unknown }

/** The fields whose value is somebody: a person field, and who made or changed the record. */
const PERSON_TYPES = new Set(['person', 'user', 'createdBy', 'modifiedBy'])

/**
 * The values a setting keeps for fields. That of a link names records, that of a person names people, and both have to be
 * there as in a cell somebody fills in, the record in the sheet the link points to; any other value is a literal. What
 * `stored` names for the same field may stay: a record that is gone, or is not where the link points by now, and somebody who
 * has left. A run that writes them asks again. Values for fields nobody has are left to the check of the fields.
 */
export async function assertNamedValues(
  query: ObjectOrgQuery, sheetId: string, named: readonly NamedValue[], stored: readonly NamedValue[] = [],
): Promise<void> {
  if (!isMultiOrgStrict() || !named.length) return
  const { rows } = await query('SELECT id, type, property FROM meta_fields WHERE id = ANY($1::text[])', [[...new Set(named.map(({ fieldId }) => fieldId))]])
  const fields = new Map((rows as Array<{ id: string; type: string; property: unknown }>).map(field => [field.id, field]))
  const linksOf = (values: readonly NamedValue[]) => values.flatMap(({ fieldId, value }) =>
    (mapFieldType(fields.get(fieldId)?.type ?? '') === 'link' ? normalizeLinkIds(value).map(id => ({ fieldId, id })) : []))
  const peopleOf = (values: readonly NamedValue[]) => values.flatMap(({ fieldId, value }) =>
    (PERSON_TYPES.has(fields.get(fieldId)?.type ?? '') ? normalizeJsonArray([value].flat()).map(id => ({ fieldId, id })) : []))
  const use = ({ fieldId, id }: { fieldId: string; id: string }): string => JSON.stringify([fieldId, id])
  const kept = new Set([...linksOf(stored), ...peopleOf(stored)].map(use))
  const links = linksOf(named)
  if (links.length) {
    const found = await query(
      `SELECT r.id, r.sheet_id, coalesce(${orgOfSheetSql('r.sheet_id')} = ${ORG_OF_SHEET}, false) AS own FROM meta_records r WHERE r.id = ANY($1::text[])`,
      [[...new Set(links.map(({ id }) => id))], sheetId])
    const records = new Map((found.rows as Array<{ id: string; sheet_id: string; own: boolean }>).map(record => [record.id, record]))
    for (const link of links) {
      const record = records.get(link.id)
      const target = resolveForeignSheetId(fields.get(link.fieldId)!.property)
      if (record?.own && target.kind === 'resolved' && target.sheetId === record.sheet_id) continue
      if ((record && !record.own) || !kept.has(use(link))) throw new CrossOrgReferenceError()
    }
  }
  const people = peopleOf(named)
  const [old, added] = [true, false].map(known => people.filter(person => kept.has(use(person)) === known).map(({ id }) => id))
  await assertPrincipals(query, { sheetId }, { userIds: added })
  await assertPrincipals(query, { sheetId }, { userIds: old }, { userIds: old })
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
