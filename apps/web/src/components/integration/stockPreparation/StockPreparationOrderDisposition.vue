<template>
  <section class="order-disposition" data-testid="stock-prep-project-material-change-rules-status">
    <h5 ref="heading" tabindex="-1">{{ settingsOnly ? bi('后续批次规则', 'Rules for future batches') : bi('物料变更对照', 'Material changes') }}</h5>
    <p v-if="loading" role="status">{{ bi('读取本订单的处置方式…', 'Reading the order plan…') }}</p>
    <template v-else>
      <p v-if="problem" role="alert">
        {{ problemText }}
        <button
          v-if="state && (problem === 'history' || problem === 'conflict' || problem === 'save')"
          type="button" :disabled="blocked || comparing" @click="compareLatest"
        >{{ comparing ? bi('正在核对…', 'Checking…') : bi('对照本单最新方案', 'Compare with latest plan') }}</button>
        <button v-if="problem === 'binding'" type="button" :disabled="blocked" @click="emit('reread')">
          {{ bi('重读待确认项与变更计划', 'Reload holds and change plan') }}
        </button>
        <button v-else type="button" :disabled="blocked" @click="discardAndReload">
          {{ reloadLabel }}
        </button>
      </p>
      <p v-if="compareFailed" role="status">{{ bi('暂时读不到最新方案，本地修改仍保留。', 'Latest plan unavailable. Your edits are still here.') }}</p>
      <p v-if="notSent && !problem" role="alert">
        {{ bi('暂时无法核对项目登记，还没有保存。您的修改仍在，请稍后再点保存。', 'The project registration could not be checked, so nothing was saved. Your edits are still here. Try saving again.') }}
      </p>
      <p v-if="saved" role="status">{{ settingsOnly ? bi('已保存到本订单。本项目开启分批拉取后，从下一批起使用。', 'Order plan saved. Once this project has batched pulls, it is used from the next batch.') : bi('已保存到本订单，仅用于变更分级。', 'Order plan saved for classification only.') }}</p>
      <p v-else-if="recovered && !problem && panel?.hasEdits" class="note" role="status">
        {{ bi('已恢复本页未保存的方案草稿。请核对后再保存。', 'Your unsaved plan was restored on this page. Review it before saving.') }}
      </p>
      <StockPreparationDispositionPanel
        v-if="state"
        ref="panel"
        :inert="blocked || undefined"
        :rows="rows"
        :settings-only="settingsOnly"
        :is-zh="isZh"
        :scope-key="state.targetId"
        :configuration="state.rules"
        :recovered-draft="recovered"
        :load-history="loadHistory"
        :level-filter="levelFilter"
        :manual-fields="operatorChangeTypes"
        :blocked="blocked"
        :saving="saving"
        :paused="!!problem"
        :latest="latest"
        :can-save="state.canSave && !problem && !blocked"
        @save="save"
        @reload-order="discardAndReload"
        @edited="saved = false"
        @cancel="notSent = false"
        @update:level-filter="emit('update:levelFilter', $event)"
        @preview="emit('preview', problem ? null : $event)"
      />
      <p v-if="state && !problem" class="note">
        {{ bi(`订单方案 v${state.version} · 按物料记录取最严格的级别。分级只供核对，不会自动确认、改表或下发。`,
          `Order plan v${state.version} · The strictest level per record wins. Suggestions never approve, write or dispatch changes.`) }}
      </p>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { StockPreparationConfirmApiError } from '../../../services/integration/stockPreparation/confirmApi'
import type { DispositionLevel, DispositionPlan, DispositionRow } from '../../../services/integration/stockPreparation/materialDisposition'
import { operatorChangeTypes } from '../../../services/integration/stockPreparation/proposalDisposition'
import { MaterialRulesHistoryChangedError, MaterialRulesNotSentError, sameRules, type MaterialChangeRules, type MaterialRulesApi, type MaterialRulesState } from '../../../services/integration/stockPreparation/materialChangeRules'
import type { StockPrepMaterialRulesBinding } from '../../../services/integration/stockPreparation/refreshChangePlan'
import StockPreparationDispositionPanel from './StockPreparationDispositionPanel.vue'
import { ruleDraftKey, rulesAccessLost, type RuleEditorDraft } from './materialRulesDraft'

const props = defineProps<{
  binding: StockPrepMaterialRulesBinding
  api: MaterialRulesApi
  rows: DispositionRow[]
  settingsOnly?: boolean
  isZh: boolean
  levelFilter?: 'all' | DispositionLevel
  blocked?: boolean
}>()
const emit = defineEmits<{
  preview: [plan: DispositionPlan | null]
  reread: []
  saving: [active: boolean]
  'update:levelFilter': [level: 'all' | DispositionLevel]
}>()
const bi = (zh: string, en: string) => props.isZh ? zh : en
const heading = ref<HTMLElement>()
const panel = ref<InstanceType<typeof StockPreparationDispositionPanel>>()
const state = shallowRef<MaterialRulesState | null>(null)
const drafts = inject(ruleDraftKey, null)
const sessionCurrent = drafts?.current ?? (() => true)
const recovered = shallowRef<RuleEditorDraft>()
const loading = ref(false)
const saving = ref(false)
const saved = ref(false)
const notSent = ref(false)
const comparing = ref(false)
const compareFailed = ref(false)
const latest = shallowRef<MaterialRulesState>()
const problem = ref<'' | 'read' | 'save' | 'conflict' | 'history' | 'binding'>('')
const reloadLabel = computed(() => {
  if (problem.value === 'history') return bi('放弃本地修改并重读本单', 'Discard local edits and reload this order')
  if (problem.value === 'conflict' || problem.value === 'save') return bi('放弃本地修改并重读', 'Discard edits and reload')
  return bi('重新读取', 'Reload')
})
const loadHistory = computed(() => {
  const current = state.value
  const api = props.api
  // Not `saving`: a new or missing loader puts the selected earlier plan back to the current one, and a save that
  // was not sent would then be repeated with that plan. The loader itself refuses while a save is under way.
  if (!current || !api.history || problem.value) return undefined
  const history = api.history.bind(api)
  return async () => {
    try {
      if (!sessionCurrent() || current !== state.value || saving.value) throw new Error('STALE_RULES_HISTORY')
      const entries = await history(current)
      if (!sessionCurrent() || current !== state.value || saving.value) throw new Error('STALE_RULES_HISTORY')
      return entries
    } catch (error) {
      if (current === state.value && !saving.value && sessionCurrent()) {
        if (rulesAccessLost(error)) invalidate('read', true)
        else if (error instanceof MaterialRulesHistoryChangedError) {
          if (error.change === 'registration') invalidate('binding', true)
          else {
            if (error.observedVersion !== undefined) minimumVersion = Math.max(minimumVersion, error.observedVersion)
            invalidate('history')
          }
        } else if (error instanceof StockPreparationConfirmApiError && error.status === 409) invalidate('history')
      }
      throw error
    }
  }
})
const problemText = computed(() => {
  if (problem.value === 'binding') return bi('项目表或注册记录已变化，已停止使用旧明细的处置建议。', 'The registration changed. Suggestions for these rows are no longer available.')
  if (problem.value === 'history') return bi('本单或其方案已更新，请重新读取本单后再查看历史。', 'The order or its plan changed. Reload this order to view its history.')
  if (problem.value === 'conflict') return bi('本单正在变更或已有新版本，未覆盖其他人的修改。', 'The order is changing or has a newer version. Other edits were not overwritten.')
  if (problem.value === 'save') return bi('保存结果未确认，重新读取会放弃本地修改。', 'Save not verified. Reloading discards local edits.')
  return bi('本订单方案暂时不可用，请逐项核对原始变化。', 'Order plan unavailable. Review the original changes manually.')
})

let generation = 0
// Keep the highest observed revision across history, comparison, draft recovery and reload.
// A late response from a replica must not make an older version editable again.
let minimumVersion = 0
const hasEdits = () => Boolean(state.value?.canSave && props.binding.status === 'active' && panel.value?.hasEdits)
const detach = drafts?.attach({
  dirty: hasEdits,
  capture() {
    const base = state.value
    if (!base || saving.value || !hasEdits() || problem.value === 'read' || problem.value === 'binding') return null
    const editor = panel.value?.captureDraft()
    if (!editor) return null
    const { projectNo, targetId, sheetId, version, rules } = base
    return { projectNo, targetId, sheetId, version, baseline: rules, minimumVersion, editor, paused: problem.value }
  },
  revoke() {
    generation += 1
    saving.value = loading.value = false
    invalidate('read', true)
  },
})
function resetComparison() {
  latest.value = undefined
  comparing.value = compareFailed.value = false
}
function invalidate(reason: typeof problem.value, clear = false) {
  resetComparison()
  problem.value = reason
  saved.value = false
  emit('preview', null)
  if (clear) {
    state.value = null
    recovered.value = undefined
    drafts?.clear()
  }
}
function matchesPage(result: MaterialRulesState): boolean {
  const binding = props.binding
  if (binding.status !== 'active' || result.status !== 'active'
    || result.projectNo !== binding.projectNo || result.targetId !== binding.targetId
    || result.sheetId !== binding.sheetId || !Number.isSafeInteger(result.version) || result.version < minimumVersion) {
    invalidate('binding', true)
    return false
  }
  minimumVersion = result.version
  return true
}
function accept(result: MaterialRulesState): boolean {
  if (!matchesPage(result)) return false
  state.value = result
  return true
}
function acceptRead(result: MaterialRulesState) {
  const draft = drafts?.take(props.binding)
  if (draft) minimumVersion = Math.max(minimumVersion, draft.minimumVersion)
  if (!accept(result) || !draft || !state.value?.canSave) return
  if (result.version === draft.version && !sameRules(result.rules, draft.baseline)) {
    invalidate('binding', true)
    return
  }
  recovered.value = draft.editor
  if (draft.paused || result.version !== draft.version) {
    // Retain a conflicting draft for comparison only. Never rebase its write token.
    state.value = { ...result, version: draft.version, rules: draft.baseline }
    invalidate(draft.paused || 'conflict')
    latest.value = result
  }
}
// A conflict comparison must not change the base version of the local draft, even when
// the latest plan looks identical. Only an explicit reload may enable writing again.
async function compareLatest() {
  if (props.blocked || comparing.value || !state.value || !problem.value || !sessionCurrent()) return
  const ticket = ++generation
  resetComparison()
  comparing.value = true
  try {
    const result = await props.api.read(props.binding.projectNo)
    if (ticket === generation && sessionCurrent() && matchesPage(result)) latest.value = result
  } catch (error) {
    if (ticket !== generation || !sessionCurrent()) return
    if (rulesAccessLost(error)) invalidate('read', true)
    else if (error instanceof StockPreparationConfirmApiError && error.status === 409) invalidate('binding', true)
    else compareFailed.value = true
  } finally {
    if (ticket === generation) comparing.value = false
  }
}
function discardAndReload() {
  // On a settings page a save writes the plan that is chosen, so a choice alone is worth a question too.
  const chosen = props.settingsOnly && state.value?.canSave && panel.value?.hasUnsavedRuleEdit
  if ((hasEdits() || chosen) && !window.confirm(bi('放弃未保存的方案修改，重新读取本单？', 'Discard your unsaved plan changes and reload this order?'))) return
  if (problem.value !== 'read') drafts?.clear()
  heading.value?.focus()
  void reload()
}
async function reload() {
  if (!sessionCurrent()) return
  const ticket = ++generation
  resetComparison()
  recovered.value = undefined
  state.value = null
  emit('preview', null)
  problem.value = ''
  loading.value = true
  saving.value = saved.value = notSent.value = false
  try {
    const result = await props.api.read(props.binding.projectNo)
    if (ticket === generation && sessionCurrent()) acceptRead(result)
  } catch (error) {
    if (ticket !== generation || !sessionCurrent()) return
    drafts?.interrupted(error)
    problem.value = error instanceof StockPreparationConfirmApiError && error.status === 409 ? 'binding' : 'read'
  } finally {
    if (ticket === generation) loading.value = false
  }
}
async function save(rules: MaterialChangeRules) {
  if (!state.value?.canSave || saving.value || problem.value || props.blocked || !sessionCurrent()) return
  const ticket = ++generation
  saving.value = true
  saved.value = notSent.value = false
  try {
    const result = await props.api.save(state.value, rules)
    if (ticket !== generation || !sessionCurrent()) return
    recovered.value = undefined
    saved.value = accept(result)
  } catch (error) {
    if (ticket !== generation || !sessionCurrent()) return
    // Nothing was sent, so the same save can be made again. After a write whose answer was lost it cannot.
    if (error instanceof MaterialRulesNotSentError) notSent.value = true
    else if (rulesAccessLost(error)) invalidate('read', true)
    else invalidate(error instanceof StockPreparationConfirmApiError && error.status === 409 ? 'conflict' : 'save')
  } finally {
    if (ticket === generation) saving.value = false
  }
}
watch(saving, active => emit('saving', active), { flush: 'sync' })
watch([() => props.api, () => props.binding], ([api, binding], [oldApi, previous]) => {
  if (api !== oldApi || !previous || binding.projectNo !== previous.projectNo
    || binding.targetId !== previous.targetId || binding.sheetId !== previous.sheetId) {
    minimumVersion = binding.version
    void reload()
    return
  }
  minimumVersion = Math.max(minimumVersion, binding.version)
  if (binding.status !== previous.status) {
    drafts?.clear()
    void reload()
    return
  }
  // Pagination keeps the local trial. A fresh version must never silently replace a draft.
  saved.value = false
  if (saving.value || loading.value) return
  if (latest.value && latest.value.version < binding.version) resetComparison()
  if (problem.value === 'binding' || problem.value === 'read') {
    void reload()
    return
  }
  if (problem.value || state.value?.version === binding.version) return
  if (panel.value?.hasDraft) invalidate('conflict')
  else void reload()
}, { immediate: true })
onBeforeUnmount(() => {
  generation += 1
  detach?.()
  if (saving.value) emit('saving', false)
})
</script>

<style scoped>
.order-disposition { margin-block: 1rem; }
h5 { font-size: 1rem; margin: 0 0 .5rem; }
p { margin: .45rem 0; font-size: .875rem; }
.note { color: var(--ms-text-secondary); }
button { color: var(--ms-color-primary); background: none; border: 0; text-decoration: underline; cursor: pointer; }
button + button { margin-inline-start: .75rem; }
</style>
