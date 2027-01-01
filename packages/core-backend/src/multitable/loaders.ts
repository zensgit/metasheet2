import { isMultiOrgStrict } from '../org/multi-org-mode'
import { isSheetInsideFence, type OrgBoundAccess } from '../org/object-org'
import { snapshotFieldRowForRecheck, type FieldRowRecheckSnapshot } from './field-row-write-guard'
import { currentSheetMetadataEntry } from './stock-preparation-metadata-cache'
import {
  normalizeJson,
  normalizeJsonArray,
  serializeFieldRow,
  type MultitableField,
} from './field-codecs'

export type MultitableLoaderQueryFn = (
  sql: string,
  params?: unknown[],
) => Promise<{ rows: unknown[]; rowCount?: number | null }>

export type MultitableSheetRow = {
  id: string
  baseId: string | null
  name: string
  description: string | null
}

export type MultitableViewConfig = {
  id: string
  sheetId: string
  name: string
  type: string
  filterInfo?: Record<string, unknown>
  sortInfo?: Record<string, unknown>
  groupInfo?: Record<string, unknown>
  hiddenFieldIds?: string[]
  config?: Record<string, unknown>
}

function normalizeQueryArg(
  arg: MultitableLoaderQueryFn | { query: MultitableLoaderQueryFn },
): MultitableLoaderQueryFn {
  if (typeof arg === 'function') return arg
  return arg.query.bind(arg)
}

const DEFAULT_VIEW_CACHE = new Map<string, MultitableViewConfig>()

/**
 * Both loaders may omit access only for an already authorized sheet. Check before a cache hit too.
 *
 * `cache` mirrors `loadFieldsForSheet`'s long-standing optional memo and has the same contract:
 * caller-owned, caller-scoped, opt-in. Only a FOUND row is memoized — a miss stays a miss and is
 * re-queried, so a sheet created (or undeleted) after a negative probe is never masked by a
 * remembered `null`. There is no module-level default map here on purpose: the only supplier today
 * is the request-scoped memo in `request-metadata-cache.ts`, which dies with its request.
 *
 * NOTE what a hit means: the query filters `deleted_at IS NULL`, so a memoized row records "this
 * sheet existed and was not soft-deleted AT FIRST READ". A soft delete during the caller's scope is
 * not seen by that scope — enumerated as trade-off (4) in `request-metadata-cache.ts`.
 *
 * CALLERS MUST TREAT THE RETURNED OBJECT AS READ-ONLY. On a hit every caller in the scope gets the
 * SAME object, so an in-place edit would leak across rows. Same for `loadFieldsForSheet` below: on
 * a hit it hands back the same array and the same field objects, not fresh `serializeFieldRow`
 * output. Current consumers only read (`fields.map` / `fields.some` in `records.ts` and
 * `query-service.ts`); anything that wants to normalize a field must copy first.
 */
export async function loadSheetRow(
  poolOrQuery: MultitableLoaderQueryFn | { query: MultitableLoaderQueryFn },
  sheetId: string,
  cache?: Map<string, MultitableSheetRow>,
  access?: OrgBoundAccess,
): Promise<MultitableSheetRow | null> {
  if (access && isMultiOrgStrict() && !await isSheetInsideFence(normalizeQueryArg(poolOrQuery), sheetId, access)) return null
  const cached = cache?.get(sheetId)
  if (cached) return cached

  const query = normalizeQueryArg(poolOrQuery)
  const result = await query(
    'SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL',
    [sheetId],
  )
  const row = (result.rows as any[])[0]
  if (!row) return null
  const sheet: MultitableSheetRow = {
    id: String(row.id),
    baseId: typeof row.base_id === 'string' ? row.base_id : null,
    name: String(row.name),
    description: typeof row.description === 'string' ? row.description : null,
  }
  cache?.set(sheetId, sheet)
  return sheet
}

export type SheetFieldRow = { id: string; name: string; type: string; property: unknown; order: number }

export type SheetFieldDefinition = FieldRowRecheckSnapshot & { id: string }

export function snapshotSheetFieldDefinition(row: SheetFieldRow): SheetFieldDefinition {
  return { id: row.id, ...snapshotFieldRowForRecheck(row) }
}

export async function loadSheetFieldRows(
  poolOrQuery: MultitableLoaderQueryFn | { query: MultitableLoaderQueryFn },
  sheetId: string,
): Promise<SheetFieldRow[]> {
  const query = normalizeQueryArg(poolOrQuery)
  const result = await query(
    'SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC',
    [sheetId],
  )
  return result.rows as SheetFieldRow[]
}

export async function loadFieldsForSheet(
  poolOrQuery: MultitableLoaderQueryFn | { query: MultitableLoaderQueryFn },
  sheetId: string,
  cache?: Map<string, MultitableField[]>,
  access?: OrgBoundAccess,
): Promise<MultitableField[]> {
  if (access && isMultiOrgStrict() && !await isSheetInsideFence(normalizeQueryArg(poolOrQuery), sheetId, access)) return []
  const cached = cache?.get(sheetId)
  if (cached) return cached

  const rows = await loadSheetFieldRows(poolOrQuery, sheetId)
  const fields = rows.map(serializeFieldRow)
  cache?.set(sheetId, fields)
  return fields
}

export async function tryResolveView(
  poolOrQuery: MultitableLoaderQueryFn | { query: MultitableLoaderQueryFn },
  viewId: string,
  cache: Map<string, MultitableViewConfig> = DEFAULT_VIEW_CACHE,
): Promise<MultitableViewConfig | null> {
  const query = normalizeQueryArg(poolOrQuery)
  const entry = await currentSheetMetadataEntry(query, cache.get(viewId)?.sheetId, cache, viewId)
  if (entry.cached) return entry.cached

  const result = await query(
    'SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE id = $1',
    [viewId],
  )
  if (result.rows.length === 0) return null

  const row: any = result.rows[0]
  const view: MultitableViewConfig = {
    id: String(row.id),
    sheetId: String(row.sheet_id),
    name: String(row.name),
    type: String(row.type ?? 'grid'),
    filterInfo: normalizeJson(row.filter_info),
    sortInfo: normalizeJson(row.sort_info),
    groupInfo: normalizeJson(row.group_info),
    hiddenFieldIds: normalizeJsonArray(row.hidden_field_ids),
    config: normalizeJson(row.config),
  }
  entry.store(view)
  return view
}
