/**
 * Attendance mirror read fence — identification and verdicts (attendance org isolation, slice AOI-13).
 *
 * WHAT A MIRROR IS. The attendance plugin keeps three plugin-owned multitable sheets per organization: the
 * report field catalog, the report records and the period summaries. The host mints each of them through the
 * plugin-scoped `ensureObject`, in the project `<organization>:attendance`, and writes one row of
 * `plugin_multitable_object_registry` in the transaction that creates the sheet. That row is write-once: the
 * only later touch is an upsert of the identical sheet and plugin pair. The fence reads that row and nothing
 * else: no sheet column, no stamp, no second table, and it never writes.
 *
 * WHAT THE FENCE DOES. While the attendance session-organization enforcement switch is exactly on, a sheet
 * identified as a mirror keeps its resolved capabilities only for an access whose session organization equals
 * the organization in the mirror's project id (exact string). Another organization, an access without a
 * session organization and a platform administrator all lose every capability: there is no administrator
 * exception. The two host resolvers that have no session answer "no authority" for a mirror, for everyone.
 *
 * THREE OUTCOMES for an id of the host-derived shape (`sheet_` + 24 lowercase hex):
 *   - no registry row of the attendance plugin          -> not a mirror; absent from the map; nothing changes;
 *   - a well-formed row                                 -> `{ kind: 'mirror', orgId }`;
 *   - any other row of the attendance plugin            -> `{ kind: 'unreadable' }`, for everyone (fail closed).
 * Well-formed means all of: the project id ends with the suffix, the part before the suffix is not empty, the
 * object id is one of the three, and the sheet id equals the id derived from that project and object. The
 * organization is the project id minus the suffix, with no trim and no case folding.
 * An id of any other shape is never looked up: it cannot be a plugin-provisioned sheet.
 *
 * COST per call of a gate: switch off, no statement; switch on and no derived-shape id, no statement; switch on
 * and at least one derived-shape id, exactly one statement (one batch for a list).
 *
 * NO LOCK, NO CATCH. The row is write-once and is created with its sheet, so a plain read is enough. A failed
 * read is not tolerated here: it propagates to the caller, an undefined table included.
 *
 * CONTRACT for other lines. The exports below are the documented signature: the constants, the candidate
 * predicate, the derivation, the verdict type, the pure classifier, the loader, the readability test, the
 * no-session test and the capability restriction. Nothing else decides what a mirror is.
 *
 * Light on purpose: required by the three capability resolvers, so it imports the switch reader, the id-shape
 * predicate and the hash, and nothing from the provisioning or plugin-scope modules.
 */
import { createHash } from 'node:crypto'

import { readAttendanceSessionOrgEnforceFlagV1 } from '../attendance/notification-membership'
import { isStockPreparationOverviewSheetIdCandidate } from './stock-preparation-overview-contract'

/** The plugin whose registry rows can name a mirror (its manifest name). */
export const ATTENDANCE_MIRROR_PLUGIN_NAME = 'plugin-attendance'

/** A mirror's project id is the owning organization followed by this suffix. */
export const ATTENDANCE_MIRROR_PROJECT_SUFFIX = ':attendance'

/** The three objects the plugin provisions as mirrors. Pinned against the plugin source by a census test. */
export const ATTENDANCE_MIRROR_OBJECT_IDS: readonly string[] = Object.freeze([
  'attendance_report_field_catalog',
  'attendance_report_records',
  'attendance_report_period_summaries',
])

/** The one statement of the fence, exported so tests and fakes match it exactly. */
export const ATTENDANCE_MIRROR_REGISTRY_SQL =
  'SELECT sheet_id, project_id, object_id FROM plugin_multitable_object_registry WHERE sheet_id = ANY($1::text[]) AND plugin_name = $2'

export type AttendanceMirrorQueryFn = (
  sql: string,
  params?: unknown[],
) => Promise<{ rows: unknown[] }>

export type AttendanceMirrorVerdict =
  | { kind: 'mirror'; orgId: string }
  | { kind: 'unreadable' }

/** True iff `sheetId` has the only shape a mirror can have (the host-derived id). Pure, no IO. */
export function isAttendanceMirrorSheetIdCandidate(sheetId: unknown): sheetId is string {
  return isStockPreparationOverviewSheetIdCandidate(sheetId)
}

/**
 * The sheet id the host derives for an object of a project: `sheet_` + the first 24 hex of the sha1 of
 * `<projectId>:<objectId>`. A local copy of the host derivation, pinned to it by a unit test, so the resolvers do
 * not import the provisioning module.
 */
export function deriveAttendanceMirrorSheetId(projectId: string, objectId: string): string {
  const digest = createHash('sha1')
    .update(`${projectId}:${objectId}`)
    .digest('hex')
    .slice(0, 24)
  return `sheet_${digest}`
}

/**
 * Pure. Classifies one registry row of the attendance plugin: a mirror of the organization in its project id
 * when it is well formed, unreadable otherwise (see the header). Never answers "not a mirror": the caller only
 * hands it rows the plugin owns.
 */
export function classifyAttendanceMirrorRegistryRow(row: unknown): AttendanceMirrorVerdict {
  const candidate = (row ?? {}) as { sheet_id?: unknown; project_id?: unknown; object_id?: unknown }
  const sheetId = candidate.sheet_id
  const projectId = candidate.project_id
  const objectId = candidate.object_id
  if (typeof sheetId !== 'string' || typeof projectId !== 'string' || typeof objectId !== 'string') {
    return { kind: 'unreadable' }
  }
  if (!projectId.endsWith(ATTENDANCE_MIRROR_PROJECT_SUFFIX)) return { kind: 'unreadable' }
  const owner = projectId.slice(0, projectId.length - ATTENDANCE_MIRROR_PROJECT_SUFFIX.length)
  if (owner.length === 0) return { kind: 'unreadable' }
  if (!ATTENDANCE_MIRROR_OBJECT_IDS.includes(objectId)) return { kind: 'unreadable' }
  if (sheetId !== deriveAttendanceMirrorSheetId(projectId, objectId)) return { kind: 'unreadable' }
  return { kind: 'mirror', orgId: owner }
}

/**
 * Of the given sheet ids, the verdict of each one the registry attributes to the attendance plugin. A sheet
 * without such a row is absent from the map. Switch off, or no derived-shape id: an empty map and no statement.
 * Otherwise one statement about the distinct derived-shape ids. Errors propagate.
 */
export async function loadAttendanceMirrorVerdicts(
  query: AttendanceMirrorQueryFn,
  sheetIds: readonly unknown[],
): Promise<ReadonlyMap<string, AttendanceMirrorVerdict>> {
  const verdicts = new Map<string, AttendanceMirrorVerdict>()
  if (!readAttendanceSessionOrgEnforceFlagV1()) return verdicts
  const candidates = [...new Set(sheetIds.filter(isAttendanceMirrorSheetIdCandidate))].sort()
  if (candidates.length === 0) return verdicts
  const result = await query(ATTENDANCE_MIRROR_REGISTRY_SQL, [candidates, ATTENDANCE_MIRROR_PLUGIN_NAME])
  // The sheet id is the primary key of the registry: at most one row per id.
  for (const row of result.rows as Array<{ sheet_id?: unknown } | null | undefined>) {
    const sheetId = row?.sheet_id
    if (typeof sheetId === 'string' && candidates.includes(sheetId)) {
      verdicts.set(sheetId, classifyAttendanceMirrorRegistryRow(row))
    }
  }
  return verdicts
}

/**
 * Pure. May an access with this session organization read the sheet this verdict is about? No verdict (not a
 * mirror): yes. Unreadable: no. Mirror: only a non-empty session organization strictly equal to the mirror's
 * organization — no trim, no case folding, no administrator exception (the caller passes none).
 */
export function isAttendanceMirrorReadable(
  verdict: AttendanceMirrorVerdict | undefined,
  sessionOrgId: string | undefined,
): boolean {
  if (verdict === undefined) return true
  if (verdict.kind !== 'mirror') return false
  return typeof sessionOrgId === 'string' && sessionOrgId.length > 0 && sessionOrgId === verdict.orgId
}

/**
 * For a resolver that has no session: is this sheet fenced? True when the registry attributes it to the
 * attendance plugin, well formed or not. Such a resolver then answers "no authority" for everyone.
 */
export async function isAttendanceMirrorFencedWithoutSession(
  query: AttendanceMirrorQueryFn,
  sheetId: string,
): Promise<boolean> {
  return (await loadAttendanceMirrorVerdicts(query, [sheetId])).has(sheetId)
}

/**
 * Pure. A copy of the capabilities with EVERY key that starts with `can` set to false — keyed by prefix, not by
 * a list, so a capability added later is denied here by default. No key is kept.
 */
export function restrictAttendanceMirrorCapabilities<T extends { canRead: boolean }>(capabilities: T): T {
  const restricted: Record<string, unknown> = { ...capabilities }
  for (const key of Object.keys(restricted)) {
    if (key.startsWith('can')) restricted[key] = false
  }
  return restricted as T
}
