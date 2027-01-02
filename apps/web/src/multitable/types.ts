// ---------------------------------------------------------------------------
// Multitable TypeScript types — derived from OpenAPI schemas in base.yml
// ---------------------------------------------------------------------------

// S3a (comments shared FE kit extraction): MetaCommentMentionSuggestion, MultitableCommentReaction,
// COMMENT_REACTION_PALETTE, and MultitableComment now live in shared/comments/types.ts (their
// definitions are domain-neutral — nothing in them is multitable-specific). Imported (so
// MultitableCommentInboxItem below can still `extends MultitableComment`) AND re-exported under
// their original names, so every existing import of these 4 names from `'../types'` / `'./types'`
// keeps resolving unchanged.
import type { MetaCommentMentionSuggestion, MultitableCommentReaction, MultitableComment } from '../shared/comments/types'
import { COMMENT_REACTION_PALETTE } from '../shared/comments/types'

export type { MetaCommentMentionSuggestion, MultitableCommentReaction, MultitableComment }
// #5795: the server-side mention search contract (see shared/comments/types.ts).
export type { MetaCommentMentionSearch, MetaCommentMentionSearchResult } from '../shared/comments/types'
export { COMMENT_REACTION_PALETTE }

// --- Field types ---
export type MetaFieldType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'date'
  | 'dateTime'
  | 'formula'
  | 'select'
  | 'multiSelect'
  | 'link'
  | 'person'
  | 'lookup'
  | 'rollup'
  | 'attachment'
  | 'currency'
  | 'percent'
  | 'rating'
  | 'duration'
  | 'url'
  | 'email'
  | 'phone'
  | 'barcode'
  | 'qrcode'
  | 'location'
  | 'longText'
  | 'autoNumber'
  | 'createdTime'
  | 'modifiedTime'
  | 'createdBy'
  | 'modifiedBy'
  | 'button'

export type MetaFieldCreateType = MetaFieldType

export type RowDensity = 'compact' | 'normal' | 'expanded'

// --- Core entities ---
export interface MetaBase {
  createdAt?: string | null
  creatorName?: string | null
  recordCount?: number | null
  id: string
  name: string
  icon?: string | null
  color?: string | null
  ownerId?: string | null
  workspaceId?: string | null
}

export interface MetaSheet {
  id: string
  baseId?: string | null
  name: string
  description?: string | null
  /**
   * 「复制数据表」provenance, as the server sends it on /context `sheets[]` / `sheet` and GET /sheets
   * (ADR multitable-copy-sheet-with-data-adr-20260926.md §6: `copiedFrom: { kind, at, sheetId? }`).
   * Never read this directly — go through `readSheetCopiedFrom` in api/client.ts, the ONE place the
   * wire shape is mapped (so a backend casing change is a one-line fix there). Absent/null = not a copy.
   */
  copiedFrom?: MetaSheetCopiedFromWire | null
}

/** Wire shape of `MetaSheet.copiedFrom` (ADR §6). Loosely typed on purpose: the adapter validates it. */
export interface MetaSheetCopiedFromWire {
  kind?: unknown
  at?: unknown
  sheetId?: unknown
}

/**
 * Normalized copy provenance (output of `readSheetCopiedFrom`). `kind` is the server's
 * `copied_from_kind` ('user' | 'plugin-managed' in S1); `pluginManaged` is true only for the exact
 * 'plugin-managed' kind — the 「不随 PLM 刷新」 badge keys on it. `at` is the copy timestamp, if sent.
 */
export interface MetaSheetCopiedFrom {
  kind: string
  pluginManaged: boolean
  at: string | null
}

export interface MetaField {
  id: string
  name: string
  type: MetaFieldType
  property?: Record<string, unknown>
  order?: number
  required?: boolean
  // Convenience — populated by backend for select fields
  options?: Array<{ value: string; color?: string }>
}

export interface MetaView {
  id: string
  sheetId: string
  name: string
  type: string
  filterInfo?: Record<string, unknown>
  sortInfo?: Record<string, unknown>
  // groupInfo shape (grid nested grouping): `{ fieldIds: string[] }` = ordered 1..3 group levels (NEW),
  // with `{ fieldId: string }` = the legacy single-field shape still WRITTEN as level-1 and READ as a
  // fallback (dual-read) for back-compat. Kanban/Gantt keep using `{ fieldId }` on their own views.
  groupInfo?: Record<string, unknown>
  hiddenFieldIds?: string[]
  // Slice 2/3b (per-view, incl. per-user personal overlay, column order): the server resolves/merges the
  // effective order onto this field (applyPersonalViewOverlay) — the FE never computes the merge. Slice 3b's
  // grid consumer (useMultitableGrid `visibleFields`) renders columns in this order, FAIL-SOFT on
  // stale/unknown/hidden ids. Absent ⇒ natural field order (server `field.order`).
  fieldOrder?: string[]
  config?: Record<string, unknown>
}

// --- Personal (per-user) view config overlay — Slice 3 FE consumption of the Slice 1/2 backend contract ---
// Mirrors packages/core-backend/src/multitable/personal-view-config.ts `PersonalViewConfigOverlay`. LOAD-BEARING
// (design-lock multitable-personal-views-slice3-fe-toggle-design-lock-20260706.md §1-A): the FE NEVER attaches a
// user id to these requests — the server resolves the target user from the JWT actor alone.
export interface PersonalViewConfigOverlay {
  filterInfo?: Record<string, unknown>
  sortInfo?: Record<string, unknown>
  groupInfo?: Record<string, unknown>
  hiddenFieldIds?: string[]
  fieldOrder?: string[]
}

export interface PersonalViewConfigResponse {
  viewId: string
  config: PersonalViewConfigOverlay | null
  updatedAt: string | null
}

export interface DeletePersonalViewConfigResponse {
  viewId: string
  deleted: boolean
}

// --- Conditional formatting (MF3) ---
// Mirrors `packages/core-backend/src/multitable/conditional-formatting-service.ts`.
// Backend is the canonical source — keep shapes in sync when extending.
export type ConditionalFormattingOperator =
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'eq'
  | 'neq'
  | 'between'
  | 'contains'
  | 'not_contains'
  | 'is_empty'
  | 'is_not_empty'
  | 'is_today'
  | 'is_in_last_n_days'
  | 'is_in_next_n_days'
  | 'is_overdue'
  | 'is_true'
  | 'is_false'

export interface ConditionalFormattingStyle {
  backgroundColor?: string
  textColor?: string
  applyToRow?: boolean
}

export interface ConditionalFormattingRule {
  id: string
  order: number
  fieldId: string
  operator: ConditionalFormattingOperator
  value?: unknown
  style: ConditionalFormattingStyle
  enabled: boolean
}

export const CONDITIONAL_FORMATTING_RULE_LIMIT = 20

// --- Range-based SCALE conditional formatting (A5: data bar / color scale / icon set) ---
// Distinct from the operator-match rules above: a scale rule applies to EVERY
// cell of a numeric field, mapping each value against the field's min/max range.
// A5-1 = data bar. Mirrors backend conditional-formatting-service.ts.
export type ConditionalFormattingScaleKind = 'dataBar' | 'colorScale' | 'iconSet'
export interface ConditionalFormattingScaleRange {
  mode: 'auto' | 'fixed'
  min?: number
  max?: number
}
export interface ConditionalFormattingDataBarConfig {
  color: string
  negativeColor?: string
  showValue?: boolean
}
export interface ConditionalFormattingColorScaleStop { at: 'min' | 'mid' | 'max'; color: string }
export interface ConditionalFormattingColorScaleConfig { stops: ConditionalFormattingColorScaleStop[] }
export type ConditionalFormattingIconSetName = 'arrows3' | 'traffic3' | 'signs3'
export interface ConditionalFormattingIconSetConfig { set: ConditionalFormattingIconSetName; thresholds: [number, number] }
export interface ConditionalFormattingScaleRule {
  id: string
  order: number
  fieldId: string
  kind: ConditionalFormattingScaleKind
  enabled: boolean
  range: ConditionalFormattingScaleRange
  dataBar?: ConditionalFormattingDataBarConfig
  colorScale?: ConditionalFormattingColorScaleConfig
  iconSet?: ConditionalFormattingIconSetConfig
}
export const CONDITIONAL_FORMATTING_SCALE_RULE_LIMIT = 20

// --- Conditional field-visibility (form-conditional-fields MVP) ---
// A field's `property.visibilityRule` is a single condition on ANOTHER field's
// value in the same record; the form view shows/hides the field accordingly.
// Reuses the conditional-formatting operator vocabulary. PRESENTATION ONLY — not
// a security boundary (see utils/field-visibility.ts). Mirrors backend
// `field-visibility-rule.ts`.
//
// The SAME shape is reused for `property.requiredWhen` (conditional-required /
// "required-IF"): a field required in the form only when the condition holds.
// One condition grammar serves show-IF and required-IF — see
// `getFieldRequiredWhenRule` / `isFieldConditionallyRequired` in
// utils/field-visibility.ts.
export interface FieldVisibilityRule {
  fieldId: string
  operator: ConditionalFormattingOperator
  value?: unknown
}

// --- Public-form LOGIC layer (A4: multi-page/section · URL-prefill ·
// post-submit redirect · thank-you customization). Mirrors backend
// `form-layout.ts`. Stored under `view.config.formLayout` (SEPARATE from
// publicForm access-control) and surfaced to the public renderer as the SAFE
// `MetaFormContext.formLayout` projection. Backend is canonical — keep shapes
// in sync. SECURITY: pages = render-only grouping (never gate validation);
// prefill = client-seeding allowlist (never authorization); redirect = a
// validated same-origin relative path (open-redirect defense); confirmation =
// author data rendered as plain text (never v-html). ---
export interface FormPage {
  id: string
  title?: string
  description?: string
  fieldIds: string[]
}

export interface FormPrefillConfig {
  prefillableFieldIds: string[]
}

export interface FormRedirectConfig {
  url: string
}

export interface FormConfirmationConfig {
  title?: string
  body?: string
}

export interface FormLayoutConfig {
  pages?: FormPage[]
  prefill?: FormPrefillConfig
  redirect?: FormRedirectConfig
  confirmation?: FormConfirmationConfig
}

export interface MetaRecord {
  id: string
  version: number
  data: Record<string, unknown>
  // Record-locking metadata (top-level, NOT a data field). `canUnlock` is the server-authoritative
  // per-row gate for showing the unlock action; only meaningful when `locked` is true.
  locked?: boolean
  lockedBy?: string | null
  lockedAt?: string | null
  canUnlock?: boolean
}

// --- Pagination ---
export interface MetaPage {
  offset: number
  limit: number
  total: number
  hasMore: boolean
}

// --- View data (GET /api/multitable/view) ---
export interface MetaViewData {
  id: string
  fields: MetaField[]
  rows: MetaRecord[]
  linkSummaries?: Record<string, Record<string, LinkedRecordSummary[]>>
  personSummaries?: Record<string, Record<string, PersonSummary[]>>
  attachmentSummaries?: Record<string, Record<string, MetaAttachment[]>>
  view?: MetaView | null
  meta?: MetaViewMeta
  page?: MetaPage
}

export interface MetaViewMeta {
  stockPreparationBomReviewFields?: Partial<Record<
    'projectNo' | 'active' | 'componentCode' | 'componentName' | 'parentComponentCode' | 'path', string
  >>
  stockPreparationProcurementFields?: Partial<Record<
    'projectNo' | 'active' | 'makeOrBuy' | 'procurementReply' | 'procurementDone' | 'procurementReplyDate' | 'warehouseDone'
    | 'componentSourceId' | 'componentCode' | 'componentName', string
  >>
  warnings?: string[]
  computedFilterSort?: boolean
  ignoredSortFieldIds?: string[]
  ignoredFilterFieldIds?: string[]
  /** Present exactly when the server narrowed the read to a batch. `total`: the batch records this reader can read. */
  batchRows?: { total: number; partial?: boolean }
  capabilityOrigin?: MetaCapabilityOrigin
  permissions?: MetaScopedPermissions
}

export interface MetaFieldPermission {
  visible: boolean
  readOnly: boolean
}

export interface MetaViewPermission {
  canAccess: boolean
  canConfigure: boolean
  canDelete: boolean
}

export interface MetaRowActions {
  canEdit: boolean
  canDelete: boolean
  canComment: boolean
  /** R-66: set by the server only where `canDelete` is false because the row is a PLM row the stock-preparation
   *  pull maintains (nobody may delete it). The delete entry is then shown disabled with the reason. */
  deleteBlockedReason?: 'plm_row'
  /** 人工补充行 (ADR adr-stock-prep-manual-rows-20261030 §3.7, OQ3): set by GET /view and GET /records/:id only on a
   *  manual supplementary row, for every actor who can read it — the grid's 「人工补充」 label. A DISPLAY mark only:
   *  no editing control is ever gated on it alone (#6664 note N2); they read /context's `stockPreparationManualRows`. */
  manualSupplement?: true
}

/** 人工补充行 (ADR adr-stock-prep-manual-rows-20261030 §3.7): the state of a registered project sheet's manual rows. */
export type MetaManualRowsState = 'allowed' | 'disabled' | 'unavailable'
/** The closed reasons the host sends with `unavailable` (ADR §3.1). */
export type MetaManualRowsUnavailableReason =
  | 'lock_missing'
  | 'project_archived'
  | 'project_sheets_off'
  | 'contract_mismatch'
  | 'registry_unreadable'

/**
 * /context `capabilities.stockPreparationManualRows` as the host sends it (multitable/stock-preparation-manual-rows-gate.ts
 * ManualRowsContextBlock): only on a registered project sheet (P_reg), only to an actor who can create, edit or delete.
 * Every id list is SHEET-level; the web narrows them by the actor's field permissions (utils/manual-rows.ts, N5).
 */
export interface MetaManualRowsContextBlock {
  allowUnnumberedParents?: true
  stableParentOptions?: true
  state: MetaManualRowsState
  /** Only with `unavailable`. */
  reason?: string
  /** The six fillable columns (physical ids) PATCH /records/:recordId/manual-fields may write on a manual row. */
  editableFieldIds: string[]
  /** The columns a manual-row create needs a value for (名称, then every column whose own validation requires it). */
  requiredFieldIds: string[]
  /** The 新增人工补充行 dialog's columns in its order (名称, 总用量, 图号, 规格, 材料, 用量, 备注 — the present ones). */
  dialogFieldIds?: string[]
  /**
   * ADR §12.6: the physical ids of 父组件图号 / 父组件名称 — sent ONLY when the manual-row routes accept the pair on this
   * sheet AND this actor may write both columns (rule P7). Never part of `editableFieldIds`: the two cells are never
   * edited one at a time; they change together through the dialog / the drawer's 「修改父组件」.
   */
  parentFieldIds?: MetaManualRowParentFieldIds
  /**
   * ADR §12.6 / §12.3 P5: the physical id of the row's OWN 图号 column — sent ONLY beside `parentFieldIds`, and only when
   * this actor may READ that column. Absent beside the pair = the actor cannot read 图号: PATCH …/manual-fields refuses
   * their change of an existing row's parent (403), while a new row can still be given one. An id only, never a value.
   */
  componentCodeFieldId?: string
  /** The selected component’s own name, when the actor can read it along with its code. */
  componentNameFieldId?: string
}

export interface MetaManualRowParentFieldIds {
  code: string
  name: string
}

/** ADR §12.6: one entry of GET /sheets/:sheetId/manual-rows/parent-options (values exactly as stored, never trimmed). */
export type MetaManualParentRef = { kind: 'new' } | { kind: 'parent'; id: string } | { kind: 'record'; id: string }

export interface MetaManualRowParentOption {
  parentId?: string
  recordId?: string
  childRecordId?: string
  code: string
  name: string | null
  /** 'parent' = a 父组件 already used on some row (with `childCount`); 'component' = a row's own 图号 + 名称. */
  kind: 'parent' | 'component'
  childCount?: number
}

export interface MetaManualRowParentOptionsPage {
  items: MetaManualRowParentOption[]
  truncated: boolean
  /** Only for a request that names a `component`, and only when the server is sure of it. */
  childParent?: { code: string; name: string }
}

/**
 * 备料 「查看子件」 / 「查看所有使用位置」: /context `capabilities.stockPreparationBomRelations` as the host sends it
 * (multitable/stock-preparation-bom-relations-context.ts) — physical main-template column IDs issued only for
 * readable stock-preparation columns. The optional IDs help distinguish rows with the same material caption.
 */
export interface MetaBomRelationsBlock {
  componentSourceFieldId: string
  parentSourceFieldId: string
  activeFieldId: string
  componentCodeFieldId: string
  componentNameFieldId: string
  componentSpecFieldId?: string
  totalQuantityFieldId?: string
  projectNoFieldId?: string
}

/** The block as the web reads it (utils/manual-rows.ts readManualRowsBlock): every list present, malformed → unavailable. */
export interface MetaManualRowsBlock {
  allowUnnumberedParents?: true
  stableParentOptions?: true
  state: MetaManualRowsState
  reason?: string
  editableFieldIds: string[]
  requiredFieldIds: string[]
  dialogFieldIds: string[]
  /** Present only when /context sent a well-formed pair (ADR §12.6); absent ⇒ no parent picker anywhere. */
  parentFieldIds?: MetaManualRowParentFieldIds
  /** The row's own 图号 column — kept only beside a well-formed `parentFieldIds` (absent ⇒ no drawer 「修改父组件」). */
  componentCodeFieldId?: string
  /** The selected component’s own name, when the actor can read it along with its code. */
  componentNameFieldId?: string
}

export interface MetaScopedPermissions {
  fieldPermissions?: Record<string, MetaFieldPermission>
  viewPermissions?: Record<string, MetaViewPermission>
  rowActions?: MetaRowActions
  rowActionOverrides?: Record<string, MetaRowActions>
}

// --- Context (GET /api/multitable/context) ---
export interface MetaContext {
  businessAssistantFollowUpViewId?: string
  base?: MetaBase | null
  sheet?: MetaSheet | null
  sheets: MetaSheet[]
  views: MetaView[]
  capabilities: MetaCapabilities
  capabilityOrigin?: MetaCapabilityOrigin
  fieldPermissions?: Record<string, MetaFieldPermission>
  viewPermissions?: Record<string, MetaViewPermission>
  // Slice 3: view ids for which THIS actor has a persisted personal override (server-applied on the returned
  // `views`). The FE "My view" toggle initializes from this so its state reflects the server, not local
  // guesswork. Absent/empty ⇒ no personal rows / flag-off. Actor-scoped — never another user's rows.
  personalOverrideViewIds?: string[]
  // 客户反馈 2026-09-24 #4c: the instance business timezone (IANA id) date-times are shown and parsed in.
  // Server-provided (MULTITABLE_BUSINESS_TIMEZONE, default Asia/Shanghai); absent from an older server.
  businessTimezone?: string
}

// --- Record context (GET /api/multitable/records/:recordId) ---
export interface MetaRecordContext {
  sheet: MetaSheet
  view?: MetaView | null
  fields: MetaField[]
  record: MetaRecord
  capabilities: MetaCapabilities
  capabilityOrigin?: MetaCapabilityOrigin
  fieldPermissions?: Record<string, MetaFieldPermission>
  viewPermissions?: Record<string, MetaViewPermission>
  rowActions?: MetaRowActions
  commentsScope: MetaCommentsScope
  linkSummaries?: Record<string, LinkedRecordSummary[]>
  personSummaries?: Record<string, PersonSummary[]>
  attachmentSummaries?: Record<string, MetaAttachment[]>
  // 客户反馈 2026-09-24 #4c: the instance business timezone — same value and meaning as MetaContext's.
  businessTimezone?: string
}

export type MetaRecordRevisionAction = 'create' | 'update' | 'delete'

// #15 recycle bin — a deleted record sitting in the trash, restorable.
export interface MetaDeletedRecord {
  recordId: string
  sheetId: string
  data: Record<string, unknown>
  originalVersion: number
  createdBy: string | null
  deletedBy: string | null
  /** Backend-resolved display name (name → email) for `deletedBy`; null when unresolved → fall back to the id. */
  deletedByName?: string | null
  deletedAt: string
  /** R-66: on a stock-preparation template sheet, why the server would refuse restoring this row (a live row holds
   *  its key, or the key column is unresolvable). Absent ⇒ restorable as before. Display only; the route decides. */
  restoreBlocked?: 'plm_key_active' | 'plm_key_unresolved'
}

export interface MetaRecordRevision {
  id: string
  sheetId: string
  recordId: string
  version: number
  action: MetaRecordRevisionAction
  source: string
  actorId: string | null
  /** Backend-resolved display name (name → email) for `actorId`; null when unresolved → fall back to the id. */
  actorName?: string | null
  changedFieldIds: string[]
  patch: Record<string, unknown>
  snapshot: Record<string, unknown> | null
  createdAt: string
  /** R11 back-reference (OD-W2-5a): the source record-version this `source='restore'` change restored from, else
   *  null/absent. Optional so a pre-R11 backend payload still typechecks. The badge renders only when non-null. */
  restoredFromVersion?: number | null
}

/** Global History & Point-in-Time Restore — base-level read-only history center (T2/T3). */
export interface HistoryBatchSummary {
  batchId: string
  sheetId: string
  actorId: string | null
  actorName?: string | null
  source: string
  action: string
  createdAt: string
  /** Post-permission-filter counts (LOCK-3) — never the raw stored count. */
  visibleAffectedRecordCount: number
  visibleAffectedFieldCount: number
  provenanceQuality: 'stamped' | 'legacy'
}

export interface HistoryChange {
  sheetId: string
  recordId: string
  action: string
  version: number
  changedFieldIds: string[]
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  /** R11 back-reference: the source record-version this `source='restore'` change restored from, else
   *  null/absent. Optional so a pre-R11 backend payload still typechecks. The badge renders only when non-null. */
  restoredFromVersion?: number | null
}

export interface HistoryBatchDetail {
  batchId: string
  actorId: string | null
  actorName?: string | null
  source: string
  createdAt: string
  visibleAffectedRecordCount: number
  visibleAffectedFieldCount: number
  changes: HistoryChange[]
  /** all-tables-B (R11): server-masked field-id → display-name map, keyed by sheetId, for the fields that
   *  appear in this batch's (post-mask) changes across ALL involved sheets. Optional so a pre-R11 backend
   *  payload still typechecks; the FE degrades to raw ids / active-table names when absent. */
  fieldNames?: Record<string, Record<string, string>>
  /**
   * Person before-side name resolution: flat `userId → { display, inactive? }` for every userId in this
   * batch's (post-mask) person values, BOTH sides. The grid's person cache only knows the CURRENT cell, so
   * a person REMOVED by this change has no cached summary and would render as a raw id — this map is what
   * makes "who was removed" readable. Server-resolved from the same directory as `actorName`; denied person
   * fields' values (and thus their userIds) never reach it.
   */
  personNames?: Record<string, { display: string; inactive?: boolean }>
  /**
   * all-tables: masked field-id → TYPE map, per sheet. Companion to `fieldNames`: that one gives a
   * non-active sheet's field its NAME, this one gives its VALUE a type-aware renderer (person/link/date/…)
   * instead of raw JSON. Same masked source; hidden/denied field types never appear.
   */
  fieldTypes?: Record<string, Record<string, string>>
}

export interface MetaRecordSubscription {
  id: string
  sheetId: string
  recordId: string
  userId: string
  createdAt: string
  updatedAt: string
}

export interface MetaRecordSubscriptionStatus {
  subscribed: boolean
  subscription: MetaRecordSubscription | null
  items?: MetaRecordSubscription[]
}

// B1-S1 D0-A: `notification.sent` is the durable in-app notification from a
// side-effecting send_notification button action (carries a custom `message`).
export type MetaRecordSubscriptionNotificationType = 'record.updated' | 'comment.created' | 'notification.sent'

export interface MetaRecordSubscriptionNotification {
  id: string
  sheetId: string
  recordId: string
  userId: string
  eventType: MetaRecordSubscriptionNotificationType
  actorId: string | null
  revisionId: string | null
  commentId: string | null
  /** Custom message body — populated for `notification.sent`; null for watcher events. */
  message: string | null
  createdAt: string
  readAt: string | null
}

// --- Form context (GET /api/multitable/form-context) ---
export interface MetaFormContext {
  mode: 'form'
  readOnly: boolean
  submitPath: string
  sheet: MetaSheet
  view?: MetaView | null
  fields: MetaField[]
  capabilities: MetaCapabilities
  capabilityOrigin?: MetaCapabilityOrigin
  fieldPermissions?: Record<string, MetaFieldPermission>
  viewPermissions?: Record<string, MetaViewPermission>
  rowActions?: MetaRowActions
  record?: MetaRecord | null
  commentsScope?: MetaCommentsScope | null
  attachmentSummaries?: Record<string, MetaAttachment[]>
  // A4: SAFE projection of the public-form logic config (pages / prefill
  // allowlist / validated redirect / confirmation). Absent ⇒ the form renders
  // exactly today's flat single-page form (backward-compatible).
  formLayout?: FormLayoutConfig | null
  // 客户反馈 2026-09-24 #4c: the instance business timezone — same value and meaning as MetaContext's.
  businessTimezone?: string
}

// --- Capabilities ---
export interface MetaCapabilities {
  canRead: boolean
  canCreateRecord: boolean
  canEditRecord: boolean
  canDeleteRecord: boolean
  canManageFields: boolean
  canManageSheetAccess: boolean
  /** Whole-sheet delete authority for the SELECTED sheet, server-derived by /context from the same gate
   *  `DELETE /sheets/:sheetId` enforces (hasSheetLifecycleAuthority: global schema authority OR sheet-scoped
   *  admin). Deliberately NOT a mirror of canManageFields, which a sheet-scoped full-write holder also has while
   *  the route refuses them. Optional — absent/false ⇒ the delete entry is HIDDEN (fail-closed, same discipline as
   *  pitResetEnabled). Single-sheet by construction: it describes the current sheet only, never the rail's others. */
  canDeleteSheet?: boolean
  /** T8-2 Reset flag-visibility signal (#3239): flag-derived (MULTITABLE_ENABLE_PIT_RESET ∧ sheet-admin), set by
   *  /context. Optional — absent/false ⇒ the Reset entry is HIDDEN (the FE half of "inert until enabled"). */
  pitResetEnabled?: boolean
  /** Interim revert-execute master-gate flag-visibility signal (current-risk mitigation): flag-derived
   *  (MULTITABLE_ENABLE_SHEET_REVERT ∧ sheet-admin), set by /context — SAME pattern as pitResetEnabled. Optional —
   *  absent/false ⇒ the Revert entry is HIDDEN (fail-closed, same discipline as Reset). Consumed by the
   *  exact-anchor Global History picker; the client never reads an environment variable directly. */
  sheetRevertEnabled?: boolean
  /** Slice 3 personal-views "My view" toggle flag-visibility signal (design-lock
   *  multitable-personal-views-slice3-fe-toggle-design-lock-20260706.md §7 Q1): flag-derived
   *  (MULTITABLE_ENABLE_PERSONAL_VIEWS), set by /context. Optional — absent/false ⇒ the toggle + reset-to-shared
   *  action are HIDDEN and no personal-config request is ever emitted (G-FE-4). NOT a client-side env const. */
  personalViewsEnabled?: boolean
  canManageViews: boolean
  canComment: boolean
  canManageAutomation: boolean
  canExport: boolean
  // Sheet-level notify capability (B1-S1 send_notification button gate). Server-enforced
  // (the route is authoritative); the FE mirror is OPTIONAL so existing capability fixtures
  // need not set it — treat absent as false. Full sheet write/admin only (not write-own).
  canSendNotification?: boolean
  /**
   * 记录级送审 (多维表 × 审批 阶段二, design §4.2): server-derived from the multitable-namespaced
   * `multitable:submit-approval` permission. OPTIONAL and fail-closed — absent/false hides the
   * drawer's 送审 entry entirely, and the route re-enforces it (plus `approvals:write`, which
   * `createApproval` checks on its own side). Never derived from canEditRecord or a role string.
   */
  canSubmitApproval?: boolean
  /**
   * 「复制数据表」entry visibility (ADR multitable-copy-sheet-with-data-adr-20260926.md §3): set by
   * /context as `hasFullTableReadAccess` on the CURRENT sheet ∧ `resolveBaseWritable` on its Base.
   * OPTIONAL and fail-closed — absent/false hides every copy entry (rail action + the 存为模板 hand-off
   * link). Display only: POST /sheets/:id/copy re-runs both gates server-side. Single-sheet by
   * construction, like canDeleteSheet — never applied to the rail's other rows.
   */
  canCopySheet?: boolean
  /**
   * Customer feedback 2026-10-27: set by /context ONLY when true — the sheet's rows are maintained by the
   * stock-preparation plugin (a `stockPreparation*` field namespace ∧ a plugin registry row), and
   * `POST /records/:id/duplicate` answers 409 RECORD_DUPLICATE_REFUSED_PLUGIN_MAINTAINED_SHEET there. Sent only
   * to an actor who could otherwise create. The drawer's duplicate entry is shown disabled with the reason.
   * Absent ⇒ unchanged. Display only: the route refuses on its own.
   */
  recordDuplicateBlocked?: boolean
  /**
   * R68 (#6454 judge note): set by /context ONLY when true — the sheet has a column people may not write
   * (`property.humanWriteLock`, the 备料 project sheet's PLM columns) that its own validation also marks
   * required, so a person-created record can never pass (empty fails the rule, filled is a locked write).
   * Sent only to an actor who could otherwise create. The workbench then hides its hand-create entries
   * (toolbar add / import, grid "+ row", duplicate, new form submission) and says why. Absent ⇒ unchanged.
   * Display only: every create route keeps its own refusal.
   */
  recordCreateBlockedByLock?: boolean
  /**
   * 人工补充行 (ADR adr-stock-prep-manual-rows-20261030 §3.7): set by /context ONLY on a registered project sheet, to an
   * actor who can create, edit or delete. While it is present — whatever its state — the workbench hides EVERY generic
   * create entry and shows either 「新增人工补充行」 (state `allowed`) or the state's reason; the drawer offers
   * 「复制为新行」 (`allowed`); the six fillable cells of a manual row write through PATCH …/manual-fields. Absent ⇒
   * unchanged. Display only: every route re-gates on its own (generic create answers 409 / 503 by state).
   */
  stockPreparationManualRows?: MetaManualRowsContextBlock
  /** Whether the current sheet supports the manual-row filter for this reader. */
  stockPreparationManualRowsFilter?: true
  stockPreparationRowHandoffs?: true
  /** Physical IDs the server admits for previous entries on this registered stock-preparation sheet. */
  stockPreparationFillHistory?: { fieldIds: string[]; readOnlyViewIds?: string[] }
  /**
   * 备料 「查看子件」 / 「查看所有使用位置」 (owner question 2026-11-07): set by /context ONLY on a stock-preparation
   * main-template sheet, to any reader who may read the five columns (see MetaBomRelationsBlock). The record drawer then
   * offers the two viewer-only filters (utils/bom-relations.ts); absent ⇒ no buttons. Display only: the narrowing is
   * the GET /view `viewerFilter` parameter, which never writes the view.
   */
  stockPreparationBomRelations?: MetaBomRelationsBlock
  /**
   * 备料分批拉取第一期 step 3: set by /context ONLY on a sheet the host stamped closed for generic grid export
   * (a stock-preparation pilot project sheet; `canExport` is then already false for everyone). The workbench
   * keeps its export buttons visible but DISABLED with the reason, and re-checks before it builds a
   * selected-rows CSV / XLSX in the browser. Absent ⇒ unchanged. Display only: the export route refuses itself
   * (403 MULTITABLE_GRID_EXPORT_CLOSED) and copy-with-data refuses too. Print and copy-selection stay open.
   */
  gridExportClosure?: { reason: string }
}

export interface YjsPresenceUser {
  id: string
  fieldIds: string[]
}

export interface YjsRecordPresence {
  recordId: string
  activeCount: number
  users: YjsPresenceUser[]
}

export interface MetaCapabilityOrigin {
  source: 'admin' | 'global-rbac' | 'sheet-grant' | 'sheet-scope'
  hasSheetAssignments: boolean
}

export type MetaSheetPermissionAccessLevel = 'read' | 'write' | 'write-own' | 'admin'
export type MetaSheetPermissionSubjectType = 'user' | 'role' | 'member-group'

export interface MetaSheetPermissionEntry {
  subjectType: MetaSheetPermissionSubjectType
  subjectId: string
  accessLevel: MetaSheetPermissionAccessLevel
  permissions: string[]
  label: string
  subtitle?: string | null
  isActive: boolean
}

/**
 * 客户反馈 2026-10-21 item 1: whether the DingTalk person-message sender would reach a local user id
 * (POST …/automations/dingtalk-person-recipient-status). Booleans only — the server sends no name.
 */
export interface DingTalkPersonRecipientStatus {
  userId: string
  exists: boolean
  active: boolean
  dingtalkLinked: boolean
}

export interface MetaSheetPermissionCandidate {
  subjectType: MetaSheetPermissionSubjectType
  subjectId: string
  label: string
  subtitle?: string | null
  isActive: boolean
  accessLevel?: MetaSheetPermissionAccessLevel | null
  dingtalkBound?: boolean | null
  dingtalkGrantEnabled?: boolean | null
  dingtalkPersonDeliveryAvailable?: boolean | null
}

export interface MetaFieldPermissionEntry {
  fieldId: string
  subjectType: MetaSheetPermissionSubjectType
  subjectId: string
  subjectLabel?: string
  subjectSubtitle?: string | null
  isActive?: boolean
  visible: boolean
  readOnly: boolean
}

export interface MetaViewPermissionEntry {
  viewId: string
  subjectType: MetaSheetPermissionSubjectType
  subjectId: string
  subjectLabel?: string
  subjectSubtitle?: string | null
  isActive?: boolean
  permission: string
}

// --- Comments ---
export interface MetaCommentsScope {
  targetType: string
  targetId: string
  baseId?: string | null
  sheetId?: string | null
  viewId?: string | null
  recordId?: string | null
  targetFieldId?: string | null
  containerType: string
  containerId: string
}


export interface MultitableCommentPresenceSummary {
  containerId: string
  targetId: string
  spreadsheetId?: string
  rowId?: string
  unresolvedCount: number
  fieldCounts: Record<string, number>
  mentionedCount: number
  mentionedFieldCounts: Record<string, number>
}

export interface CommentMentionSummaryItem {
  rowId: string
  mentionedCount: number
  unreadCount: number
  mentionedFieldIds: string[]
}

export interface CommentMentionSummary {
  spreadsheetId: string
  unresolvedMentionCount: number
  unreadMentionCount: number
  mentionedRecordCount: number
  unreadRecordCount: number
  items: CommentMentionSummaryItem[]
}

export interface MultitableCommentInboxItem extends MultitableComment {
  unread: boolean
  mentioned: boolean
  baseId?: string | null
  sheetId?: string | null
  viewId?: string | null
  recordId?: string | null
  /**
   * G-10 (docket #68): server-projected display name for the matching id, when resolvable.
   * Additive — the id fields above are unchanged. Render name-first with an id fallback
   * (`baseName ?? baseId`, same pattern as the existing `authorName ?? authorId`); `recordId` has no
   * `recordName` counterpart (no cheap server-side record-title resolver exists yet).
   */
  baseName?: string | null
  sheetName?: string | null
  viewName?: string | null
  fieldName?: string | null
}

export type MetaCommentInboxItem = MultitableCommentInboxItem

export interface MultitableCommentInboxPage {
  items: MultitableCommentInboxItem[]
  total: number
  limit: number
  offset: number
}

export interface MultitableSheetPresenceUser {
  id: string
}

export interface MultitableSheetPresence {
  sheetId: string
  activeCount: number
  users: MultitableSheetPresenceUser[]
}

// --- Link records ---
export interface LinkedRecordSummary {
  id: string
  display: string
}

// --- Native person (人员, design 2026-06-16) display source ---
// Parallel to LinkedRecordSummary but keyed by `userId` (NOT a recordId): the native person
// value is just `userId[]`, so the renderer hydrates display from `personSummaries` rather than
// `linkSummaries`. Server-assembled from the users table at view-assembly time.
export interface PersonSummary {
  id: string
  display: string
  /** 2c-S4: the stored assignee's user is deactivated (displayed read-only, not re-assignable). */
  inactive?: boolean
}

export interface LinkFieldRef {
  id: string
  name: string
  type: string
}

export interface LinkOptionsData {
  field: LinkFieldRef
  targetSheet: MetaSheet
  selected: LinkedRecordSummary[]
  records: LinkedRecordSummary[]
  page: MetaPage
}

// --- Patch ---
export interface CellChange {
  recordId: string
  fieldId: string
  value?: unknown
  expectedVersion?: number
}

export interface RecordVersion {
  recordId: string
  version: number
}

export interface PatchFailure {
  recordId: string
  code: string
  message: string
  serverVersion?: number
}

export interface PatchResult {
  updated: RecordVersion[]
  failed?: PatchFailure[]
  records?: Array<{ recordId: string; data: Record<string, unknown> }>
  linkSummaries?: Record<string, Record<string, LinkedRecordSummary[]>>
  attachmentSummaries?: Record<string, Record<string, MetaAttachment[]>>
  relatedRecords?: Array<{ sheetId: string; recordId: string; data: Record<string, unknown> }>
  /** W3-5: the server-minted batchId this commit's revision(s) were grouped under — absent only if the
   *  server predates the seam. Lets a caller deep-link into the History Center for this exact commit. */
  batchId?: string
}

// --- Form submit ---
export interface FormSubmitResult {
  mode: 'create' | 'update'
  record: MetaRecord
  commentsScope: MetaCommentsScope
  attachmentSummaries?: Record<string, MetaAttachment[]>
}

// --- Record summary ---
export interface RecordSummaryPage {
  records: LinkedRecordSummary[]
  displayMap: Record<string, string>
  page: MetaPage
}

// --- Template library ---
export interface MetaTemplateField {
  id: string
  name: string
  type: MetaFieldType
  order?: number
  options?: string[]
  property?: Record<string, unknown>
  description?: string
}

export interface MetaTemplateView {
  id: string
  name: string
  type: string
  groupByFieldId?: string
  dateFieldId?: string
  titleFieldId?: string
  hiddenFieldIds?: string[]
  config?: Record<string, unknown>
}

/** Template-local batch workflow descriptor. Field ids are template field ids, never source sheet ids. */
export interface MetaTemplateBatchWorkflowField {
  id: string
  type: string
  required: boolean
}

export interface MetaTemplateBatchWorkflow {
  version: 1
  definitionId: string | null
  fields: MetaTemplateBatchWorkflowField[]
  workflow: {
    templateId?: string | null
    groupFieldIds?: string[]
    ownerFieldId?: string | null
  }
  handlerResults: {
    definitionId: string
    byNode: Record<string, MetaTemplateBatchWorkflowField[]>
  } | null
}

export interface MetaTemplateSheet {
  id: string
  name: string
  description?: string | null
  fields: MetaTemplateField[]
  views: MetaTemplateView[]
  /**
   * Optional batch workflow captured with the table structure.
   * Workflow and definition ids refer to this instance; they are not copied definitions.
   * Absent on older templates.
   */
  batchWorkflow?: MetaTemplateBatchWorkflow
}

export interface MetaTemplate {
  id: string
  name: string
  description: string
  category: string
  icon: string
  color: string
  sheets: MetaTemplateSheet[]
  /**
   * 用户自定义模板(「把这张 Base 存为模板」存下来的)。内置模板不带这个字段。
   * 服务端按租户过滤后才返回,前端只用它做「自定义」角标与删除入口的显隐。
   */
  custom?: boolean
  createdBy?: string | null
  createdAt?: string | null
  /**
   * 自定义模板的可见性:'private' = 只有建它的人看得见(默认),'tenant' = 共享给本租户。
   * 服务端才是执行者(list/get/delete 三处 SQL 都带这个谓词),前端只用它显示角标。
   */
  visibility?: 'private' | 'tenant'
}

/**
 * GET /api/multitable/templates 的返回。customTemplatesUnavailable = 服务端读不出自定义模板
 * 那一段(表没迁移 / 库没起来)时的降级标志位 —— 前端必须显式提示,不能表现成「你没建过模板」。
 */
export interface ListTemplatesResult {
  templates: MetaTemplate[]
  customTemplatesUnavailable?: boolean
}

/** POST /api/multitable/templates —— 从一个 Base 抽结构存成模板(不含任何记录数据)。 */
export interface CreateTemplateFromBaseInput {
  baseId: string
  name?: string
  description?: string
  category?: string
  /** 省略 = private(只有自己看得见)。只有显式 'tenant' 才把模板发布给整个租户。 */
  visibility?: 'private' | 'tenant'
  /**
   * 只存这几张数据表(**省略** = 整个 Base)。服务端把它下推进 SQL 的 WHERE 并且只做交集 ——
   * 这是**收窄**参数,读不到的表不会因为被点名就进模板。上限 50 张,超限 400。
   * 注意:显式传 `[]`(或只有空白字符的 id)= 零匹配 → 400,**不会**退化成「整个 Base」。
   */
  sheetIds?: string[]
  /**
   * 只存这几个字段(**省略** = 选中表的全部可读字段)。同样只做交集,服务端在抽取**之前**过滤,
   * 所以被剔掉的字段不会在模板视图里留下悬空引用。上限 500 个,超限 400。
   * 同样地,显式传 `[]` = 零匹配 → 400:一个「什么都没勾」的请求绝不会被放大成「全都要」。
   */
  fieldIds?: string[]
  /**
   * Opt-in capture of the single requested sheet's batch workflow configuration.
   * Omit the property when false so older callers stay byte-compatible.
   * True still requires the server's schema and automation gates; it never copies records.
   */
  includeBatchWorkflow?: boolean
}

export interface CreateTemplateFromBaseResult {
  template: MetaTemplate
  /** 服务端的降级说明(比如关联字段被转成文本),原样展示给用户。 */
  warnings: string[]
}

export interface InstallTemplateInput {
  baseName?: string
  workspaceId?: string
}

export interface InstallTemplateResult {
  template: MetaTemplate
  base: MetaBase
  /**
   * `batchWorkflowPending` is install-response only. It is not part of the persisted sheet schema.
   * True means a proposal was stored and still needs review; the active batch config was not written.
   */
  sheets: Array<MetaSheet & { batchWorkflowPending?: boolean }>
  fields: MetaField[]
  views: MetaView[]
}

// S2 — POST /templates/:id/dry-run (design 20260611 §2.1). Zero-write install
// simulation: wouldCreate ids derive through the same generator path install
// uses but are illustrative, NOT a promise of the ids a later install creates.
export type TemplateDryRunConflictKind =
  | 'base_exists'
  | 'sheet_exists'
  | 'view_exists'
  // Plan-level self-collision inside a (mis-authored) template (review
  // 2026-06-11 F1) — derived sheet/field/view ids duplicate each other.
  | 'template_duplicate_id'

export interface TemplateDryRunConflict {
  severity: 'error'
  kind: TemplateDryRunConflictKind
  id: string
  name: string
  /** English + stable kind; localize by kind (formula dry-run convention). */
  message: string
}

export interface TemplateDryRunWouldCreate {
  base: { id: string; name: string }
  sheets: Array<{ id: string; name: string; fieldCount: number; viewCount: number }>
  fields: Array<{ id: string; sheetId: string; name: string; type: string }>
  views: Array<{ id: string; sheetId: string; name: string; type: string }>
}

export interface TemplateDryRunResult {
  templateId: string
  wouldCreate: TemplateDryRunWouldCreate
  conflicts: TemplateDryRunConflict[]
  installable: boolean
}

// --- 复制数据表（含数据）S1 (ADR docs/development/multitable-copy-sheet-with-data-adr-20260926.md) ---
// Request body of BOTH `POST /api/multitable/sheets/:sheetId/copy` and `…/copy/dry-run` (ADR §7.1).
// S1 accepts only `permissionMode: 'inherit'` and always targets the source sheet's own Base (no
// `targetBaseId` until S2). The api client builds the body — callers never hand-assemble it.
export type CopySheetPermissionMode = 'inherit'

export interface CopySheetInput {
  name?: string
  withData: boolean
  permissionMode: CopySheetPermissionMode
}

/** Per-column disclosure reason codes the dry-run returns (ADR §3). Unknown codes are kept as strings. */
export type CopySheetFieldDisclosureReason =
  | 'ATTACHMENT_BLANKED'
  | 'SELF_LINK_BLANKED'
  | 'MIRROR_NOT_BUILT'
  | 'DEPENDS_ON_BLANKED_COLUMN'
  | 'BUTTON_DISABLED'
  | 'PROPERTY_HIDDEN_BLANKED'

export interface CopySheetFieldDisclosure {
  fieldId: string
  reason: string
}

export interface CopySheetViewFilterDrop {
  viewId: string
  count: number
}

/**
 * Normalized dry-run answer (zero-write). Only produced AFTER the server's two-sided gate passed —
 * a gate refusal is a 403 with no counts at all, so every count here is safe to show the caller.
 * `rowCount`/`fieldCount`/`rowLimit` are null when the server did not send them.
 */
export interface CopySheetDryRunResult {
  rowCount: number | null
  fieldCount: number | null
  /** Columns the copy will actually build (mirror columns are not built); null when the server sent none. */
  builtFieldCount: number | null
  viewCount: number | null
  overLimit: boolean
  rowLimit: number | null
  fieldDisclosures: CopySheetFieldDisclosure[]
  viewFilterLeavesDropped: CopySheetViewFilterDrop[]
  autoNumberRenumberedRows: number
}

/** Post-commit formula recompute status carried by the 201 body (ADR §3/§8). */
export interface CopySheetFormulaRecompute {
  attempted: number | null
  recomputed: number | null
  failed: boolean
  errorCode: string | null
}

/** Optional values-free counts for the success toast (ADR §3). Each is null when not sent. */
export interface CopySheetResultSummary {
  rowCount: number | null
  fieldCount: number | null
  permissionRowCount: number | null
  recordPermissionRowCount: number | null
}

export interface CopySheetResult {
  sheet: MetaSheet
  /** True when the server answered 201 with `Idempotent-Replayed: true` (same intent within the window). */
  replayed: boolean
  formulaRecompute: CopySheetFormulaRecompute | null
  summary: CopySheetResultSummary
}

// --- Input types ---
export interface CreateBaseInput {
  id?: string
  name: string
  icon?: string
  color?: string
  ownerId?: string
  workspaceId?: string
}

export interface CreateSheetInput {
  id?: string
  baseId?: string
  name: string
  description?: string
  seed?: boolean
}

export interface CreateFieldInput {
  id?: string
  sheetId: string
  name: string
  type?: string
  property?: Record<string, unknown>
  order?: number
}

export interface MetaPreparedPersonField {
  targetSheet: MetaSheet
  fieldProperty: Record<string, unknown>
}

export interface UpdateFieldInput {
  name?: string
  type?: string
  property?: Record<string, unknown>
  order?: number
  /** Move the field to where this one stands: after it when moving down, before it when moving up. Not with `order`. */
  takePlaceOf?: string
}

export interface CreateViewInput {
  id?: string
  sheetId: string
  name: string
  type?: string
  filterInfo?: Record<string, unknown>
  sortInfo?: Record<string, unknown>
  groupInfo?: Record<string, unknown>
  hiddenFieldIds?: string[]
  config?: Record<string, unknown>
}

export interface UpdateViewInput {
  name?: string
  type?: string
  filterInfo?: Record<string, unknown>
  sortInfo?: Record<string, unknown>
  groupInfo?: Record<string, unknown>
  hiddenFieldIds?: string[]
  config?: Record<string, unknown>
}

export interface CreateRecordInput {
  viewId?: string
  sheetId?: string
  data?: Record<string, unknown>
}

export interface PatchRecordsInput {
  viewId?: string
  sheetId?: string
  partialSuccess?: boolean
  changes: CellChange[]
}

/** 人工补充行 (ADR adr-stock-prep-manual-rows-20261030 §3.4): PATCH /records/:recordId/manual-fields — the six fillable
 *  columns of ONE manual row; the answer has the /patch shape (`updated` carries the new version). */
export interface PatchManualRowFieldsInput {
  parentRef?: MetaManualParentRef
  numberParentId?: string
  sheetId?: string
  expectedVersion?: number
  data: Record<string, unknown>
}

export interface FormSubmitInput {
  recordId?: string
  expectedVersion?: number
  publicToken?: string
  data: Record<string, unknown>
}

// --- Attachments ---
export interface MetaAttachment {
  id: string
  filename: string
  mimeType: string
  size: number
  url: string
  thumbnailUrl?: string | null
  uploadedAt: string
}

export interface MetaAttachmentUploadContext {
  sheetId?: string
  recordId?: string
  fieldId?: string
}

export type MetaAttachmentUploadFn = (
  file: File,
  context?: MetaAttachmentUploadContext,
) => Promise<MetaAttachment>

export type MetaAttachmentDeleteFn = (
  attachmentId: string,
  context?: MetaAttachmentUploadContext,
) => Promise<void>

/** The record drawer's `patch` (MetaRecordFieldsPanel / MetaRecordAttachmentsPanel → MetaRecordInspector → the
 *  workbench): an attachment write names the record it was made on, a remove or clear-all that ended after
 *  the drawer moved to another record also the ids it took out, and an upload that adds to the list the ids it
 *  added (an upload that replaces the list names none). Every other edit is (fieldId, value). A listener
 *  writes to the record the third argument names when there is one (not to the record it shows); with a
 *  fourth it takes those ids out of that record's list as it is now, and with a fifth it adds those ids to that
 *  list as it is now: the value is then the list the write started from. */
export type MetaDrawerPatchArgs = [fieldId: string, value: unknown, recordId?: string, removed?: string[], added?: string[]]

// --- Timeline config ---
export interface TimelineConfig {
  startFieldId: string
  endFieldId: string
  zoom: 'day' | 'week' | 'month'
}

export interface MetaGalleryViewConfig {
  titleFieldId?: string | null
  coverFieldId?: string | null
  fieldIds?: string[]
  columns?: number
  cardSize?: 'small' | 'medium' | 'large'
}

export interface MetaCalendarViewConfig {
  dateFieldId?: string | null
  endDateFieldId?: string | null
  titleFieldId?: string | null
  defaultView?: 'month' | 'week' | 'day'
  weekStartsOn?: number
}

export interface MetaKanbanViewConfig {
  groupFieldId?: string | null
  // Optional second (row) grouping dimension — swimlanes. Unset → single-dimension board (legacy).
  swimlaneFieldId?: string | null
  cardFieldIds?: string[]
}

export interface MetaTimelineViewConfig {
  startFieldId?: string | null
  endFieldId?: string | null
  labelFieldId?: string | null
  zoom?: 'day' | 'week' | 'month'
}

export interface MetaGanttViewConfig {
  startFieldId?: string | null
  endFieldId?: string | null
  titleFieldId?: string | null
  progressFieldId?: string | null
  groupFieldId?: string | null
  dependencyFieldId?: string | null
  zoom?: 'day' | 'week' | 'month'
}

export interface MetaHierarchyViewConfig {
  parentFieldId?: string | null
  titleFieldId?: string | null
  defaultExpandDepth?: number
  orphanMode?: 'root' | 'hidden'
}

// --- Record-level permissions ---
// 'none' = a row-level read-deny grant (#18); only effective when the sheet's
// row_level_read_permissions_enabled flag is on, otherwise inert (#2787 contract).
export type RecordPermissionAccessLevel = 'read' | 'write' | 'admin' | 'none'
export type RecordPermissionSubjectType = 'user' | 'role' | 'member-group'

export interface RecordPermissionEntry {
  id: string
  sheetId: string
  recordId: string
  subjectType: RecordPermissionSubjectType
  subjectId: string
  accessLevel: RecordPermissionAccessLevel
  label: string
  subtitle?: string | null
  isActive: boolean
  createdAt?: string
  createdBy?: string
}

// --- Automation rules (V1 engine) ---
export type AutomationTriggerType =
  | 'record.created'
  | 'record.updated'
  | 'record.deleted'
  | 'field.value_changed'
  | 'schedule.cron'
  | 'schedule.interval'
  | 'schedule.date_field'
  | 'webhook.received'
  | 'form.submitted'
  | 'approval.completed'
  | 'approval.task_created'
  // R-69 1c: one values-free summary per integration job (dry run only; R-69 OPEN)
  | 'integration.run_finished'
  // Legacy aliases
  | 'field.changed'

export type ConditionOperator =
  | 'equals'
  | 'not_equals'
  | 'contains'
  | 'not_contains'
  | 'greater_than'
  | 'less_than'
  | 'greater_or_equal'
  | 'less_or_equal'
  | 'is_empty'
  | 'is_not_empty'
  | 'in'
  | 'not_in'

export interface AutomationCondition {
  fieldId: string
  operator: ConditionOperator
  value?: unknown
}

export type AutomationConditionNode = AutomationCondition | ConditionGroup

export interface ConditionGroup {
  conjunction?: 'AND' | 'OR'
  logic?: 'and' | 'or'
  conditions: AutomationConditionNode[]
}

export type AutomationActionType =
  | 'update_record'
  | 'create_record'
  | 'send_webhook'
  | 'send_notification'
  | 'start_approval'
  | 'send_email'
  | 'send_dingtalk_group_message'
  | 'send_dingtalk_person_message'
  | 'send_dingtalk_approval_card'
  | 'delete_record'
  | 'lock_record'
  | 'wait_for_callback'
  | 'condition_branch'
  | 'parallel_branch'
  // FWB activation: create a new record on the rule sheet from approved form values.
  | 'write_approval_form_values'
  // R-69 1b-iii: run an integration job (stock-prep pull, DRY RUN ONLY) on a schedule.cron rule; offered only
  // while the server switch is on (session feature integrationAutomationRunAction). R-69 is OPEN.
  | 'run_integration_job'
  // iPaaS S3-b1: read one approved external source on a schedule. Offered only while the session feature
  // integrationAutomationCallConnection is on. Step names and earlier-step references also need automationStepOutputs.
  | 'call_connection'
  // iPaaS S4-c: reshape the rows an earlier read (or reshape) step produced. Offered only while both
  // integrationAutomationCallConnection and automationStepOutputs are on, and an earlier named producer exists.
  | 'transform_records'
  // Legacy aliases
  | 'notify'
  | 'update_field'

export interface AutomationTrigger {
  type: AutomationTriggerType
  config: Record<string, unknown>
}

export interface AutomationAction {
  type: AutomationActionType
  config: Record<string, unknown>
}

/**
 * start_approval 的后端 config 契约（镜像 packages/core-backend/src/multitable/automation-actions.ts
 * 的 StartApprovalConfig + automation-service.ts validateStartApprovalConfig 接受的可选键）。
 * 编辑器只建模 templateId / formDataMapping / resultWriteback 的三个字段选择器；其余键在保存时
 * 按原样透传（见 MetaAutomationRuleEditor.vue 的 DraftAction.originalConfig + ACTION_OWNED_CONFIG_KEYS，
 * #5739 泛化后所有动作类型共用同一套保留语义）。
 */
export interface StartApprovalResultWritebackConfig {
  statusField?: string
  approverField?: string
  completedAtField?: string
  /** 非 approved 的终态结果是否也回写（默认 false）。 */
  onNonApproved?: boolean
  /** T3-5 跨 base 回写目标：三件要么全无要么全有（字面 id，不支持表达式）。 */
  targetBaseId?: string
  targetSheetId?: string
  targetRecordId?: string
  [key: string]: unknown
}

export interface StartApprovalConfig {
  templateId: string
  formDataMapping: Record<string, string>
  requester?: {
    mode?: 'trigger_actor' | 'rule_creator'
  }
  resultWriteback?: StartApprovalResultWritebackConfig
  [key: string]: unknown
}

export interface AutomationRule {
  id: string
  sheetId: string
  name: string
  triggerType: AutomationTriggerType
  triggerConfig: Record<string, unknown>
  trigger?: AutomationTrigger
  conditions?: ConditionGroup
  actions?: AutomationAction[]
  actionType: AutomationActionType
  actionConfig: Record<string, unknown>
  enabled: boolean
  // A6-1 opt-in: 'workflow_job_v1' persists a per-action WorkflowJob plane; null/'legacy' = off.
  executionMode?: string | null
  createdAt?: string
  updatedAt?: string
  createdBy?: string
}

export interface AutomationStepResult {
  actionType: AutomationActionType
  status: 'success' | 'failed' | 'skipped'
  /** Test-run simulation marker: the step was planned but nothing was dispatched (backend AutomationStepResult.simulated). */
  simulated?: boolean
  output?: unknown
  error?: string
  durationMs?: number
}

export interface AutomationExecution {
  id: string
  ruleId: string
  status: 'success' | 'failed' | 'skipped'
  /**
   * Source / actor that fired the rule. Backend column `triggered_by`
   * (see `multitable_automation_executions` migration). Common values
   * include `event`, `scheduler`, `manual`, or a username when invoked
   * interactively.
   */
  triggeredBy: string
  /**
   * ISO timestamp when the execution started. Backend column
   * `triggered_at`.
   */
  triggeredAt: string
  completedAt?: string
  /**
   * Execution duration in milliseconds. Backend column `duration` is
   * already stored in ms; UI no longer carries a separate `durationMs`
   * alias to avoid the field-name drift that previously left the
   * column blank in `MetaAutomationLogViewer`.
   */
  duration?: number
  steps?: AutomationStepResult[]
  error?: string
}

/**
 * Converged workflow-job status (C1 contract). The A2 read-only runs API emits
 * these at the read boundary (e.g. legacy `success` → `resolved`); the legacy
 * `multitable_automation_executions.status` storage is unchanged.
 */
export type WorkflowJobStatus =
  | 'queued'
  | 'running'
  | 'suspended'
  | 'resolved'
  | 'failed'
  | 'skipped'
  | 'rejected'
  | 'errored'

/** One step of a run, mapped to the C1 WorkflowJob view by the A2 read boundary. */
export interface AutomationRunStepView {
  id: string
  executionId: string
  stepKey: string
  status: WorkflowJobStatus
  upstreamJobId: string | null
  result?: unknown
  error?: string
  /** A6-2: present iff status === 'suspended' — the C1 suspend descriptor. The resume token is
   * admin-detail-only (the runs detail uses it for the Resume action; never shown in the list). */
  suspend?: { reason: string; resumeToken: string }
}

/**
 * A run as returned by the A2 read-only runs API
 * (`GET /api/multitable/automation-executions` + `/:id`, admin-only). Status is
 * the C1 vocabulary; `statusLegacy` keeps the stored value for diagnosis.
 * `triggerEvent` / `ruleSnapshot` are detail-only (omitted in the list view).
 */
export interface AutomationRunView {
  id: string
  ruleId: string
  sheetId: string | null
  status: WorkflowJobStatus
  statusLegacy: string
  triggeredBy: string
  triggeredAt: string
  finishedAt: string | null
  duration: number | null
  error: string | null
  schemaVersion: number | null
  steps: AutomationRunStepView[]
  triggerEvent?: unknown
  ruleSnapshot?: unknown
  /**
   * B3-11 — additive, LIST-ONLY display labels resolved server-side from the
   * current `automation_rules`/`meta_sheets` name (batched lookup, never N+1).
   * Optional because only the list endpoint (`GET /automation-executions`)
   * populates them; detail/retry/resume responses omit them (unchanged).
   * A deleted rule/sheet degrades HONESTLY to the raw id (never `undefined`) —
   * `ruleName === ruleId` / `sheetName === sheetId` signals "unresolved", NOT
   * "same value twice".
   */
  ruleName?: string
  /** `null` when the execution never had a sheetId; the raw sheetId when unresolved. */
  sheetName?: string | null
}

export interface AutomationStats {
  total: number
  success: number
  failed: number
  skipped: number
  /**
   * Average execution duration across all matching executions, in
   * milliseconds. Backend service alias `avg_duration` → `avgDuration`.
   * UI no longer reads a separate `avgDurationMs` alias.
   */
  avgDuration: number
}

// --- Charts ---
// S3: area / funnel / gauge are render-layer additions — the backend aggregates them through the
// same grouped {label,value} pipeline as bar/line/pie (no per-type aggregation math).
// r12: scatter is the one NON-grouped type — a per-record x/y projection (xValue/yValue per dataPoint),
// not a grouped aggregation. It uses x/y/color/sizeFieldId on the dataSource (ignores groupBy/aggregation).
export type ChartType = 'bar' | 'line' | 'pie' | 'number' | 'table' | 'area' | 'funnel' | 'gauge' | 'scatter'

export type AggregationFunction = 'count' | 'sum' | 'avg' | 'min' | 'max' | 'count_distinct'

export interface ChartAggregation {
  function: AggregationFunction
  fieldId?: string
}

export interface ChartDataSource {
  sheetId: string
  groupByFieldId?: string
  // v2-d: split each groupBy category into bar series (grouped or stacked — see displayConfig.barMode).
  // Honored only for a bar chart with a primary groupByFieldId; stacked mode additionally requires an
  // additive aggregation (sum/count), grouped mode accepts any. Inert/rejected otherwise.
  seriesByFieldId?: string
  dateFieldId?: string
  dateGrouping?: 'day' | 'week' | 'month' | 'quarter' | 'year'
  aggregation: ChartAggregation
  // r12 scatter (discriminant — meaningful only when chartType === 'scatter'). x/y are both required
  // numeric fields; color sets the per-point category (label); size sets the per-point bubble size.
  // Scatter ignores groupByFieldId / aggregation / seriesByFieldId / dateFieldId.
  xFieldId?: string
  yFieldId?: string
  colorFieldId?: string
  sizeFieldId?: string
}

export interface ChartDisplayConfig {
  title?: string
  showLegend?: boolean
  showValues?: boolean
  colorScheme?: string
  prefix?: string
  suffix?: string
  orientation?: 'horizontal' | 'vertical'
  // v2-c single-series render variant: 'donut' (pie + inner radius) / 'area' (line + areaStyle).
  // Only honored for the matching chartType (pie/line); inert otherwise.
  variant?: 'donut' | 'area'
  // v2-d-b1: bar series layout when seriesByFieldId is set. 'stacked' (default) | 'grouped'
  // (side-by-side; allows non-additive aggregations). Inert unless seriesByFieldId is set on a bar chart.
  barMode?: 'stacked' | 'grouped'
}

export interface ChartConfig {
  id: string
  sheetId: string
  name: string
  chartType: ChartType
  dataSource: ChartDataSource
  displayConfig?: ChartDisplayConfig
  createdAt?: string
  updatedAt?: string
}

export interface ChartCreateInput {
  name: string
  chartType: ChartType
  dataSource: ChartDataSource
  displayConfig?: ChartDisplayConfig
}

export interface ChartDataPoint {
  label: string
  value: number
  color?: string
  // r12 scatter: a per-record point carries its own x/y (+ optional size). Optional so grouped types
  // stay unchanged; only scatter dataPoints populate them. `label` then holds the optional color category.
  xValue?: number
  yValue?: number
  size?: number
}

// v2-d: a bar series (grouped or stacked). `data` is dense + aligned positionally to ChartData.dataPoints.
export interface ChartSeries {
  name: string
  data: number[]
}

export interface ChartData {
  chartType: ChartType
  dataPoints: ChartDataPoint[]
  // v2-d: present for a bar chart with a series split (grouped or stacked); dataPoints/total are
  // unaffected by its presence (in non-additive grouped mode, Σ series ≠ dataPoints).
  series?: ChartSeries[]
  total?: number
  metadata?: Record<string, unknown>
}

// --- Dashboard ---
// B4: a panel is no longer chart-only. `type` is the widget discriminator and is
// OPTIONAL — a legacy panel (no `type`) is a chart, so every consumer MUST read
// `panel.type ?? 'chart'`. This keeps existing DB rows (opaque JSONB, no `type`)
// rendering unchanged and needs no migration. Per-widget config lives in optional
// sub-objects; only the active widget's sub-object is meaningful.
export type DashboardPanelType = 'chart' | 'metric' | 'text' | 'filter'

// B4 metric/number card: a standalone KPI computed via the non-persisting,
// field-read-enforced preview-data endpoint (NOT a saved ChartConfig row). The
// metric never persists a chart; it stores only its data source + label here.
export interface DashboardMetricConfig {
  /** Aggregation function for the single value (count needs no field). */
  aggregation: AggregationFunction
  /** Value field for sum/avg/min/max (ignored by count). */
  valueFieldId?: string
  /** Optional display affixes around the number (e.g. ¥ / %). */
  prefix?: string
  suffix?: string
}

// B4 text/markdown note: rich HTML routed through the SHARED rich-longtext
// DOMPurify chokepoint (RICH_LONGTEXT_SANITIZE_CONFIG) on every render — never raw.
export interface DashboardTextConfig {
  /** Raw (re-sanitized on render) rich-text HTML content. */
  content: string
}

// B4 filter/control: a FUNCTIONAL dashboard-level filter. The widget is configured with a `fieldId`
// (which field to filter on); at runtime the user picks a VALUE for that field and it becomes an
// additional equals-constraint applied to EVERY data panel's aggregation (AND-combined with each
// chart's own filter). The "All" selection clears it. Cross-filtering (click a chart segment → filter
// the rest) is a separate follow-up, not this slice.
export interface DashboardFilterConfig {
  /** Field this control filters on. The runtime value dropdown is populated from this field. */
  fieldId?: string
}

// B4: one resolved dashboard-level filter (field + chosen value) sent to the aggregation routes. The
// server AND-combines all active filters and rejects one whose field the actor cannot read (it never
// becomes a side-channel onto a hidden column). Equals-only by design — the widget surfaces one value.
export interface DashboardFilter {
  fieldId: string
  value: unknown
}

export interface DashboardPanel {
  id: string
  /** Widget kind. Absent → 'chart' (legacy panels). Read as `type ?? 'chart'`. */
  type?: DashboardPanelType
  /** Required for a chart panel; absent for metric/text/filter widgets. */
  chartId?: string
  /** Optional widget title for non-chart panels (chart panels use the chart name). */
  title?: string
  metricConfig?: DashboardMetricConfig
  textConfig?: DashboardTextConfig
  filterConfig?: DashboardFilterConfig
  size: 'small' | 'medium' | 'large'
  order: number
}

export interface Dashboard {
  id: string
  sheetId: string
  name: string
  panels: DashboardPanel[]
  createdAt?: string
  updatedAt?: string
}

export interface DashboardUpdateInput {
  name?: string
  panels?: DashboardPanel[]
}

// --- Form Share ---
export interface FormShareConfig {
  enabled: boolean
  publicToken: string | null
  expiresAt: string | null
  status: 'active' | 'expired' | 'disabled'
  accessMode: 'public' | 'dingtalk' | 'dingtalk_granted'
  allowedUserIds: string[]
  allowedUsers: MetaSheetPermissionCandidate[]
  allowedMemberGroupIds: string[]
  allowedMemberGroups: MetaSheetPermissionCandidate[]
}

export interface FormShareConfigUpdate {
  enabled?: boolean
  expiresAt?: string | null
  accessMode?: 'public' | 'dingtalk' | 'dingtalk_granted'
  allowedUserIds?: string[]
  allowedMemberGroupIds?: string[]
  // A4 form-logic layout. `null` clears it; omitted leaves it untouched. The
  // backend normalizer bounds/validates every field (incl. the redirect URL).
  formLayout?: FormLayoutConfig | null
}

// --- API Tokens ---
export interface ApiToken {
  id: string
  name: string
  prefix: string
  scopes: string[]
  createdAt: string
  lastUsedAt: string | null
  expiresAt: string | null
}

export interface ApiTokenCreateResult {
  token: ApiToken
  plaintext: string
}

// --- Webhooks ---
export interface Webhook {
  id: string
  name: string
  url: string
  events: string[]
  active: boolean
  secret: string | null
  failureCount: number
  maxRetries?: number
  retryBaseDelayMs?: number
  retryMaxDelayMs?: number
  /** The sheet the webhook is bound to; null = not bound yet (receives no events). */
  sheetId: string | null
  createdAt: string
  updatedAt: string
}

export interface WebhookCreateInput {
  name: string
  url: string
  events: string[]
  /** The sheet the webhook is bound to. Required on create; on update only to bind an unbound webhook. */
  sheetId: string
  secret?: string
  active?: boolean
  maxRetries?: number
  retryBaseDelayMs?: number
  retryMaxDelayMs?: number
}

/** Delivery history item: status fields only (no stored request or response body). */
export interface WebhookDelivery {
  id: string
  webhookId: string
  event: string
  status: 'pending' | 'success' | 'failed'
  httpStatus?: number | null
  /** Attempts made so far, the first attempt included. */
  attemptCount: number
  createdAt: string
  deliveredAt?: string
  nextRetryAt?: string
}

// --- DingTalk Group Destinations ---
export interface DingTalkGroupDestination {
  id: string
  name: string
  webhookUrl: string
  secret?: string
  hasSecret?: boolean
  enabled: boolean
  scope?: 'private' | 'sheet' | 'org'
  sheetId?: string
  orgId?: string
  createdBy: string
  createdAt: string
  updatedAt?: string
  lastTestedAt?: string
  lastTestStatus?: 'success' | 'failed'
  lastTestError?: string
}

export interface DingTalkGroupDestinationInput {
  name: string
  webhookUrl: string
  secret?: string
  enabled?: boolean
  scope?: 'private' | 'sheet' | 'org'
  sheetId?: string
  orgId?: string
}

export interface DingTalkGroupDelivery {
  id: string
  destinationId: string
  destinationName?: string
  sourceType: 'manual_test' | 'automation'
  subject: string
  content: string
  success: boolean
  httpStatus?: number
  responseBody?: string
  errorMessage?: string
  automationRuleId?: string
  recordId?: string
  initiatedBy?: string
  createdAt: string
  deliveredAt?: string
}

/** The record of a group itself: what was sent is left out, and the subject is there only for a person who manages it. */
export type DingTalkGroupDeliveryListItem =
  Pick<DingTalkGroupDelivery, 'id' | 'destinationId' | 'sourceType' | 'success' | 'httpStatus' | 'createdAt' | 'deliveredAt'>
  & { subject?: string }

export interface DingTalkPersonDelivery {
  id: string
  localUserId: string
  dingtalkUserId?: string
  sourceType: 'manual_test' | 'automation'
  subject: string
  content: string
  success: boolean
  /** `outcome_unknown` (PR #4046 Phase B): send attempted, response lost — maybe delivered, never auto-resent. */
  status?: 'success' | 'failed' | 'skipped' | 'outcome_unknown'
  httpStatus?: number
  responseBody?: string
  errorMessage?: string
  automationRuleId?: string
  recordId?: string
  initiatedBy?: string
  createdAt: string
  deliveredAt?: string
  localUserLabel?: string
  localUserSubtitle?: string
  /** Review round 2: false when no user has this id (a mistyped id) — the viewer says 未找到该用户. */
  localUserExists?: boolean
  /** null when the user does not exist (unknown, not "inactive"). */
  localUserIsActive: boolean | null
  /** Codex review P2: linked to DingTalk NOW (a current fact, never the cause of a past skip); null if no user. */
  localUserDingTalkLinked?: boolean | null
}

// --- Field Validation ---
export type FieldValidationRuleType = 'required' | 'minLength' | 'maxLength' | 'pattern' | 'min' | 'max' | 'enum'

export interface FieldValidationRule {
  type: FieldValidationRuleType
  value?: string | number | string[]
  message?: string
}

// --- 记录级送审 / Record-level approval submit (多维表 × 审批 阶段二, design
//     docs/development/takeover-beiliao-20260821/multitable-approval-phase2-record-submit-design-20260915.md §5) ---
// These mirror the phase-2b BACKEND contract (design §4.1) rather than the approval centre's own DTOs:
// the wire shapes the record dialog needs are declared — deliberately narrow and VALUES-FREE — here
// rather than reusing the approval centre's DTOs (separate window, separate lifecycle). The dialog DOES
// reuse the approval centre's visibility EVALUATOR (`src/approvals/fieldVisibility.ts`), so both
// surfaces hide exactly the same fields.

/** A published approval template as the multitable template picker sees it (id + display name only). */
export interface MetaApprovalTemplateSummary {
  id: string
  name?: string
  /** `published` / `draft` / `archived` when the server sends it; absent on older payloads. */
  status?: string
}

/** One renderable option of a `select` form field. */
export interface MetaApprovalFormOption {
  label: string
  value: string
}

/** The five operators the approval product's visibility evaluator understands (server + types/approval.ts). */
export type MetaApprovalFormVisibilityOperator = 'eq' | 'neq' | 'in' | 'isEmpty' | 'notEmpty'

/**
 * A field's 显示条件 exactly as the template authored it — carried VERBATIM (no coercion of `value` /
 * `values`), because the dialog evaluates it with the approval centre's own evaluator and the server
 * evaluates the same rule with `===` / `includes`: coercing here would make the dialog disagree with
 * the server. `value` / `values` are template-authored constants (option values, thresholds), never a
 * record value or something a user typed.
 */
export interface MetaApprovalFormVisibilityRule {
  fieldId: string
  operator: MetaApprovalFormVisibilityOperator
  value?: unknown
  values?: unknown[]
}

/**
 * One form field of the version the template read serves (the LATEST one — see
 * activeVersionId/latestVersionId below), normalized down to what the generic submit dialog can
 * render. `type` is kept as the RAW server string (normalization to a render kind happens in the
 * dialog) so an unknown type is visible as itself rather than silently coerced into a text box.
 * No `defaultValue` on purpose: the picker is values-free until the user types.
 */
export interface MetaApprovalFormField {
  id: string
  type: string
  label: string
  required?: boolean
  placeholder?: string
  options?: MetaApprovalFormOption[]
  /** The field's 显示条件 — present only when the template authored one. */
  visibilityRule?: MetaApprovalFormVisibilityRule
}

/** A template + its served (latest) version's form fields (GET /api/approval-templates/:id). */
export interface MetaApprovalTemplateDetail {
  /** Explicit version served by a published-form read; absent on the legacy latest-version read. */
  servedVersionId?: string
  id: string
  name?: string
  status?: string
  /**
   * The published version the SERVER validates a submission against, and the newest authored version
   * whose form schema this read actually returns. They differ exactly when the template has an
   * unpublished draft edit — the dialog warns in that case (the fields on screen are then not the
   * fields the create path prunes/validates against). Ids only; never a schema, never a value.
   */
  activeVersionId?: string
  latestVersionId?: string
  formFields: MetaApprovalFormField[]
  /**
   * True when the SERVED version's approval graph has an approval or handler node whose assignee
   * sources include `requester_choice` (the same scan as the server's
   * collectRuntimeGraphRequesterChoiceSources). A boolean only — never the graph, node keys or scopes.
   * Only meaningful for the ACTIVE version when activeVersionId === latestVersionId; the dialog applies
   * that gate, not the normalizer. Absent ⇒ false / unknown.
   */
  servedGraphRequiresRequesterChoice?: true
}

/**
 * Drift of the record since it was submitted (design §4.1): the backend compares the stored snapshot
 * with the live row and returns only the CHANGED FIELD IDS — never a value, on either side.
 */
export interface MetaRecordApprovalDrift {
  changed: boolean
  changedFieldIds: string[]
}

/** One `multitable_record_approval_submissions` row as the record drawer reads it (design §3/§4.1). */
export interface MetaRecordApprovalSubmission {
  id: string
  templateId: string
  /** Present only when the backend joins the template name; the panel falls back to `templateId`. */
  templateName?: string
  status: string
  outcome?: string
  approvalInstanceId?: string
  requestNo?: string
  submittedBy?: string
  submittedByName?: string
  recordVersionAtSubmit?: number
  createdAt?: string
  completedAt?: string
  /**
   * Values-free error CODE (never a message carrying record data). A `failed` row carries its refusal
   * code; a TERMINAL row can carry `RECORD_APPROVAL_NOTIFICATION_FAILED`, which means the submission
   * itself is correct and only the requester's notification is missing (backend #5763).
   */
  error?: string
  drift: MetaRecordApprovalDrift
}

/**
 * One PAGE of a record's approval submissions. The route answers `{ submissions, hasMore }` (backend
 * #5763): `hasMore` is derived from a `limit + 1` fetch whose extra row is never returned, so it means
 * "this record has more submissions than the page you asked for", never a count.
 */
export interface MetaRecordApprovalListPage {
  submissions: MetaRecordApprovalSubmission[]
  hasMore: boolean
}
