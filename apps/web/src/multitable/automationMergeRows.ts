import type { AutomationTriggerType, MetaView } from './types'
import { automationLabel } from './utils/meta-automation-labels'

// Mirror automation-batch-config.ts. A missing wait is a runtime default, not an edit.
const rowTriggers = new Set<AutomationTriggerType>([
  'record.created', 'record.updated', 'field.value_changed', 'form.submitted', 'schedule.date_field',
])
export const mergeWaitDefaults = { quietSeconds: 10, maxWaitSeconds: 60 } as const
type Config = Record<string, unknown>
export type Wait = number | ''
export interface MergeWaits { quietSeconds?: Wait; maxWaitSeconds?: Wait }
export interface MergeRowsDraft {
  title: string
  settings: MergeWaits & { viewId: string }
  keepStoredView?: boolean
  unsupported?: boolean
}

export function canMergeRows(trigger: AutomationTriggerType): boolean {
  return rowTriggers.has(trigger)
}

export function isMergeMessage(type: string): boolean {
  return type === 'send_notification' || type === 'send_dingtalk_person_message' || type === 'send_dingtalk_group_message'
}

function safeSegment(value: string): boolean {
  return !!value && value === value.trim() && value !== '.' && value !== '..' && !/[\\/?#%\p{Cc}\p{Cs}]/u.test(value)
}

export function mergeGridViews(views: MetaView[], sheetId: string): MetaView[] {
  if (!safeSegment(sheetId) || /^(templates|learning-results)$/i.test(sheetId)) return []
  return views.filter(view => view.type === 'grid' && view.sheetId === sheetId && safeSegment(view.id)
    && !(sheetId.toLowerCase() === 'comments' && view.id.toLowerCase() === 'inbox'))
}

// Keep references visible until corrected. The server tries these fields in this order.
export function mergeTitle(config: Config): string {
  return [config.titleTemplate, config.title, config.message]
    .find((text): text is string => typeof text === 'string' && !!text.trim()) ?? ''
}

function hasTemplate(text: string): boolean {
  return text.includes('{{') || text.includes('}}')
}

export function mergeDisplayTitle(title: string, ruleName: string, isZh: boolean): string {
  const text = title.trim() || (!hasTemplate(ruleName) && ruleName.trim()) || automationLabel('mergeRows.defaultTitle', isZh)
  return Array.from(text.replace(/[\r\n]+/g, ' ')).slice(0, 200).join('')
}

export function storedWaits(values: Config): MergeWaits {
  const settings: MergeWaits = {}
  for (const key of ['quietSeconds', 'maxWaitSeconds'] as const) {
    const seconds = values[key]
    if (Object.hasOwn(values, key)) settings[key] = typeof seconds === 'number' ? seconds : ''
  }
  return settings
}

export function storedMergeRows(config: Config): MergeRowsDraft | undefined {
  if (!Object.hasOwn(config, 'mergeRows')) return undefined
  const raw = config.mergeRows
  const valid = !!raw && typeof raw === 'object' && !Array.isArray(raw)
  const values = valid ? raw as Config : {}
  return {
    settings: { viewId: typeof values.viewId === 'string' ? values.viewId : '', ...storedWaits(values) },
    title: mergeTitle(config),
    keepStoredView: true,
    unsupported: !valid || Object.keys(values).some(key => !['viewId', 'quietSeconds', 'maxWaitSeconds'].includes(key)),
  }
}

export type MergeRowsErrors = Partial<Record<
  'mergeRows' | 'mergeRowsTitle' | 'mergeRowsViewId' | 'mergeRowsTemplateId' | 'mergeRowsQuietSeconds' | 'mergeRowsMaxWaitSeconds', string
>>

export function mergeRowsErrors(
  draft: MergeRowsDraft | undefined, trigger: AutomationTriggerType, views: MetaView[], isZh: boolean,
): MergeRowsErrors {
  if (!draft) return {}
  const errors: MergeRowsErrors = {}
  if (!canMergeRows(trigger)) errors.mergeRows = automationLabel('mergeRows.triggerError', isZh)
  else if (draft.unsupported) errors.mergeRows = automationLabel('mergeRows.configError', isZh)
  if (hasTemplate(draft.title)) errors.mergeRowsTitle = automationLabel('mergeRows.titleTemplateError', isZh)
  else if (Array.from(draft.title.trim()).length > 200) errors.mergeRowsTitle = automationLabel('mergeRows.titleLengthError', isZh)
  const { viewId } = draft.settings
  if (!views.some(view => view.id === viewId)) {
    errors.mergeRowsViewId = automationLabel(viewId ? 'mergeRows.missingView' : 'mergeRows.needView', isZh)
  }
  return { ...errors, ...mergeWaitErrors(draft.settings, isZh) }
}

export function mergeWaitErrors(settings: MergeWaits, isZh: boolean): MergeRowsErrors {
  const errors: MergeRowsErrors = {}
  const { quietSeconds = mergeWaitDefaults.quietSeconds, maxWaitSeconds = mergeWaitDefaults.maxWaitSeconds } = settings
  if (quietSeconds === '' || !Number.isInteger(quietSeconds) || quietSeconds < 2 || quietSeconds > 60) {
    errors.mergeRowsQuietSeconds = automationLabel('mergeRows.quietError', isZh)
  }
  if (maxWaitSeconds === '' || !Number.isInteger(maxWaitSeconds) || maxWaitSeconds < (quietSeconds || 2) || maxWaitSeconds > 300) {
    errors.mergeRowsMaxWaitSeconds = automationLabel('mergeRows.maxWaitError', isZh)
  }
  return errors
}

// Only edit the payload copy. The ordinary message, presets and links stay in the live draft.
export function applyMergeRows(type: string, config: Config, draft?: MergeRowsDraft): Config {
  if (!draft) {
    if (type === 'send_notification' && config.mergeRows && typeof config.message === 'string') {
      delete config.title
      delete config.titleTemplate
    }
    delete config.mergeRows
    return config
  }
  const titleFields = ['titleTemplate', 'title', 'message']
  const keepTitle = !!config.mergeRows && mergeTitle(config) === draft.title && titleFields.every(key => {
    const text = config[key]
    return text == null || (typeof text === 'string' && !hasTemplate(text) && Array.from(text.trim()).length <= 200)
  })
  if (!keepTitle) {
    for (const key of titleFields) delete config[key]
    if (draft.title.trim()) config[type === 'send_notification' ? 'title' : 'titleTemplate'] = draft.title.trim()
  }
  for (const key of ['body', 'bodyTemplate', 'content']) {
    const text = config[key]
    if (text != null && (typeof text !== 'string' || hasTemplate(text))) delete config[key]
  }
  if (!draft.keepStoredView) delete config.internalViewId
  if (!config.mergeRows || (config.publicFormViewId != null && config.publicFormViewId !== '')) delete config.publicFormViewId
  // The stored object is already a deep copy. Preserve its key order as well as omitted waits.
  const stored = config.mergeRows as Config | undefined
  if (!draft.keepStoredView || !stored || stored.viewId !== draft.settings.viewId
    || stored.quietSeconds !== draft.settings.quietSeconds || stored.maxWaitSeconds !== draft.settings.maxWaitSeconds) {
    config.mergeRows = { ...draft.settings }
  }
  return config
}
