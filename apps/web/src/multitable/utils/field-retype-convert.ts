export const convertTargets = { string: ['select', 'multiSelect'] } as const
export type ConvertTarget = typeof convertTargets.string[number]

const messages: Record<string, [string, string]> = {
  FIELD_RETYPE_CONVERT_DISABLED: ['未开启字段转换。', 'Column conversion is not enabled.'],
  FIELD_RETYPE_CONVERT_NOT_SUPPORTED: ['此列不支持这种转换。', 'This column cannot be converted to that type.'],
  managed: ['此表由插件或系统托管，不能转换。', 'A plugin or the system manages this table. Conversion is unavailable.'],
  SHEET_TOO_LARGE: ['表中行数过多（含回收站），不能转换或撤销。', 'Too many rows, including the recycle bin, to convert or undo.'],
  FIELD_RETYPE_TRUST_REQUIRED: ['管理员需先关闭旧版权限模式。', 'An administrator must turn off legacy permissions first.'],
  writer_fence_disabled: ['未开启写入保护，请联系管理员。', 'Write protection is off. Contact an administrator.'],
  FORBIDDEN: ['没有管理字段的权限。', 'You do not have permission to manage columns.'],
  FULL_TABLE_READ_REQUIRED: ['需要整张表的读取权限。', 'You need permission to read the entire table.'],
  PLAN_DRIFT: ['预览后数据已变化，请重新预览。', 'Data changed since the preview. Preview again.'],
  PREVIEW_IDENTITY_INVALID: ['预览已失效，请重新预览。', 'The preview is no longer valid. Preview again.'],
  PRE_IMAGE_EXPIRED: ['原始数据已过期，无法撤销。', 'The original data expired. Undo is no longer possible.'],
  UNDO_PRECONDITION_FAILED: ['此列已变化，请恢复转换后的值再重试。', 'The column changed. Restore the converted values and try again.'],
  ALREADY_UNDONE: ['本次转换已撤销。', 'This conversion was already undone.'],
  NOT_FOUND: ['找不到表、列或转换记录。', 'The table, column or conversion could not be found.'],
  SHEET_DELETED: ['此表已删除。', 'This table was deleted.'],
  CONFIRM_REQUIRED: ['请按提示输入完整确认文字。', 'Enter the exact confirmation text.'],
  VALIDATION_ERROR: ['请求无效，请刷新页面。', 'Invalid request. Refresh the page.'],
  TOMBSTONE_CAPTURE_CAP_EXCEEDED: ['原始数据过大，无法保存撤销副本。', 'The original data is too large to back up for undo.'],
  STOCK_PREP_ROW_PROTECTED: ['表中有受保护的记录。', 'This table contains protected records.'],
  CONFLICT: ['其他操作正在进行，请稍后再试。', 'Another operation is in progress. Try again later.'],
  leading_trailing_whitespace: ['文字首尾有空白', 'Leading or trailing spaces'],
  whitespace_only: ['仅含空白', 'Only whitespace'],
  non_string_value: ['非文本值', 'Non-text values'],
  trashed_rows_with_value: ['回收站中此列仍有值', 'Rows in the recycle bin still have values in this column'],
  option_limit_exceeded: ['选项数量超限', 'Too many distinct options'],
  record_data_not_object: ['记录格式损坏，请联系管理员', 'Invalid record format. Contact an administrator'],
}

export function conversionMessage(code: string, isZh: boolean, reason?: string): string {
  let key = code
  if (code === 'FIELD_RETYPE_CONVERT_NOT_SUPPORTED' && reason && !['pair_not_in_first_batch', 'excluded_type'].includes(reason)) key = 'managed'
  if (code === 'FIELD_RETYPE_TRUST_REQUIRED' && reason === 'writer_fence_disabled') key = reason
  if (code === 'RECOVERY_IN_PROGRESS') key = 'CONFLICT'
  if (code === 'FIELD_SCHEMA_CHANGED' || code === 'LINK_WRITER_FENCE_PLAN_CHANGED') key = 'PLAN_DRIFT'
  return messages[key]?.[isZh ? 0 : 1] ?? (isZh ? '无法完成操作，请检查此列。' : 'Could not complete the operation. Check the column.')
}

export interface ConversionSession {
  sheetId: string
  isCurrent: () => boolean
  refresh: () => void
}

// A write can finish after the workbench that started it has been replaced.
const listeners = new Set<(sheetId: string) => void>()

export function onFieldConversion(listener: (sheetId: string) => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function notifyFieldConversion(sheetId: string) {
  for (const listener of listeners) listener(sheetId)
}
