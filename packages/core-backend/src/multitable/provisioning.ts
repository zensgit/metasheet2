import { createHash, randomUUID } from 'crypto'
import { isDeepStrictEqual } from 'node:util'
import { Logger } from '../core/logger'
import { tenantContext } from '../db/sharding/tenant-context'
import { fenceOrgOf, isBaseInsideFence, isSheetInsideFence, type OrgBoundAccess } from '../org/object-org'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { CrossOrgReferenceError } from '../org/reference-wall'
import {
  resolveEnsureFieldsOverwriteMode,
  diffFieldOverwriteKinds,
  MultitableEnsureFieldsRefusedError,
  type EnsureFieldsOverwriteMode,
} from './ensureFieldsOverwriteMode'
import { assertRichLongTextToggleAllowed, mapFieldType, sanitizeFieldProperty } from './field-codecs'
import { assertFormSharePrincipals } from './form-share-principals'
import { assertConfigReferences, assertFieldReferences, assertIncomingFieldReferences } from './field-reference-wall'
import { insertResolvedFormulaDependencies, replaceResolvedFormulaDependencies, type FormulaReference } from './formula-references'
import { fenceWriterEntry } from './canonical-sheet-fence'
import { bumpSheetPermissionVersionBehindSheetRow, bumpSheetPermissionVersions } from './authz-version-protocol'
import { isSystemSheetKind, STOCK_PREP_OVERVIEW_SHEET_KIND } from './system-sheet-predicate'
import {
  SheetSystemKindConflictError,
  isStockPreparationOverviewSheetIdCandidate,
} from './stock-preparation-overview-contract'
import type { MultitableRepairTransactionSurface } from '../types/plugin'
import type {
  MultitableProvisioningFieldDescriptor,
  MultitableProvisioningFieldType,
  MultitableProvisioningObjectDescriptor,
  MultitableProvisioningViewDescriptor,
} from './contracts'

export type {
  MultitableProvisioningFieldDescriptor,
  MultitableProvisioningFieldType,
  MultitableProvisioningObjectDescriptor,
  MultitableProvisioningViewDescriptor,
} from './contracts'

export type MultitableProvisioningQueryFn = (
  sql: string,
  params?: unknown[],
) => Promise<{ rows: unknown[]; rowCount?: number | null }>

export type MultitableProvisioningSheet = {
  id: string
  baseId: string | null
  isOrgDefault?: boolean
  name: string
  description: string | null
  /** Server-owned `meta_sheets.system_kind`, read column-tolerantly (null when unset or the column is absent). */
  systemKind: string | null
}

export type MultitableProvisioningField = {
  id: string
  sheetId: string
  name: string
  type: MultitableProvisioningFieldType
  property: Record<string, unknown>
  order: number
}

export type MultitableProvisioningView = {
  id: string
  sheetId: string
  name: string
  type: string
  filterInfo: Record<string, unknown>
  sortInfo: Record<string, unknown>
  groupInfo: Record<string, unknown>
  hiddenFieldIds: string[]
  config: Record<string, unknown>
}

export type EnsureSheetInput = {
  query: MultitableProvisioningQueryFn
  access?: OrgBoundAccess
  sheetId: string
  baseId?: string | null
  name: string
  description?: string | null
  /**
   * S3: server-owned `meta_sheets.system_kind` stamped at INSERT. Omitted / null (every caller but the
   * gated stock-preparation overview) keeps the INSERT byte-identical to before. A value must be a
   * recognized `isSystemSheetKind` kind or the call throws before any IO. INSERT-only: an EXISTING row's
   * kind is never updated (P1-a, no laundering — see system-sheet-predicate.ts).
   */
  systemKind?: string | null
}

export type CreateSheetResult =
  | { created: true; sheet: MultitableProvisioningSheet }
  | { created: false; sheet: null }

export type EnsureFieldsInput = {
  query: MultitableProvisioningQueryFn
  sheetId: string
  fields: MultitableProvisioningFieldDescriptor[]
  /**
   * P0-S S3 per-call override of the destructive-reconcile mode. Omitted (the normal case)
   * => the fail-closed env resolution, whose default is 'refuse'. A caller that genuinely
   * OWNS the columns it re-ensures (a plugin re-deriving its own layout) may pass
   * 'overwrite' HERE, in code, instead of forcing an operator to set the process-global env
   * — which would disarm the guard for every other plugin on the server.
   */
  overwriteMode?: EnsureFieldsOverwriteMode
}

export type EnsureObjectInput = {
  query: MultitableProvisioningQueryFn
  projectId: string
  baseId?: string | null
  descriptor: MultitableProvisioningObjectDescriptor
  /** See EnsureFieldsInput.overwriteMode — forwarded verbatim to ensureFields. */
  overwriteMode?: EnsureFieldsOverwriteMode
  /** See EnsureSheetInput.systemKind — forwarded verbatim to ensureSheet. */
  systemKind?: string | null
}

export type EnsureViewInput = {
  query: MultitableProvisioningQueryFn
  projectId: string
  sheetId: string
  descriptor: MultitableProvisioningViewDescriptor
}

export type PatchObjectFieldPropertyInput = {
  query: MultitableProvisioningQueryFn
  projectId: string
  objectId: string
  fieldId: string
  propertyPatch: Record<string, unknown>
  expectedSelectProperty?: Record<string, unknown>
}

export type CreateViewInput = {
  query: MultitableProvisioningQueryFn
  viewId: string
  sheetId: string
  name: string
  type?: string
  filterInfo?: Record<string, unknown>
  sortInfo?: Record<string, unknown>
  groupInfo?: Record<string, unknown>
  hiddenFieldIds?: string[]
  config?: Record<string, unknown>
  // S1 (adversarial review of #6091, 2026-09-26): optional created_at offset, in MICROSECONDS, added
  // to the DATABASE clock: created_at = now() + offset. Omitted by every caller except
  // installMultitableTemplate — COALESCE(offset, 0) below means every other call site still gets
  // exactly `now()`, the column's own default. template-library.ts passes 0, 1, 2, ... per view so
  // a later `ORDER BY created_at, id` reproduces install order; without it every view created
  // inside one transaction shares now()'s transaction-start timestamp and the tie-break (a sha1
  // view id, unrelated to template order) would win instead.
  // N-4 (second adversarial review): an offset, NOT an app-computed timestamp. The earlier
  // `Date.now()`-based value came from the app server's clock while every other view's created_at
  // comes from the DB server's now(); under clock skew a view a user creates right after an install
  // could sort BEFORE the template's views. Deriving from now() keeps one clock for all rows.
  createdAtOffsetMicros?: number | null
}

export type CreateViewResult =
  | { created: true; view: MultitableProvisioningView }
  | { created: false; view: null }

export type EnsureObjectDefaultViewInput = {
  query: MultitableProvisioningQueryFn
  projectId: string
  objectId: string
  name: string
  type?: string
}

export type EnsureObjectDefaultViewResult = {
  created: boolean
  viewId: string | null
  existingViewCount: number
}

// B3 (stock-prep own base): a plugin-owned SYSTEM base — owner_id and workspace_id both NULL, like
// `base_legacy`, but with an id the plugin derives and the plugin-scope wrapper prefix-checks.
export type EnsureSystemBaseInput = {
  query: MultitableProvisioningQueryFn
  projectId?: string
  baseId: string
  name: string
}

export type EnsureSystemBaseResult = { baseId: string; created: boolean }

export type MultitableBaseAdoptionReason = 'owned' | 'workspace_scoped' | 'deleted' | 'missing'

export const DEFAULT_BASE_ID = 'base_legacy'
export const DEFAULT_BASE_NAME = 'Migrated Base'
// The id shape `ensureSystemBase` accepts. Pure string rule, validated BEFORE any query.
export const SYSTEM_BASE_ID_PATTERN = /^base_[A-Za-z0-9][A-Za-z0-9_-]{2,119}$/
export const SYSTEM_BASE_NAME_MAX_LENGTH = 100
// The shared default base is never re-adopted through this API: it belongs to everyone.
export const RESERVED_SYSTEM_BASE_IDS: ReadonlySet<string> = new Set([DEFAULT_BASE_ID])

function normalizeJson(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function normalizeStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string')
  }
  if (typeof value === 'string') {
    try {
      return normalizeStringArray(JSON.parse(value))
    } catch {
      return []
    }
  }
  return []
}

function stableMetaId(prefix: string, ...parts: string[]): string {
  const digest = createHash('sha1')
    .update(parts.join(':'))
    .digest('hex')
    .slice(0, 24)
  return `${prefix}_${digest}`.slice(0, 50)
}

export function getObjectSheetId(projectId: string, objectId: string): string {
  return stableMetaId('sheet', projectId, objectId)
}

export function getObjectViewId(projectId: string, objectId: string, viewId: string): string {
  return stableMetaId('view', projectId, objectId, viewId)
}

export function getObjectFieldId(projectId: string, objectId: string, fieldId: string): string {
  return stableMetaId('fld', projectId, objectId, fieldId)
}

export function resolveObjectFieldIds(
  projectId: string,
  objectId: string,
  fieldIds: string[],
): Record<string, string> {
  const resolved: Record<string, string> = {}
  for (const fieldId of fieldIds) {
    resolved[fieldId] = getObjectFieldId(projectId, objectId, fieldId)
  }
  return resolved
}

function buildFieldProperty(
  field: MultitableProvisioningFieldDescriptor,
): Record<string, unknown> {
  const base = normalizeJson(field.property)
  if ((field.type !== 'select' && field.type !== 'multiSelect') || !Array.isArray(field.options) || field.options.length === 0) {
    return base
  }
  // options(string[])是可选值的**权威清单**;property.options 里若带着 {value,color},
  // 只按 value 对号入座地把颜色带过来(模板保色用的就是这条)。清单本身不受影响:
  // property 里多出来的 value 不会被装进去,少的也不会被补上;没有颜色时输出与从前逐字相同。
  const colorByValue = new Map<string, string>()
  const carried = Array.isArray(base.options) ? base.options : []
  for (const option of carried) {
    if (!option || typeof option !== 'object' || Array.isArray(option)) continue
    const value = (option as { value?: unknown }).value
    const color = (option as { color?: unknown }).color
    if (typeof value !== 'string' && typeof value !== 'number') continue
    if (typeof color !== 'string' || color.trim().length === 0) continue
    colorByValue.set(String(value), color)
  }
  return {
    ...base,
    options: field.options.map((value) => {
      const color = colorByValue.get(value)
      return color ? { value, color } : { value }
    }),
  }
}

function mergeJsonObject(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new Error(`Unsafe field property patch key: ${key}`)
    }
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      out[key] &&
      typeof out[key] === 'object' &&
      !Array.isArray(out[key])
    ) {
      out[key] = mergeJsonObject(out[key] as Record<string, unknown>, value as Record<string, unknown>)
    } else {
      out[key] = value
    }
  }
  return out
}

export async function ensureLegacyBase(
  query: MultitableProvisioningQueryFn,
  access: OrgBoundAccess = {},
): Promise<string> {
  const orgId = fenceOrgOf(access)
  if (orgId === null) throw new Error('Cannot ensure a default base without an organization')
  if (orgId !== undefined) {
    await query(
      `INSERT INTO meta_bases (id, name, icon, color, org_id, is_org_default)
       VALUES ($1, $2, $3, $4, $5, true)
       ON CONFLICT (org_id) WHERE is_org_default AND deleted_at IS NULL DO NOTHING`,
      [`base_${randomUUID()}`, DEFAULT_BASE_NAME, 'table', '#1677ff', orgId],
    )
    // A separate statement can see the winner of a concurrent insertion under READ COMMITTED.
    const result = await query(
      'SELECT id FROM meta_bases WHERE org_id = $1 AND is_org_default AND deleted_at IS NULL',
      [orgId],
    )
    const row = result.rows[0] as { id: string } | undefined
    if (!row) throw new Error('Default base is unavailable')
    return row.id
  }
  await query(
    `INSERT INTO meta_bases (id, name, icon, color, owner_id, workspace_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (id) DO NOTHING`,
    [DEFAULT_BASE_ID, DEFAULT_BASE_NAME, 'table', '#1677ff', null, null],
  )
  return DEFAULT_BASE_ID
}

/** Plugin projects use the last colon to separate the organization from the plugin namespace. */
export function pluginProjectAccess(projectId?: string): OrgBoundAccess {
  if (!isMultiOrgStrict() || !projectId) return {}
  const separator = projectId.lastIndexOf(':')
  if (separator <= 0 || separator === projectId.length - 1) return {}
  const actingOrgId = projectId.slice(0, separator)
  const sessionOrgId = tenantContext.getTenantId()
  if (sessionOrgId && sessionOrgId !== actingOrgId) return {}
  return { actingOrgId }
}

/**
 * B3: a plugin asked for a system base with an id or name the rule refuses. This is a plugin
 * PROGRAMMING fault, not a request fault, so it carries no HTTP status; `reason` states the RULE
 * that was broken and never echoes the offending value.
 */
export class MultitableSystemBaseInputError extends Error {
  code = 'MULTITABLE_SYSTEM_BASE_INPUT_INVALID'

  constructor(public readonly field: 'baseId' | 'name', reason: string) {
    super(`ensureSystemBase refused ${field}: ${reason}`)
    this.name = 'MultitableSystemBaseInputError'
  }
}

/**
 * B3 fail-closed adoption refusal: the row already exists and is NOT a system base — it has an
 * owner, sits in a workspace, or was soft-deleted. A plugin must never "adopt" a user's or a
 * workspace's base, so the ensure throws instead of returning it. `status = 409` is what the
 * plugin route wrapper's `sendError` prefers, so the refusal reaches the client typed (409 +
 * code) rather than as an untyped 500. The message names the base id and the reason token
 * only — never the owner_id or workspace_id it collided with.
 */
export class MultitableBaseAdoptionError extends Error {
  code = 'MULTITABLE_BASE_ADOPTION_REFUSED'
  status = 409

  constructor(public readonly baseId: string, public readonly reason: MultitableBaseAdoptionReason) {
    super(`Refusing to adopt multitable base ${baseId} as a system base (${reason})`)
    this.name = 'MultitableBaseAdoptionError'
  }
}

/**
 * B3: create-or-adopt a plugin-owned SYSTEM base (owner_id / workspace_id NULL).
 *
 * Order, deliberately: (1) id and name are validated with ZERO queries; (2) an idempotent
 * `INSERT ... ON CONFLICT (id) DO NOTHING RETURNING id` — `created` is whether that returned a
 * row; (3) the row is re-read and the ensure FAILS CLOSED unless owner_id, workspace_id and
 * deleted_at are all NULL. `base_legacy` is refused up front: the shared default base is not a
 * plugin's to adopt. An organization's own default is also reserved.
 */
export async function ensureSystemBase(
  input: EnsureSystemBaseInput,
): Promise<EnsureSystemBaseResult> {
  const baseId = input.baseId
  if (typeof baseId !== 'string' || !SYSTEM_BASE_ID_PATTERN.test(baseId)) {
    throw new MultitableSystemBaseInputError('baseId', 'must match ^base_[A-Za-z0-9][A-Za-z0-9_-]{2,119}$')
  }
  if (RESERVED_SYSTEM_BASE_IDS.has(baseId)) {
    throw new MultitableSystemBaseInputError('baseId', 'the shared default base cannot be adopted as a system base')
  }
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name) {
    throw new MultitableSystemBaseInputError('name', 'must not be blank')
  }
  if (name.length > SYSTEM_BASE_NAME_MAX_LENGTH) {
    throw new MultitableSystemBaseInputError('name', `must be at most ${SYSTEM_BASE_NAME_MAX_LENGTH} characters`)
  }

  const orgId = fenceOrgOf(pluginProjectAccess(input.projectId))
  if (orgId === null) throw new MultitableBaseAdoptionError(baseId, 'missing')
  const insert = await input.query(
    orgId === undefined ? `INSERT INTO meta_bases (id, name, icon, color, owner_id, workspace_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (id) DO NOTHING
     RETURNING id` : `INSERT INTO meta_bases (id, name, icon, color, org_id)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (id) DO NOTHING
     RETURNING id`,
    orgId === undefined ? [baseId, name, 'table', '#1677ff', null, null] : [baseId, name, 'table', '#1677ff', orgId],
  )
  const created = Array.isArray(insert.rows) && insert.rows.length === 1

  const existing = await input.query(
    `SELECT owner_id, workspace_id, deleted_at
     FROM meta_bases
     WHERE id = $1${orgId === undefined ? '' : ' AND org_id = $2 AND NOT is_org_default'}`,
    orgId === undefined ? [baseId] : [baseId, orgId],
  )
  const row = (existing.rows as any[])[0]
  if (!row) throw new MultitableBaseAdoptionError(baseId, 'missing')
  if (row.owner_id !== null && row.owner_id !== undefined) {
    throw new MultitableBaseAdoptionError(baseId, 'owned')
  }
  if (row.workspace_id !== null && row.workspace_id !== undefined) {
    throw new MultitableBaseAdoptionError(baseId, 'workspace_scoped')
  }
  if (row.deleted_at !== null && row.deleted_at !== undefined) {
    throw new MultitableBaseAdoptionError(baseId, 'deleted')
  }
  return { baseId, created }
}

async function loadActiveSheet(
  query: MultitableProvisioningQueryFn,
  sheetId: string,
): Promise<MultitableProvisioningSheet | null> {
  // S3: `system_kind` read COLUMN-TOLERANTLY (`to_jsonb(...) ->> 'system_kind'`, the form every other
  // reader uses) so a database that has not run the column's migration answers null, not 42703.
  const result = await query(
    `SELECT id, base_id, name, description, (to_jsonb(meta_sheets) ->> 'system_kind') AS system_kind
     FROM meta_sheets
     WHERE id = $1 AND deleted_at IS NULL`,
    [sheetId],
  )
  const row = (result.rows as any[])[0]
  if (!row) return null
  return {
    id: String(row.id),
    baseId: typeof row.base_id === 'string' ? row.base_id : null,
    name: String(row.name),
    description: typeof row.description === 'string' ? row.description : null,
    systemKind: typeof row.system_kind === 'string' ? row.system_kind : null,
  }
}

export async function findObjectSheet(
  query: MultitableProvisioningQueryFn,
  projectId: string,
  objectId: string,
): Promise<MultitableProvisioningSheet | null> {
  const sheet = await loadActiveSheet(query, getObjectSheetId(projectId, objectId))
  const orgId = fenceOrgOf(pluginProjectAccess(projectId))
  if (!sheet || orgId === undefined) return sheet
  const { rows } = await query(
    'SELECT is_org_default FROM meta_bases WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL',
    [sheet.baseId, orgId],
  )
  if (!rows.length) return null
  return { ...sheet, isOrgDefault: (rows[0] as { is_org_default: boolean }).is_org_default }
}

async function loadActiveView(
  query: MultitableProvisioningQueryFn,
  viewId: string,
): Promise<MultitableProvisioningView | null> {
  const result = await query(
    `SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config
     FROM meta_views
     WHERE id = $1`,
    [viewId],
  )
  const row = (result.rows as any[])[0]
  if (!row) return null
  return {
    id: String(row.id),
    sheetId: String(row.sheet_id),
    name: String(row.name),
    type: String(row.type ?? 'grid'),
    filterInfo: normalizeJson(row.filter_info),
    sortInfo: normalizeJson(row.sort_info),
    groupInfo: normalizeJson(row.group_info),
    hiddenFieldIds: normalizeStringArray(row.hidden_field_ids),
    config: normalizeJson(row.config),
  }
}

export type FindObjectViewInput = {
  query: MultitableProvisioningQueryFn
  projectId: string
  objectId: string
  viewId: string
}

/**
 * READ-ONLY existence/content read for ONE of a provisioned object's views — the read sibling of
 * `ensureView`, exactly as `getObjectField` is the read sibling of `patchObjectFieldProperty`.
 *
 * It exists because `getObjectViewId` is pure id derivation and deliberately says nothing about
 * whether the view is there, so a caller that wants to DEEP-LINK to a provisioned view had no way
 * to tell "provisioned" from "composed" and would hand out a link to a view id that resolves to
 * nothing. Returns null when the view does not exist — the caller decides what to do about it.
 *
 * Look up the deterministic view id. In strict mode its actual sheet must also match the
 * object and the project organization.
 */
export async function findObjectView(
  input: FindObjectViewInput,
): Promise<MultitableProvisioningView | null> {
  const view = await loadActiveView(input.query, getObjectViewId(input.projectId, input.objectId, input.viewId))
  if (view && isMultiOrgStrict() && (view.sheetId !== getObjectSheetId(input.projectId, input.objectId)
    || !await isSheetInsideFence(input.query, view.sheetId, pluginProjectAccess(input.projectId)))) return null
  return view
}

/**
 * S3: the ONE place a requested `system_kind` stamp is admitted, run BEFORE any IO. Absent (undefined /
 * null) → null, and the caller issues the pre-S3 INSERT byte-for-byte. Anything else must be a recognized
 * server-owned kind (`isSystemSheetKind`) or the call throws — an unknown or malformed kind never reaches
 * the table, so it can never mint a system identity the trust predicate would then honour.
 */
function resolveSheetSystemKindStamp(value: unknown, sheetId?: unknown): string | null {
  if (value === undefined || value === null) return null
  if (!isSystemSheetKind(value)) {
    throw new Error('unknown system kind')
  }
  // Fix round 1 (R12 / R8): the stock-preparation overview stamp is admitted ONLY on a host-derived sheet
  // id (`sheet_` + 24 hex). That is what lets every capability resolver skip the kind lookup for any other
  // id (stock-preparation-overview-contract.ts, part 3) — so it is enforced here, before any IO, rather
  // than assumed. `ensureObject` always derives the id, so a legitimate caller never trips it.
  if (value === STOCK_PREP_OVERVIEW_SHEET_KIND && !isStockPreparationOverviewSheetIdCandidate(sheetId)) {
    throw new Error('system kind not admitted for this sheet id')
  }
  return value as string
}

/**
 * Fix round 1 (R8c): a STAMPED ensure never adopts a sheet whose stored kind differs. ON CONFLICT DO
 * NOTHING leaves an existing row's kind untouched (P1-a), so without this an unstamped sheet that already
 * sat at the derived id would come back from `ensureSheet` and `ensureObject` would go on to write the
 * template's fields onto it — committed before any caller could look at the kind. Thrown here, inside the
 * provisioning transaction, BEFORE ensureFields: the whole ensure rolls back and nothing is written.
 */
function assertStampedSheetAdoptable(sheet: MultitableProvisioningSheet, systemKind: string | null): void {
  if (systemKind === null) return
  if (sheet.systemKind !== systemKind) throw new SheetSystemKindConflictError()
}

/**
 * The sheet INSERT shared by createSheet / ensureSheet. Without a stamp it is EXACTLY the statement both
 * issued before S3 (pinned by tests/unit/stock-preparation-overview-host.test.ts). With one, the kind rides
 * the same INSERT as $5 — and only the INSERT: ON CONFLICT DO NOTHING means an existing row's kind (NULL
 * or otherwise) is never rewritten (P1-a: no backfill, no laundering of an existing sheet into a system one).
 */
async function insertSheetRow(
  query: MultitableProvisioningQueryFn,
  input: EnsureSheetInput,
  baseId: string,
  systemKind: string | null,
) {
  await assertIncomingFieldReferences(query, input.sheetId, baseId)
  if (systemKind === null) {
    return query(
      `INSERT INTO meta_sheets (id, base_id, name, description)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (id) DO NOTHING`,
      [input.sheetId, baseId, input.name.trim(), input.description ?? null],
    )
  }
  return query(
    `INSERT INTO meta_sheets (id, base_id, name, description, system_kind)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (id) DO NOTHING`,
    [input.sheetId, baseId, input.name.trim(), input.description ?? null, systemKind],
  )
}

export async function createSheet(
  input: EnsureSheetInput,
): Promise<CreateSheetResult> {
  const query = input.query
  const systemKind = resolveSheetSystemKindStamp(input.systemKind, input.sheetId)
  const baseId = input.baseId ?? await ensureLegacyBase(query, input.access)
  if (input.baseId != null && !await isBaseInsideFence(query, baseId, input.access ?? {})) {
    return { created: false, sheet: null }
  }
  await fenceWriterEntry(query, input.sheetId)
  const insert = await insertSheetRow(query, input, baseId, systemKind)

  if ((insert.rowCount ?? 0) === 0) {
    return { created: false, sheet: null }
  }

  const sheet = await loadActiveSheet(query, input.sheetId)
  if (!sheet) {
    throw new Error(`Failed to create sheet: ${input.sheetId}`)
  }
  return { created: true, sheet }
}

export async function ensureSheet(
  input: EnsureSheetInput,
): Promise<MultitableProvisioningSheet> {
  const query = input.query
  const systemKind = resolveSheetSystemKindStamp(input.systemKind, input.sheetId)
  const baseId = input.baseId ?? await ensureLegacyBase(query, input.access)
  if (input.baseId != null && !await isBaseInsideFence(query, baseId, input.access ?? {})) {
    throw new MultitableBaseAdoptionError(baseId, 'missing')
  }

  await fenceWriterEntry(query, input.sheetId)
  await insertSheetRow(query, input, baseId, systemKind)

  const sheet = await loadActiveSheet(query, input.sheetId)
  if (!sheet || !await isSheetInsideFence(query, input.sheetId, input.access ?? {})) {
    throw new Error(`Failed to ensure sheet: ${input.sheetId}`)
  }
  assertStampedSheetAdoptable(sheet, systemKind)
  return sheet
}

/** The requested id is unavailable for creation on this sheet: a field of another sheet has it. */
export class MultitableFieldIdTakenError extends Error {
  readonly code = 'FIELD_ID_TAKEN' as const
  readonly fieldId: string
  readonly sheetId: string

  constructor(args: { fieldId: string; sheetId: string }) {
    super(`Field ${args.fieldId} could not be created on sheet ${args.sheetId}.`)
    this.name = 'MultitableFieldIdTakenError'
    this.fieldId = args.fieldId
    this.sheetId = args.sheetId
    Object.setPrototypeOf(this, MultitableFieldIdTakenError.prototype)
  }
}

const ensureFieldsLogger = new Logger('MultitableProvisioning')

export async function ensureFields(
  input: EnsureFieldsInput,
): Promise<MultitableProvisioningField[]> {
  const strict = isMultiOrgStrict()
  const fields = input.fields ?? []
  if (fields.length > 0) await fenceWriterEntry(input.query, input.sheetId)
  // P0-S S3 — destructive-reconcile guard, FAIL-CLOSED by default (Codex round 2).
  // Default 'refuse': an EXISTING field the descriptor would mutate aborts the whole
  // ensureFields/ensureObject call with a typed, values-free error. Additive evolution
  // (a field id that does not exist yet) and first installs are untouched. Only the exact
  // literal MULTITABLE_ENSURE_FIELDS_OVERWRITE_MODE=overwrite restores the pre-P0-S SQL
  // (and is then the ONLY mode that skips the per-field pre-read).
  const overwriteMode = input.overwriteMode ?? resolveEnsureFieldsOverwriteMode()
  // D21 field-row writer rule (authz-version-protocol.ts): in 'overwrite' / 'observe' mode the upsert below rewrites
  // an EXISTING field's property (ON CONFLICT DO UPDATE locks that row, then the meta_fields visibility trigger may take
  // the sheet version row), one field after another. Whether any of them trips the trigger depends on the stored rows,
  // so the sheet version row is taken once, unconditionally, before the first field row — and BEHIND the sheet row: the
  // INSERT of a NEW field takes FOR KEY SHARE on the meta_sheets row (FK meta_fields.sheet_id), and taken after the
  // version row that KEY SHARE waits on a grant route holding meta_sheets FOR UPDATE that wants the version row next
  // (a 40P01 cycle, verifier r1 F1). So: meta_sheets KEY SHARE -> version row -> field rows.
  // 'refuse' / 'preserve' take no version row: they rewrite an existing field only with the property their pre-read
  // found equal. That pre-read is unlocked, so a visibility change committed between it and the upsert is written over
  // under the field-row lock, and the trigger then takes the version row after that lock (a writer-vs-writer race of
  // the P0-S guard, older than D21; fenced writers serialize on the fence). Never a false ALLOW: the trigger still takes
  // the version row before that write commits, and the admission holder locks no field row.
  if (fields.length > 0 && (overwriteMode === 'overwrite' || overwriteMode === 'observe')) {
    await bumpSheetPermissionVersionBehindSheetRow(input.query, input.sheetId)
  }
  for (const [index, field] of fields.entries()) {
    const order = typeof field.order === 'number' ? field.order : index
    const nextProperty = JSON.stringify(buildFieldProperty(field))

    let conflictClause =
      `ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         type = EXCLUDED.type,
         property = EXCLUDED.property,
         "order" = EXCLUDED."order"${strict ? ' WHERE meta_fields.sheet_id = EXCLUDED.sheet_id' : ''}`

    let previous: { type: string; property: unknown } | undefined
    if (overwriteMode !== 'overwrite' || strict) {
      const existing = await input.query(
        `SELECT name, type, property, "order" FROM meta_fields WHERE id = $1 AND sheet_id = $2${strict ? ' FOR NO KEY UPDATE' : ''}`,
        [field.id, input.sheetId],
      )
      const row = (existing.rows as any[])[0]
      previous = row
      const stored = row
        ? { name: String(row.name), type: String(row.type), property: row.property, order: Number(row.order) }
        : null
      const incoming = {
        name: field.name.trim(),
        type: field.type,
        property: JSON.parse(nextProperty),
        order,
      }
      const diffKinds = diffFieldOverwriteKinds(stored, incoming)
      if (overwriteMode !== 'overwrite' && diffKinds.length > 0) {
        // values-free: field id + sheet id + diff KINDS only, never names/values.
        ensureFieldsLogger.warn(
          `ensureFields destructive-reconcile: field ${field.id} on sheet ${input.sheetId} would be overwritten in [${diffKinds.join(', ')}] (mode=${overwriteMode})`,
        )
        // 'refuse' (default) aborts the whole call — an existing object is never silently
        // reconciled. 'preserve' keeps the tenant's row untouched (add-only). 'observe'
        // still overwrites but has now surfaced the event for audit/metrics.
        //
        // Partial-application note: fields EARLIER in this loop may already be written when
        // the throw fires. Every one of them was classified 'create' or 'unchanged' (a diff
        // would have thrown at that field instead), so whatever landed is additive-only —
        // no tenant row was overwritten. The shipped plugin path (`ensureObjectInScope`,
        // index.ts) additionally runs the whole ensureObject inside one transaction, so the
        // refusal rolls those creates back too.
        if (overwriteMode === 'refuse') {
          throw new MultitableEnsureFieldsRefusedError({
            fieldId: field.id,
            sheetId: input.sheetId,
            diffKinds,
          })
        }
        if (overwriteMode === 'preserve') {
          if (strict) continue
          conflictClause = 'ON CONFLICT (id) DO NOTHING'
        }
      }
    }

    let formulaReferences: readonly FormulaReference[] | undefined
    if (strict) formulaReferences = await assertFieldReferences(input.query, input.sheetId, field.type, JSON.parse(nextProperty), { pending: fields, previous })
    await input.query(
      `INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)
       ${conflictClause}`,
      [
        field.id,
        input.sheetId,
        field.name.trim(),
        field.type,
        nextProperty,
        order,
      ],
    )
    if (strict) await replaceResolvedFormulaDependencies(input.query, input.sheetId, field.id, formulaReferences)
  }

  const ids = fields.map((field) => field.id)
  if (ids.length === 0) return []

  const result = await input.query(
    `SELECT id, sheet_id, name, type, property, "order"
     FROM meta_fields
     WHERE sheet_id = $1 AND id = ANY($2::text[])
     ORDER BY "order" ASC, id ASC`,
    [input.sheetId, ids],
  )
  if (strict) {
    // A conflicting id can leave an upsert with no row on this sheet, including in preserve mode.
    const present = new Set((result.rows as Array<{ id: string }>).map(row => row.id))
    const missing = ids.find(id => !present.has(id))
    if (missing !== undefined) throw new MultitableFieldIdTakenError({ fieldId: missing, sheetId: input.sheetId })
  }

  return (result.rows as any[]).map((row) => ({
    id: String(row.id),
    sheetId: String(row.sheet_id),
    name: String(row.name),
    type: String(row.type) as MultitableProvisioningFieldType,
    property: normalizeJson(row.property),
    order: Number(row.order ?? 0),
  }))
}

/**
 * `patchObjectFieldProperty`'s read of the field row, UNDER THE ROW LOCK. The patch merges onto what it read and writes
 * the whole property back, so without the lock a field write committed in between (PATCH /fields, another plugin
 * write, a config revert) would be reverted. With it, that write waits until this one commits and then sees it.
 * `FOR NO KEY UPDATE` is exactly the lock the UPDATE below takes (it never changes `id`), only taken one statement
 * earlier, so FK child inserts on the field (links, attachments, auto-number sequences; FOR KEY SHARE) never wait on it.
 * Single-row transaction (index.ts patchObjectFieldProperty): it never waits on another field row while holding this
 * one. Exported so the real-DB race cases hold on the production text.
 */
export const PATCH_OBJECT_FIELD_PROPERTY_READ_SQL =
  'SELECT id, sheet_id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 AND id = $2 FOR NO KEY UPDATE'

export async function patchObjectFieldProperty(
  input: PatchObjectFieldPropertyInput,
): Promise<MultitableProvisioningField & { propertyPatchSkipped?: true }> {
  const sheetId = getObjectSheetId(input.projectId, input.objectId)
  const physicalFieldId = getObjectFieldId(input.projectId, input.objectId, input.fieldId)
  await fenceWriterEntry(input.query, sheetId)
  // D21 field-row writer rule (authz-version-protocol.ts): the merged, sanitized property can trip the meta_fields
  // visibility trigger, and whether it does depends on the stored row this port reads only under the row lock just
  // below (a stored jsonb STRING is normalized into an object by the merge, for one). So the sheet version row is taken
  // unconditionally here, after the fence and before that lock — never by the trigger after it.
  await bumpSheetPermissionVersions(input.query, [sheetId])
  const existing = await input.query(PATCH_OBJECT_FIELD_PROPERTY_READ_SQL, [sheetId, physicalFieldId])
  const row = (existing.rows as any[])[0]
  if (!row) {
    throw new Error(`Provisioned field not found: ${input.objectId}.${input.fieldId}`)
  }

  const current = normalizeJson(row.property)
  // Compare the initialization snapshot only after locking the row. A saved list (even []) wins.
  if (input.expectedSelectProperty !== undefined &&
    (row.type !== 'select' || !isDeepStrictEqual(current, input.expectedSelectProperty))) {
    if (row.type !== 'select' || !Array.isArray(current.options)) {
      throw new Error('Select field changed during initialization. Retry the installation.')
    }
    return {
      id: physicalFieldId, sheetId, name: String(row.name), type: 'select',
      property: current, order: Number(row.order ?? 0), propertyPatchSkipped: true,
    }
  }
  const mergedProperty = mergeJsonObject(current, normalizeJson(input.propertyPatch))
  // Mirror the HTTP field-PATCH write: normalize the property through the same sanitizer (so
  // `rich` survives only as a strict `=== true`, junk is dropped) ...
  const fieldType = mapFieldType(String(row.type))
  const property = sanitizeFieldProperty(fieldType, mergedProperty)
  // ... AND apply the SAME backward-compat gate — a plugin must NOT be able to flip `rich` ON an
  // already-populated longText field (whose old plain values were never sanitized), which would
  // bypass the HTTP toggle gate and retroactively reinterpret raw text as HTML.
  await assertRichLongTextToggleAllowed({
    query: input.query,
    sheetId,
    fieldId: physicalFieldId,
    currentType: fieldType,
    currentProperty: normalizeJson(row.property),
    nextType: fieldType,
    nextProperty: property,
    makeError: (message) => new Error(message),
  })
  const serialized = JSON.stringify(property)
  const formulaReferences = isMultiOrgStrict()
    ? await assertFieldReferences(input.query, sheetId, fieldType, JSON.parse(serialized), { previous: row, requested: input.propertyPatch })
    : undefined
  const updated = await input.query(
    `UPDATE meta_fields
     SET property = $3::jsonb
     WHERE sheet_id = $1 AND id = $2
     RETURNING id, sheet_id, name, type, property, "order"`,
    [sheetId, physicalFieldId, serialized],
  )
  const updatedRow = (updated.rows as any[])[0]
  if (!updatedRow) {
    throw new Error(`Failed to patch provisioned field: ${input.objectId}.${input.fieldId}`)
  }
  if (formulaReferences) await replaceResolvedFormulaDependencies(input.query, sheetId, physicalFieldId, formulaReferences)
  return {
    id: String(updatedRow.id),
    sheetId: String(updatedRow.sheet_id),
    name: String(updatedRow.name),
    type: String(updatedRow.type) as MultitableProvisioningFieldType,
    property: normalizeJson(updatedRow.property),
    order: Number(updatedRow.order ?? 0),
  }
}

export type GetObjectFieldInput = {
  query: MultitableProvisioningQueryFn
  projectId: string
  objectId: string
  fieldId: string
}

// FOS-2b-pre: read-only getter for a provisioned field's CURRENT property (including a select field's
// `options`). SELECT only — no write, no sanitize/merge. Returns null when the field does not exist
// (caller decides). Mirrors the read half of patchObjectFieldProperty; field-option-sync merge modes
// (append / disable_missing / keep_existing) read current options through this before patching.
export async function getObjectField(
  input: GetObjectFieldInput,
): Promise<MultitableProvisioningField | null> {
  const sheetId = getObjectSheetId(input.projectId, input.objectId)
  const physicalFieldId = getObjectFieldId(input.projectId, input.objectId, input.fieldId)
  const existing = await input.query(
    `SELECT id, sheet_id, name, type, property, "order"
     FROM meta_fields
     WHERE sheet_id = $1 AND id = $2`,
    [sheetId, physicalFieldId],
  )
  const row = (existing.rows as any[])[0]
  if (!row) return null
  return {
    id: String(row.id),
    sheetId: String(row.sheet_id),
    name: String(row.name),
    type: String(row.type) as MultitableProvisioningFieldType,
    property: normalizeJson(row.property),
    order: Number(row.order ?? 0),
  }
}

export async function ensureView(
  input: EnsureViewInput,
): Promise<MultitableProvisioningView> {
  const descriptor = input.descriptor
  const viewId = getObjectViewId(input.projectId, descriptor.objectId, descriptor.id)
  if (isMultiOrgStrict() && !await isSheetInsideFence(input.query, input.sheetId, pluginProjectAccess(input.projectId))) {
    throw new Error(`Failed to ensure view: ${descriptor.id}`)
  }
  await fenceWriterEntry(input.query, input.sheetId)
  const config = JSON.stringify(normalizeJson(descriptor.config))
  const strict = isMultiOrgStrict()
  if (strict) await assertFormSharePrincipals(input.query, input.sheetId, JSON.parse(config), { viewId })
  // A plugin may name fields as its own description does (`status`). An id nobody has may stay, a foreign one may not.
  await assertConfigReferences(input.query, input.sheetId, descriptor, descriptor)
  // The conflict target must still belong to the sheet whose sharing list was checked.
  const guard = strict ? ' WHERE meta_views.sheet_id = EXCLUDED.sheet_id' : ''
  await input.query(
    `INSERT INTO meta_views (id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb)
     ON CONFLICT (id) DO ${descriptor.config?.stockPreparationCustomerPack ? 'NOTHING' : `UPDATE SET
       name = EXCLUDED.name,
       type = EXCLUDED.type,
       filter_info = EXCLUDED.filter_info,
       sort_info = EXCLUDED.sort_info,
       group_info = EXCLUDED.group_info,
       hidden_field_ids = EXCLUDED.hidden_field_ids,
       config = EXCLUDED.config${guard}`}`,
    [
      viewId,
      input.sheetId,
      descriptor.name.trim(),
      descriptor.type || 'grid',
      JSON.stringify(normalizeJson(descriptor.filterInfo)),
      JSON.stringify(normalizeJson(descriptor.sortInfo)),
      JSON.stringify(normalizeJson(descriptor.groupInfo)),
      JSON.stringify(Array.isArray(descriptor.hiddenFieldIds) ? descriptor.hiddenFieldIds : []),
      config,
    ],
  )

  const view = await loadActiveView(input.query, viewId)
  if (!view || (isMultiOrgStrict() && view.sheetId !== input.sheetId)) {
    throw new Error(`Failed to ensure view: ${descriptor.id}`)
  }
  return view
}

export async function createView(
  input: CreateViewInput,
): Promise<CreateViewResult> {
  await fenceWriterEntry(input.query, input.sheetId)
  const config = JSON.stringify(normalizeJson(input.config))
  if (isMultiOrgStrict()) await assertFormSharePrincipals(input.query, input.sheetId, JSON.parse(config))
  await assertConfigReferences(input.query, input.sheetId, input)
  const insert = await input.query(
    `INSERT INTO meta_views (id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config, created_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, now() + (COALESCE($10::int, 0) * interval '1 microsecond'))
     ON CONFLICT (id) DO NOTHING`,
    [
      input.viewId,
      input.sheetId,
      input.name.trim(),
      input.type || 'grid',
      JSON.stringify(normalizeJson(input.filterInfo)),
      JSON.stringify(normalizeJson(input.sortInfo)),
      JSON.stringify(normalizeJson(input.groupInfo)),
      JSON.stringify(Array.isArray(input.hiddenFieldIds) ? input.hiddenFieldIds : []),
      config,
      input.createdAtOffsetMicros ?? null,
    ],
  )

  if ((insert.rowCount ?? 0) === 0) {
    return { created: false, view: null }
  }

  const view = await loadActiveView(input.query, input.viewId)
  if (!view) {
    throw new Error(`Failed to create view: ${input.viewId}`)
  }
  return { created: true, view }
}

// DEFAULT-VIEW primitive. A multitable base renders each sheet's default view, so a
// sheet with ZERO views cannot be opened — and one unopenable sheet blocks the whole
// base. Provisioning creates a sheet and its fields; nothing created a view, which is
// why the first real deployment had to have three grid views inserted by hand.
//
// The guarantee this primitive is shaped around: a sheet that already has ANY view is
// left COMPLETELY alone. Not merged, not renamed, not reordered, not added to — a pack
// that created role views owns that sheet's view list, and this must never append a
// fourth. That is why this is NOT `ensureView` (INSERT ... ON CONFLICT DO UPDATE by a
// deterministic id, which WOULD append next to pack-created views): the decision is
// taken on the sheet's view COUNT, and the write happens only from zero. Existing view
// rows are CONSTRUCTIVELY untouchable — there is no UPDATE and no DELETE statement in
// this function body, and the single INSERT is ON CONFLICT DO NOTHING (via createView),
// so two concurrent ensures cannot produce two views either.
//
// Additive and idempotent: a re-ensure on a sheet this created a view for sees count 1
// and writes nothing. Returns values-free evidence (an id and counts only).
export const DEFAULT_OBJECT_VIEW_LOGICAL_ID = 'default'

export async function ensureObjectDefaultView(
  input: EnsureObjectDefaultViewInput,
): Promise<EnsureObjectDefaultViewResult> {
  const sheetId = getObjectSheetId(input.projectId, input.objectId)
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name) {
    throw new Error('ensureObjectDefaultView requires a non-empty view name')
  }
  const counted = await input.query(
    `SELECT count(*)::int AS view_count
     FROM meta_views
     WHERE sheet_id = $1`,
    [sheetId],
  )
  const countRow = (counted.rows as any[])[0]
  const existingViewCount = Number(countRow?.view_count ?? 0)
  if (existingViewCount > 0) {
    return { created: false, viewId: null, existingViewCount }
  }

  const sheet = await loadActiveSheet(input.query, sheetId)
  if (!sheet) {
    throw new Error(`Cannot ensure a default view for a missing sheet: ${sheetId}`)
  }

  const viewId = getObjectViewId(input.projectId, input.objectId, DEFAULT_OBJECT_VIEW_LOGICAL_ID)
  const result = await createView({
    query: input.query,
    viewId,
    sheetId,
    name,
    type: input.type || 'grid',
  })
  return {
    created: result.created,
    viewId: result.created ? viewId : null,
    existingViewCount: 0,
  }
}

export type EnsureMissingObjectFieldsInput = {
  query: MultitableProvisioningQueryFn
  projectId: string
  objectId: string
  fields: MultitableProvisioningFieldDescriptor[]
}

export type EnsureMissingObjectFieldsResult = {
  addedFieldIds: string[]
  skippedExistingFieldIds: string[]
}

// ADDITIVE-ONLY field primitive (general-prep W2 template-evolution rung). Unlike
// `ensureFields` (INSERT ... ON CONFLICT DO UPDATE — it overwrites name/type/property/
// order, which would destroy option-sync-written options and tenant renames on an
// already-provisioned table), this uses ON CONFLICT (id) DO NOTHING — the createView
// precedent. Existing field rows are CONSTRUCTIVELY untouchable: there is no UPDATE and
// no DELETE statement in this function body, so "add-only, never mutate, never drop" is
// guaranteed by the statement set itself, not by convention. Returns values-free evidence
// (field ids + counts only). Physical ids are computed exactly as ensureObject does, so a
// later template field lands on the same stable id an `ensure` would have used.
export async function ensureMissingObjectFields(
  input: EnsureMissingObjectFieldsInput,
): Promise<EnsureMissingObjectFieldsResult> {
  const sheetId = getObjectSheetId(input.projectId, input.objectId)
  const addedFieldIds: string[] = []
  const skippedExistingFieldIds: string[] = []
  const fields = input.fields ?? []
  if (fields.length > 0) await fenceWriterEntry(input.query, sheetId)
  const planned = isMultiOrgStrict()
    ? fields.map(field => ({ ...field, id: getObjectFieldId(input.projectId, input.objectId, field.id) }))
    : []
  const present = new Set<string>()
  if (planned.length > 0) {
    const found = await input.query(
      'SELECT id FROM meta_fields WHERE sheet_id = $1 AND id = ANY($2::text[])',
      [sheetId, planned.map(field => field.id)],
    )
    for (const row of found.rows as Array<{ id: string }>) present.add(row.id)
  }
  const pending = planned.filter(field => !present.has(field.id))
  for (const [index, field] of fields.entries()) {
    const physicalId = stableMetaId('fld', input.projectId, input.objectId, field.id)
    if (present.has(physicalId)) {
      skippedExistingFieldIds.push(physicalId)
      continue
    }
    const order = typeof field.order === 'number' ? field.order : index
    const property = JSON.stringify(buildFieldProperty(field))
    const formulaReferences = isMultiOrgStrict()
      ? await assertFieldReferences(input.query, sheetId, field.type, JSON.parse(property), { pending })
      : undefined
    const res = await input.query(
      `INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)
       ON CONFLICT (id) DO NOTHING`,
      [
        physicalId,
        sheetId,
        field.name.trim(),
        field.type,
        property,
        order,
      ],
    )
    if ((res.rowCount ?? 0) > 0) {
      addedFieldIds.push(physicalId)
      if (formulaReferences) await insertResolvedFormulaDependencies(input.query, sheetId, physicalId, formulaReferences)
    } else {
      // A previous field in this batch may already reference the id as a local field.
      if (planned.length) {
        const local = await input.query('SELECT id FROM meta_fields WHERE id = $1 AND sheet_id = $2', [physicalId, sheetId])
        if (!local.rows.length) throw new CrossOrgReferenceError()
      }
      skippedExistingFieldIds.push(physicalId)
    }
  }
  return { addedFieldIds, skippedExistingFieldIds }
}

export type ResolveExistingObjectFieldIdsInput = {
  query: MultitableProvisioningQueryFn
  projectId: string
  objectId: string
  fieldIds: string[]
}

// DB-BACKED field existence (general-prep W2). `resolveObjectFieldIds` only COMPUTES
// stable ids (it maps every requested logical id, whether or not the row exists), so
// it can never tell a repair which fields are genuinely missing. This one queries
// meta_fields and returns {logicalId: physicalId} ONLY for fields that physically
// exist — so `missingLogicalFields(template, resolved)` returns the truly-missing set.
export async function resolveExistingObjectFieldIds(
  input: ResolveExistingObjectFieldIdsInput,
): Promise<Record<string, string>> {
  const sheetId = getObjectSheetId(input.projectId, input.objectId)
  const pairs = (input.fieldIds ?? []).map((logical) => ({
    logical,
    physical: stableMetaId('fld', input.projectId, input.objectId, logical),
  }))
  const out: Record<string, string> = {}
  if (pairs.length === 0) return out
  const res = await input.query(
    `SELECT id FROM meta_fields WHERE sheet_id = $1 AND id = ANY($2::text[])`,
    [sheetId, pairs.map((pair) => pair.physical)],
  )
  const present = new Set((res.rows as { id: unknown }[]).map((row) => String(row.id)))
  for (const pair of pairs) {
    if (present.has(pair.physical)) out[pair.logical] = pair.physical
  }
  return out
}

export type ReadObjectMaxFieldOrderInput = {
  query: MultitableProvisioningQueryFn
  projectId: string
  objectId: string
}

// The largest meta_fields."order" over EVERY field row of the object's sheet — template columns, tenant
// `ext_` columns, the pull-batch band, and columns a person created through POST /fields (whose ids are not
// derivable from a logical id, so no logical-id read can see them). `null` for a sheet with no field row.
// VALUES-FREE: one integer, never an id, a name or a property.
//
// Y7 review MEDIUM-2: an additive repair that appends template columns reads this INSIDE its repair
// transaction and places them at max + 1 + i, so they land after every existing column instead of
// colliding with a right-side band on (order, id). The canonical per-sheet writer fence is taken FIRST
// (`fenceWriterEntry`, the same entry `ensureMissingObjectFields` and POST/PATCH /fields take), so with the
// fence enabled a concurrent field create either committed before this read or waits for this transaction.
// With the fence flag off nothing serializes the read against a concurrent field create; the worst case is
// an order tie with that column (layout only — the additive write itself is unchanged).
export async function readObjectMaxFieldOrder(
  input: ReadObjectMaxFieldOrderInput,
): Promise<number | null> {
  const sheetId = getObjectSheetId(input.projectId, input.objectId)
  await fenceWriterEntry(input.query, sheetId)
  const res = await input.query(
    `SELECT MAX("order") AS max_order FROM meta_fields WHERE sheet_id = $1`,
    [sheetId],
  )
  const raw = (res.rows[0] as { max_order?: unknown } | undefined)?.max_order
  if (raw === null || raw === undefined) return null
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) {
    throw new Error('meta_fields max order is not a safe integer')
  }
  return value
}

export type ReadObjectFieldsContentInput = {
  query: MultitableProvisioningQueryFn
  projectId: string
  objectId: string
  fieldIds: string[]
}

// DB-backed field CONTENT (general-prep W2 REPAIR_MUTATED_EXISTING_FIELD snapshot):
// {logicalId: {name, type, property}} for fields that physically exist. Repair reads
// this before and after the additive write and asserts existing fields are byte-for-byte
// unchanged — a runtime positive control on top of the DO-NOTHING primitive.
export async function readObjectFieldsContent(
  input: ReadObjectFieldsContentInput,
): Promise<Record<string, { name: string; type: string; property: Record<string, unknown>; order: number }>> {
  const sheetId = getObjectSheetId(input.projectId, input.objectId)
  const pairs = (input.fieldIds ?? []).map((logical) => ({
    logical,
    physical: stableMetaId('fld', input.projectId, input.objectId, logical),
  }))
  const out: Record<string, { name: string; type: string; property: Record<string, unknown>; order: number }> = {}
  if (pairs.length === 0) return out
  // Snapshot the full column IDENTITY of an existing field: name/type/property AND
  // `order` (the only other mutable, schema-affecting column). This is the before/after
  // positive control behind assertNoExistingFieldMutated — it must cover every column a
  // renumbering write could touch, so the "never touch a pre-existing column" contract is
  // literally true even if the wired write primitive later stops being append-only.
  // `updated_at` is intentionally excluded: it is a housekeeping timestamp, not column
  // identity, and would false-positive on any legitimate re-touch.
  const res = await input.query(
    `SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 AND id = ANY($2::text[])`,
    [sheetId, pairs.map((pair) => pair.physical)],
  )
  const byPhysical = new Map(
    (res.rows as { id: unknown; name: unknown; type: unknown; property: unknown; order: unknown }[]).map((row) => [
      String(row.id),
      { name: String(row.name), type: String(row.type), property: normalizeJson(row.property), order: Number(row.order) },
    ]),
  )
  for (const pair of pairs) {
    const content = byPhysical.get(pair.physical)
    if (content) out[pair.logical] = content
  }
  return out
}

// W2/P2-3: build the atomic-repair tx surface — binds ALL FOUR provisioning methods a repair
// needs to the SAME `query`. This is the SINGLE place that wiring lives, so index.ts's
// runObjectFieldsRepairTransaction and the real-DB test both use it: a divergence (one method
// escaping to a different connection, breaking atomicity) is impossible to introduce per-method,
// and the shipped binding is exercised by the real-DB rollback test — closing the runner-vs-prod
// gap (a hand-mirrored test runner would have left the shipped surface unverified).
export function buildObjectFieldsRepairSurface(
  query: MultitableProvisioningQueryFn,
): MultitableRepairTransactionSurface {
  return {
    findObjectSheet: ({ projectId, objectId }) => findObjectSheet(query, projectId, objectId),
    resolveExistingObjectFieldIds: ({ projectId, objectId, fieldIds }) =>
      resolveExistingObjectFieldIds({ query, projectId, objectId, fieldIds }),
    readObjectFieldsContent: ({ projectId, objectId, fieldIds }) =>
      readObjectFieldsContent({ query, projectId, objectId, fieldIds }),
    ensureMissingObjectFields: ({ projectId, objectId, fields }) =>
      ensureMissingObjectFields({ query, projectId, objectId, fields }),
    readObjectMaxFieldOrder: ({ projectId, objectId }) =>
      readObjectMaxFieldOrder({ query, projectId, objectId }),
  }
}

// W2/P2-3: the atomic-repair GLUE, extracted so it is unit-testable independently of the
// MetaSheetServer/poolManager bootstrap. `withTxQuery` is the caller's transaction runner —
// it must invoke `run` exactly once with a SINGLE tx-bound query and roll back if `run`
// throws. This function builds the repair surface from that one query and hands it to `fn`;
// a throw from `fn` (a verify failure) propagates straight out so the caller's transaction
// rolls back. index.ts wires `withTxQuery` to poolManager.get().transaction, so the shipped
// runner IS this tested function over the (independently-correct) transaction primitive —
// closing the runner-vs-prod gap the review flagged (P3): a rework that split the write and
// verify into two transactions, or swallowed the throw, is caught by this function's tests.
export async function runObjectFieldsRepairTransactionWith<T>(
  withTxQuery: <R>(run: (query: MultitableProvisioningQueryFn) => Promise<R>) => Promise<R>,
  fn: (surface: MultitableRepairTransactionSurface) => Promise<T>,
): Promise<T> {
  return withTxQuery((txQuery) => fn(buildObjectFieldsRepairSurface(txQuery)))
}

export async function ensureObject(
  input: EnsureObjectInput,
): Promise<{
  baseId: string
  sheet: MultitableProvisioningSheet
  fields: MultitableProvisioningField[]
}> {
  // S3: refuse an unknown stamp before the legacy-base INSERT, and forward the checked value.
  const sheetId = getObjectSheetId(input.projectId, input.descriptor.id)
  const systemKind = resolveSheetSystemKindStamp(input.systemKind, sheetId)
  const access = pluginProjectAccess(input.projectId)
  const baseId = input.baseId ?? await ensureLegacyBase(input.query, access)
  const sheet = await ensureSheet({
    query: input.query,
    access,
    sheetId,
    baseId,
    name: input.descriptor.name,
    description: input.descriptor.description ?? null,
    systemKind,
  })

  const fields = await ensureFields({
    query: input.query,
    sheetId,
    overwriteMode: input.overwriteMode,
    fields: (input.descriptor.fields ?? []).map((field) => ({
      ...field,
      id: stableMetaId('fld', input.projectId, input.descriptor.id, field.id),
    })),
  })

  return {
    baseId,
    sheet,
    fields,
  }
}
