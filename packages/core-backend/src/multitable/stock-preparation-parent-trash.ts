import { isPlainObject, type MultitableField } from './field-codecs'
import { loadFieldsForSheet } from './loaders'
import { isManualRowSelfParent, isManualSupplementRow, MANUAL_PARENT_REVIEW } from './stock-preparation-manual-rows'
import {
  loadManualRowParentPairVerdict, MANUAL_ROWS_PROJECT_TARGET_TABLE, type ManualRowsQueryFn, type ManualRowsSheet,
} from './stock-preparation-manual-rows-gate'
import { linkManualParent, wouldCycleManualParent } from './stock-preparation-parent-identity'

// Only deletion snapshots carry IDs. Bind the private entry to this deletion so an old cell cannot supply a link.
const TRASH_KEY = '__stockPrepParentV1'
const isFamilyId = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)

type SavedParent = { parent_id: string | null; parent_record_id: string | null; own_id: string | null }
type Data = Record<string, unknown>
type ParentReadScope = { readableFieldIds: Set<string>; deniedRecordIds: string[] }
export type ReadParentScope = (query: ManualRowsQueryFn, sheetId: string, fields: MultitableField[]) => Promise<ParentReadScope>

async function hasParentTables(query: ManualRowsQueryFn, restoring = false) {
  // Probe optional relations before the gate reads them. A missing table aborts a PostgreSQL transaction.
  const result = await query(`SELECT to_regclass('stock_prep_manual_parents') IS NOT NULL
    AND to_regclass('stock_prep_manual_parent_links') IS NOT NULL
    AND ($1::text IS NULL OR to_regclass($1::text) IS NOT NULL) AS has_parent_tables`,
  [restoring ? MANUAL_ROWS_PROJECT_TARGET_TABLE : null])
  return (result.rows[0] as { has_parent_tables?: boolean } | undefined)?.has_parent_tables === true
}

export async function captureManualParent(
  query: ManualRowsQueryFn, sheetId: string, recordId: string, data: Data, revisionId: string,
): Promise<Data> {
  if (!await hasParentTables(query)) return data
  const result = await query(`SELECT l.parent_id, p.component_record_id AS parent_record_id, own.id AS own_id
    FROM meta_records r
    LEFT JOIN stock_prep_manual_parent_links l ON l.sheet_id=r.sheet_id AND l.record_id=r.id
    LEFT JOIN stock_prep_manual_parents p ON p.sheet_id=l.sheet_id AND p.id=l.parent_id
    LEFT JOIN stock_prep_manual_parents own ON own.sheet_id=r.sheet_id AND own.component_record_id=r.id
    WHERE r.sheet_id=$1 AND r.id=$2`, [sheetId, recordId])
  const saved = result.rows[0] as SavedParent | undefined
  return saved?.parent_id || saved?.own_id ? { ...data, [TRASH_KEY]: { ...saved, revisionId } } : data
}

export function splitManualParentSnapshot(data: Data, revisionId: unknown) {
  const saved = data[TRASH_KEY]
  if (!isPlainObject(saved) || !('revisionId' in saved || 'parent_id' in saved)) return { snapshot: data, saved: null }
  const { [TRASH_KEY]: _private, ...snapshot } = data
  if (typeof revisionId !== 'string' || saved.revisionId !== revisionId
    || (saved.own_id !== null && !isFamilyId(saved.own_id))
    || (saved.parent_id !== null && !isFamilyId(saved.parent_id))
    || (saved.parent_record_id !== null && typeof saved.parent_record_id !== 'string')) {
    // Never hand a malformed UUID to PostgreSQL: it would abort the whole restore.
    if (saved.parent_id !== null) snapshot[MANUAL_PARENT_REVIEW] = true
    return { snapshot, saved: null }
  }
  return { snapshot, saved: saved as SavedParent }
}

function validMaterial(sheet: ManualRowsSheet, recordId: string, createdBy: unknown, data: Data) {
  const ids = sheet.derived
  return isPlainObject(data) && isManualSupplementRow({ recordId, createdBy, key: data[ids.key], objectId: sheet.hostObjectId })
    && data[ids.active] === true && data[ids.projectNo] === sheet.projectNo
}

// Plan before INSERT so the row, its revision and the link agree. A stale family never prevents row restore.
export async function prepareManualParentRestore(
  query: ManualRowsQueryFn, sheetId: string, recordId: string, createdBy: string | null, data: Data,
  saved: SavedParent, readScope?: ReadParentScope,
) {
  if (saved.parent_id) data[MANUAL_PARENT_REVIEW] = true
  if (!await hasParentTables(query, true)) return
  const fields = await loadFieldsForSheet(query, sheetId)
  const verdict = await loadManualRowParentPairVerdict(query, sheetId, fields)
  if (verdict.kind !== 'allowed' || !validMaterial(verdict.sheet, recordId, createdBy, data)) return
  const sheet = verdict.sheet
  const { parent, componentCode, componentName } = sheet.derived
  const labels = [parent.code, parent.name, componentCode, componentName]
  if (!labels.every(id => fields.some(field => field.id === id && field.type === 'string'))) return

  let linkId: string | null = null
  if (saved.parent_id) {
    // A parent deleted first already had a NULL pointer when its child entered the bin. Only the
    // same UUID, re-anchored by that parent's own restore, can supply a live record in that case.
    const result = await query(`SELECT p.*, r.data AS component_data, r.created_by AS component_creator
      FROM stock_prep_manual_parents p JOIN meta_records r ON r.sheet_id=p.sheet_id AND r.id=p.component_record_id
      WHERE p.sheet_id=$1 AND p.id=$2::uuid FOR UPDATE OF p, r`, [sheetId, saved.parent_id])
    const row = result.rows[0] as {
      id: string; created_by: string; code: string | null; name: string
      component_record_id: string; component_data: Data; component_creator: string
    } | undefined
    const scope = row && await readScope?.(query, sheetId, fields)
    if (row && scope && (saved.parent_record_id === null || saved.parent_record_id === row.component_record_id)
      && !scope.deniedRecordIds.includes(row.component_record_id) && labels.every(id => scope.readableFieldIds.has(id))
      && row.created_by === row.component_creator && validMaterial(sheet, row.component_record_id, row.component_creator, row.component_data)
      && row.name === row.component_data[componentName]
      && row.code === (row.component_data[componentCode] === '' ? null : row.component_data[componentCode] ?? null)
      && !isManualRowSelfParent(row.code, data[componentCode])
      && !await wouldCycleManualParent(query, sheetId, row.component_record_id, recordId, saved.own_id)) {
      data[parent.code] = row.code
      data[parent.name] = row.name
      delete data[MANUAL_PARENT_REVIEW]
      linkId = row.id
    }
  }
  return async () => {
    // ON DELETE SET NULL keeps the family and any live children. Never take over another anchor
    // or a family whose labels changed independently while the component was absent.
    if (saved.own_id) {
      await query(`UPDATE stock_prep_manual_parents SET component_record_id=$3
        WHERE sheet_id=$1 AND id=$2::uuid AND component_record_id IS NULL AND created_by=$4
          AND name=$5 AND code IS NOT DISTINCT FROM $6::text`,
      [sheetId, saved.own_id, recordId, createdBy, data[componentName], data[componentCode] || null])
    }
    if (linkId) await linkManualParent(query, sheetId, recordId, linkId)
  }
}
