// 人工补充行 (manual supplementary rows) — the web half of ADR adr-stock-prep-manual-rows-20261030, slice B3: the PURE
// rules the workbench, the grid and the drawer share. No IO, no component state.
//
// WHERE THE GATE IS (ADR §3.7; #6664 note N2). Every editing control — 「新增人工补充行」, 「复制为新行」, the routing of the
// six fillable cells to PATCH /records/:recordId/manual-fields — is gated on /context's `stockPreparationManualRows`
// block: only the block says the sheet is a registered project sheet (P_reg), in which state, and that THIS actor may
// act (it is sent only to an actor who can create, edit or delete). The row mark `rowActions.manualSupplement` is a
// DISPLAY label (OQ3) that reaches every reader; it only says WHICH row is a manual row, never that anyone may edit it.
//
// FIELD PERMISSIONS (#6664 note N5). The block's id lists are sheet-level; the actor's per-subject field permissions
// narrow them here. The host folds the PLM column lock into `fieldPermissions.readOnly`
// (packages/core-backend/src/multitable/permission-derivation.ts isFieldReadOnlyForPeople), so on a LOCKED column
// `readOnly: true` says nothing about the actor and only `visible` is read; on an unlocked column both are. The manual-row
// routes re-check the per-subject rule on their own (a 403 there is surfaced as any other write failure).
//
// FAIL CLOSED. A block that is present but not well formed reads as `unavailable` with no ids: the generic create entries
// stay hidden (the sheet IS a project sheet as far as the server said), and no manual-row control appears.

import type {
  MetaField,
  MetaFieldPermission,
  MetaManualParentRef,
  MetaManualRowParentFieldIds,
  MetaManualRowParentOption,
  MetaManualRowsBlock,
  MetaManualRowsUnavailableReason,
  MetaRowActions,
} from '../types'
import { isFieldAlwaysReadOnly, isFieldHumanWriteLocked, isPropertyHiddenField } from './field-permissions'
import type { ManualRowLabelKey } from './manual-row-labels'
import { isSystemField } from './system-fields'

export const MANUAL_ROWS_CONTEXT_KEY = 'stockPreparationManualRows' as const

export const MANUAL_ROWS_UNAVAILABLE_REASONS: readonly MetaManualRowsUnavailableReason[] = Object.freeze([
  'lock_missing', 'project_archived', 'project_sheets_off', 'contract_mismatch', 'registry_unreadable',
] as const)

function idList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) if (typeof item === 'string' && item.trim() !== '' && !out.includes(item)) out.push(item)
  return out
}

function malformedBlock(): MetaManualRowsBlock {
  return { state: 'unavailable', editableFieldIds: [], requiredFieldIds: [], dialogFieldIds: [] }
}

/**
 * /context `capabilities.stockPreparationManualRows`, read fail-closed. Absent (or a capabilities source that is not an
 * object — the role-string fallback) → null: exactly the old behaviour. Present but malformed → `unavailable` with no ids.
 */
export function readManualRowsBlock(capabilities: unknown): MetaManualRowsBlock | null {
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) return null
  if (!Object.prototype.hasOwnProperty.call(capabilities, MANUAL_ROWS_CONTEXT_KEY)) return null
  const raw = (capabilities as Record<string, unknown>)[MANUAL_ROWS_CONTEXT_KEY]
  if (raw === undefined) return null
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return malformedBlock()
  const block = raw as Record<string, unknown>
  const state = block.state
  if (state !== 'allowed' && state !== 'disabled' && state !== 'unavailable') return malformedBlock()
  const read: MetaManualRowsBlock = {
    state,
    editableFieldIds: idList(block.editableFieldIds),
    requiredFieldIds: idList(block.requiredFieldIds),
    dialogFieldIds: idList(block.dialogFieldIds),
  }
  if (state === 'unavailable' && typeof block.reason === 'string' && block.reason.trim() !== '') read.reason = block.reason
  const parentFieldIds = readParentFieldIds(block.parentFieldIds)
  if (parentFieldIds) {
    read.parentFieldIds = parentFieldIds
    if (block.stableParentOptions === true) {
      read.stableParentOptions = true
      if (block.allowUnnumberedParents === true) read.allowUnnumberedParents = true
    }
    const componentCodeFieldId = readComponentCodeFieldId(block.componentCodeFieldId, parentFieldIds)
    if (componentCodeFieldId) {
      read.componentCodeFieldId = componentCodeFieldId
      const nameId = block.componentNameFieldId
      if (typeof nameId === 'string' && nameId.trim() && ![parentFieldIds.code, parentFieldIds.name, componentCodeFieldId].includes(nameId)) {
        read.componentNameFieldId = nameId
      }
    }
  }
  return read
}

/**
 * ADR §12.6 `componentCodeFieldId` (the row's own 图号), read only beside a well-formed pair, fail closed: a non-blank id
 * that is neither of the pair's — or nothing (then no drawer 「修改父组件」 and no client-side self-parent check).
 */
function readComponentCodeFieldId(value: unknown, pair: MetaManualRowParentFieldIds): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  return value === pair.code || value === pair.name ? null : value
}

/** ADR §12.6 `parentFieldIds`, fail closed: two distinct non-blank ids or nothing (then no parent picker anywhere). */
function readParentFieldIds(value: unknown): MetaManualRowParentFieldIds | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { code, name } = value as Record<string, unknown>
  if (typeof code !== 'string' || code.trim() === '' || typeof name !== 'string' || name.trim() === '') return null
  return code === name ? null : { code, name }
}

/** May a person ADD (新增 / 复制为新行) on this block's sheet? Only in state `allowed` (ADR §3.1: the one state that points at the entry). */
export function manualRowsCreateEnabled(block: MetaManualRowsBlock | null | undefined): boolean {
  return block?.state === 'allowed'
}

/**
 * May the six fillable cells of a manual row be edited through PATCH …/manual-fields? The edit route needs the
 * registered sheet, its structure and the key column's lock (ADR §3.4); the per-sheet switch, an archived project and
 * the deployment switch do NOT stop an edit (§4 「关闭的含义」, §6, the host's evaluateManualRowsGate mode 'edit'). The
 * create state tells the web which of those it is: `allowed` / `disabled`, or `unavailable` for an archived project or the
 * deployment switch. `lock_missing` (the sheet needs repair), `contract_mismatch`, `registry_unreadable` and an unknown
 * reason keep the cells as they are (fail closed).
 */
export function manualRowsEditEnabled(block: MetaManualRowsBlock | null | undefined): boolean {
  if (!block) return false
  if (block.state === 'allowed' || block.state === 'disabled') return true
  return block.state === 'unavailable' && (block.reason === 'project_archived' || block.reason === 'project_sheets_off')
}

/** The display mark (OQ3). Never an editing gate on its own. */
export function isManualSupplementMarked(rowActions: Pick<MetaRowActions, 'manualSupplement'> | null | undefined): boolean {
  return rowActions?.manualSupplement === true
}

export type ManualRowFieldAccess = 'writable' | 'read_only' | 'hidden' | 'absent'

/**
 * N5: what the actor's field permissions allow on one column of the block. `viewHiddenFieldIds` (the create dialog only)
 * names the columns the CURRENT VIEW hides: the host folds a view's hidden ids into `fieldPermissions.visible` too, so for
 * those a `visible: false` may be the view rather than a permission — the dialog still offers them (the 填写视图 hides
 * 单层用量), and the create route re-checks the per-subject rule. A column that is not view-hidden and reads
 * `visible: false` is hidden for this actor.
 */
export function manualRowFieldAccess(
  field: MetaField | null | undefined,
  permission: MetaFieldPermission | null | undefined,
  viewHiddenFieldIds?: ReadonlySet<string>,
): ManualRowFieldAccess {
  if (!field) return 'absent'
  if (isPropertyHiddenField(field)) return 'hidden'
  if (permission?.visible === false && !(viewHiddenFieldIds?.has(field.id) ?? false)) return 'hidden'
  if (isSystemField(field) || isFieldAlwaysReadOnly(field)) return 'read_only'
  // On a locked column the lock alone makes `readOnly` true (the host folds it in) — it carries no per-subject answer.
  if (permission?.readOnly === true && !isFieldHumanWriteLocked(field)) return 'read_only'
  return 'writable'
}

/**
 * The fillable columns this actor may edit on a manual row (grid single-cell edit and the drawer): the block's
 * `editableFieldIds` ∩ the actor's field permissions (N5), or none when the block does not allow editing.
 */
export function resolveManualRowEditableFieldIds(
  block: MetaManualRowsBlock | null | undefined,
  fields: readonly MetaField[],
  fieldPermissions: Readonly<Record<string, MetaFieldPermission>> | null | undefined,
): string[] {
  if (!block || !manualRowsEditEnabled(block)) return []
  const byId = new Map(fields.map((field) => [field.id, field]))
  // ADR §12.2: the parent pair is never a single-cell editor (the two columns change together, or they stop matching).
  // The host never lists them as editable; should one ever arrive here it is still dropped.
  const pair = new Set(block.parentFieldIds ? [block.parentFieldIds.code, block.parentFieldIds.name] : [])
  return block.editableFieldIds.filter((id) => !pair.has(id) && manualRowFieldAccess(byId.get(id), fieldPermissions?.[id]) === 'writable')
}

/** Cell types the 新增 dialog renders a control for; any other required column blocks the dialog (fill it in the grid). */
export const MANUAL_ROW_DIALOG_INPUT_TYPES: ReadonlySet<string> = new Set([
  'string', 'longText', 'number', 'currency', 'percent', 'rating', 'date', 'boolean', 'select',
])

export type ManualRowDialogField = { field: MetaField; required: boolean }
export type ManualRowDialogPlan = {
  fields: ManualRowDialogField[]
  /** Required columns the actor cannot fill here (hidden / read-only for them, or a type the dialog cannot render). */
  blockedRequiredCount: number
}

/**
 * The 新增人工补充行 dialog (ADR §8 B3.3: 名称*、总用量*、图号、规格、材质、用量、备注): the block's `dialogFieldIds` in their
 * order, then any other `requiredFieldIds` (a column whose own validation requires it must be offered, or the create
 * fails), each ∩ the actor's field permissions (N5). A server that sends no `dialogFieldIds` falls back to the required
 * columns, then the editable ones. Required marks come from `requiredFieldIds` only (名称 and 总用量 on the template).
 */
export function resolveManualRowDialogPlan(
  block: MetaManualRowsBlock | null | undefined,
  fields: readonly MetaField[],
  fieldPermissions: Readonly<Record<string, MetaFieldPermission>> | null | undefined,
  viewHiddenFieldIds?: ReadonlySet<string>,
): ManualRowDialogPlan {
  if (!block) return { fields: [], blockedRequiredCount: 0 }
  const byId = new Map(fields.map((field) => [field.id, field]))
  const required = new Set(block.requiredFieldIds)
  const base = block.dialogFieldIds.length > 0 ? block.dialogFieldIds : [...block.requiredFieldIds, ...block.editableFieldIds]
  const order: string[] = []
  for (const id of [...base, ...block.requiredFieldIds]) if (!order.includes(id)) order.push(id)
  const plan: ManualRowDialogPlan = { fields: [], blockedRequiredCount: 0 }
  for (const id of order) {
    const field = byId.get(id)
    const access = manualRowFieldAccess(field, fieldPermissions?.[id], viewHiddenFieldIds)
    const renderable = !!field && MANUAL_ROW_DIALOG_INPUT_TYPES.has(field.type)
    if (field && access === 'writable' && renderable) {
      plan.fields.push({ field, required: required.has(id) })
    } else if (required.has(id)) {
      plan.blockedRequiredCount += 1
    }
  }
  return plan
}

/** A dialog value that counts as "not filled". */
export function isBlankManualRowValue(value: unknown): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === 'string') return value.trim() === ''
  if (typeof value === 'number') return !Number.isFinite(value)
  return false
}

/** What the workbench shows where the generic create entries were: the 新增 entry, or the state's reason. */
export type ManualRowsNotice =
  | { kind: 'entry' }
  | { kind: 'reason'; key: ManualRowLabelKey; headlineKey?: ManualRowLabelKey }

const UNAVAILABLE_REASON_KEYS: Readonly<Record<MetaManualRowsUnavailableReason, ManualRowLabelKey>> = Object.freeze({
  lock_missing: 'reason.lockMissing',
  project_archived: 'reason.projectArchived',
  project_sheets_off: 'reason.projectSheetsOff',
  contract_mismatch: 'reason.contractMismatch',
  registry_unreadable: 'reason.registryUnreadable',
})

/** ADR §3.1: only `allowed` points at 「新增人工补充行」; every other state says why rows cannot be added. */
export function manualRowsNoticeOf(block: MetaManualRowsBlock): ManualRowsNotice {
  if (block.state === 'allowed') return { kind: 'entry' }
  if (block.state === 'disabled') return { kind: 'reason', key: 'reason.disabled' }
  const reason = block.reason as MetaManualRowsUnavailableReason | undefined
  if (reason === 'lock_missing') return { kind: 'reason', key: 'reason.lockMissing', headlineKey: 'reason.lockMissingHeadline' }
  const key = reason && Object.prototype.hasOwnProperty.call(UNAVAILABLE_REASON_KEYS, reason) ? UNAVAILABLE_REASON_KEYS[reason] : 'reason.unavailable'
  return { kind: 'reason', key }
}

/** The toast a refused generic-create gesture shows on a P_reg sheet (a stale emit): the same text as the note. */
export function manualRowsCreateRefusalKey(block: MetaManualRowsBlock): ManualRowLabelKey {
  const notice = manualRowsNoticeOf(block)
  return notice.kind === 'entry' ? 'notice.useManualRow' : notice.key
}

// ── 人工补充行的父组件 (ADR §12.2 / §12.3 / §12.6, slice P2) ─────────────────────────────────────────────────────────

/**
 * What a 图号 cell compares as (the host's P5 reading, comparableManualRowCode): a string without its surrounding
 * whitespace, a finite number as its text; null when there is nothing to compare. Never used to rewrite a value.
 */
export function comparableManualRowCode(value: unknown): string | null {
  const text = typeof value === 'string'
    ? value.trim()
    : typeof value === 'number' && Number.isFinite(value) ? String(value) : ''
  return text === '' ? null : text
}

/** P5: would `parentCode` make the row its own parent? A blank parent or a row without its own 图号 never is. */
export function isManualRowSelfParent(parentCode: unknown, ownCode: unknown): boolean {
  const parent = comparableManualRowCode(parentCode)
  return parent !== null && parent === comparableManualRowCode(ownCode)
}

export type ManualRowDestination = Pick<MetaManualRowParentOption, 'code' | 'name' | 'parentId' | 'recordId' | 'childRecordId'>

/** A selected row's stored pair. Preserve the exact group keys used by the host, including whitespace in a name. */
export function manualRowDestination(data: Record<string, unknown>, ids: MetaManualRowParentFieldIds): ManualRowDestination | null {
  const code = data[ids.code]
  const name = data[ids.name] ?? null
  if (typeof code !== 'string' || !code.trim() || (name !== null && typeof name !== 'string')) return null
  return { code, name }
}

export type ManualRowParentOptionGroups = {
  /** 「已有父组件」: parents already used on the sheet (with their child count). */
  parents: MetaManualRowParentOption[]
  /** 「本项目物料」: any row's own 图号 + 名称. */
  components: MetaManualRowParentOption[]
  truncated: boolean
}

/**
 * The candidates answer read fail closed (an entry that is not well formed is dropped) and split into its two groups.
 * The row's own 图号 (`ownCode`, as typed in the dialog or stored on the row) is left out (ADR §12.2 「本行自己不列」).
 * Values are kept EXACTLY as returned: the fill view groups by the raw text.
 */
export function groupManualRowParentOptions(raw: unknown, ownCode?: unknown): ManualRowParentOptionGroups {
  const groups: ManualRowParentOptionGroups = { parents: [], components: [], truncated: false }
  if (!raw || typeof raw !== 'object') return groups
  const { items, truncated } = raw as { items?: unknown; truncated?: unknown }
  groups.truncated = truncated === true
  if (!Array.isArray(items)) return groups
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const { code, name, kind, childCount, parentId, recordId, childRecordId } = item as Record<string, unknown>
    const stable = typeof parentId === 'string' || typeof recordId === 'string'
    if (typeof code !== 'string' || (!code.trim() && !(stable && typeof name === 'string' && name.trim()))) continue
    if (kind !== 'parent' && kind !== 'component') continue
    if (isManualRowSelfParent(code, ownCode)) continue
    const option: MetaManualRowParentOption = { code, name: typeof name === 'string' && name.trim() !== '' ? name : null, kind }
    if (typeof parentId === 'string') option.parentId = parentId
    if (typeof recordId === 'string') option.recordId = recordId
    if (typeof childRecordId === 'string') option.childRecordId = childRecordId
    if (kind === 'parent') {
      option.childCount = typeof childCount === 'number' && Number.isFinite(childCount) && childCount > 0 ? Math.trunc(childCount) : 0
      groups.parents.push(option)
    } else {
      groups.components.push(option)
    }
  }
  return groups
}

/**
 * The 父组件名称 for a new child of a PLM `component` (its own 图号 + 名称). The component's row keeps only the first segment
 * of its PLM name and its PLM children carry the unsplit text, so the candidates' name for this 图号 is used and both kinds
 * of children agree (ADR §12.2). The component's own name stays when there is no such parent, when its names differ, or
 * when the name found does not begin with the component's own: different parts can share a 图号.
 */
export function manualChildParentName(raw: unknown, component: ManualRowDestination): string | null {
  const names = new Set(groupManualRowParentOptions(raw).parents
    .filter((option) => option.code === component.code && !option.parentId).map((option) => option.name))
  const [name] = names
  return names.size === 1 && name?.startsWith(`${component.name ?? ''} `) ? name : component.name
}

/**
 * A choice in the 「父组件」 picker:
 *   none — 不挂父组件 (新增) / 移出父组件 (修改): both columns empty;
 *   pick — an entry of the candidates, saved exactly as returned (never trimmed);
 *   new  — 新建父组件: both typed values, trimmed before they are sent.
 */
export type ManualRowParentChoice =
  | { mode: 'none' }
  | { mode: 'pick'; option: ManualRowDestination | null }
  | { mode: 'new'; code: string; name: string }

export type ManualRowParentProblem = 'pick_required' | 'code_required' | 'name_required' | 'name_without_code' | 'self_parent'

/**
 * The client-side refusals, checked before anything is sent (the server re-checks P3–P5 and its message is shown as
 * is). `ownCode` = the row's own 图号 as it will be stored (typed in the dialog, or the drawer's row).
 */
export function manualRowParentProblem(choice: ManualRowParentChoice, ownCode: unknown, allowUnnumbered = false): ManualRowParentProblem | null {
  if (choice.mode === 'none') return null
  if (choice.mode === 'pick') {
    if (!choice.option) return 'pick_required'
    return isManualRowSelfParent(choice.option.code, ownCode) ? 'self_parent' : null
  }
  const code = choice.code.trim()
  const name = choice.name.trim()
  if (allowUnnumbered && code === '') return name ? null : 'name_required'
  if (code === '' && name !== '') return 'name_without_code'
  if (code === '') return 'code_required'
  if (name === '') return 'name_required'
  return isManualRowSelfParent(code, ownCode) ? 'self_parent' : null
}

/** The pair's values as the routes take them (both keys always together, rule P3; a string or null, rule P4). */
export function manualParentRefForChoice(choice: ManualRowParentChoice): MetaManualParentRef | undefined {
  if (choice.mode === 'new' && !choice.code.trim()) return { kind: 'new' }
  if (choice.mode === 'pick' && choice.option?.parentId) return { kind: 'parent', id: choice.option.parentId }
  if (choice.mode === 'pick' && choice.option?.recordId) return { kind: 'record', id: choice.option.recordId }
}

export function manualRowParentValues(choice: ManualRowParentChoice): { code: string | null; name: string | null } {
  if (choice.mode === 'none') return { code: null, name: null }
  if (choice.mode === 'pick') return { code: choice.option?.code ?? null, name: choice.option?.name ?? null }
  return { code: choice.code.trim(), name: choice.name.trim() }
}

/** `{ <父组件图号 id>: code, <父组件名称 id>: name }` — both keys, always. */
export function manualRowParentPayload(choice: ManualRowParentChoice, ids: MetaManualRowParentFieldIds): Record<string, string | null> {
  const values = manualRowParentValues(choice)
  return { [ids.code]: values.code, [ids.name]: values.name }
}

/** A stored parent cell as the drawer shows it (text, or a number's text; anything else is nothing). */
export function manualRowParentCellText(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() === '' ? null : value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

/**
 * ADR §12.7 ①: does writing `next` into a manual row's 图号 (stored: `previous`) change it in a way its manual children
 * could notice? Only when the row had a 图号 to be named by (the host counts 0 otherwise) and the compared text changes.
 */
export function manualRowCodeChangeNeedsDependentsCheck(previous: unknown, next: unknown): boolean {
  const before = comparableManualRowCode(previous)
  return before !== null && before !== comparableManualRowCode(next)
}
