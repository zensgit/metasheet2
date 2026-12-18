/**
 * On which sheets realtime editing of a record is offered.
 *
 * A record document stands on the version line of its record. On the sheets the system keeps for
 * itself, records are written by the system outside that line: a projection writes its records
 * again from what it projects, and the people directory mirrors the users. Realtime editing is not
 * offered there; a page that asks is told so and edits the ordinary way.
 *
 * Those sheets are, each by the predicate its own code already uses:
 *   - a sheet with a server-owned system kind, or the people directory by its sentinel;
 *   - a sheet with an approval projection row, whether or not its kind was ever stamped;
 *   - a sheet whose id has the form of a learning statistics projection sheet. The mapping table
 *     accepts only ids of that form, so the form covers every mapped sheet without a read.
 *
 * REFUSE-ONLY: a "not offered" never grants or widens anything. A read that fails is thrown on, and
 * the caller treats what it cannot tell as "not offered".
 */
import { isAssignmentResultsStorageId } from '../multitable/assignment-results-identity-protection'
import { isElearningProjectionSheetIdCandidate } from '../multitable/elearning-projection-constants'
import { isApprovalProjectionSheet } from '../multitable/field-retype-convert-preview'
import { isSystemManagedSheet } from '../multitable/sheet-delete-guard'

export type YjsSheetOfferQuery = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>

export async function isRealtimeEditingOfferedOnSheet(query: YjsSheetOfferQuery, sheetId: string): Promise<boolean> {
  if (isAssignmentResultsStorageId(sheetId) || isElearningProjectionSheetIdCandidate(sheetId)) return false
  if (await isSystemManagedSheet(query as never, sheetId)) return false
  if (await isApprovalProjectionSheet(query as never, sheetId)) return false
  return true
}

/** The same question for a record. A record that is not found is not offered. */
export async function isRealtimeEditingOfferedForRecord(query: YjsSheetOfferQuery, recordId: string): Promise<boolean> {
  if (isAssignmentResultsStorageId(recordId)) return false
  const found = await query('SELECT sheet_id FROM meta_records WHERE id = $1', [recordId])
  const sheetId = (found.rows[0] as { sheet_id?: unknown } | undefined)?.sheet_id
  if (typeof sheetId !== 'string' || sheetId.length === 0) return false
  return isRealtimeEditingOfferedOnSheet(query, sheetId)
}
