import type { AutomationAction, MergeRowsConfig } from './automation-actions'
import { usesStepOutput } from './automation-call-connection'
import { enumerateRuleActions } from './automation-rule-fingerprint'
import type { QueryFn } from './permission-service'

const ROW_TRIGGERS = new Set([
  'record.created', 'record.updated', 'field.value_changed', 'form.submitted', 'schedule.date_field',
])
const MERGE_KEYS = new Set(['viewId', 'quietSeconds', 'maxWaitSeconds'])
const TITLE_MAX_LENGTH = 200
const TITLE_FIELDS = ['titleTemplate', 'title', 'message']
const MESSAGE_FIELDS = [...TITLE_FIELDS, 'body', 'bodyTemplate', 'content']
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export function safeBatchPathSegment(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
    && value !== '.' && value !== '..' && !/[\\/?#%\p{Cc}\p{Cs}]/u.test(value)
}

export function safeBatchPath(sheet: string, view: string): boolean {
  return safeBatchPathSegment(sheet) && safeBatchPathSegment(view)
    && !/^(?:templates|learning-results)$/i.test(sheet)
    && !(sheet.toLowerCase() === 'comments' && view.toLowerCase() === 'inbox')
}

export function batchMessageTitle(config: Record<string, unknown>, ruleName: string): string {
  for (const title of [...TITLE_FIELDS.map(key => config[key]), ruleName]) {
    if (typeof title === 'string' && title.trim() && !title.includes('{{') && !title.includes('}}')) {
      return Array.from(title.trim().replace(/[\r\n]+/g, ' ')).slice(0, TITLE_MAX_LENGTH).join('')
    }
  }
  return '自动化通知'
}

// Keep the object in storage exactly as entered. Save, simulation and live delivery
// must agree on omitted defaults, numeric bounds, and malformed opt-ins.
export function parseMergeRows(config: Record<string, unknown>): Required<MergeRowsConfig> | string {
  const value = config.mergeRows
  if (!isObject(value) || Object.keys(value).some((key) => !MERGE_KEYS.has(key))) {
    return '合并多行只能设置等待时间、最长等待时间和打开的视图。'
  }
  if (!Object.hasOwn(value, 'viewId') || !safeBatchPathSegment(value.viewId)) return '请选择合并消息要打开的视图。'
  const quietSeconds = Object.hasOwn(value, 'quietSeconds') ? value.quietSeconds : 10
  const maxWaitSeconds = Object.hasOwn(value, 'maxWaitSeconds') ? value.maxWaitSeconds : 60
  if (typeof quietSeconds !== 'number' || !Number.isInteger(quietSeconds) || quietSeconds < 2 || quietSeconds > 60) {
    return '等待时间须为 2 到 60 秒之间的整数。'
  }
  if (typeof maxWaitSeconds !== 'number' || !Number.isInteger(maxWaitSeconds)
    || maxWaitSeconds < quietSeconds || maxWaitSeconds > 300) {
    return '最长等待时间须为整数，不能短于等待时间，也不能超过 300 秒。'
  }
  if (config.publicFormViewId != null && config.publicFormViewId !== '') {
    return '合并消息不能使用公开表单链接。'
  }
  for (const key of MESSAGE_FIELDS) {
    const field = config[key]
    if (field != null && (typeof field !== 'string' || field.includes('{{') || field.includes('}}'))) {
      return '合并消息的标题和正文只能使用固定文字，不能引用单行数据。'
    }
    if (TITLE_FIELDS.includes(key) && typeof field === 'string' && Array.from(field.trim()).length > TITLE_MAX_LENGTH) {
      return `合并消息的标题不能超过 ${TITLE_MAX_LENGTH} 个字符。`
    }
  }
  if (Object.hasOwn(config, 'stepKey')) return '其他步骤不能引用合并消息的发送结果。'
  return { viewId: value.viewId, quietSeconds, maxWaitSeconds }
}

export function readMergeRowsConfig(config: Record<string, unknown>): Required<MergeRowsConfig> | null {
  const parsed = parseMergeRows(config)
  return typeof parsed === 'string' ? null : parsed
}

export interface BatchRuleShape {
  actionType: string
  actionConfig?: Record<string, unknown> | null
  actions?: AutomationAction[] | null
}

/** Validate both stored representations. The action list, when present, is what the executor runs. */
export async function validateBatchRule(
  query: QueryFn,
  sheetId: string,
  triggerType: string,
  shape: BatchRuleShape,
): Promise<string | null> {
  const pair = { type: shape.actionType, config: shape.actionConfig }
  const all = [pair, ...(shape.actions ?? [])]
  const views = new Set<string>()
  for (const { action, structuralPath } of enumerateRuleActions(all)) {
    if (Object.hasOwn(action, 'mergeRows')) return '请将合并多行设置放在动作配置中。'
    if (!isObject(action.config) || !Object.hasOwn(action.config, 'mergeRows')) continue
    if (structuralPath.includes('.')) return '只能在最外层的消息动作中合并多行。'
    if (action.type !== 'send_notification' && action.type !== 'send_dingtalk_person_message') {
      return '只有站内通知和钉钉个人消息可以合并多行。'
    }
    if (!ROW_TRIGGERS.has(triggerType)) return '合并多行需要由表中仍存在的记录触发。'
    const parsed = parseMergeRows(action.config)
    if (typeof parsed === 'string') return parsed
    if (!safeBatchPath(sheetId, parsed.viewId)) return '请选择本表中可打开的视图。'
    views.add(parsed.viewId)
  }
  if (!views.size) return null

  // Only read/transform steps produce usable outputs and they require a cron
  // or interval trigger. A row-triggered rule cannot depend on a send result.
  if (all.some((step) => usesStepOutput(step.config))) {
    return '其他步骤不能引用合并消息的发送结果。'
  }

  const result = await query(
    'SELECT id FROM meta_views WHERE sheet_id = $1 AND id = ANY($2::text[])',
    [sheetId, [...views]],
  )
  const found = new Set(result.rows.map((row) => isObject(row) ? row.id : null))
  return [...views].every((viewId) => found.has(viewId)) ? null : '合并消息要打开的视图不存在或不属于本表。'
}
