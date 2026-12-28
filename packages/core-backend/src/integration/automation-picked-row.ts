/**
 * iPaaS S4-d — the one row a person picked for a preview, read with that person's OWN multitable rights: the same
 * permission primitives the YiDa owner's sheet read uses (yida-sheet-source-host.ts), never a plugin or elevated
 * read. Its values may leave as a business key, so export capability is required as it is there. Not in a fill: what
 * leaves, and where to, was the choice of the rule's creator.
 */
import type { Request } from 'express'
import type { RunValueScalar } from '../multitable/automation-step-outputs'
import { YIDA_SHEET_SOURCE_FIELD_TYPES, type YidaSheetSourceDependencies } from './yida-sheet-source'

export type PickedRow = Readonly<Record<string, RunValueScalar>>
export type PickedRowDependencies = Pick<YidaSheetSourceDependencies, 'resolveAccess' | 'loadFields' | 'readableFieldIds' | 'loadRecord' | 'readableRecordIds'>

function isScalar(value: unknown): value is RunValueScalar {
  return value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
}

/** Null whenever the row cannot be used, whatever the cause: not there, not readable, or a declared column is not. */
export async function readPickedRow(
  req: Request,
  input: { sheetId: string; recordId: string; columns: Readonly<Record<string, string>>; fill?: boolean },
  deps: PickedRowDependencies,
): Promise<PickedRow | null> {
  try {
    const { sheetId, recordId } = input
    const access = await deps.resolveAccess(req, sheetId)
    if (!access.userId || !access.canRead || !(input.fill || access.canExport) || !access.live || access.bounded) return null
    const fields = await deps.loadFields(sheetId)
    const readable = await deps.readableFieldIds(sheetId, access.userId, fields, access.capabilities)
    const types = new Map(fields.map(({ id, type }) => [id, type]))
    const columns = Object.entries(input.columns)
    if (columns.some(([, fieldId]) => !readable.has(fieldId) || !YIDA_SHEET_SOURCE_FIELD_TYPES.has(types.get(fieldId) ?? ''))) return null
    const record = (await deps.loadRecord!(sheetId, recordId)).find(({ id }) => id === recordId)
    if (!record) return null
    const allowed = await deps.readableRecordIds(sheetId, access.userId, access.isAdminRole, [recordId], access.capabilities)
    if (!allowed.has(recordId)) return null
    const data = (record.data ?? {}) as Record<string, unknown>
    const row = columns.map(([name, fieldId]) => [name, Object.prototype.hasOwnProperty.call(data, fieldId) ? data[fieldId] ?? null : null] as const)
    return row.every(([, value]) => isScalar(value)) ? Object.freeze(Object.fromEntries(row) as Record<string, RunValueScalar>) : null
  } catch {
    // The cause may name a row or a value; the caller has one refusal for all of them.
    return null
  }
}
