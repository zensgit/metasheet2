<template>
  <details v-if="!inline" ref="menu" class="mt-rules-menu" @toggle="toggleSettings">
    <summary ref="trigger">{{ label('表设置', 'Sheet settings') }}</summary>
    <div class="mt-rules-menu__items">
      <button v-if="entry" type="button" data-testid="material-rules-open" aria-haspopup="dialog" @click="open">
        {{ label('物料变更规则', 'Material change rules') }}
      </button>
      <MetaPullBatchSheetSettings
        :sheet-id="sheetId" :is-zh="isZh" :scope="scope" :menu-open="menuOpen"
        @state="batchState = $event" @opened="closeMenu" @closed="trigger?.focus()"
      />
      <span v-if="(loading && !entry) || batchState === 'loading'" role="status">{{ label('正在读取…', 'Loading…') }}</span>
      <span v-else-if="!entry && batchState === 'none'" role="status">{{ label('没有可用的备料设置', 'No material settings available') }}</span>
    </div>
  </details>
  <Teleport to="body" :disabled="inline">
    <component
      :is="inline ? 'section' : 'dialog'" v-if="inline || opened" ref="panel"
      :aria-label="label('物料变更规则', 'Material change rules')" class="mt-material-rules"
      data-testid="material-rules-settings" @cancel.prevent="close"
    >
      <header>
        <div>
          <h2>{{ label('物料变更规则', 'Material change rules') }}</h2>
          <span v-if="entry">{{ label('项目', 'Project') }} {{ entry.binding.projectNo }}</span>
        </div>
        <button v-if="!inline" type="button" class="mt-material-rules__close" :disabled="saving" @click="close">{{ label('关闭', 'Close') }}</button>
        <slot v-else name="actions" :saving="saving" />
      </header>
      <p v-if="loading" role="status">{{ label('正在核对本表的项目登记…', 'Checking the project registration…') }}</p>
      <StockPreparationOrderDisposition
        v-else-if="entry" :binding="entry.binding" :api="entry.api" :rows="[]" :is-zh="isZh" settings-only
        @reread="resolve()" @saving="saving = $event"
      />
      <p v-else role="status">
        {{ label('当前无法核实这张表的有效项目登记，暂不能读取或修改规则。', 'The project registration could not be verified. Rules are unavailable.') }}
        <button type="button" @click="resolve()">{{ label('重新核对', 'Check again') }}</button>
      </p>
    </component>
  </Teleport>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, provide, ref, shallowRef, watch } from 'vue'
import StockPreparationOrderDisposition from '../../components/integration/stockPreparation/StockPreparationOrderDisposition.vue'
import { createRuleDraftSession, ruleDraftKey, rulesReadInterrupted } from '../../components/integration/stockPreparation/materialRulesDraft'
import { getAuthPrincipalKey, onAuthPrincipalChange, readAuthSessionSignature } from '../../composables/authPrincipal'
import { getDefaultIntegrationScope, type IntegrationScope } from '../../services/integration/workbench'
import { StockPreparationConfirmApiError } from '../../services/integration/stockPreparation/confirmApi'
import { createStockPreparationProjectTargetApi } from '../../services/integration/stockPreparation/projectTarget'
import { createMaterialRulesApi, MaterialRulesNotSentError, type MaterialRulesApi } from '../../services/integration/stockPreparation/materialChangeRules'
import type { StockPrepMaterialRulesBinding } from '../../services/integration/stockPreparation/refreshChangePlan'
import { readStockPrepBrowserScope } from '../../utils/stockPrepBrowserScope'
import MetaPullBatchSheetSettings, { type PullBatchMenuState } from './MetaPullBatchSheetSettings.vue'

const props = defineProps<{
  sheetId: string
  isZh: boolean
  scope?: IntegrationScope
  expectedBinding?: StockPrepMaterialRulesBinding
  expectedProjectNo?: string
  inline?: boolean
}>()
const label = (zh: string, en: string) => props.isZh ? zh : en
const entry = shallowRef<{ binding: StockPrepMaterialRulesBinding; api: MaterialRulesApi; current: () => boolean }>()
const menu = ref<HTMLDetailsElement>()
const trigger = ref<HTMLElement>()
const panel = ref<HTMLDialogElement | HTMLElement>()
const opened = ref(false)
const menuOpen = ref(false)
const batchState = ref<PullBatchMenuState>('none')
const loading = ref(false)
const saving = ref(false)
const drafts = createRuleDraftSession(() => entry.value?.current() === true)
provide(ruleDraftKey, drafts)
let generation = 0
let browserScope = readStockPrepBrowserScope()
let browserPrincipal = readPrincipal()

// Whose session this browser holds. Stable while the same person's token is renewed.
function readPrincipal() {
  try { return getAuthPrincipalKey() } catch { return undefined }
}

function sameOrder(a: StockPrepMaterialRulesBinding, b: StockPrepMaterialRulesBinding) {
  return a.projectNo === b.projectNo && a.targetId === b.targetId && a.sheetId === b.sheetId
    && a.status === 'active' && b.status === 'active'
}

let openedBinding: StockPrepMaterialRulesBinding | undefined
function reset() {
  generation++
  drafts.revoke()
  entry.value = undefined
  loading.value = false
  saving.value = false
}

async function resolve() {
  reset()
  const own = generation
  loading.value = true
  const sheet = props.sheetId
  const scope = { ...(props.scope ?? getDefaultIntegrationScope()) }
  const expected = props.expectedBinding ?? openedBinding
  const session = readAuthSessionSignature()
  const ownerScope = readStockPrepBrowserScope()
  browserScope = ownerScope
  browserPrincipal = readPrincipal()
  const current = () => own === generation && props.sheetId === sheet
    && session !== 'invalid' && session === readAuthSessionSignature()
    && ownerScope !== null && ownerScope === readStockPrepBrowserScope()
  const registrations = createStockPreparationProjectTargetApi(scope)
  const rules = createMaterialRulesApi(scope, current)
  async function readRegisteredOrder() {
    const list = await registrations.list(current)
    const matches = list.items.filter(row => row.sheetId === sheet)
    const [row] = matches
    if (!current() || matches.length !== 1 || row.status !== 'active'
      || (props.expectedProjectNo !== undefined && row.projectNo !== props.expectedProjectNo)
      || (expected && (expected.sheetId !== sheet || row.projectNo !== expected.projectNo))) {
      throw new Error('Sheet registration unavailable')
    }
    const state = await rules.read(row.projectNo)
    if (!current() || state.projectNo !== row.projectNo || state.sheetId !== sheet || state.status !== 'active'
      || (expected && (!sameOrder(state, expected) || state.version < expected.version))) {
      throw new Error('Sheet registration unavailable')
    }
    return state
  }
  try {
    if (!sheet || !current()) return
    const initial = await readRegisteredOrder()
    const { projectNo, targetId, sheetId, version, status } = initial
    const binding = { projectNo, targetId, sheetId, version, status }
    let firstRead = true
    // Corrupt settings are the server's answer about this registration, whatever its status.
    const passing = (error: unknown) => current() && rulesReadInterrupted(error)
      && !(error instanceof StockPreparationConfirmApiError && error.code === 'STOCK_PREP_MATERIAL_CHANGE_RULES_CORRUPT')
    const checkRegistration = async () => {
      try {
        const state = await readRegisteredOrder()
        if (!sameOrder(state, binding)) throw new Error('Sheet registration changed')
        return state
      } catch (error) {
        // Only an answer about the registration or the access to it retires the editor. A read that failed for a
        // moment says neither, and must not cost the edits.
        if (own === generation && !passing(error)) reset()
        throw error
      }
    }
    entry.value = {
      binding, current,
      api: {
        async read(projectNo) {
          if (projectNo !== binding.projectNo) throw new Error('Project changed')
          if (!current()) throw new Error('Sheet selection changed')
          if (firstRead) { firstRead = false; return initial }
          return checkRegistration()
        },
        async history(state) {
          if (!sameOrder(state, binding) || !rules.history) throw new Error('Sheet registration changed')
          await checkRegistration()
          return rules.history(state)
        },
        async save(state, values) {
          // The POST separately fences the targetId and version inside the authorized write.
          if (!sameOrder(state, binding)) throw new Error('Sheet registration changed')
          const latest = await checkRegistration().catch(error => {
            throw passing(error) ? new MaterialRulesNotSentError() : error
          })
          if (!latest.canSave) { reset(); throw new Error('Rules editing unavailable') }
          return rules.save(state, values)
        },
      },
    }
  } catch {
    // No project number is inferred from a route, row, sheet name or local memory.
  } finally {
    if (own === generation) loading.value = false
  }
}

function closeMenu() {
  if (menu.value) menu.value.open = false
}
async function open() {
  if (!entry.value?.current()) { await resolve(); return }
  openedBinding = entry.value.binding
  opened.value = true
  closeMenu()
  void resolve()
  await nextTick()
  if (panel.value instanceof HTMLDialogElement) {
    if (panel.value.showModal) panel.value.showModal()
    else panel.value.setAttribute('open', '')
  }
}
function confirmRuleLeave(): boolean {
  return !saving.value && (!drafts.dirty.value || window.confirm(label('放弃未保存的规则修改？', 'Discard unsaved rule changes?')))
}
defineExpose({ confirmRuleLeave, saving, dirty: drafts.dirty })
function close() {
  if (props.inline || !confirmRuleLeave()) return
  opened.value = false
  openedBinding = undefined
  reset()
  void nextTick(() => trigger.value?.focus())
}
function refreshIfOpen() {
  if (props.inline || opened.value || menu.value?.open) void resolve()
  else reset()
}
function toggleSettings() {
  menuOpen.value = menu.value?.open === true
  if (menu.value?.open) void resolve()
  else if (!opened.value) reset()
}
// Another tab writes the shared storage without telling this one: neither its account nor its scope may keep this editor.
function scopeChanged() {
  if (readStockPrepBrowserScope() !== browserScope || readPrincipal() !== browserPrincipal) refreshIfOpen()
}
const unsubscribe = onAuthPrincipalChange(refreshIfOpen)
watch([() => props.sheetId, () => props.scope?.tenantId, () => props.scope?.workspaceId, () => props.expectedBinding?.projectNo, () => props.expectedProjectNo,
  () => props.expectedBinding?.targetId, () => props.expectedBinding?.sheetId, () => props.expectedBinding?.status, () => props.expectedBinding?.version],
  refreshIfOpen, { immediate: true, flush: 'sync' })
onMounted(() => window.addEventListener('storage', scopeChanged))
onBeforeUnmount(() => {
  generation++
  unsubscribe()
  window.removeEventListener('storage', scopeChanged)
})
</script>

<style scoped>
.mt-rules-menu { position: relative; color: var(--ms-color-text, #343b43); font-size: 12px; white-space: nowrap; }
.mt-rules-menu summary { padding: 3px 10px; border: 1px solid var(--ms-border-light, #d7dce2); border-radius: 4px; cursor: pointer; }
.mt-rules-menu__items { position: absolute; z-index: 12; inset-inline-start: 0; top: 100%; display: flex; flex-direction: column; min-width: 100%; border: 1px solid var(--ms-border-light, #d7dce2); border-radius: 4px; background: var(--ms-color-surface, #fff); }
.mt-rules-menu__items > :deep(*) { margin: 0; padding: .55rem .8rem; border: 0; background: none; color: inherit; font: inherit; text-align: start; }
.mt-rules-menu__items > :deep(button) { cursor: pointer; }
.mt-rules-menu__items > :deep(button:hover) { background: var(--ms-bg-page, #f5f6f8); }
.mt-material-rules { color: var(--ms-color-text, #23272d); background: var(--ms-color-surface, #fff); }
dialog.mt-material-rules { margin: auto; width: min(46rem, calc(100% - 2rem)); max-height: 85vh; overflow: auto; padding: 1.25rem 1.25rem 0; border: 1px solid #d7dce2; border-radius: .75rem; }
dialog.mt-material-rules::backdrop { background: rgb(28 35 44 / 35%); }
.mt-material-rules header { display: flex; justify-content: space-between; align-items: start; gap: 1rem; margin-bottom: 1rem; }
.mt-material-rules__close { flex: none; padding: 5px 12px; border: 1px solid var(--ms-border-light, #d7dce2); border-radius: 5px; background: transparent; color: inherit; font: inherit; cursor: pointer; }
.mt-material-rules__close:disabled { opacity: .55; cursor: default; }
/* The action bar sticks to the dialog's bottom edge, so it carries the space that would otherwise show rows beneath it. */
dialog.mt-material-rules :deep(.settings-actions) { padding-bottom: 1rem; }
dialog.mt-material-rules:not(:has(.settings-actions)) { padding-bottom: 1.25rem; }
.mt-material-rules h2 { margin: 0 0 .25rem; font-size: 1.2rem; }
</style>
