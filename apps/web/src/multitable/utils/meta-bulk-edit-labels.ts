// Bulk-edit dialog chrome string table (T3E-3).
//
// Scope: MetaBulkEditDialog.vue and Workbench-owned bulk edit result fallbacks.
// Known codes get their own wording; a refused value keeps the server's reason, or the user cannot tell what to fix.

export type BulkEditMode = 'set' | 'clear'

export type MetaBulkEditLabelKey =
  | 'bulk.titleSet'
  | 'bulk.titleClear'
  | 'bulk.field'
  | 'bulk.fieldAria'
  | 'bulk.chooseField'
  | 'bulk.noEditableFields'
  | 'bulk.value'
  | 'bulk.action'
  | 'bulk.close'
  | 'bulk.cancel'
  | 'bulk.submitSet'
  | 'bulk.submitClear'
  | 'bulk.errorFailed'

const LABELS: Record<MetaBulkEditLabelKey, { en: string; zh: string }> = {
  'bulk.titleSet': { en: 'Set field for selected records', zh: '为所选记录设置字段' },
  'bulk.titleClear': { en: 'Clear field for selected records', zh: '清空所选记录的字段' },
  'bulk.field': { en: 'Field', zh: '字段' },
  'bulk.fieldAria': { en: 'Field to update', zh: '要更新的字段' },
  'bulk.chooseField': { en: '(choose a field)', zh: '（选择字段）' },
  'bulk.noEditableFields': {
    en: 'No bulk-editable fields are available for the current selection.',
    zh: '当前选择没有可批量编辑的字段。',
  },
  'bulk.value': { en: 'Value', zh: '值' },
  'bulk.action': { en: 'Action', zh: '操作' },
  'bulk.close': { en: 'Close', zh: '关闭' },
  'bulk.cancel': { en: 'Cancel', zh: '取消' },
  'bulk.submitSet': { en: 'Set value', zh: '设置值' },
  'bulk.submitClear': { en: 'Clear', zh: '清空' },
  'bulk.errorFailed': { en: 'Bulk edit failed', zh: '批量编辑失败' },
}

export function bulkEditLabel(key: MetaBulkEditLabelKey, isZh: boolean): string {
  const entry = LABELS[key]
  return isZh ? entry.zh : entry.en
}

export function bulkFailureReason(code: unknown, isZh: boolean, message?: string): string {
  switch (code) {
    case 'VERSION_CONFLICT':
      return isZh ? '记录版本已变化，请刷新并核对最新内容后重新打开对话框。' : 'Record changed. Refresh and review the latest values before reopening the dialog.'
    case 'RANGE_BUSY':
      return isZh ? '正在保存其他修改，请稍后重试。' : 'Still saving other edits. Retry shortly.'
    case 'NOT_FOUND':
      return isZh ? '记录已不存在或不可见。' : 'Record no longer available.'
    case 'FORBIDDEN':
    case 'FIELD_READONLY':
    case 'FIELD_READONLY_PLM_SYSTEM':
      return isZh ? '记录已锁定或无编辑权限。' : 'Record locked or editing not allowed.'
    case 'VALIDATION_ERROR':
      return message || (isZh ? '修改未通过校验。' : 'Change failed validation.')
    case 'CONFLICT':
      return isZh ? '修改与现有数据冲突。' : 'Change conflicts with existing data.'
    default:
      return message || bulkEditLabel('bulk.errorFailed', isZh)
  }
}

function recordWord(count: number): string {
  return count === 1 ? 'record' : 'records'
}

function modePast(mode: BulkEditMode): string {
  return mode === 'clear' ? 'cleared' : 'updated'
}

export function bulkSummary(mode: BulkEditMode, count: number, isZh: boolean): string {
  if (mode === 'clear') {
    return isZh
      ? `选择要在 ${count} 条所选记录中清空的字段。`
      : `Pick a field to clear on ${count} selected ${recordWord(count)}.`
  }
  return isZh
    ? `选择字段和值，应用到 ${count} 条所选记录。`
    : `Pick a field and a value to set on ${count} selected ${recordWord(count)}.`
}

export function bulkClearHintPrefix(count: number, isZh: boolean): string {
  return isZh ? `将在 ${count} 条记录中清空 ` : 'Will clear '
}

export function bulkClearHintSuffix(count: number, isZh: boolean): string {
  return isZh ? '。' : ` on ${count} ${recordWord(count)}.`
}

export function bulkSuccess(count: number, mode: BulkEditMode, isZh: boolean): string {
  if (isZh) return mode === 'clear' ? `已清空 ${count} 条记录` : `已更新 ${count} 条记录`
  return `${count} ${recordWord(count)} ${modePast(mode)}`
}

export function bulkPartialSuccess(updated: number, requested: number, mode: BulkEditMode, isZh: boolean): string {
  if (isZh) return `${requested} 条记录中已${mode === 'clear' ? '清空' : '更新'} ${updated} 条`
  return `${updated} of ${requested} ${recordWord(requested)} ${modePast(mode)}`
}

export function bulkFailure(failed: number, requested: number, sampleFailures: string, isZh: boolean): string {
  const detail = sampleFailures ? (isZh ? `（${sampleFailures}）` : ` (${sampleFailures})`) : ''
  return isZh
    ? `${requested} 条记录中有 ${failed} 条失败${detail}`
    : `${failed} of ${requested} ${recordWord(requested)} failed${detail}`
}

// Only the toast samples failures. The dialog lists every affected row.
export function bulkFailureSamples(
  failures: ReadonlyArray<{ recordId: string; reason: string }>,
  recordLabelOf: (recordId: string) => string,
): string {
  return failures
    .slice(0, 3)
    .map((failure) => `${recordLabelOf(failure.recordId)}: ${failure.reason}`)
    .join('; ')
}

export function bulkVersionConflict(message: string, isZh: boolean): string {
  const detail = message ? (isZh ? `（${message}）` : ` (${message})`) : ''
  return isZh
    ? `部分记录已在其他位置修改。请重新加载后重试。${detail}`
    : `Some records were modified elsewhere. Reload and retry.${detail}`
}

const FILL_HISTORY_LABELS = {
  title: { en: 'Use previous entries', zh: '参考上次填写' },
  limit: { en: 'Select up to 200 rows at a time.', zh: '每次最多选择 200 行' },
  loading: { en: 'Looking up previous entries…', zh: '正在查找历史填写…' },
  saving: { en: 'Filling…', zh: '正在填写…' },
  loadBusy: { en: 'A history lookup is in progress. Please try again shortly.', zh: '正在读取历史填写，请稍后重试' },
  loadTimeout: {
    en: 'Loading previous entries timed out. Please try again later.',
    zh: '读取历史填写超时，请稍后重试',
  },
  loadFailed: { en: 'Could not load previous entries. Reload the table and try again.', zh: '读取历史填写失败，请重新读取表格后再试。' },
  saveFailed: { en: 'Could not confirm the changes. Reload the table to check.', zh: '暂时无法确认填写结果，请重新读取表格核对。' },
  changed: { en: 'A row or its permissions changed. Reload the table and preview again.', zh: '记录或权限已变化，请重新读取表格后再预览。' },
  singleHint: { en: 'Choose an entry to fill empty cells only.', zh: '点击一条记录即可填写，只补空白，保留已有值。' },
  bulkHint: {
    en: 'Select the rows to fill. Only empty cells are filled from the latest entry for each row.',
    zh: '勾选要填写的行。每行取最近更新的一条记录，只补空白，保留已有值。',
  },
  selectAll: { en: 'Select all fillable rows', zh: '全选可填行' },
  selectRow: { en: 'Select row', zh: '选择行' },
  excludeDifferent: { en: 'Exclude rows with different specifications', zh: '排除规格不同的行' },
  row: { en: 'Row', zh: '行' },
  project: { en: 'Source project', zh: '来源项目号' },
  componentName: { en: 'Material name', zh: '物料名称' },
  componentSpec: { en: 'Specification', zh: '规格型号' },
  updated: { en: 'Last updated', zh: '最近更新' },
  preview: { en: 'Changes or reason for skipping', zh: '填写内容或跳过原因' },
  sameProject: { en: 'This project', zh: '本项目' },
  specDiffers: { en: 'Specification differs from this row', zh: '规格与本行不同' },
  missingOption: { en: 'Skipped because the option is missing from this column', zh: '当前列没有该选项，已跳过' },
  kept: { en: 'Skipped because this cell already has a value', zh: '本行已有值，跳过' },
  unchanged: { en: 'No empty cells to fill', zh: '没有可补的空白格' },
  missing_code: { en: 'A material code or drawing number is required to look up previous entries.', zh: '没有编码或图号，无法参考历史' },
  inactive: { en: 'This row is inactive', zh: '该行已失效' },
  readonly: { en: 'Row unavailable, read-only or locked', zh: '该行不可用、只读或已锁定' },
  no_history: { en: 'No previous entries for this material', zh: '未找到同一物料的历史填写' },
  apply: { en: 'Fill', zh: '填写' },
  saved: { en: 'Filled empty cells. Use Undo to revert.', zh: '已补齐空白格，可点击「撤销」恢复。' },
  replayHidden: { en: 'Show the hidden columns in this fill before undoing or redoing it.', zh: '请先显示本次填写涉及的隐藏列，再撤销或重做。' },
  replayFailed: { en: 'Could not confirm the undo or redo. Reload the table to check.', zh: '无法确认撤销或重做结果，请重新读取表格核对。' },
}

export type FillHistoryLabelKey = keyof typeof FILL_HISTORY_LABELS

export function fillHistoryLabel(key: FillHistoryLabelKey, isZh: boolean): string {
  return FILL_HISTORY_LABELS[key][isZh ? 'zh' : 'en']
}

export function fillHistorySummary(rows: number, cells: number, isZh: boolean): string {
  return isZh ? `将填写 ${rows} 行、${cells} 格`
    : `Fill ${cells} ${cells === 1 ? 'cell' : 'cells'} in ${rows} ${rows === 1 ? 'row' : 'rows'}`
}
