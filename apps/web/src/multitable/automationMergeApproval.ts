import { ref, watch, type WatchSource } from 'vue'
import type { MultitableApiClient } from './api/client'
import type { AutomationTriggerType } from './types'
import { loadBatchWorkflows, type BatchWorkflowChoice } from './automationBatchWorkflows'
import { canMergeRows, mergeWaitErrors, storedWaits, type MergeRowsErrors, type MergeWaits } from './automationMergeRows'
import { automationLabel } from './utils/meta-automation-labels'
import { recordLabel } from './utils/meta-record-labels'

type Config = Record<string, unknown>
export interface MergeApprovalDraft {
  settings: MergeWaits & { templateId: string }
  keepStoredPin?: boolean
  unsupported?: boolean
}

export function storedMergeApproval(config: Config): MergeApprovalDraft | undefined {
  if (!Object.hasOwn(config, 'mergeRows')) return undefined
  const raw = config.mergeRows
  const valid = !!raw && typeof raw === 'object' && !Array.isArray(raw)
  const values = valid ? raw as Config : {}
  return {
    settings: { templateId: typeof values.templateId === 'string' ? values.templateId : '', ...storedWaits(values) },
    keepStoredPin: true,
    unsupported: !valid || Object.keys(config).some(key => key !== 'mergeRows' && key !== 'batchApprovalPin')
      || Object.keys(values).some(key => !['templateId', 'quietSeconds', 'maxWaitSeconds'].includes(key)),
  }
}

// A config PATCH without a pin explicitly accepts the current publication. Echo the
// server's original unchanged on unrelated edits, including edits to just the waits.
export function buildMergeApproval(draft: MergeApprovalDraft, original: Config): Config {
  const stored = original.mergeRows as Config | undefined
  if (!draft.keepStoredPin || stored?.templateId !== draft.settings.templateId) {
    return { mergeRows: { ...draft.settings } }
  }
  return { ...original, mergeRows: { ...stored, ...draft.settings } }
}

export interface BatchWorkflowList {
  choices: BatchWorkflowChoice[]
  status: 'loading' | 'failed' | 'ready'
}

// Keep the async picker outside the rule draft. Loading labels must not dirty a saved rule.
export function useBatchWorkflowList(
  sheet: WatchSource<string>, client: WatchSource<MultitableApiClient | undefined>, isZh: WatchSource<boolean>,
) {
  const list = ref<BatchWorkflowList>({ choices: [], status: 'loading' })
  const revision = ref(0)
  watch([sheet, client, isZh, revision] as const, async ([sheetId, api, zh], _old, onCleanup) => {
    let current = true
    onCleanup(() => { current = false })
    list.value = { choices: [], status: 'loading' }
    if (!sheetId) return
    if (!api) {
      list.value.status = 'failed'
      return
    }
    try {
      const choices = await loadBatchWorkflows(api, sheetId, zh, () => current)
      if (current) list.value = { choices, status: 'ready' }
    } catch {
      if (current) list.value.status = 'failed'
    }
  }, { immediate: true })
  return { list, reload: () => { revision.value++ } }
}

export function mergeApprovalErrors(
  draft: MergeApprovalDraft, trigger: AutomationTriggerType, actionCount: number, list: BatchWorkflowList, isZh: boolean,
): MergeRowsErrors {
  const errors: MergeRowsErrors = {}
  if (actionCount !== 1) errors.mergeRows = automationLabel('mergeApproval.only', isZh)
  else if (!canMergeRows(trigger)) errors.mergeRows = automationLabel('mergeApproval.triggerError', isZh)
  else if (draft.unsupported) errors.mergeRows = automationLabel('mergeApproval.configError', isZh)

  const templateId = draft.settings.templateId
  const selected = list.choices.find(choice => choice.templateId.toLowerCase() === templateId.toLowerCase())
  if (list.status === 'loading') errors.mergeRowsTemplateId = recordLabel('approval.templatesLoading', isZh)
  else if (list.status === 'failed') errors.mergeRowsTemplateId = automationLabel('mergeApproval.loadError', isZh)
  else if (!list.choices.length) errors.mergeRowsTemplateId = automationLabel('mergeApproval.noWorkflow', isZh)
  else if (!templateId) errors.mergeRowsTemplateId = recordLabel('approval.templatePlaceholder', isZh)
  else if (!selected) errors.mergeRowsTemplateId = automationLabel('mergeApproval.unavailable', isZh)
  else if (selected.disabledReason) errors.mergeRowsTemplateId = selected.disabledReason
  return { ...errors, ...mergeWaitErrors(draft.settings, isZh) }
}
