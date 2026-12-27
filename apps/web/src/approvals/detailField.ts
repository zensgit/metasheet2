import type { FormField, FormFieldType, FormOption, FormSchema } from '../types/approval'
import { getVisibleFormFields, isEmptyValue, pruneHiddenFormData } from './fieldVisibility'
import { isRowDerivationActive } from './lineDerivation'
import { formatRecordLinkDisplay } from './recordLinkField'
import { unknownUserLabel } from './components/approvalPickerLabels'
import { formatApprovalInstant } from './instantDisplay'
import { offsetFreeWallClockMs } from './dateRangeField'

/**
 * Pure (Element-Plus-free) helpers for the `detail` / sub-form (明细/子表单) field type.
 *
 * The Vue views (`ApprovalDetailView`, `ApprovalNewView`, `TemplateAuthoringView`) pull in
 * Element Plus CSS, which makes them un-importable under vitest. Everything testable about
 * detail rendering / authoring therefore lives here so it can be unit-tested directly.
 *
 * Mirrors the backend contract in `packages/core-backend/src/services/ApprovalProductService.ts`
 * (`normalizeDetailFieldParts`, `DETAIL_LEAF_FIELD_TYPES`): a `detail` field carries an ordered
 * `columns: FormField[]` of LEAF sub-fields (never another `detail` — one nesting level), plus
 * optional `minRows`/`maxRows`; a `detail` value is an array of row objects keyed by sub-field id.
 */

/**
 * Leaf sub-field types allowed inside a `detail` group's `columns` — the 8 authorable scalar
 * types (everything except `attachment`, which is not authorable; `detail`, which would nest;
 * and `record-link`, which is FWB-0 Layer 2 top-level-only). Mirrors backend
 * `DETAIL_LEAF_FIELD_TYPES` (which derives from FORM_FIELD_TYPES and excludes detail + record-link).
 */
export const DETAIL_LEAF_FIELD_TYPES: readonly FormFieldType[] = [
  'text',
  'textarea',
  'number',
  'date',
  'datetime',
  'select',
  'multi-select',
  'user',
]

export function isDetailLeafFieldType(type: FormFieldType): boolean {
  return DETAIL_LEAF_FIELD_TYPES.includes(type)
}

export function isDetailField(field: Pick<FormField, 'type'>): boolean {
  return field.type === 'detail'
}

/**
 * Editable draft of a single detail sub-field (`columns[]` entry). Kept narrow on purpose —
 * v1 authors id / type / label / required (+ select options); other leaf knobs ride `props`
 * server-side and are out of the v1 authoring UI.
 */
export interface DetailColumnDraft {
  localId: string
  id: string
  type: FormFieldType
  label: string
  required: boolean
  optionsText: string
  // The stored sub-field this draft hydrated from, preserved so backend-contract fields the v1
  // UI does NOT manage (`props` incl. min/max/pattern constraints, `placeholder`, `defaultValue`,
  // `visibilityRule`) round-trip intact instead of being silently flattened on save. Mirrors the
  // top-level `FieldAuthoringDraft.original` discipline.
  original?: FormField
}

let detailColumnSeq = 0

/** Stable-enough local id for `v-for` keying of unsaved sub-field rows. */
function nextDetailColumnLocalId(): string {
  detailColumnSeq += 1
  return `detailcol_${Date.now()}_${detailColumnSeq}`
}

export function createEmptyDetailColumnDraft(index = 1): DetailColumnDraft {
  return {
    localId: nextDetailColumnLocalId(),
    id: `col_${index}`,
    type: 'text',
    label: `子字段 ${index}`,
    required: false,
    optionsText: '',
  }
}

function formatOptionsText(options?: FormOption[]): string {
  return (options ?? []).map((option) => `${option.label}:${option.value}`).join('\n')
}

function parseOptionsText(value: string): FormOption[] {
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const separator = line.indexOf(':')
      if (separator === -1) return { label: line, value: line }
      return { label: line.slice(0, separator).trim(), value: line.slice(separator + 1).trim() }
    })
}

/** Hydrate editable sub-field drafts from a stored `detail` field's frozen `columns`. */
export function detailColumnDraftsFromField(field: FormField): DetailColumnDraft[] {
  return (field.columns ?? []).map((column) => ({
    localId: nextDetailColumnLocalId(),
    id: column.id,
    type: column.type,
    label: column.label,
    required: column.required === true,
    optionsText: formatOptionsText(column.options),
    original: column,
  }))
}

/**
 * Build the emitted `columns: FormField[]` for a detail field from its sub-field drafts. The
 * stored `original` is spread FIRST so unmanaged backend-contract fields (`props`, `placeholder`,
 * `defaultValue`, `visibilityRule`) survive, then only the UI-managed fields override it. `options`
 * is deleted for non-select types so a type change does not strand a stale options array from the
 * original (mirrors `buildFormSchema`'s top-level omit-empty discipline).
 */
export function buildDetailColumns(drafts: DetailColumnDraft[]): FormField[] {
  return drafts.map((draft) => {
    const base = draft.original ? { ...draft.original } : {}
    const column: FormField = {
      ...base,
      id: draft.id.trim(),
      type: draft.type,
      label: draft.label.trim(),
      required: draft.required,
    }
    if (draft.type === 'select' || draft.type === 'multi-select') {
      column.options = parseOptionsText(draft.optionsText)
    } else {
      delete column.options
    }
    return column
  })
}

/**
 * Client-side detail-columns validator, mirroring the backend `normalizeDetailFieldParts`
 * reject-set: non-empty columns; each sub-field id present + unique within the group; each
 * sub-field a leaf type (reject `detail` / unknown); select/multi-select needs >=1 option;
 * minRows/maxRows non-negative integers with `minRows <= maxRows`. `fieldLabel` prefixes each
 * message so the author can locate the offending detail field.
 *
 * `minRowsText`/`maxRowsText` are the raw input strings (`''` = unset); they are validated as
 * the authoring UI binds text inputs.
 *
 * B0 `options?.minimal` gates ONLY the "select/multi-select sub-column needs >=1 option" check —
 * verified directly against the backend (`ApprovalProductService.normalizeFormField`,
 * `packages/core-backend/src/services/ApprovalProductService.ts:1289-1301`): `options` is only
 * shape-checked when the key is present, and the authoring UI always sends `options: []` (never
 * `undefined`) for an empty select — an empty array passes the backend's array-of-valid-options
 * check vacuously. Every OTHER check here (non-empty `columns`, id required/unique, label
 * required, leaf-type-only, malformed non-empty options, minRows/maxRows shape) mirrors a real
 * `normalizeDetailFieldParts`/`normalizeFormField` 400 and stays blocking in both modes.
 */
export function validateDetailColumnsDraft(
  fieldLabel: string,
  columns: DetailColumnDraft[],
  minRowsText: string,
  maxRowsText: string,
  options?: { minimal?: boolean },
): string[] {
  const errors: string[] = []
  const label = fieldLabel || '(未命名明细)'

  if (columns.length === 0) {
    errors.push(`明细字段 ${label} 至少需要一个子字段`)
  }

  const ids = columns.map((column) => column.id.trim())
  if (ids.some((id) => !id)) {
    errors.push(`明细字段 ${label} 的子字段 id 必填`)
  }
  const presentIds = ids.filter(Boolean)
  if (new Set(presentIds).size !== presentIds.length) {
    errors.push(`明细字段 ${label} 的子字段 id 不能重复`)
  }

  columns.forEach((column) => {
    const columnLabel = column.label.trim() || column.id.trim() || '(未命名)'
    if (!column.label.trim()) {
      errors.push(`明细字段 ${label} 的子字段 ${column.id.trim() || '(未命名)'} 名称必填`)
    }
    if (!isDetailLeafFieldType(column.type)) {
      // Guards against `detail` (no nesting) and any unknown leaf type.
      errors.push(`明细字段 ${label} 的子字段 ${columnLabel} 类型不支持`)
    }
    if (column.type === 'select' || column.type === 'multi-select') {
      const columnOptions = parseOptionsText(column.optionsText)
      if (!options?.minimal && columnOptions.length === 0) {
        errors.push(`明细字段 ${label} 的子字段 ${columnLabel} 需要至少一个选项`)
      } else if (columnOptions.some((option) => !option.label.trim() || !option.value.trim())) {
        errors.push(`明细字段 ${label} 的子字段 ${columnLabel} 的选项 label/value 不能为空`)
      }
    }
  })

  const minRows = parseRowBound(minRowsText)
  const maxRows = parseRowBound(maxRowsText)
  if (minRows === 'invalid') errors.push(`明细字段 ${label} 的最小行数必须是非负整数`)
  if (maxRows === 'invalid') errors.push(`明细字段 ${label} 的最大行数必须是非负整数`)
  if (
    typeof minRows === 'number'
    && typeof maxRows === 'number'
    && minRows > maxRows
  ) {
    errors.push(`明细字段 ${label} 的最小行数不能大于最大行数`)
  }

  return errors
}

/** Parse a row-bound text input → number | undefined (unset) | 'invalid' (non-negative-int rule). */
export function parseRowBound(value: string): number | undefined | 'invalid' {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const parsed = Number(trimmed)
  if (!Number.isInteger(parsed) || parsed < 0) return 'invalid'
  return parsed
}

/**
 * Build an empty fill row for a detail field's `columns`: each leaf cell seeded with a sensible
 * empty value (`[]` for multi-select so the multi `el-select` binds an array; `undefined`
 * otherwise). Pure → unit-tested; the fill view appends the result to `formData[field.id]`.
 */
export function createEmptyDetailRow(columns: FormField[] | undefined): Record<string, unknown> {
  const row: Record<string, unknown> = {}
  for (const column of columns ?? []) {
    row[column.id] = column.type === 'multi-select' ? [] : undefined
  }
  return row
}

/**
 * Per-row sub-field visibility (design-lock §4 "sub-field visibilityRule hides cells live").
 * A sub-field's `visibilityRule.fieldId` resolves to a SAME-ROW sub-field, so we evaluate the
 * existing `fieldVisibility` engine against a sub-schema `{ fields: columns }` and the row as its
 * form data. The fill view renders only the returned columns, and `pruneHiddenDetailRow` uses the
 * SAME evaluation to drop hidden cells before submit — so what the user can't see never submits.
 */
export function visibleDetailColumnsForRow(
  columns: FormField[] | undefined,
  row: Record<string, unknown>,
): FormField[] {
  if (!Array.isArray(columns) || columns.length === 0) return []
  return getVisibleFormFields({ fields: columns }, row ?? {})
}

// Per-cell live-hide decision for the fill table. Takes the OWNING detail field explicitly —
// NOT a reverse-lookup by column.id, because sub-field ids are unique only WITHIN a group, so
// two detail fields can both have a `note`/`kind` column. A cell is visible when its column has
// no rule, or the row makes that column visible among ITS OWN group's columns.
export function isDetailCellVisible(
  detailField: FormField,
  column: FormField,
  row: Record<string, unknown>,
): boolean {
  if (!column.visibilityRule) return true
  return visibleDetailColumnsForRow(detailField.columns, row).some((entry) => entry.id === column.id)
}

/**
 * Drop hidden cells (and any unknown keys) from a single detail row, keyed by the row's visible
 * sub-fields. Mirrors the backend per-row `pruneHiddenFormData` recursion so the FE pre-submit
 * payload matches what the backend would freeze.
 */
export function pruneHiddenDetailRow(
  columns: FormField[] | undefined,
  row: Record<string, unknown>,
): Record<string, unknown> {
  const visibleIds = new Set(visibleDetailColumnsForRow(columns, row).map((column) => column.id))
  const pruned: Record<string, unknown> = {}
  for (const id of visibleIds) {
    if (Object.prototype.hasOwnProperty.call(row, id)) pruned[id] = row[id]
  }
  return pruned
}

/**
 * Prune hidden cells from every row of a detail field's value array. Non-array values pass
 * through unchanged (the caller validates shape elsewhere).
 */
export function pruneHiddenDetailRows(field: Pick<FormField, 'columns'>, value: unknown): unknown {
  if (!Array.isArray(value)) return value
  return value.map((entry) =>
    pruneHiddenDetailRow(field.columns, entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {}),
  )
}

/**
 * Submit-time prune for an approval form that may contain `detail` fields. First applies the
 * existing top-level `pruneHiddenFormData` (drops hidden TOP-LEVEL fields), then recurses into
 * each surviving `detail` field's rows to drop per-row hidden cells (design-lock §3 prune-on-write,
 * §4 same per-row visibility). Kept here (not in `fieldVisibility.ts`) so the detail recursion does
 * not create an import cycle. Render and pre-submit prune therefore share `visibleDetailColumnsForRow`.
 */
export function pruneHiddenFormDataWithDetail(
  formSchema: FormSchema,
  formData: Record<string, unknown>,
): Record<string, unknown> {
  const topLevel = pruneHiddenFormData(formSchema, formData)
  const detailFieldsById = new Map(
    formSchema.fields.filter((field) => field.type === 'detail').map((field) => [field.id, field]),
  )
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(topLevel)) {
    const detailField = detailFieldsById.get(key)
    result[key] = detailField ? pruneHiddenDetailRows(detailField, value) : value
  }
  return result
}

/**
 * UX B2-15 (item 3) — client-side required-cell check for `detail` (子表) rows. `el-form`'s
 * `rules` (see `ApprovalNewView.vue`'s `formRules`) only ever cover TOP-LEVEL fields; a detail
 * column's `required: true` has never been enforced client-side — the fill view's `<el-table>` grid
 * has no validation of its own — so a requester could submit a row missing a required cell and only
 * find out from an unreadable backend 400. Pure + Element-Plus-free, mirroring this module's
 * existing convention, so it is directly unit-testable without mounting the view.
 *
 * A required column is SKIPPED (never flagged) for a given row when:
 *  - it is hidden FOR THAT ROW by its own `visibilityRule` (mirrors `isDetailCellVisible` — a
 *    hidden cell can never be filled by the user, so it can never be "missing");
 *  - it is an ACTIVELY-derived read-only target for that row (mirrors the view's
 *    `isDetailDerivedColumnReadOnly`, via `isRowDerivationActive` from `lineDerivation.ts`) — the
 *    user cannot type into it directly, so flagging it would block submission on a cell nobody can
 *    fix; a real gap surfaces instead as its own violation on the empty OPERAND column(s).
 *
 * Message shape mirrors the audit's own example — `"报销明细" 第 2 行缺少 "金额"` — table label +
 * 1-based row number + column label, specific enough to act on directly. Non-`detail` fields are
 * ignored entirely (top-level required-ness is `el-form`'s job, not this function's).
 */
export function validateDetailRows(
  formSchema: FormSchema,
  formData: Record<string, unknown>,
  isZh: boolean,
): string[] {
  const violations: string[] = []
  for (const field of formSchema.fields) {
    if (field.type !== 'detail') continue
    const columns = field.columns ?? []
    const requiredColumns = columns.filter((column) => column.required)
    if (requiredColumns.length === 0) continue
    const rows = formData[field.id]
    if (!Array.isArray(rows)) continue
    const fieldLabel = field.label || field.id

    rows.forEach((rawRow, index) => {
      const row = rawRow && typeof rawRow === 'object' ? (rawRow as Record<string, unknown>) : {}
      const visibleIds = new Set(visibleDetailColumnsForRow(columns, row).map((column) => column.id))
      for (const column of requiredColumns) {
        if (!visibleIds.has(column.id)) continue // hidden this row — can never be "missing"
        if (isRowDerivationActive(columns, column, row)) continue // read-only derived target
        if (isEmptyValue(row[column.id])) {
          if (!isZh) {
            violations.push(`"${fieldLabel}" row ${index + 1} is missing "${column.label || column.id}"`)
            continue
          }
          violations.push(`"${fieldLabel}" 第 ${index + 1} 行缺少 "${column.label || column.id}"`)
        }
      }
    })
  }
  return violations
}

export interface DetailDisplayColumn {
  id: string
  label: string
  type: FormFieldType
  options?: FormOption[]
}

export interface DetailDisplayTable {
  columns: DetailDisplayColumn[]
  /** One entry per snapshot row; `cells` is keyed by sub-field id (raw frozen value). */
  rows: Array<{ key: string; cells: Record<string, unknown> }>
}

/**
 * Build the read-only table model for a `detail` field's frozen snapshot value, driven by the
 * field's FROZEN `columns` (resolved from the instance's pinned template version — never the
 * live template). Returns `null` when the field has no `columns` (not a usable detail) or the
 * snapshot value is not an array — callers then fall back to the existing stringify rendering.
 */
export function buildDetailRowsForDisplay(
  field: Pick<FormField, 'columns'> | undefined,
  snapshotValue: unknown,
): DetailDisplayTable | null {
  const columns = field?.columns
  if (!Array.isArray(columns) || columns.length === 0) return null
  if (!Array.isArray(snapshotValue)) return null

  const displayColumns: DetailDisplayColumn[] = columns.map((column) => ({
    id: column.id,
    label: column.label || column.id,
    type: column.type,
    ...(column.options ? { options: column.options } : {}),
  }))

  const rows = snapshotValue.map((entry, index) => {
    const cells: Record<string, unknown> = {}
    const source = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {}
    for (const column of displayColumns) {
      cells[column.id] = source[column.id]
    }
    return { key: `row_${index}`, cells }
  })

  return { columns: displayColumns, rows }
}

/**
 * Resolve a `formSchema` field by id, used by the detail view to find a snapshot key's frozen
 * `detail` definition. Returns the field only when it is a `detail` carrying `columns`.
 */
export function findDetailFieldInSchema(
  formSchema: FormSchema | null | undefined,
  fieldId: string,
): FormField | null {
  if (!formSchema || !Array.isArray(formSchema.fields)) return null
  const field = formSchema.fields.find((entry) => entry.id === fieldId)
  if (!field || field.type !== 'detail' || !Array.isArray(field.columns)) return null
  return field
}

export interface DisplayField {
  /** Original formSnapshot key — used for `:key` binding and any cross-lookup (e.g. detailTables). */
  key: string
  label: string
  value: string
}

function matchOptionLabel(options: FormOption[] | undefined, value: unknown): string {
  const match = (options ?? []).find((option) => option.value === value)
  return match ? match.label : String(value)
}

/** O-8 / F8-1: the Intl locale the shell language maps to. */
function displayLocale(isZh: boolean): string {
  return isZh ? 'zh-CN' : 'en-US'
}

/**
 * Same instant formatting as the detail view's own timestamps (`formatApprovalInstant`: the
 * locale's `toLocaleString` text plus the zone it is shown in), but passes the raw value through
 * unchanged when it doesn't parse as a date, instead of surfacing "Invalid Date" to the reader.
 */
function formatDisplayDate(value: unknown, isZh = true): string {
  const raw = String(value)
  // Shared approval-time formatter: the same `toLocaleString` text plus the zone it is shown in.
  return formatApprovalInstant(raw, displayLocale(isZh)) ?? raw
}

const CIVIL_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

/**
 * Test report 2026-10-08, T4a-E2: a `date` value is a FLOATING civil date (Lock-8 D-2), stored as
 * the strict `YYYY-MM-DD` string the server validates. `formatDisplayDate` reads such a string as
 * UTC midnight, so it showed a time of day that was never entered (08:00:00 at UTC+8) and, for a
 * viewer west of UTC, the PREVIOUS day. This renders the string date-only from its own
 * year/month/day, as a UTC calendar day formatted in UTC, so every viewer in every timezone sees
 * the day that was entered. Returns `null` for anything that is not a real strict calendar string;
 * the caller then keeps the instant path (legacy instant values, unparsable text).
 */
function formatCivilDate(value: unknown, isZh: boolean): string | null {
  if (typeof value !== 'string') return null
  const match = CIVIL_DATE_PATTERN.exec(value)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const calendarDay = new Date(Date.UTC(year, month - 1, day))
  calendarDay.setUTCFullYear(year)
  if (calendarDay.getUTCMonth() !== month - 1 || calendarDay.getUTCDate() !== day) return null
  return calendarDay.toLocaleDateString(displayLocale(isZh), { timeZone: 'UTC' })
}

function formatOffsetFreeWallClock(value: unknown, isZh: boolean): string | null {
  const ms = offsetFreeWallClockMs(value)
  if (ms === null) return null
  return new Date(ms).toLocaleString(displayLocale(isZh), { timeZone: 'UTC' })
}

/** O-8 / F8-1: the list separator used when several display values share one cell. */
function displayListSeparator(isZh: boolean): string {
  return isZh ? '、' : ', '
}

/**
 * Test report 2026-10-08, T4b — the member ids a `user` (人员 / 联系人) snapshot value holds: a bare
 * id (the picker's single value), an array of ids (Lock-2B multi), or a historical object carrying
 * `id`. The Lock-2B development report (§3) keeps such enriched values readable but states that
 * "display metadata is not authoritative", so ONLY `id` is read from an object — a stored name is
 * never displayed. Same shapes as the server's `resolveFormUserValues` (ApprovalAssigneeResolver.ts).
 */
export function userFieldValueIds(value: unknown): string[] {
  const entries = Array.isArray(value) ? value : [value]
  const ids: string[] = []
  for (const entry of entries) {
    const raw = entry && typeof entry === 'object' && !Array.isArray(entry)
      ? (entry as { id?: unknown }).id
      : entry
    if (typeof raw !== 'string') continue
    const id = raw.trim()
    if (id && !ids.includes(id)) ids.push(id)
  }
  return ids
}

/**
 * T4b — a `user` value rendered as display names, each id looked up through `resolveUserName` (the
 * member surfaces pass the shared directory cache's `getResolvedUserName`). An id with no
 * resolvable name — an inactive or nameless account, or a lookup still in flight — renders as the
 * values-free unknown-user label, one label per id, so the names that DO resolve stay readable.
 * A raw id, a stored display name, or "[object Object]" never renders; an empty selection is '-'.
 */
export function formatUserFieldValue(
  value: unknown,
  resolveUserName: ((id: string) => string | null) | undefined,
  isZh = true,
): string {
  if (value === null || value === undefined || value === '') return '-'
  if (Array.isArray(value) && value.length === 0) return '-'
  const ids = userFieldValueIds(value)
  if (ids.length === 0) return unknownUserLabel(isZh)
  return ids
    .map((id) => resolveUserName?.(id) || unknownUserLabel(isZh))
    .join(displayListSeparator(isZh))
}

/**
 * T4b — every member id held by `user` values in a snapshot, deduplicated: top-level `user` fields,
 * plus (unless `includeDetailColumns` is false) the `user` columns of `detail` (明细) rows. Callers
 * hand the result to `ensureUserNamesResolved` from a watch — never from a computed.
 */
export function collectFormUserIds(
  formSchema: FormSchema | null | undefined,
  formSnapshot: Record<string, unknown> | null | undefined,
  options: { includeDetailColumns?: boolean } = {},
): string[] {
  const snapshot = formSnapshot ?? {}
  const ids = new Set<string>()
  for (const field of formSchema?.fields ?? []) {
    if (!Object.prototype.hasOwnProperty.call(snapshot, field.id)) continue
    const value = snapshot[field.id]
    if (field.type === 'user') {
      for (const id of userFieldValueIds(value)) ids.add(id)
      continue
    }
    if (field.type !== 'detail' || options.includeDetailColumns === false) continue
    if (!Array.isArray(field.columns) || !Array.isArray(value)) continue
    const userColumns = field.columns.filter((column) => column.type === 'user')
    for (const row of value) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue
      for (const column of userColumns) {
        for (const id of userFieldValueIds((row as Record<string, unknown>)[column.id])) ids.add(id)
      }
    }
  }
  return [...ids]
}

/**
 * Flag-OFF / legacy attachment display: when the new attachment pipeline is OFF, frozen snapshot
 * values may still be plain strings (B2-28 era notes) or objects `{ name | fileName | filename }`.
 * Render those without calling the attachment refs endpoint. Opaque id arrays from the new pipeline
 * are NOT formatted here — they resolve through `attachmentRefs.ts` when the flag is ON.
 */
export function formatLegacyAttachmentValue(value: unknown, isZh = true): string {
  if (value === null || value === undefined || value === '') return '-'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    const parts = value
      .map((entry) => formatLegacyAttachmentValue(entry, isZh))
      .filter((part) => part && part !== '-')
    return parts.length > 0 ? parts.join(displayListSeparator(isZh)) : '-'
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>
    for (const key of ['fileName', 'filename', 'name', 'label', 'title'] as const) {
      const candidate = obj[key]
      if (typeof candidate === 'string' && candidate.trim()) return candidate
    }
    // Avoid dumping "[object Object]" — a nameless legacy object still surfaces as a stable placeholder.
    return isZh ? '附件' : 'Attachment'
  }
  return String(value)
}

/**
 * Formats a single scalar snapshot value for display, driven by its frozen schema field type.
 * null/undefined/'' always render as '-' regardless of type. `select` maps the stored value to
 * its option label, falling back to the raw value when no option matches (e.g. an option
 * renamed/removed after the instance was created); `multi-select` maps each stored value the
 * same way and joins with '、'; `date` renders a strict `YYYY-MM-DD` civil string date-only via
 * `formatCivilDate` (timezone-independent) and anything else via `formatDisplayDate`, which
 * `datetime` always uses (pass-through on unparsable);
 * `number` localizes finite values via zh-CN grouping. `user` renders display names through
 * `formatUserFieldValue` (T4b — never the stored ids). Everything else (text/textarea) stringifies
 * as-is. `attachment` uses `formatLegacyAttachmentValue` so flag-OFF legacy
 * string/object snapshots remain readable without the new refs endpoint.
 */
function formatDisplayValue(
  field: FormField,
  value: unknown,
  isZh: boolean,
  resolveUserName?: (id: string) => string | null,
): string {
  if (value === null || value === undefined || value === '') return '-'
  switch (field.type) {
    case 'user':
      return formatUserFieldValue(value, resolveUserName, isZh)
    case 'select':
      return matchOptionLabel(field.options, value)
    case 'multi-select': {
      const values = Array.isArray(value) ? value : [value]
      return values.map((entry) => matchOptionLabel(field.options, entry)).join(displayListSeparator(isZh))
    }
    case 'date':
      return formatCivilDate(value, isZh) ?? formatDisplayDate(value, isZh)
    case 'datetime':
      return formatDisplayDate(value, isZh)
    case 'number': {
      const num = Number(value)
      return Number.isFinite(num) ? num.toLocaleString(isZh ? 'zh-CN' : 'en-US') : String(value)
    }
    case 'attachment':
      return formatLegacyAttachmentValue(value, isZh)
    case 'department': {
      if (!Array.isArray(value)) return '-'
      const showFullPath = field.props?.display === 'full_path'
      const labels = value.flatMap((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return []
        const record = entry as Record<string, unknown>
        const candidate = showFullPath ? record.fullPath : record.name
        return typeof candidate === 'string' && candidate.trim() ? [candidate.trim()] : []
      })
      return labels.length > 0 ? labels.join(displayListSeparator(isZh)) : '-'
    }
    case 'record-link': {
      // FWB-0 Layer 2: never echo raw recordId (no id oracle). Detail snapshots have no
      // human summary channel here — generic selected-record label when present.
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const recordId = (value as { recordId?: unknown }).recordId
        if (typeof recordId === 'string' && recordId.trim()) {
          return formatRecordLinkDisplay(null, isZh)
        }
      }
      return '-'
    }
    case 'date_range': {
      // Lock-8 L8-B MS-12: `date_range` is excluded from detail columns (OD-L8-4), but a TOP-LEVEL
      // date_range still flows through `buildDisplayFields` below — without this arm it would fall
      // through to the `default: String(value)` case and print "[object Object]" (M8 honesty).
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const { start, end } = value as { start?: unknown; end?: unknown }
        if (start !== undefined && end !== undefined) {
          // T4a-E2: a `dateType: 'date'` range stores civil `YYYY-MM-DD` endpoints — same rendering
          // as a `date` field. An offset-free pair keeps its wall times even across a DST gap.
          const dateType = field.props?.dateType
          if (dateType === 'date_half_day' || dateType === 'date_minute') {
            const startWall = formatOffsetFreeWallClock(start, isZh)
            const endWall = formatOffsetFreeWallClock(end, isZh)
            if (startWall !== null && endWall !== null) return `${startWall} ~ ${endWall}`
          }
          const civil = dateType === 'date'
          const endpoint = (raw: unknown) => (civil ? formatCivilDate(raw, isZh) : null) ?? formatDisplayDate(raw, isZh)
          return `${endpoint(start)} ~ ${endpoint(end)}`
        }
      }
      return '-'
    }
    default:
      return String(value)
  }
}

/**
 * B1-02: humanized scalar-field display entries for the detail view's form snapshot — schema
 * order, resolved labels, and typed value formatting (option labels instead of raw stored
 * values, localized numbers, formatted dates) — instead of the raw-machine-key / raw-value
 * rendering the view previously fell back to for every snapshot entry.
 *
 * `detail` fields are deliberately excluded: they keep rendering via the existing
 * `buildDetailRowsForDisplay` / `detailTables` table path, untouched by this helper. Snapshot
 * keys that have no matching schema field (stale/legacy data) are appended AFTER the
 * schema-ordered entries, using the raw key as label — so unexpected data is surfaced, not
 * silently dropped.
 */
export interface BuildDisplayFieldsOptions {
  /**
   * When true (flag ON), attachment fields are excluded here and render via the refs-resolved
   * attachment block instead. When false/undefined (flag OFF default), legacy attachment
   * string/object snapshot values still render inline without calling the new endpoint.
   */
  attachmentPipelineEnabled?: boolean
  /**
   * O-8 / F8-1: shell locale for value formatting (list separators, dates, numbers, the legacy
   * attachment placeholder). Defaults to zh-CN so the not-yet-converted authoring callers (F8-3)
   * keep today's output; the member surfaces pass `useLocale().isZh`.
   */
  isZh?: boolean
  /**
   * Test report 2026-10-08, T4b: the display-name lookup for `user` values (the member surfaces pass
   * the shared directory cache's `getResolvedUserName`). Absent, every `user` value renders the
   * values-free unknown-user label — never the stored id.
   */
  resolveUserName?: (id: string) => string | null
  /**
   * Snapshot keys that are NOT in the schema but are known to hold absolute instants (ISO strings),
   * rendered with the shared instant formatter instead of the raw string (empty -> `-`). Only the
   * caller that knows the snapshot's producer passes this: the detail view names the attendance
   * request's `requestedInAt` / `requestedOutAt` for attendance-sourced instances, whose snapshot
   * has no template schema. Every other schema-less key keeps rendering `String(value)` as before.
   */
  schemaLessInstantKeys?: readonly string[]
  /**
   * Company-zone display (owner ruling 2026-12-17): the formatter for `schemaLessInstantKeys`
   * values. The attendance-sourced detail page passes one that shows the company zone with an
   * offset-first label (`(+08:00 · 北京)`, never `GMT+8`). Returning null keeps the raw text.
   * Absent, the shared `formatApprovalInstant` is used as before.
   */
  schemaLessInstantFormat?: (value: unknown) => string | null
  /** Readable labels for `schemaLessInstantKeys`; a key without one keeps the raw key as label. */
  schemaLessInstantLabels?: Readonly<Record<string, string>>
}

export function buildDisplayFields(
  formSchema: FormSchema | null | undefined,
  formSnapshot: Record<string, unknown> | null | undefined,
  options: BuildDisplayFieldsOptions = {},
): DisplayField[] {
  const snapshot = formSnapshot ?? {}
  const fields = formSchema?.fields ?? []
  const knownFieldIds = new Set(fields.map((field) => field.id))
  const result: DisplayField[] = []
  const pipelineOn = options.attachmentPipelineEnabled === true
  const isZh = options.isZh ?? true
  // Lock-8 L8-A (§1.1, OD-L8-2/OD-L8-3): explanation carries no formSnapshot value at all (A-1),
  // so "is this field's id a snapshot key" — the test every OTHER arm below uses — is never true
  // for it and can't gate its render. Its visibility must instead be evaluated directly against
  // the FROZEN schema + snapshot, mirroring the fill view's own live evaluation: a hidden
  // explanation must render nothing here either, exactly like a hidden field whose value the
  // requester never got to see is never in the snapshot for any OTHER type.
  const visibleFieldIds = formSchema
    ? new Set(getVisibleFormFields(formSchema, snapshot).map((field) => field.id))
    : null

  for (const field of fields) {
    if (field.type === 'detail') continue
    // B3-07 §8 (flag ON): an attachment field's snapshot value is an array of opaque
    // `approval_attachments.id` REFERENCES. Stringifying them here would print raw ids as if they
    // were the reader's data. They resolve through `attachmentRefs.ts` in their own block.
    // Flag OFF (default): keep rendering legacy string/object values inline — no new endpoint.
    if (field.type === 'attachment' && pipelineOn) continue
    if (field.type === 'explanation') {
      if (!visibleFieldIds?.has(field.id)) continue
      const text = typeof field.props?.text === 'string' ? field.props.text : ''
      result.push({ key: field.id, label: field.label || field.id, value: text })
      continue
    }
    if (!Object.prototype.hasOwnProperty.call(snapshot, field.id)) continue
    result.push({
      key: field.id,
      label: field.label || field.id,
      value: formatDisplayValue(field, snapshot[field.id], isZh, options.resolveUserName),
    })
  }

  const instantKeys = new Set(options.schemaLessInstantKeys ?? [])
  for (const [key, value] of Object.entries(snapshot)) {
    if (knownFieldIds.has(key)) continue
    if (instantKeys.has(key)) {
      const empty = value === null || value === undefined || value === ''
      const format = options.schemaLessInstantFormat ?? ((raw: unknown) => formatApprovalInstant(raw, displayLocale(isZh)))
      const formatted = empty ? '-' : format(value) ?? String(value)
      result.push({ key, label: options.schemaLessInstantLabels?.[key] ?? key, value: formatted })
      continue
    }
    result.push({ key, label: key, value: String(value) })
  }

  return result
}

/**
 * B2-01 (待办列表关键字段摘要) — the first `limit` NON-attachment, NON-detail leaf fields, in
 * schema order, that are actually present in the snapshot. Reuses `buildDisplayFields` for every
 * bit of VALUE formatting (option labels, localized numbers, formatted dates) so that logic lives
 * exactly once; this function only narrows WHICH of its entries qualify for a glanceable summary.
 *
 * Deliberately does NOT inherit `buildDisplayFields`'s "snapshot keys absent from the schema" tail
 * (see that function's own doc comment) — those are raw/legacy data with no real label, and a
 * caller with no schema at all (e.g. a list row whose templateId has no live template, or none)
 * must degrade to NO summary rather than a raw-key dump of unrelated snapshot data. Returns `[]`
 * whenever `formSchema` is missing/empty or has no eligible leaf field.
 */
export function summaryFields(
  formSchema: FormSchema | null | undefined,
  formSnapshot: Record<string, unknown> | null | undefined,
  limit = 3,
  isZh = true,
  resolveUserName?: (id: string) => string | null,
): DisplayField[] {
  const fields = formSchema?.fields
  if (!Array.isArray(fields) || fields.length === 0) return []

  // Lock-8 L8-A: explanation is authoring copy, not "data the requester filled in" — excluded from
  // the compact glance line the same way attachment/detail are (each for its own reason).
  const eligibleFieldIds = new Set(
    fields
      .filter((field) => field.type !== 'attachment' && field.type !== 'detail' && field.type !== 'explanation')
      .map((field) => field.id),
  )
  if (eligibleFieldIds.size === 0) return []

  return buildDisplayFields(formSchema, formSnapshot, { isZh, resolveUserName })
    .filter((field) => eligibleFieldIds.has(field.key))
    .slice(0, limit)
}

/**
 * Joins `summaryFields`' output into the list-row glance line, e.g.
 * `请假类型：年假 · 时长：2 · 事由：出差`. A pure string join — the caller renders it inside a
 * single-line container with CSS `text-overflow: ellipsis`, so truncation stays purely visual
 * (never a substring cut here that could clip mid-character).
 */
export function formatSummaryLine(fields: DisplayField[], isZh = true): string {
  return fields.map((field) => (isZh ? `${field.label}：${field.value}` : `${field.label}: ${field.value}`)).join(' · ')
}
