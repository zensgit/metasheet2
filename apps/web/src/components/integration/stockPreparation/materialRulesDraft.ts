import { computed, shallowRef, type InjectionKey } from 'vue'
import { isGatewayInterferenceError, isNetworkUnavailableError } from '../../../utils/networkErrors'
import { StockPreparationConfirmApiError } from '../../../services/integration/stockPreparation/confirmApi'
import { StockPreparationProjectTargetCallError } from '../../../services/integration/stockPreparation/projectTarget'
import type { DispositionPlan } from '../../../services/integration/stockPreparation/materialDisposition'
import type { MaterialChangeRules } from '../../../services/integration/stockPreparation/materialChangeRules'
import type { StockPrepMaterialRulesBinding } from '../../../services/integration/stockPreparation/refreshChangePlan'

export interface RuleEditorDraft {
  active: DispositionPlan
  saved: DispositionPlan[]
  trialCopies?: DispositionPlan[]
  copyName?: string
  historyVersion?: number
  candidate: DispositionPlan
  selected: DispositionPlan
  open: boolean
  editing: boolean
}

interface SuspendedRules {
  projectNo: string
  targetId: string
  sheetId: string
  version: number
  minimumVersion: number
  baseline: MaterialChangeRules
  editor: RuleEditorDraft
  paused: '' | 'conflict' | 'history' | 'save'
}

interface Editor {
  dirty: () => boolean
  capture: () => SuspendedRules | null
  revoke: () => void
}

export function rulesAccessLost(error: unknown, operation: 'order' | 'decision' = 'order') {
  // A stale hold/continuation/plan will be re-read. It says nothing about access
  // to the order itself. An absent rules endpoint must still erase the draft.
  if (operation === 'decision' && error instanceof StockPreparationConfirmApiError && error.status === 404
    && ['STOCK_PREP_REFRESH_HOLD_NOT_FOUND', 'STOCK_PREP_CONTINUATION_NOT_FOUND', 'STOCK_PREP_CHANGE_PLAN_NOT_FOUND'].includes(error.code)) return false
  return error instanceof StockPreparationConfirmApiError && (
    [401, 403, 404, 410].includes(error.status)
    || ['STOCK_PREPARATION_PROJECT_ABSENT', 'STOCK_PREPARATION_PROJECT_ARCHIVED'].includes(error.code)
  )
}

/** A failure that says nothing about the order or the access to it: the same request can succeed a moment later. */
export function rulesReadInterrupted(error: unknown) {
  return error instanceof TypeError || isNetworkUnavailableError(error)
    || (isGatewayInterferenceError(error) && error.status === 0 && error.reason === 'connection-reset')
    || ((error instanceof StockPreparationConfirmApiError || error instanceof StockPreparationProjectTargetCallError)
      && [408, 429, 500, 502, 503, 504].includes(error.status))
}

// One owner per mounted queue. No storage, global registry, event payloads, source
// rows, access grants or approval choices. Keep edits only while the editor is unavailable.
export function createRuleDraftSession(current: () => boolean) {
  const active = shallowRef<Editor>()
  const pending = shallowRef<SuspendedRules>()
  const dirty = computed(() => Boolean(pending.value || active.value?.dirty()))
  const suspended = computed(() => Boolean(pending.value))

  function attach(editor: Editor) {
    active.value = editor
    return () => { if (active.value === editor) active.value = undefined }
  }
  function clear() {
    pending.value = undefined
  }
  function revoke() {
    clear()
    active.value?.revoke()
  }
  function suspend() {
    if (!current()) revoke()
    else if (!pending.value) pending.value = active.value?.capture() ?? undefined
  }
  function interrupted(error: unknown) {
    if (rulesAccessLost(error)) {
      revoke()
      return
    }
    if (rulesReadInterrupted(error)) suspend()
    else clear()
  }
  function check(binding: StockPrepMaterialRulesBinding | null) {
    const draft = pending.value
    if (!draft) return
    if (!current() || !binding || binding.status !== 'active' || draft.projectNo !== binding.projectNo
      || draft.targetId !== binding.targetId || draft.sheetId !== binding.sheetId) {
      clear()
      return
    }
    // The next rules read can fail too. Never forget a newer binding observed in between.
    draft.minimumVersion = Math.max(draft.minimumVersion, binding.version)
  }
  function take(binding: StockPrepMaterialRulesBinding) {
    check(binding)
    const draft = pending.value
    clear()
    return draft
  }
  return { current, dirty, suspended, attach, clear, revoke, suspend, interrupted, check, take }
}

export const ruleDraftKey: InjectionKey<ReturnType<typeof createRuleDraftSession>> = Symbol('stock-prep-rule-draft')
