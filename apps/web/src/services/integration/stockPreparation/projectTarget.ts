// 一个项目一张备料表 — the web half of S2 (ADR adr-stock-prep-project-sheets-20261008 §4 / §7;
// register R-36). The S1 routes (R-35) it calls:
//
//   GET  /api/integration/stock-preparation/projects/:projectNo/target   OPERATE
//   POST /api/integration/stock-preparation/projects/:projectNo/target   PULL (201 created / 200 replay)
//   GET  /api/integration/stock-preparation/project-targets              OPERATE
//   POST /api/integration/stock-preparation/projects/:projectNo/target/archive   PULL (S4, R-38)
//   POST /api/integration/stock-preparation/projects/:projectNo/target/restore   PULL (S4, R-38)
//   GET  /api/integration/stock-preparation/projects/:projectNo/target/project-fields   OPERATE (S3, R-37)
//   PATCH /api/integration/stock-preparation/projects/:projectNo/target/project-fields  OPERATE (S3, R-37)
//   POST /api/integration/stock-preparation/project-overview/refresh                    OPERATE (S3, R-37)
//   POST /api/integration/stock-preparation/project-overview/ensure                     PULL (S3 fix round 1)
//
// All nine answer 404 STOCK_PREPARATION_PROJECT_SHEETS_DISABLED while the server's default-OFF
// switch is off. The shared-sheet path uses the original four-step pull. A 409 PROJECT_ABSENT
// before the PLM read lets a puller check whether this particular number was deleted and recreate it.
//
// THE FLOW (`runStockPreparationProjectPull`), and the one ordering rule it exists to keep:
//
//   probe the sheet ─┬─ disabled (switch off, 404) ─────────────────────────▶ the old four-step run
//                    ├─ unreadable (anything else) ────────────────────────▶ STOP, say so, offer 重试
//                    ├─ absent  ─ (pull tier?) ─ check PLM ─ CREATE ─▶ preview ─ confirm ─ write
//                    ├─ active  ─ (pull tier?) ─ confirm 「重新拉取」 ──────▶ the old four-step run
//                    └─ archived ──────────────────────────────────────────▶ stop; a puller may
//                                    「恢复并重新拉取」 (S4): type the number → RESTORE → run again
//
//   The pull-specific create checks the bound PLM source before provisioning. The normal preview
//   still runs against the registered sheet and requires confirmation before writing material rows.
//
// ARCHIVE / RESTORE (S4, ADR §6, register R-38) — `changeStockPreparationProjectTargetLifecycle`. 归档
// 代替删除 (Q2): archiving changes the server's registry row only; the sheet, its rows and its grants
// stay. The operator TYPES the project number shown on the page; nothing is sent until it matches
// (`stockPrepProjectNumbersMatch`), and the server compares it again (400
// STOCK_PREPARATION_PROJECT_CONFIRM_MISMATCH). Pull tier only; anyone else is told whom to ask.
//
// THE SERVER STAYS AUTHORITATIVE. `canPull` (workbenchAccess.canRunStockPrepProjectSync) and `may.*`
// only decide what this page OFFERS; every route re-checks its own gate. A probe that could not be
// read for any reason other than the switch-off 404 STOPS the run (S2 fix round 1): falling back to
// the old flow would pull on a guess about which sheet the project has.
//
// REPAIR (S2 fix round 1). A project sheet that lost — or never got — the customer's extension
// columns answers its dry run 422 TARGET_SCHEMA_INCOMPLETE. `stockPrepProjectSheetRepairAffordance`
// offers a puller 「修复项目表（重装客户包）」: the create route's 200 replay re-installs the pack
// (server-side heal), then the four steps run again.
//
// PROJECT-LEVEL COLUMNS AND THE OVERVIEW (S3, ADR §5 O2(a) / Q5, register R-37). Three texts per
// project — 负责人 / 备注 / 计划完成 — read and written through their own pair of routes, and a refresh
// of the host-read-only overview sheet. The PATCH body is the server's CLOSED whitelist and carries
// ONLY the keys the operator changed, their originals in `expected` and the registration version. A 422 names the FIELD
// (`details.field`, clamped to the whitelist here) and never echoes the value.
//
// VALUES-FREE: states, handles, counts and clamped codes. The business strings are the project
// number the OPERATOR typed, which is sent in the path and checked against the pending-view target echo, and —
// on the S3 fields routes only — the three project-level texts the operator reads and edits.
import { readAuthSessionSignature } from '../../../composables/authPrincipal'
import type { MetaField, MetaView } from '../../../multitable/types'
import { apiFetch } from '../../../utils/api'
import { readStockPrepBrowserScope } from '../../../utils/stockPrepBrowserScope'
import { isStockPreparationDispatchLocatorHandle } from './bomSnapshotDiff'
import { captureStockPrepSession, readPrivatePage } from './privateRead'
import { buildQueryString, type IntegrationApiEnvelope, type IntegrationScope } from '../workbench'
import {
  clampErrorCode,
  isIncompletePageRefusal,
  STOCK_PREP_READ_PAGE_INCOMPLETE_CODE,
  type StockPreparationProjectSyncHooks,
  type StockPreparationProjectSyncReport,
  type StockPreparationWriteAnswer,
  type StockPreparationWriteNotes,
} from './projectSync'
import type { StockPrepPullBatchPreview } from './pullBatch'

// ---------------------------------------------------------------------------
// vocabulary
// ---------------------------------------------------------------------------

export const STOCK_PREP_PROJECT_TARGET_STATUSES = Object.freeze(['absent', 'active', 'archived'] as const)
export type StockPrepProjectTargetStatus = (typeof STOCK_PREP_PROJECT_TARGET_STATUSES)[number]

// G1 field defect (R67): `failed` — an apply whose target refused rows (the registry stamps it with the
// dominant row error code instead of `applied`). Mirrors the plugin's closed PROJECT_TARGET_PULL_OUTCOMES;
// the plugin suite pins the two lists set-equal, so a value the server stamps is never clamped to null here.
export const STOCK_PREP_PROJECT_TARGET_PULL_OUTCOMES = Object.freeze(['applied', 'previewed', 'refused', 'failed'] as const)
export type StockPrepProjectTargetPullOutcome = (typeof STOCK_PREP_PROJECT_TARGET_PULL_OUTCOMES)[number]

/** The switch-off answer of all three routes. A deployment setting, not a fault. */
export const STOCK_PREP_PROJECT_SHEETS_DISABLED_CODE = 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED'
/** A race partner registered the same project a moment ago — the same sheet; carry on. */
export const STOCK_PREP_PROJECT_TARGET_EXISTS_CODE = 'STOCK_PREPARATION_PROJECT_TARGET_EXISTS'

/**
 * The refusal codes the project-sheet flow can meet, each with its own plain-language row in
 * plainLanguage.ts `STOCK_PREP_ERROR_PLAIN` (StockPreparationProjectTarget.spec.ts pins that every
 * one resolves to a SPECIFIC sentence, never the generic one).
 */
export const STOCK_PREP_PROJECT_TARGET_ERROR_CODES: readonly string[] = Object.freeze([
  STOCK_PREP_PROJECT_SHEETS_DISABLED_CODE,
  'STOCK_PREPARATION_PROJECT_ABSENT',
  'STOCK_PREPARATION_PROJECT_ARCHIVED',
  'STOCK_PREPARATION_PLM_PROJECT_NOT_FOUND',
  'STOCK_PREPARATION_PLM_PROJECT_EMPTY',
  'STOCK_PREPARATION_PLM_PROJECT_INCOMPLETE',
  STOCK_PREP_READ_PAGE_INCOMPLETE_CODE,
  'STOCK_PREPARATION_PLM_PROJECT_CHECK_DENIED',
  'STOCK_PREPARATION_PLM_PROJECT_CHECK_FAILED',
  'STOCK_PREPARATION_PLM_PROJECT_CHECK_SLOW',
  'STOCK_PREPARATION_PROJECT_TARGET_LIMIT',
  STOCK_PREP_PROJECT_TARGET_EXISTS_CODE,
  'STOCK_PREPARATION_PROJECT_NO_REQUIRED',
  'STOCK_PREPARATION_PROJECT_TARGET_PACK_INCOMPLETE',
  'STOCK_PREPARATION_PROJECT_TARGET_PACK_INSTALL_FAILED',
  'STOCK_PREPARATION_PROJECT_TARGET_TENANT_CLAIM_REQUIRED',
  'STOCK_PREPARATION_PROJECT_TARGET_PACK_TARGET_INVALID',
  'STOCK_PREPARATION_JOB_TARGET_STALE',
  'TABLE_ACTION_TARGET_TENANT_MISMATCH',
  'TABLE_ACTION_TARGET_OWNER_UNKNOWN',
  // S4 (R-38): the archive / restore refusals.
  'STOCK_PREPARATION_PROJECT_ALREADY_ARCHIVED',
  'STOCK_PREPARATION_PROJECT_NOT_ARCHIVED',
  'STOCK_PREPARATION_PROJECT_CONFIRM_MISMATCH',
  'STOCK_PREPARATION_PROJECT_TARGET_REPLACED',
  'STOCK_PREPARATION_PROJECT_RELOAD_REQUIRED',
  // S3 (R-37): the project-fields and overview-refresh refusals.
  'STOCK_PREPARATION_PROJECT_FIELDS_INVALID',
  'STOCK_PREPARATION_PROJECT_FIELDS_CONFLICT',
  'STOCK_PREPARATION_PROJECT_OVERVIEW_NOT_STAMPED',
  'STOCK_PREPARATION_PROJECT_OVERVIEW_SCHEMA_INCOMPLETE',
  'STOCK_PREPARATION_PROJECT_OVERVIEW_PROVISIONING_UNAVAILABLE',
  // S3 fix round 1 (R-37): the refresh before any overview exists (only a puller creates it), an older
  // host / database that cannot stamp it read-only, and the S3 routes' one values-free 500.
  'STOCK_PREPARATION_PROJECT_OVERVIEW_ABSENT',
  'STOCK_PREPARATION_PROJECT_OVERVIEW_HOST_UNSUPPORTED',
  'STOCK_PREPARATION_PROJECT_ROUTE_FAILED',
  // S3 fix round 2 (F4; R-37): another update of the tenant's overview is running — the refresh did nothing
  // and did not wait for it.
  'STOCK_PREPARATION_PROJECT_OVERVIEW_BUSY',
  // S3 follow-up C (R-37): the refresh wrote what it could but some projects failed; they stay marked for the
  // next update and the overview is NOT current.
  'STOCK_PREPARATION_PROJECT_OVERVIEW_REFRESH_INCOMPLETE',
  // 2026-10-10 audit: the project-target routes' (list / get / create / archive / restore) one values-free 500.
  'STOCK_PREPARATION_ROUTE_FAILED',
  // 备料分批拉取第一期 step 4 PR-7b (PR-7 review: codes still on the generic sentence): a malformed project number,
  // the registry's scope refusal, an unwired registry and the PLM column-lock read on a sheet that is not one.
  'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID',
  'STOCK_PREPARATION_PROJECT_TARGET_SCOPE_INVALID',
  'STOCK_PREPARATION_PROJECT_TARGET_STORE_UNAVAILABLE',
  'STOCK_PREPARATION_PROJECT_TARGET_PLM_LOCK_OBJECT_REFUSED',
])

/**
 * S3 (ADR §5 O2(a)): the three project-level columns — the server's CLOSED whitelist, in its order.
 * The same keys apply to the edits and to their originals.
 */
export const STOCK_PREP_PROJECT_FIELD_KEYS = Object.freeze(['responsibleLabel', 'note', 'plannedFinishOn'] as const)
export type StockPrepProjectFieldKey = (typeof STOCK_PREP_PROJECT_FIELD_KEYS)[number]

/** The server's length caps (the date is a calendar day, not free text). Used for `maxlength` only — the server re-checks. */
export const STOCK_PREP_PROJECT_FIELD_TEXT_LIMITS: Readonly<Record<'responsibleLabel' | 'note', number>> = Object.freeze({
  responsibleLabel: 80,
  note: 500,
})

export interface StockPrepProjectFields {
  responsibleLabel: string | null
  note: string | null
  /** A calendar day `YYYY-MM-DD`, or null. */
  plannedFinishOn: string | null
}

/** GET …/target/project-fields — the sheet state, the three texts (null while absent), and `may.update`. */
export interface StockPrepProjectFieldsState {
  status: StockPrepProjectTargetStatus
  registrationVersion: string | null
  fields: StockPrepProjectFields | null
  updatedAt: string | null
  /** True only while the sheet is ACTIVE. Advisory — the PATCH re-checks. */
  may: { update: boolean }
}

/** PATCH …/target/project-fields — the row after the write, and which keys the server changed. */
export interface StockPrepProjectFieldsSaved {
  status: StockPrepProjectTargetStatus
  fields: StockPrepProjectFields
  updatedAt: string | null
  changed: StockPrepProjectFieldKey[]
}

/** Only the keys being changed; `null` (or an empty string) clears a field. */
export type StockPrepProjectFieldsPatch = Partial<Record<StockPrepProjectFieldKey, string | null>>

/**
 * Why there is (or is not) an overview handle (S3 fix round 1, R8b): `ready` = the host reports the
 * STAMPED, read-only overview; `absent` = not created yet (a puller creates it); `not_stamped` = a sheet the
 * server refuses sits at its id; `unavailable` = an older host or the lookup failed.
 */
export type StockPrepProjectOverviewStatus = 'ready' | 'absent' | 'not_stamped' | 'unavailable'
const STOCK_PREP_PROJECT_OVERVIEW_STATUSES: readonly StockPrepProjectOverviewStatus[] = Object.freeze(['ready', 'absent', 'not_stamped', 'unavailable'])

/** The overview sheet's deep-link handles, as the registry list carries them. Null handles unless `status` is `ready`. */
export interface StockPrepProjectOverviewHandles {
  status: StockPrepProjectOverviewStatus
  sheetId: string | null
  activeViewId: string | null
  archivedViewId: string | null
}

/** POST …/project-overview/refresh that RAN (`fresh: true`) — handles, counts and booleans only. */
export interface StockPrepProjectOverviewRefreshResult {
  fresh: true
  sheetId: string
  activeViewId: string | null
  archivedViewId: string | null
  projectCount: number
  countedCount: number | null
  unreadableCount: number | null
  boundedCount: number | null
  rowsCreated: number | null
  rowsUpdated: number | null
  rowsUnchanged: number | null
  rowsRemovedDuplicate: number | null
  rowsRemovedOrphan: number | null
  truncated: boolean
  ledgerReady: boolean | null
  countsAt: string
}

/** POST …/project-overview/refresh inside the server's cooldown (`fresh: false`): nothing was done. */
export interface StockPrepProjectOverviewRefreshCooled {
  fresh: false
  cooldownSeconds: number
  retryAfterSeconds: number
  /**
   * S3 follow-ups 2 (item 1): present (and only ever `true`) when the cooldown follows a refresh that could not write
   * every project (503 REFRESH_INCOMPLETE) — the overview is NOT current, and the page must not say it is.
   */
  incomplete?: true
}

/** POST …/project-overview/ensure (PULL) — the overview's handles and what its G1 READ grant did. */
export interface StockPrepProjectOverviewEnsureResult {
  sheetId: string
  created: boolean
  activeViewId: string | null
  archivedViewId: string | null
  grant: { attempted: boolean; skipped: string | null; roleCount: number; granted: number; alreadyGranted: number }
}

export interface StockPrepProjectTargetState {
  status: StockPrepProjectTargetStatus
  /** The registration changes on recreation even when the sheet id is reused. Older servers omit it. */
  targetId?: string | null
  /** Deep-link handles (ids, never values). Null while absent. */
  sheetId: string | null
  viewId: string | null
  todoViewId: string | null
  /** Counted in THIS project's sheet, bounded; null when the server could not count. */
  rowCount: number | null
  activeRowCount: number | null
  rowCountBounded: boolean | null
  lastPulledAt: string | null
  lastPullOutcome: StockPrepProjectTargetPullOutcome | null
  /** The last pull's clamped code, or null. Optional: an older server does not send it. */
  lastPullCode?: string | null
  archivedAt: string | null
  /** Computed by the server on the PULL tier. Advisory here — the routes re-check. */
  may: { create: boolean; archive: boolean; restore: boolean }
}

export interface StockPrepProjectTargetCreated {
  status: StockPrepProjectTargetStatus
  created: boolean
  sheetId: string | null
  viewId: string | null
  todoViewId: string | null
}

/** What archive / restore answer (S4): the row's handles and enums after the transition. */
export interface StockPrepProjectTargetLifecycleResult {
  status: StockPrepProjectTargetStatus
  sheetId: string | null
  archivedAt: string | null
  restoredAt: string | null
  may: { create: boolean; archive: boolean; restore: boolean }
}

export interface StockPrepProjectTargetListItem {
  /** The tenant's own project number (OPERATE tier — the same number the directory already shows). */
  projectNo: string
  status: StockPrepProjectTargetStatus
  sheetId: string | null
  rowCount: number | null
  activeRowCount: number | null
  countsBounded: boolean | null
  /** S3 (R-37): the registry's other bounded counts, null until stamped. Optional so an older double still type-checks. */
  missingComponentsCount?: number | null
  procurementOpenCount?: number | null
  warehouseOpenCount?: number | null
  /** When the last pull ran, whatever came of it; null = never pulled. */
  lastPullAt?: string | null
  /** The last pull's clamped error code (never a message), or null. */
  lastPullCode?: string | null
}

export interface StockPrepProjectTargetList {
  count: number
  limit: number | null
  items: StockPrepProjectTargetListItem[]
  /**
   * S3 (R-37): the overview sheet's handles — null unless the server reports the STAMPED overview
   * (`status: 'ready'`). Always set by the clamp; optional only so an older test double still type-checks.
   */
  overview?: StockPrepProjectOverviewHandles
}

// ---------------------------------------------------------------------------
// the strict clamps — a 2xx is not an answer until its shape is one
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function handleOf(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9_:.-]{1,128}$/.test(value) ? value : null
}

function countOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null
}

function boolOrNull(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

function statusOf(value: unknown): StockPrepProjectTargetStatus | null {
  return typeof value === 'string' && (STOCK_PREP_PROJECT_TARGET_STATUSES as readonly string[]).includes(value)
    ? (value as StockPrepProjectTargetStatus)
    : null
}

function timestampOf(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 64) return null
  return Number.isNaN(Date.parse(value)) ? null : value
}

/**
 * The GET target payload, or null when it is not one. Strict: an unknown status, or a `may` block
 * that is not three booleans, is NOT a state — the caller treats it as unreadable.
 */
export function clampStockPrepProjectTargetState(raw: unknown): StockPrepProjectTargetState | null {
  if (!isRecord(raw)) return null
  const status = statusOf(raw.status)
  if (!status) return null
  const may = isRecord(raw.may) ? raw.may : null
  if (!may || typeof may.create !== 'boolean' || typeof may.archive !== 'boolean' || typeof may.restore !== 'boolean') return null
  const outcome = typeof raw.lastPullOutcome === 'string'
    && (STOCK_PREP_PROJECT_TARGET_PULL_OUTCOMES as readonly string[]).includes(raw.lastPullOutcome)
    ? (raw.lastPullOutcome as StockPrepProjectTargetPullOutcome)
    : null
  return {
    status,
    targetId: status === 'absent' ? null : handleOf(raw.targetId),
    sheetId: handleOf(raw.sheetId),
    viewId: handleOf(raw.viewId),
    todoViewId: handleOf(raw.todoViewId),
    rowCount: countOf(raw.rowCount),
    activeRowCount: countOf(raw.activeRowCount),
    rowCountBounded: boolOrNull(raw.rowCountBounded),
    lastPulledAt: timestampOf(raw.lastPulledAt),
    lastPullOutcome: outcome,
    lastPullCode: clampErrorCode(raw.lastPullCode),
    archivedAt: timestampOf(raw.archivedAt),
    may: { create: may.create, archive: may.archive, restore: may.restore },
  }
}

export function clampStockPrepProjectTargetCreated(raw: unknown): StockPrepProjectTargetCreated | null {
  if (!isRecord(raw)) return null
  const status = statusOf(raw.status)
  if (!status || typeof raw.created !== 'boolean') return null
  return {
    status,
    created: raw.created,
    sheetId: handleOf(raw.sheetId),
    viewId: handleOf(raw.viewId),
    todoViewId: handleOf(raw.todoViewId),
  }
}

/** The archive / restore payload, or null. Strict like the state clamp: the status must be one the
 *  transition can end in, and `may` must be three booleans. */
export function clampStockPrepProjectTargetLifecycle(raw: unknown): StockPrepProjectTargetLifecycleResult | null {
  if (!isRecord(raw)) return null
  const status = statusOf(raw.status)
  if (!status || status === 'absent') return null
  const may = isRecord(raw.may) ? raw.may : null
  if (!may || typeof may.create !== 'boolean' || typeof may.archive !== 'boolean' || typeof may.restore !== 'boolean') return null
  return {
    status,
    sheetId: handleOf(raw.sheetId),
    archivedAt: timestampOf(raw.archivedAt),
    restoredAt: timestampOf(raw.restoredAt),
    may: { create: may.create, archive: may.archive, restore: may.restore },
  }
}

export function clampStockPrepProjectTargetList(raw: unknown): StockPrepProjectTargetList | null {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return null
  const items: StockPrepProjectTargetListItem[] = []
  for (const entry of raw.items.slice(0, 500)) {
    if (!isRecord(entry)) continue
    const status = statusOf(entry.status)
    if (!status || typeof entry.projectNo !== 'string' || entry.projectNo.length === 0 || entry.projectNo.length > 128) continue
    items.push({
      projectNo: entry.projectNo,
      status,
      sheetId: handleOf(entry.sheetId),
      rowCount: countOf(entry.rowCount),
      activeRowCount: countOf(entry.activeRowCount),
      countsBounded: boolOrNull(entry.countsBounded),
      missingComponentsCount: countOf(entry.missingComponentsCount),
      procurementOpenCount: countOf(entry.procurementOpenCount),
      warehouseOpenCount: countOf(entry.warehouseOpenCount),
      lastPullAt: timestampOf(entry.lastPullAt),
      lastPullCode: clampErrorCode(entry.lastPullCode),
    })
  }
  // S3: tolerant — an older server sends no `overview`; that reads as 「还没有总览表」, never as an error.
  // Fix round 1 (R8b): a handle is honoured ONLY with `status: 'ready'` (the server's word that the host
  // reports the stamped, read-only overview); any other status — or none — carries no handle at all.
  const overview = isRecord(raw.overview) ? raw.overview : {}
  const overviewStatus: StockPrepProjectOverviewStatus = STOCK_PREP_PROJECT_OVERVIEW_STATUSES.includes(overview.status as StockPrepProjectOverviewStatus)
    ? (overview.status as StockPrepProjectOverviewStatus)
    : 'unavailable'
  const ready = overviewStatus === 'ready' && handleOf(overview.sheetId) !== null
  return {
    count: items.length,
    limit: countOf(raw.limit),
    items,
    overview: {
      status: ready ? 'ready' : (overviewStatus === 'ready' ? 'unavailable' : overviewStatus),
      sheetId: ready ? handleOf(overview.sheetId) : null,
      activeViewId: ready ? handleOf(overview.activeViewId) : null,
      archivedViewId: ready ? handleOf(overview.archivedViewId) : null,
    },
  }
}

// ---------------------------------------------------------------------------
// S3 — the project-level columns and the overview refresh (ADR §5, register R-37)
// ---------------------------------------------------------------------------

function textOrNull(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null
}

function dayOrNull(value: unknown): string | null {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null
}

function fieldsOf(value: unknown): StockPrepProjectFields | null {
  if (!isRecord(value)) return null
  return {
    responsibleLabel: textOrNull(value.responsibleLabel, STOCK_PREP_PROJECT_FIELD_TEXT_LIMITS.responsibleLabel),
    note: textOrNull(value.note, STOCK_PREP_PROJECT_FIELD_TEXT_LIMITS.note),
    plannedFinishOn: dayOrNull(value.plannedFinishOn),
  }
}

/** The GET project-fields payload, or null. Strict like the state clamp: a known status and `may.update` a boolean. */
export function clampStockPrepProjectFieldsState(raw: unknown): StockPrepProjectFieldsState | null {
  if (!isRecord(raw)) return null
  const status = statusOf(raw.status)
  const may = isRecord(raw.may) ? raw.may : null
  if (!status || !may || typeof may.update !== 'boolean') return null
  const originals = raw.fields
  const fields = fieldsOf(originals)
  // A sheet that exists always has a fields object (each key possibly null); only ABSENT may lack one.
  if (status !== 'absent' && !fields) return null
  return {
    status,
    registrationVersion: status !== 'absent' && fields && isRecord(originals)
      && STOCK_PREP_PROJECT_FIELD_KEYS.every(key => fields[key] === originals[key])
      ? handleOf(raw.registrationVersion) : null,
    fields: status === 'absent' ? null : fields,
    updatedAt: timestampOf(raw.updatedAt),
    // Advisory, and never true off an active sheet whatever the payload says.
    may: { update: status === 'active' && may.update },
  }
}

/** The PATCH project-fields payload, or null. The write only ever lands on an ACTIVE sheet. */
export function clampStockPrepProjectFieldsSaved(raw: unknown): StockPrepProjectFieldsSaved | null {
  if (!isRecord(raw)) return null
  const status = statusOf(raw.status)
  const fields = fieldsOf(raw.fields)
  if (status !== 'active' || !fields || !Array.isArray(raw.changed)) return null
  const changed = STOCK_PREP_PROJECT_FIELD_KEYS.filter((key) => (raw.changed as unknown[]).includes(key))
  return { status, fields, updatedAt: timestampOf(raw.updatedAt), changed }
}

/**
 * The refresh answer, or null. Fix round 1 (R6): either a run (`fresh: true`, strict on the four facts the
 * page states: the sheet, the count, the clock, truncation) or the cooldown (`fresh: false`, nothing done).
 */
export function clampStockPrepProjectOverviewRefresh(raw: unknown): StockPrepProjectOverviewRefreshResult | StockPrepProjectOverviewRefreshCooled | null {
  if (!isRecord(raw)) return null
  if (raw.fresh === false) {
    const cooldownSeconds = countOf(raw.cooldownSeconds)
    const retryAfterSeconds = countOf(raw.retryAfterSeconds)
    if (cooldownSeconds === null || retryAfterSeconds === null) return null
    // Follow-ups 2 (item 1): only the literal `true` marks the after-INCOMPLETE cooldown; anything else is the plain one.
    return { fresh: false, cooldownSeconds, retryAfterSeconds, ...(raw.incomplete === true ? { incomplete: true as const } : {}) }
  }
  if (raw.fresh !== true) return null
  const sheetId = handleOf(raw.sheetId)
  const projectCount = countOf(raw.projectCount)
  const countsAt = timestampOf(raw.countsAt)
  if (!sheetId || projectCount === null || !countsAt || typeof raw.truncated !== 'boolean') return null
  return {
    fresh: true,
    sheetId,
    activeViewId: handleOf(raw.activeViewId),
    archivedViewId: handleOf(raw.archivedViewId),
    projectCount,
    countedCount: countOf(raw.countedCount),
    unreadableCount: countOf(raw.unreadableCount),
    boundedCount: countOf(raw.boundedCount),
    rowsCreated: countOf(raw.rowsCreated),
    rowsUpdated: countOf(raw.rowsUpdated),
    rowsUnchanged: countOf(raw.rowsUnchanged),
    rowsRemovedDuplicate: countOf(raw.rowsRemovedDuplicate),
    rowsRemovedOrphan: countOf(raw.rowsRemovedOrphan),
    truncated: raw.truncated,
    ledgerReady: boolOrNull(raw.ledgerReady),
    countsAt,
  }
}

/** The ensure answer (PULL), or null. Strict on the sheet handle and `created`. */
export function clampStockPrepProjectOverviewEnsure(raw: unknown): StockPrepProjectOverviewEnsureResult | null {
  if (!isRecord(raw)) return null
  const sheetId = handleOf(raw.sheetId)
  if (!sheetId || typeof raw.created !== 'boolean') return null
  const grant = isRecord(raw.grant) ? raw.grant : {}
  return {
    sheetId,
    created: raw.created,
    activeViewId: handleOf(raw.activeViewId),
    archivedViewId: handleOf(raw.archivedViewId),
    grant: {
      attempted: grant.attempted === true,
      skipped: typeof grant.skipped === 'string' && /^[a-z_]{1,40}$/.test(grant.skipped) ? grant.skipped : null,
      roleCount: countOf(grant.roleCount) ?? 0,
      granted: countOf(grant.granted) ?? 0,
      alreadyGranted: countOf(grant.alreadyGranted) ?? 0,
    },
  }
}

/** The editable form of the three texts: strings, '' for null. */
export type StockPrepProjectFieldsDraft = Record<StockPrepProjectFieldKey, string>

export function stockPrepProjectFieldsDraft(fields: StockPrepProjectFields | null): StockPrepProjectFieldsDraft {
  return {
    responsibleLabel: fields?.responsibleLabel ?? '',
    note: fields?.note ?? '',
    plannedFinishOn: fields?.plannedFinishOn ?? '',
  }
}

/**
 * THE PATCH: ONLY the keys whose trimmed value differs from what the server last said, in whitelist
 * order; an emptied field is sent as `null` (= clear). An untouched field is never sent — a save
 * must not overwrite a colleague's change to a column this operator did not edit. Empty object =
 * nothing to save (the page does not send it).
 */
export function stockPrepProjectFieldsChangedPatch(
  original: StockPrepProjectFields | null,
  draft: StockPrepProjectFieldsDraft,
): StockPrepProjectFieldsPatch {
  const patch: StockPrepProjectFieldsPatch = {}
  for (const key of STOCK_PREP_PROJECT_FIELD_KEYS) {
    const before = (original?.[key] ?? '').trim()
    const after = (draft[key] ?? '').trim()
    if (after !== before) patch[key] = after === '' ? null : after
  }
  return patch
}

/** The overview's deep link, or null when either handle is missing (never a half link). */
export function stockPrepProjectOverviewOpenTarget(
  handles: { sheetId: string | null; activeViewId: string | null } | null | undefined,
): { sheetId: string; viewId: string } | null {
  if (!handles || !handles.sheetId || !handles.activeViewId) return null
  return { sheetId: handles.sheetId, viewId: handles.activeViewId }
}

/** The fill-view deep link a state carries, in the board's own handle shape — or null. */
export function stockPrepProjectTargetFillTarget(state: StockPrepProjectTargetState | null): { sheetId: string; viewId: string } | null {
  if (!state || state.status === 'absent' || !state.sheetId || !state.viewId) return null
  return { sheetId: state.sheetId, viewId: state.viewId }
}

// ---------------------------------------------------------------------------
// the client
// ---------------------------------------------------------------------------

/**
 * HTTP status + clamped error code of a failed call. Never carries a server message. `field` (S3) is
 * the refusal's `details.field` when it names one of the three project-level columns (or the body) —
 * a closed key, never the value.
 */
export class StockPreparationProjectTargetCallError extends Error {
  status: number
  code: string | null
  malformed: boolean
  field: StockPrepProjectFieldKey | 'body' | null
  /** PR B: the pilot NOT_READY refusal's failing check ids (closed tokens), else empty. */
  detailFailing: string[]

  constructor(
    status: number,
    route: string,
    options: { code?: string | null; malformed?: boolean; field?: StockPrepProjectFieldKey | 'body' | null; failing?: string[] } = {},
  ) {
    super(`stock-preparation project target call failed (${route} -> ${status})`)
    this.name = 'StockPreparationProjectTargetCallError'
    this.status = status
    this.code = options.code ?? null
    this.malformed = options.malformed === true
    this.field = options.field ?? null
    this.detailFailing = Array.isArray(options.failing) ? [...options.failing] : []
  }
}

/** PR B: `details.failing` clamped to closed check-id tokens — anything else is dropped. */
function refusalFailingOf(details: unknown): string[] {
  const failing = isRecord(details) ? details.failing : null
  if (!Array.isArray(failing)) return []
  return failing.filter((id): id is string => typeof id === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(id))
}

/** `details.field` clamped to the closed whitelist (plus the body itself) — anything else is null. */
function refusalFieldOf(details: unknown): StockPrepProjectFieldKey | 'body' | null {
  const field = isRecord(details) ? details.field : null
  if (field === 'body') return 'body'
  return typeof field === 'string' && (STOCK_PREP_PROJECT_FIELD_KEYS as readonly string[]).includes(field)
    ? (field as StockPrepProjectFieldKey)
    : null
}

export function projectTargetErrorField(error: unknown): StockPrepProjectFieldKey | 'body' | null {
  return error instanceof StockPreparationProjectTargetCallError ? error.field : null
}

export function projectTargetErrorStatus(error: unknown): number {
  return error instanceof StockPreparationProjectTargetCallError ? error.status : 0
}

export function projectTargetErrorCode(error: unknown): string | null {
  return error instanceof StockPreparationProjectTargetCallError ? error.code : null
}

/** The switch is off: the deployment does not run per-project sheets. */
export function isStockPrepProjectSheetsDisabled(error: unknown): boolean {
  return projectTargetErrorStatus(error) === 404 && projectTargetErrorCode(error) === STOCK_PREP_PROJECT_SHEETS_DISABLED_CODE
}

type SharedRecreationState = { status: 'ready'; deletionId: string | null } | { status: 'deleted'; deletionId: string }

/** The server's own word that there is no sheet to open: this project has none, or this site uses no project sheets. */
export interface StockPrepNoProjectSheet { none: 'absent' | 'disabled' }

/**
 * What the project page needs to configure Yida targets for its own sheet, or the reason it cannot. Only the cause
 * is named: no server message, project number or field name travels with a refusal.
 */
export type StockPrepYidaConfiguration =
  | { status: 'ready'; sheetId: string; viewId: string; fields: MetaField[]; views: MetaView[] }
  | {
    status: 'absent' | 'archived' | 'sheets-disabled' | 'unreadable' | 'no-export'
      | 'export-closed' | 'changed' | 'unavailable'
  }

export interface StockPreparationProjectTargetApi {
  get(projectNo: string, ownerCurrent?: () => boolean): Promise<StockPrepProjectTargetState>
  /** Recheck the active project and the host's view access on an explicit operator click. */
  readVerifiedTodo?(projectNo: string, boundSheetId: string, current: () => boolean): Promise<{ sheetId: string; viewId: string } | null>
  /** Open the registered fill grid, including an empty or archived table. Historical entries have no bound sheet. */
  readVerifiedSheet?(projectNo: string, boundSheetId: string | null, current: () => boolean):
    Promise<{ sheetId: string; viewId: string } | StockPrepNoProjectSheet | null>
  readVerifiedYidaSheet?(projectNo: string, boundSheetId: string | null, current: () => boolean): Promise<{ sheetId: string; viewId: string } | null>
  /** The same proof as `readVerifiedYidaSheet`, plus the views this caller may see and all columns of the sheet. Which
   * columns the caller may use comes with the settings list. `null` = no sheet confirmed yet. */
  readYidaConfiguration?(projectNo: string, boundSheetId: string | null, current: () => boolean): Promise<StockPrepYidaConfiguration>
  create(projectNo: string, purpose?: 'pull'): Promise<StockPrepProjectTargetCreated>
  list(ownerCurrent?: () => boolean): Promise<StockPrepProjectTargetList>
  sharedRecreation?(projectNo: string, deletionId?: string): Promise<SharedRecreationState>
  /** S4 (R-38). Optional so an older test double still type-checks; the real client has both. */
  archive?(projectNo: string, confirmProjectNo: string, expectedTargetId: string): Promise<StockPrepProjectTargetLifecycleResult>
  restore?(projectNo: string, confirmProjectNo: string, expectedTargetId: string): Promise<StockPrepProjectTargetLifecycleResult>
  /** PR B (R-53 / R-54). Optional for the same reason; a double without them simply shows no pilot line. */
  getPilot?(projectNo: string): Promise<StockPrepProjectPilotState>
  enablePilot?(projectNo: string, confirmProjectNo: string): Promise<StockPrepProjectPilotEnabled>
  /** S3 (R-37). Optional for the same reason; a double without them simply shows no fields / no refresh. */
  getProjectFields?(projectNo: string): Promise<StockPrepProjectFieldsState>
  updateProjectFields?(projectNo: string, patch: StockPrepProjectFieldsPatch, original: StockPrepProjectFieldsState): Promise<StockPrepProjectFieldsSaved>
  refreshOverview?(): Promise<StockPrepProjectOverviewRefreshResult | StockPrepProjectOverviewRefreshCooled>
  /** S3 fix round 1 (R6): the PULL tier's explicit overview creation (+ its G1 READ grant). */
  ensureOverview?(): Promise<StockPrepProjectOverviewEnsureResult>
  /**
   * S3 fix round 1 (R1): may THIS caller actually open the overview? Asked of the HOST — the multitable
   * context of the overview's sheet/view, whose `canRead` is the host's own decision (sheet grants, the
   * G1 READ grant, admin) — never assumed from a workbench capability.
   */
  probeOverviewReadable?(handles: { sheetId: string; viewId: string }): Promise<boolean>
}

async function readEnvelope<T>(
  response: Response | undefined, route: string, clamp: (raw: unknown) => T | null, interruptible = false,
): Promise<T> {
  let payload: unknown = null
  try {
    payload = await response?.json()
  } catch (error) {
    // A read whose body broke off on the way is a network failure, not an answer. Malformed JSON is a SyntaxError.
    if (interruptible && response?.ok && error instanceof TypeError) throw error
    payload = null
  }
  const status = typeof response?.status === 'number' ? response.status : 0
  const envelope = isRecord(payload) ? (payload as unknown as IntegrationApiEnvelope<unknown>) : null
  if (!response?.ok || envelope?.ok === false) {
    const code = clampErrorCode(envelope?.error?.code)
    const details = envelope?.error?.details
    throw new StockPreparationProjectTargetCallError(status, route, {
      code: status === 409 && isRecord(details) && isIncompletePageRefusal(code, details.reason) ? STOCK_PREP_READ_PAGE_INCOMPLETE_CODE : code,
      field: refusalFieldOf(details),
      failing: refusalFailingOf(details),
    })
  }
  const clamped = envelope && envelope.ok === true ? clamp(envelope.data) : null
  if (!clamped) throw new StockPreparationProjectTargetCallError(status, route, { malformed: true })
  return clamped
}

const TARGET_BASE = '/api/integration/stock-preparation'
const PROJECT_NO_PATH = /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,79}$/
export const isStockPrepProjectNo = (value: string): boolean => PROJECT_NO_PATH.test(value)

// The registry derives a handle even if provisioning skipped the view. Require the
// host's own permission and the specific provisioned grid, never a default view.
type ProjectViewKind = 'fill' | 'todo' | 'yida'
function verifiedProjectContext(raw: unknown, sheetId: string, viewId: string, kind: ProjectViewKind): { sheetId: string; viewId: string } | null {
  if (!isRecord(raw) || !isRecord(raw.sheet) || raw.sheet.id !== sheetId
    || !isRecord(raw.capabilities) || raw.capabilities.canRead !== true
    || !isRecord(raw.viewPermissions) || !Array.isArray(raw.views)) return null
  const permission = raw.viewPermissions[viewId]
  if (!isRecord(permission) || permission.canAccess !== true) return null
  const matches = raw.views.filter(view => isRecord(view) && view.id === viewId)
  const view: unknown = matches[0]
  if (matches.length !== 1 || !isRecord(view) || view.sheetId !== sheetId || view.type !== 'grid'
    || !isRecord(view.config) || !isRecord(view.config.stockPreparation)) return null
  if (kind === 'yida' && raw.capabilities.canExport !== true) return null
  const viewKind = kind === 'yida' ? 'fill' : kind
  const marker = view.config.stockPreparation[viewKind + 'View']
  return isRecord(marker) && marker.logicalId === 'prep-' + viewKind ? { sheetId, viewId } : null
}

// The receipt and board use the same host proof. Receipt callers must be able
// to distinguish lost access from a missing or incorrectly provisioned grid.
async function readVerifiedProjectContext(sheetId: string, viewId: string, current: () => boolean, kind: ProjectViewKind): Promise<boolean> {
  if (!current() || !isStockPreparationDispatchLocatorHandle(sheetId)
    || !isStockPreparationDispatchLocatorHandle(viewId) || sheetId === viewId) return false
  const path = `/api/multitable/context?sheetId=${encodeURIComponent(sheetId)}&viewId=${encodeURIComponent(viewId)}`
  try {
    await readPrivatePage(path, response => readEnvelope(response, 'GET /api/multitable/context',
      raw => verifiedProjectContext(raw, sheetId, viewId, kind)), 'Project view session changed', current)
    return current()
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status
    if (status === 401 || status === 403) throw error
    return false
  }
}

type YidaContext =
  | { status: 'unreadable' | 'no-export' | 'export-closed' }
  | { status: 'ready'; views: MetaView[] }

/**
 * Name why the fill grid cannot carry a Yida configuration. `ready` still passes through `verifiedProjectContext`,
 * so this read never accepts a sheet the verified jump would refuse. Null = not an answer about this sheet.
 */
function yidaContextOf(raw: unknown, sheetId: string, viewId: string): YidaContext | null {
  if (!isRecord(raw) || !isRecord(raw.sheet) || raw.sheet.id !== sheetId || !isRecord(raw.capabilities)
    || !isRecord(raw.viewPermissions) || !Array.isArray(raw.views)) return null
  const { capabilities, viewPermissions } = raw
  const accessible = (id: unknown) => {
    const permission = typeof id === 'string' ? viewPermissions[id] : null
    return isRecord(permission) && permission.canAccess === true
  }
  const listed = raw.views.some(view => isRecord(view) && view.id === viewId)
  if (capabilities.canRead !== true || (listed && !accessible(viewId))) return { status: 'unreadable' }
  if (capabilities.canExport !== true) {
    // The host sends this marker only on a sheet it closed for the batched-pull pilot.
    return { status: isRecord(capabilities.gridExportClosure) ? 'export-closed' : 'no-export' }
  }
  if (!verifiedProjectContext(raw, sheetId, viewId, 'yida')) return null
  const views = raw.views.filter(view => isRecord(view) && accessible(view.id))
  if (!views.every(view => view.sheetId === sheetId && typeof view.name === 'string' && typeof view.type === 'string'
    && (view.hiddenFieldIds === undefined || Array.isArray(view.hiddenFieldIds)))) return null
  return { status: 'ready', views }
}

function yidaFieldsOf(raw: unknown): MetaField[] | null {
  return isRecord(raw) && Array.isArray(raw.fields)
    && raw.fields.every(field => isRecord(field) && typeof field.id === 'string' && field.id
      && typeof field.name === 'string' && typeof field.type === 'string') ? raw.fields as MetaField[] : null
}

export function readVerifiedTodoContext(sheetId: string, viewId: string, current: () => boolean): Promise<boolean> {
  return readVerifiedProjectContext(sheetId, viewId, current, 'todo')
}

export function createStockPreparationProjectTargetApi(scope: IntegrationScope): StockPreparationProjectTargetApi {
  const { tenantId, workspaceId } = scope
  const query = buildQueryString({ tenantId, workspaceId })
  const suffix = query ? `?${query}` : ''
  const targetRoute = 'GET …/projects/:projectNo/target'
  const targetUrl = (projectNo: string) => `${TARGET_BASE}/projects/${encodeURIComponent(projectNo)}/target${suffix}`
  const readPrivateTarget = (projectNo: string, current: () => boolean) => readPrivatePage(
    targetUrl(projectNo),
    response => readEnvelope(response, targetRoute,
      raw => isRecord(raw) && raw.projectNo === projectNo ? clampStockPrepProjectTargetState(raw) : null),
    'Project target session changed',
    () => current() && scope.tenantId === tenantId && scope.workspaceId === workspaceId,
  )
  /** One read's owner: the caller's own check plus the session, browser scope, tenant and workspace it began with. */
  const boundTo = (current: () => boolean) => {
    const session = readAuthSessionSignature()
    const browserScope = readStockPrepBrowserScope()
    return () => current() && scope.tenantId === tenantId && scope.workspaceId === workspaceId
      && readAuthSessionSignature() === session && readStockPrepBrowserScope() === browserScope
  }
  async function readProjectView(
    kind: ProjectViewKind, projectNo: string, boundSheetId: string | null, current: () => boolean,
    onNone?: (none: StockPrepNoProjectSheet['none']) => void,
  ) {
    const live = boundTo(current)
    if (!live() || typeof projectNo !== 'string' || !PROJECT_NO_PATH.test(projectNo)
      || ((kind === 'todo' || boundSheetId !== null) && !isStockPreparationDispatchLocatorHandle(boundSheetId))) return null
    try {
      const target = await readPrivateTarget(projectNo, live)
      if (live() && target.status === 'absent') onNone?.('absent')
      const { sheetId, viewId: fill, todoViewId: todo } = target
      const openable = target.status === 'active' || (kind === 'fill' && target.status === 'archived')
      if (!live() || !openable
        || !isStockPreparationDispatchLocatorHandle(sheetId) || (boundSheetId !== null && sheetId !== boundSheetId)
        || !isStockPreparationDispatchLocatorHandle(fill) || fill === sheetId || fill === todo) return null
      const viewId = kind === 'todo' ? todo : fill
      if (!viewId) return null
      const verified = await readVerifiedProjectContext(sheetId, viewId, live, kind)
      return verified && live() ? { sheetId, viewId } : null
    } catch (error) {
      if (live() && isStockPrepProjectSheetsDisabled(error)) onNone?.('disabled')
      return null
    }
  }
  /** Registry, then the host's context, then its fields. Never GET /multitable/views: that route may insert a view. */
  async function readYidaPages(projectNo: string, boundSheetId: string | null, live: () => boolean): Promise<StockPrepYidaConfiguration> {
    if (typeof projectNo !== 'string' || !PROJECT_NO_PATH.test(projectNo)
      || (boundSheetId !== null && !isStockPreparationDispatchLocatorHandle(boundSheetId))) return { status: 'unavailable' }
    try {
      const target = await readPrivateTarget(projectNo, live)
      if (target.status !== 'active') return { status: target.status }
      const { sheetId, viewId, todoViewId } = target
      if (!isStockPreparationDispatchLocatorHandle(sheetId) || !isStockPreparationDispatchLocatorHandle(viewId)
        || viewId === sheetId || viewId === todoViewId) return { status: 'unavailable' }
      if (boundSheetId !== null && sheetId !== boundSheetId) return { status: 'changed' }
      const sheet = encodeURIComponent(sheetId)
      const context = await readPrivatePage(`/api/multitable/context?sheetId=${sheet}&viewId=${encodeURIComponent(viewId)}`,
        response => readEnvelope(response, 'GET /api/multitable/context', raw => yidaContextOf(raw, sheetId, viewId)),
        'Project view session changed', live)
      if (context.status !== 'ready') return { status: context.status }
      const fields = await readPrivatePage(`/api/multitable/fields?sheetId=${sheet}`,
        response => readEnvelope(response, 'GET /api/multitable/fields', yidaFieldsOf),
        'Project fields session changed', live)
      return { status: 'ready', sheetId, viewId, fields, views: context.views }
    } catch (error) {
      if (isStockPrepProjectSheetsDisabled(error)) return { status: 'sheets-disabled' }
      const status = (error as { status?: unknown } | null)?.status
      return { status: status === 401 || status === 403 ? 'unreadable' : 'unavailable' }
    }
  }
  return {
    async sharedRecreation(projectNo, deletionId) {
      const tenant = scope.tenantId
      const route = `${TARGET_BASE}/projects/${encodeURIComponent(projectNo)}/shared-recreation`
      const url = tenant ? `${route}?tenantId=${encodeURIComponent(tenant)}` : route
      const response = await apiFetch(url, {
        cache: 'no-store',
        suppressUnauthorizedRedirect: true,
        ...(deletionId === undefined ? {} : {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deletionId }),
        }),
      })
      return readEnvelope<SharedRecreationState>(response, '…/projects/:projectNo/shared-recreation', (raw) => {
        if (!isRecord(raw) || raw.projectNo !== projectNo || typeof raw.tenantId !== 'string' || !raw.tenantId ||
          (tenant && raw.tenantId !== tenant)) return null
        const id = raw.deletionId
        if (id !== null && !(typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))) return null
        if (deletionId !== undefined && (raw.status !== 'ready' || id !== deletionId)) return null
        if (raw.status === 'ready') return { status: 'ready', deletionId: id }
        return raw.status === 'deleted' && id !== null ? { status: 'deleted', deletionId: id } : null
      })
    },
    async get(projectNo: string, ownerCurrent?: () => boolean) {
      if (ownerCurrent) return readPrivateTarget(projectNo, ownerCurrent)
      const response = await apiFetch(targetUrl(projectNo), { assertSession: captureStockPrepSession().assertSession })
      return readEnvelope(response, targetRoute, clampStockPrepProjectTargetState)
    },
    readVerifiedTodo(projectNo, boundSheetId, current) {
      return readProjectView('todo', projectNo, boundSheetId, current)
    },
    readVerifiedYidaSheet(projectNo, boundSheetId, current) {
      return readProjectView('yida', projectNo, boundSheetId, current)
    },
    async readYidaConfiguration(projectNo, boundSheetId, current) {
      const live = boundTo(current)
      const result = await readYidaPages(projectNo, boundSheetId, live)
      // An answer or refusal that outlived its owner says nothing about the page now on screen.
      return live() ? result : { status: 'changed' }
    },
    async readVerifiedSheet(projectNo, boundSheetId, current) {
      let none: StockPrepNoProjectSheet['none'] | undefined
      const sheet = await readProjectView('fill', projectNo, boundSheetId, current, reason => { none = reason })
      return sheet ?? (none ? { none } : null)
    },
    async create(projectNo: string, purpose?: 'pull') {
      const route = 'POST …/projects/:projectNo/target'
      // Older servers reject this selector. Never retry a pull with the source-free repair body.
      // Match the preview's tenant/workspace source binding. Repairs still use the unscoped write URL.
      const url = purpose === 'pull' ? targetUrl(projectNo) : `${TARGET_BASE}/projects/${encodeURIComponent(projectNo)}/target`
      const response = await apiFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(purpose === 'pull' ? { purpose } : {}),
      })
      return readEnvelope(response, route, clampStockPrepProjectTargetCreated)
    },
    async list(ownerCurrent?: () => boolean) {
      const route = 'GET …/project-targets'
      const url = `${TARGET_BASE}/project-targets${suffix}`
      if (ownerCurrent) return readPrivatePage(url, response => readEnvelope(response, route, raw => {
        // A reverse lookup needs the entire registry. The ordinary directory display tolerates omitted rows.
        // The server returns its actual row count and the tenant's allowed registration count, not a cursor.
        if (!isRecord(raw) || !Array.isArray(raw.items) || raw.count !== raw.items.length
          || !Number.isSafeInteger(raw.limit) || typeof raw.limit !== 'number' || raw.limit < 1
          || raw.items.length > raw.limit || raw.items.length > 500) return null
        if (raw.items.some(row => !isRecord(row) || !(row.sheetId === null || handleOf(row.sheetId) === row.sheetId)
          || typeof row.projectNo !== 'string' || !row.projectNo.trim())) return null
        const list = clampStockPrepProjectTargetList(raw)
        return list && list.count === raw.count && new Set(list.items.map(row => row.projectNo)).size === list.count
          ? list : null
      }, true), 'Project registry session changed', ownerCurrent)
      const response = await apiFetch(url)
      return readEnvelope(response, route, clampStockPrepProjectTargetList)
    },
    // S4: the body is the server's closed allowlist `{ confirmProjectNo, expectedTargetId }` and there is NO query —
    // like the create, a write carries no steering field; the tenant is the authenticated principal's.
    async archive(projectNo: string, confirmProjectNo: string, expectedTargetId: string) {
      const route = 'POST …/projects/:projectNo/target/archive'
      const response = await apiFetch(`${TARGET_BASE}/projects/${encodeURIComponent(projectNo)}/target/archive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmProjectNo, expectedTargetId }),
      })
      return readEnvelope(response, route, clampStockPrepProjectTargetLifecycle)
    },
    async restore(projectNo: string, confirmProjectNo: string, expectedTargetId: string) {
      const route = 'POST …/projects/:projectNo/target/restore'
      const response = await apiFetch(`${TARGET_BASE}/projects/${encodeURIComponent(projectNo)}/target/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmProjectNo, expectedTargetId }),
      })
      return readEnvelope(response, route, clampStockPrepProjectTargetLifecycle)
    },
    // PR B: the pilot read carries the scope query like the GET target; the enable, like every write here,
    // carries NO query and the server's closed body `{ confirmProjectNo }`.
    async getPilot(projectNo: string) {
      const route = 'GET …/projects/:projectNo/target/pilot'
      const response = await apiFetch(`${TARGET_BASE}/projects/${encodeURIComponent(projectNo)}/target/pilot${suffix}`)
      return readEnvelope(response, route, clampStockPrepProjectPilotState)
    },
    async enablePilot(projectNo: string, confirmProjectNo: string) {
      const route = 'POST …/projects/:projectNo/target/pilot'
      const response = await apiFetch(`${TARGET_BASE}/projects/${encodeURIComponent(projectNo)}/target/pilot`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmProjectNo }),
      })
      return readEnvelope(response, route, clampStockPrepProjectPilotEnabled)
    },
    // S3: the read carries the scope query like the GET target; the write, like every write here,
    // carries NO query and a body of the server's closed whitelist — ONLY the keys in `patch`.
    async getProjectFields(projectNo: string) {
      const route = 'GET …/projects/:projectNo/target/project-fields'
      const response = await apiFetch(`${TARGET_BASE}/projects/${encodeURIComponent(projectNo)}/target/project-fields${suffix}`)
      return readEnvelope(response, route, clampStockPrepProjectFieldsState)
    },
    async updateProjectFields(projectNo: string, patch: StockPrepProjectFieldsPatch, original: StockPrepProjectFieldsState) {
      const route = 'PATCH …/projects/:projectNo/target/project-fields'
      if (!original?.registrationVersion || !original.fields) {
        throw new StockPreparationProjectTargetCallError(409, route, { code: 'STOCK_PREPARATION_PROJECT_RELOAD_REQUIRED' })
      }
      const body: StockPrepProjectFieldsPatch = {}
      const expected: StockPrepProjectFieldsPatch = {}
      for (const key of STOCK_PREP_PROJECT_FIELD_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(patch, key)) continue
        const value = patch[key]
        body[key] = typeof value === 'string' && value.trim() !== '' ? value.trim() : null
        expected[key] = original.fields[key]
      }
      const response = await apiFetch(`${TARGET_BASE}/projects/${encodeURIComponent(projectNo)}/target/project-fields`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, expected, expectedRegistrationVersion: original.registrationVersion }),
      })
      return readEnvelope(response, route, clampStockPrepProjectFieldsSaved)
    },
    async refreshOverview() {
      const route = 'POST …/project-overview/refresh'
      const response = await apiFetch(`${TARGET_BASE}/project-overview/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      return readEnvelope(response, route, clampStockPrepProjectOverviewRefresh)
    },
    async ensureOverview() {
      const route = 'POST …/project-overview/ensure'
      const response = await apiFetch(`${TARGET_BASE}/project-overview/ensure`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      return readEnvelope(response, route, clampStockPrepProjectOverviewEnsure)
    },
    async probeOverviewReadable(handles: { sheetId: string; viewId: string }) {
      // The host's own capability resolution for this sheet — the same read the workbench makes when it
      // opens a sheet. Any refusal, any failure, any answer that is not an explicit `canRead: true` → false.
      try {
        const response = await apiFetch(`/api/multitable/context?sheetId=${encodeURIComponent(handles.sheetId)}&viewId=${encodeURIComponent(handles.viewId)}`)
        if (!response?.ok) return false
        const payload = await response.json().catch(() => null) as unknown
        const data = isRecord(payload) && isRecord(payload.data) ? payload.data : null
        const capabilities = data && isRecord(data.capabilities) ? data.capabilities : null
        return capabilities?.canRead === true
      } catch {
        return false
      }
    },
  }
}

// ---------------------------------------------------------------------------
// the flow
// ---------------------------------------------------------------------------

export type StockPrepProjectTargetProbe =
  | { kind: 'disabled' }
  | { kind: 'unreadable'; status: number; code: string | null }
  | { kind: 'state'; state: StockPrepProjectTargetState }

export async function probeStockPreparationProjectTarget(
  api: StockPreparationProjectTargetApi,
  projectNo: string,
): Promise<StockPrepProjectTargetProbe> {
  try {
    return { kind: 'state', state: await api.get(projectNo) }
  } catch (error) {
    if (isStockPrepProjectSheetsDisabled(error)) return { kind: 'disabled' }
    return { kind: 'unreadable', status: projectTargetErrorStatus(error), code: projectTargetErrorCode(error) }
  }
}

/** What the page must ask the operator, in the order the flow asks it. */
export type StockPrepProjectTargetConfirmRequest =
  | { kind: 'recreate_shared' }
  | { kind: 'repull'; rowCount: number | null; activeRowCount: number | null; rowCountBounded: boolean | null }
  // 批次标识 BI-3 (P-4): the dry run's pull-batch preview, for the write prompt's one batch line (`null` / absent: none).
  // The notes only when the plan writes 「几条都留着」 groups or parts renamed in PLM: the prompt has to say these numbers.
  | ({ kind: 'write'; planned: NonNullable<StockPreparationProjectSyncReport['planned']>; pullBatch?: StockPrepPullBatchPreview | null } & StockPreparationWriteNotes)

export type StockPrepProjectPullOutcome =
  /** The four-step run happened. `mode` says on which path; `after` is the re-read sheet (counts). */
  | {
    kind: 'synced'
    mode: 'legacy' | 'shared_recreated' | 'created' | 'existing' | 'repaired'
    createdSheet: boolean
    report: StockPreparationProjectSyncReport
    after: StockPrepProjectTargetState | null
  }
  /** The operator said no before anything was created or pulled. */
  | { kind: 'cancelled'; stage: 'repull' | 'recreate_shared' }
  | { kind: 'shared_recreation_unavailable'; code: string | null }
  /** The restore succeeded but the same registration could not be verified for the follow-on pull. */
  | { kind: 'restored_target_unverified' }
  /** No sheet yet, and this caller cannot create one. */
  | { kind: 'contact_puller' }
  /** Archived: no pull (nor decisions / handoff) until a puller restores it — the grid itself stays fillable (S4: 「恢复并重新拉取」 when `mayRestore`). */
  /** `foundAfterCreate`: seen only after this run's own create, so whoever shows the project still has it without a sheet. */
  | { kind: 'archived'; mayRestore: boolean; state: StockPrepProjectTargetState; foundAfterCreate?: true }
  /** The create (or the repair's replay) was refused; nothing was pulled. */
  | { kind: 'create_refused'; status: number; code: string | null }
  /** The create's answer was lost and no active sheet was found afterwards: it may or may not have been made. */
  | { kind: 'create_unconfirmed' }
  /** The sheet state could not be read (not the switch-off 404): nothing was pulled. */
  | { kind: 'probe_failed'; status: number; code: string | null }

export interface StockPrepProjectPullDeps {
  /** Only "Restore and pull again" is bound to the preceding restore. */
  restoredTargetId?: string
  /** Null → this page has no target client: the old run, unchanged. */
  targetApi: StockPreparationProjectTargetApi | null
  /** The existing four-step run, with the S2 hook threaded in. */
  runSync: (hooks: StockPreparationProjectSyncHooks) => Promise<StockPreparationProjectSyncReport>
  /** Ask the operator. Anything but `true` is a no; a write with notes: `StockPreparationWriteAnswer`. */
  confirm: (request: StockPrepProjectTargetConfirmRequest) => Promise<StockPreparationWriteAnswer>
  /** May this caller pull (and so create)? The PULL-tier mirror; the server re-checks. */
  canPull: boolean
  onCheckingSource?: () => void
  onSourceChecked?: () => void
  /** Check again before starting a fresh preview after the asynchronous recreation. */
  isCurrent?: () => boolean
  /** A previously confirmed recreation whose manual import has not finished on this panel. */
  sharedRetry?: { deletionId: string | null; remember: (deletionId: string | null) => void }
}

/**
 * No answer to the create, a gateway's in its place, or one that cannot be read: the server may have made the sheet.
 * A 409 without its code too: the browser sends a create again when its connection drops, and that can be EXISTS.
 */
function createAnswerLost(error: unknown): boolean {
  if (projectTargetErrorCode(error) !== null) return false
  const status = projectTargetErrorStatus(error)
  return status === 0 || status === 409 || status >= 500 || (error instanceof StockPreparationProjectTargetCallError && error.malformed)
}

async function rereadCounts(
  api: StockPreparationProjectTargetApi, projectNo: string, ownerCurrent?: () => boolean,
): Promise<StockPrepProjectTargetState | null> {
  if (ownerCurrent?.() === false) return null
  try {
    return ownerCurrent ? await api.get(projectNo, ownerCurrent) : await api.get(projectNo)
  } catch {
    return null
  }
}

export async function runStockPreparationProjectPull(
  deps: StockPrepProjectPullDeps,
  projectNo: string,
): Promise<StockPrepProjectPullOutcome> {
  const legacy = async (): Promise<Extract<StockPrepProjectPullOutcome, { kind: 'synced' }>> => ({
    kind: 'synced',
    mode: 'legacy',
    createdSheet: false,
    report: await deps.runSync({}),
    after: null,
  })
  const api = deps.targetApi
  if (!api) return deps.restoredTargetId ? { kind: 'restored_target_unverified' } : legacy()

  const probe = await probeStockPreparationProjectTarget(api, projectNo)
  if (deps.restoredTargetId && (probe.kind !== 'state' || probe.state.status !== 'active' || probe.state.targetId !== deps.restoredTargetId)) {
    return { kind: 'restored_target_unverified' }
  }
  // Switch off → the old flow unless the deletion fence actually refuses this project's preview.
  if (probe.kind === 'disabled') {
    if (!deps.canPull) return { kind: 'contact_puller' }
    if (!api.sharedRecreation) return legacy()
    const pendingId = deps.sharedRetry?.deletionId
    if (!pendingId) {
      const original = await legacy()
      const first = original.report.steps[0]
      if (first?.id !== 'dry-run' || first.status !== 'fail' || first.detail.status !== 409
        || first.detail.code !== 'STOCK_PREPARATION_PROJECT_ABSENT') return original
    }
    const unavailable = (error?: unknown): StockPrepProjectPullOutcome => ({
      kind: 'shared_recreation_unavailable', code: projectTargetErrorCode(error),
    })
    try {
      if (deps.isCurrent?.() === false) return unavailable()
      const state = await api.sharedRecreation(projectNo)
      if (pendingId && state.deletionId !== pendingId) {
        deps.sharedRetry?.remember(null)
        return unavailable()
      }
      if (state.status === 'deleted') {
        if (await deps.confirm({ kind: 'recreate_shared' }) !== true || deps.isCurrent?.() === false) {
          return { kind: 'cancelled', stage: 'recreate_shared' }
        }
        deps.sharedRetry?.remember(state.deletionId)
        let reopened: SharedRecreationState
        try {
          reopened = await api.sharedRecreation(projectNo, state.deletionId)
        } catch (error) {
          // A lost POST response may already have committed. Re-read once, never resubmit it.
          const status = projectTargetErrorStatus(error)
          if ((status > 0 && status < 500) || deps.isCurrent?.() === false) return unavailable(error)
          reopened = await api.sharedRecreation(projectNo)
        }
        if (reopened.status !== 'ready' || reopened.deletionId !== state.deletionId) return unavailable()
      } else if (!pendingId) return unavailable()
    } catch (error) {
      return unavailable(error)
    }
    if (deps.isCurrent?.() === false) return unavailable()
    const report = await deps.runSync({ confirmWrite: (planned, ctx) => deps.confirm({ kind: 'write', planned, ...ctx }) })
    if (report.imported || report.verdict === 'already_up_to_date') deps.sharedRetry?.remember(null)
    return { kind: 'synced', mode: 'shared_recreated', createdSheet: false, report, after: null }
  }
  if (probe.kind === 'unreadable') return { kind: 'probe_failed', status: probe.status, code: probe.code }
  const state = probe.state

  if (state.status === 'archived') return { kind: 'archived', mayRestore: state.may.restore, state }
  if (!deps.canPull) return { kind: 'contact_puller' }

  if (state.status === 'absent') {
    if (!state.may.create) return { kind: 'contact_puller' }
    if (deps.isCurrent?.() === false) return { kind: 'probe_failed', status: 0, code: null }
    deps.onCheckingSource?.()
    let createdSheet = false
    try {
      const created = await api.create(projectNo, 'pull')
      createdSheet = created.created
    } catch (error) {
      const code = projectTargetErrorCode(error)
      if (isStockPrepProjectSheetsDisabled(error)) return legacy()
      if (!createAnswerLost(error) && code !== STOCK_PREP_PROJECT_TARGET_EXISTS_CODE) {
        return { kind: 'create_refused', status: projectTargetErrorStatus(error), code }
      }
      // Look once, never create again. A sheet that is there is this project's one sheet, whoever made it. EXISTS too:
      // the create that won the race may still be at work, and until it is done a preview finds no sheet.
      const found = await rereadCounts(api, projectNo, deps.isCurrent)
      if (found?.status === 'archived') return { kind: 'archived', mayRestore: found.may.restore, state: found, foundAfterCreate: true }
      if (found?.status !== 'active') return { kind: 'create_unconfirmed' }
    } finally {
      deps.onSourceChecked?.()
    }
    if (deps.isCurrent?.() === false) return { kind: 'probe_failed', status: 0, code: null }
    const report = await deps.runSync({ projectSheet: true, confirmWrite: (planned, ctx) => deps.confirm({ kind: 'write', planned, pullBatch: null, ...ctx }) })
    return { kind: 'synced', mode: 'created', createdSheet, report, after: await rereadCounts(api, projectNo) }
  }

  // active — the idempotent re-pull, after the operator has seen what is in the sheet now.
  const go = await deps.confirm({
    kind: 'repull',
    rowCount: state.rowCount,
    activeRowCount: state.activeRowCount,
    rowCountBounded: state.rowCountBounded,
  })
  if (go !== true) return { kind: 'cancelled', stage: 'repull' }
  if (deps.restoredTargetId) {
    const current = await rereadCounts(api, projectNo, deps.isCurrent)
    if (current?.status !== 'active' || current.targetId !== deps.restoredTargetId || deps.isCurrent?.() === false) {
      return { kind: 'restored_target_unverified' }
    }
  }
  const report = await deps.runSync({ projectSheet: true })
  return { kind: 'synced', mode: 'existing', createdSheet: false, report, after: await rereadCounts(api, projectNo) }
}

// ---------------------------------------------------------------------------
// S4 — archive / restore (ADR §6, register R-38)
// ---------------------------------------------------------------------------

export type StockPrepProjectLifecycleAction = 'archive' | 'restore'

export type StockPrepProjectLifecycleOutcome =
  /** The transition happened; `state` is the sheet as re-read afterwards (null if unreadable). */
  | { kind: 'done'; action: StockPrepProjectLifecycleAction; state: StockPrepProjectTargetState | null }
  /** The typed number does not match the project: NOTHING was sent. */
  | { kind: 'mismatch'; action: StockPrepProjectLifecycleAction }
  /** This caller does not hold the pull tier: nothing was sent; say whom to ask. */
  | { kind: 'contact_puller'; action: StockPrepProjectLifecycleAction }
  /** The server refused (ALREADY_ARCHIVED / NOT_ARCHIVED / CONFIRM_MISMATCH / a gate…). */
  | { kind: 'refused'; action: StockPrepProjectLifecycleAction; status: number; code: string | null }

/**
 * The typed confirmation, compared the way the server compares it: both sides trimmed, nothing else
 * folded (no case folding, no prefix match), and an empty answer never matches.
 */
export function stockPrepProjectNumbersMatch(projectNo: string, typed: string): boolean {
  const expected = projectNo.trim()
  const given = typed.trim()
  return expected.length > 0 && given === expected
}

/**
 * Archive or restore ONE project's sheet. Pull tier only (`canPull` is the client mirror; the server
 * re-checks its own gate). A mismatched confirmation is stopped HERE, before any request — the server
 * would refuse it too, but nothing should leave the browser on a typo.
 */
export async function changeStockPreparationProjectTargetLifecycle(
  deps: Pick<StockPrepProjectPullDeps, 'targetApi' | 'canPull' | 'isCurrent'>,
  action: StockPrepProjectLifecycleAction,
  projectNo: string,
  typedProjectNo: string,
  expectedTargetId: string | null,
): Promise<StockPrepProjectLifecycleOutcome> {
  const api = deps.targetApi
  if (!api || !deps.canPull) return { kind: 'contact_puller', action }
  if (!stockPrepProjectNumbersMatch(projectNo, typedProjectNo)) return { kind: 'mismatch', action }
  // Never fetch a substitute at submit time. It could belong to a new project with the same number.
  if (!expectedTargetId) return { kind: 'refused', action, status: 0, code: 'STOCK_PREPARATION_PROJECT_RELOAD_REQUIRED' }
  const call = action === 'archive' ? api.archive : api.restore
  if (typeof call !== 'function') return { kind: 'refused', action, status: 0, code: null }
  try {
    await call.call(api, projectNo.trim(), typedProjectNo.trim(), expectedTargetId)
  } catch (error) {
    return { kind: 'refused', action, status: projectTargetErrorStatus(error), code: projectTargetErrorCode(error) }
  }
  return { kind: 'done', action, state: await rereadCounts(api, projectNo, deps.isCurrent) }
}

// ---------------------------------------------------------------------------
// 备料分批拉取第一期 step 3 PR B — the pilot marker (register R-53 / R-54)
// ---------------------------------------------------------------------------

/** The marker as the server answers it: booleans, a clock, an actor handle, an integer — never a value. */
export interface StockPrepProjectPilotMarker {
  enabled: boolean
  enabledAt: string | null
  enabledBy: string | null
  readinessVersion: number | null
}

/** One readiness check: a closed id and whether it passed. The ids are the server's closed list. */
export interface StockPrepProjectPilotReadinessCheck {
  id: string
  ok: boolean
}

export interface StockPrepProjectPilotReadiness {
  version: number
  ready: boolean
  checks: StockPrepProjectPilotReadinessCheck[]
  failing: string[]
}

/** GET …/target/pilot (ADMIN): the state the board's pilot line renders. */
export interface StockPrepProjectPilotState {
  status: StockPrepProjectTargetStatus
  /** Null while the project is absent. */
  pilot: StockPrepProjectPilotMarker | null
  /** Null while absent or archived (readiness is asked of an ACTIVE sheet only). */
  readiness: StockPrepProjectPilotReadiness | null
  /** Computed by the server (ADMIN tier): ready AND not yet enabled. Advisory — the route re-checks. */
  may: { enable: boolean }
}

/** POST …/target/pilot (ADMIN): the enablement's outcome. */
export interface StockPrepProjectPilotEnabled {
  status: StockPrepProjectTargetStatus
  pilot: StockPrepProjectPilotMarker
  /** True when the marker landed NOW; false on a re-POST of an already-pilot project (no second audit row). */
  enabled: boolean
  alreadyEnabled: boolean
  exportClosure: { closed: boolean; alreadyClosed: boolean }
  readiness: StockPrepProjectPilotReadiness
}

export const STOCK_PREP_PILOT_NOT_READY_CODE = 'STOCK_PREP_PILOT_NOT_READY'

const PILOT_CHECK_ID_PATTERN = /^[a-z][a-z0-9_]{0,63}$/

function clampPilotMarker(raw: unknown): StockPrepProjectPilotMarker | null {
  if (!raw || typeof raw !== 'object') return null
  const marker = raw as Record<string, unknown>
  return {
    enabled: marker.enabled === true,
    enabledAt: typeof marker.enabledAt === 'string' ? marker.enabledAt : null,
    enabledBy: typeof marker.enabledBy === 'string' ? marker.enabledBy : null,
    readinessVersion: typeof marker.readinessVersion === 'number' && Number.isInteger(marker.readinessVersion) ? marker.readinessVersion : null,
  }
}

function clampPilotReadiness(raw: unknown): StockPrepProjectPilotReadiness | null {
  if (!raw || typeof raw !== 'object') return null
  const readiness = raw as Record<string, unknown>
  if (typeof readiness.version !== 'number' || !Array.isArray(readiness.checks) || !Array.isArray(readiness.failing)) return null
  const checks = (readiness.checks as unknown[])
    .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'))
    .filter((entry) => typeof entry.id === 'string' && PILOT_CHECK_ID_PATTERN.test(entry.id))
    .map((entry) => ({ id: String(entry.id), ok: entry.ok === true }))
  const failing = (readiness.failing as unknown[]).filter((id): id is string => typeof id === 'string' && PILOT_CHECK_ID_PATTERN.test(id))
  return { version: readiness.version, ready: readiness.ready === true, checks, failing }
}

export function clampStockPrepProjectPilotState(raw: unknown): StockPrepProjectPilotState | null {
  if (!raw || typeof raw !== 'object') return null
  const data = raw as Record<string, unknown>
  const status = statusOf(data.status)
  if (!status) return null
  const may = data.may && typeof data.may === 'object' ? (data.may as Record<string, unknown>) : {}
  return {
    status,
    pilot: clampPilotMarker(data.pilot),
    readiness: clampPilotReadiness(data.readiness),
    may: { enable: may.enable === true },
  }
}

export function clampStockPrepProjectPilotEnabled(raw: unknown): StockPrepProjectPilotEnabled | null {
  if (!raw || typeof raw !== 'object') return null
  const data = raw as Record<string, unknown>
  const status = statusOf(data.status)
  const pilot = clampPilotMarker(data.pilot)
  const readiness = clampPilotReadiness(data.readiness)
  if (!status || !pilot || !readiness) return null
  const closure = data.exportClosure && typeof data.exportClosure === 'object' ? (data.exportClosure as Record<string, unknown>) : {}
  return {
    status,
    pilot,
    enabled: data.enabled === true,
    alreadyEnabled: data.alreadyEnabled === true,
    exportClosure: { closed: closure.closed === true, alreadyClosed: closure.alreadyClosed === true },
    readiness,
  }
}

export type StockPrepProjectPilotEnableOutcome =
  /** The marker landed (or was already there — `result.alreadyEnabled`); `state` is the pilot as re-read afterwards. */
  | { kind: 'done'; result: StockPrepProjectPilotEnabled; state: StockPrepProjectPilotState | null }
  /** The typed number does not match the project: NOTHING was sent. */
  | { kind: 'mismatch' }
  /** This caller does not hold the ADMIN tier: nothing was sent. */
  | { kind: 'not_permitted' }
  /** The server refused (NOT_READY with its failing ids, ARCHIVED, WRITE_LOCKED, a gate…). */
  | { kind: 'refused'; status: number; code: string | null; failing: string[] }

/**
 * Enable the pilot of ONE project. ADMIN only (`canEnable` is the client mirror; the server re-checks its
 * gate and the whole readiness list). A mismatched confirmation is stopped HERE, before any request.
 * There is NO disable counterpart (R-53 ②): a mistaken enable is an owner-approved runbook operation.
 */
export async function enableStockPreparationProjectPilot(
  deps: { targetApi: StockPreparationProjectTargetApi | null; canEnable: boolean },
  projectNo: string,
  typedProjectNo: string,
): Promise<StockPrepProjectPilotEnableOutcome> {
  const api = deps.targetApi
  if (!api || !deps.canEnable || typeof api.enablePilot !== 'function') return { kind: 'not_permitted' }
  if (!stockPrepProjectNumbersMatch(projectNo, typedProjectNo)) return { kind: 'mismatch' }
  let result: StockPrepProjectPilotEnabled
  try {
    result = await api.enablePilot(projectNo.trim(), typedProjectNo.trim())
  } catch (error) {
    const failing = error instanceof StockPreparationProjectTargetCallError && Array.isArray(error.detailFailing) ? error.detailFailing : []
    return { kind: 'refused', status: projectTargetErrorStatus(error), code: projectTargetErrorCode(error), failing }
  }
  let state: StockPrepProjectPilotState | null = null
  if (typeof api.getPilot === 'function') {
    try { state = await api.getPilot(projectNo.trim()) } catch { state = null }
  }
  return { kind: 'done', result, state }
}

// ---------------------------------------------------------------------------
// S3 — save the project-level columns, refresh the overview (ADR §5, register R-37)
// ---------------------------------------------------------------------------

export type StockPrepProjectFieldsSaveOutcome =
  /** Nothing differs from what the server last said: NOTHING was sent. */
  | { kind: 'unchanged' }
  /** The write landed; `saved` is the row as the server now holds it. */
  | { kind: 'saved'; saved: StockPrepProjectFieldsSaved }
  /** The server refused (ARCHIVED / ABSENT / FIELDS_INVALID naming `field` / DISABLED / a gate…). */
  | { kind: 'refused'; status: number; code: string | null; field: StockPrepProjectFieldKey | 'body' | null }

/**
 * Save the three project-level texts — ONLY the changed keys (`stockPrepProjectFieldsChangedPatch`).
 * The server re-checks the gate, the sheet's state and every value; this decides only what is sent.
 */
export async function saveStockPreparationProjectFields(
  api: StockPreparationProjectTargetApi | null,
  projectNo: string,
  original: StockPrepProjectFieldsState,
  draft: StockPrepProjectFieldsDraft,
): Promise<StockPrepProjectFieldsSaveOutcome> {
  const patch = stockPrepProjectFieldsChangedPatch(original.fields, draft)
  if (Object.keys(patch).length === 0) return { kind: 'unchanged' }
  if (!api || typeof api.updateProjectFields !== 'function') return { kind: 'refused', status: 0, code: null, field: null }
  try {
    return { kind: 'saved', saved: await api.updateProjectFields(projectNo.trim(), patch, original) }
  } catch (error) {
    return { kind: 'refused', status: projectTargetErrorStatus(error), code: projectTargetErrorCode(error), field: projectTargetErrorField(error) }
  }
}

export type StockPrepProjectOverviewRefreshOutcome =
  | { kind: 'done'; result: StockPrepProjectOverviewRefreshResult }
  /**
   * Fix round 1 (R6): the server's cooldown — nothing was done; try again in `retryAfterSeconds`. Follow-ups 2 (item 1):
   * `incomplete` — the cooldown follows a refresh that could not write every project, so the overview is not current.
   */
  | { kind: 'cooled'; retryAfterSeconds: number; incomplete: boolean }
  | { kind: 'refused'; status: number; code: string | null }

export async function refreshStockPreparationProjectOverview(
  api: StockPreparationProjectTargetApi | null,
): Promise<StockPrepProjectOverviewRefreshOutcome> {
  if (!api || typeof api.refreshOverview !== 'function') return { kind: 'refused', status: 0, code: null }
  try {
    const answer = await api.refreshOverview()
    if (answer.fresh === false) return { kind: 'cooled', retryAfterSeconds: answer.retryAfterSeconds, incomplete: answer.incomplete === true }
    return { kind: 'done', result: answer }
  } catch (error) {
    return { kind: 'refused', status: projectTargetErrorStatus(error), code: projectTargetErrorCode(error) }
  }
}

export type StockPrepProjectOverviewEnsureOutcome =
  | { kind: 'done'; result: StockPrepProjectOverviewEnsureResult }
  | { kind: 'refused'; status: number; code: string | null }

/** Fix round 1 (R6): 「建立项目总览」 — the PULL tier creates the read-only overview; the server re-checks the gate. */
export async function ensureStockPreparationProjectOverview(
  api: StockPreparationProjectTargetApi | null,
): Promise<StockPrepProjectOverviewEnsureOutcome> {
  if (!api || typeof api.ensureOverview !== 'function') return { kind: 'refused', status: 0, code: null }
  try {
    return { kind: 'done', result: await api.ensureOverview() }
  } catch (error) {
    return { kind: 'refused', status: projectTargetErrorStatus(error), code: projectTargetErrorCode(error) }
  }
}

/** Fix round 1 (R1): whether to offer 「打开项目总览」 — the host decides; no handle or no probe → no. */
export async function probeStockPreparationProjectOverviewReadable(
  api: StockPreparationProjectTargetApi | null,
  handles: { sheetId: string; viewId: string } | null,
): Promise<boolean> {
  if (!handles || !api || typeof api.probeOverviewReadable !== 'function') return false
  try {
    return (await api.probeOverviewReadable(handles)) === true
  } catch {
    return false
  }
}

/**
 * 「修复项目表（重装客户包）」 — offered after a run ON A PROJECT SHEET whose dry run (or write) the
 * server refused 422 TARGET_SCHEMA_INCOMPLETE. A puller gets the repair; anyone else is told whom to
 * ask. Off a project sheet (switch off) nothing is offered: that refusal is about the env sheet and
 * keeps its pre-S2 reading.
 */
export function stockPrepProjectSheetRepairAffordance(
  report: StockPreparationProjectSyncReport | null,
  context: { projectSheet: boolean; canPull: boolean },
): 'repair' | 'contact_puller' | null {
  if (!report || context.projectSheet !== true) return null
  const missingColumns = report.steps.some((step) => (step.id === 'dry-run' && step.reason === 'PLAN_TARGET_SCHEMA_INCOMPLETE')
    || (step.id === 'apply' && step.detail.code === 'TARGET_SCHEMA_INCOMPLETE'))
  if (!missingColumns) return null
  return context.canPull ? 'repair' : 'contact_puller'
}

/**
 * THE REPAIR: the create route's 200 replay (which heals a registered sheet's customer pack server-
 * side — R-36), then the four steps again. A refusal of the replay stops with its code; nothing is
 * pulled. Pull tier only, like the create it replays; the server re-checks.
 */
export async function repairStockPreparationProjectSheet(
  deps: Pick<StockPrepProjectPullDeps, 'targetApi' | 'runSync' | 'canPull'>,
  projectNo: string,
): Promise<StockPrepProjectPullOutcome> {
  const api = deps.targetApi
  if (!api || !deps.canPull) return { kind: 'contact_puller' }
  try {
    await api.create(projectNo)
  } catch (error) {
    return { kind: 'create_refused', status: projectTargetErrorStatus(error), code: projectTargetErrorCode(error) }
  }
  const report = await deps.runSync({ projectSheet: true })
  return { kind: 'synced', mode: 'repaired', createdSheet: false, report, after: await rereadCounts(api, projectNo) }
}
