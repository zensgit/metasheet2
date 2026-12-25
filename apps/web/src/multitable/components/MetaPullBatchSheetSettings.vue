<template>
  <button v-if="row" type="button" data-testid="pull-batch-sheet-open" aria-haspopup="dialog" @click="open">{{ label('批次标识', 'Batch labels') }}</button>
  <p v-else-if="refused && !opened" class="mt-pull-batch-refused" role="alert" data-testid="pull-batch-sheet-refused">{{ refusedText }} <code>{{ refusedCode }}</code></p>
  <Teleport to="body">
    <dialog v-if="opened" ref="panel" class="mt-pull-batch" :aria-label="label('批次标识', 'Batch labels')" data-testid="pull-batch-sheet-settings" @cancel.prevent="close">
      <header>
        <div>
          <h2>{{ label('批次标识', 'Batch labels') }}</h2>
          <span v-if="row">{{ label('项目', 'Project') }} {{ row.projectNo }}</span>
        </div>
        <button type="button" data-testid="pull-batch-sheet-close" :disabled="saving" @click="close">{{ label('关闭', 'Close') }}</button>
      </header>
      <p v-if="loading && !row" role="status">{{ label('正在读取…', 'Loading…') }}</p>
      <p v-else-if="!row" role="alert" data-testid="pull-batch-sheet-unavailable">
        <template v-if="refused">{{ refusedText }} <code>{{ refusedCode }}</code></template>
        <template v-else>{{ label('现在看不到这张表的批次设置。', 'The batch settings of this sheet are not available right now.') }}</template>
        <button type="button" @click="read">{{ label('重新读取', 'Read again') }}</button>
      </p>
      <StockPreparationPullBatchSheetSettings
        v-if="answer" :rows="row ? [row] : []" :help="help" :scope="answer.scope" :api="answer.api"
        :is-current="answer.current" :reread="read" :is-zh="isZh" @saving="saving = $event"
      />
    </dialog>
  </Teleport>
</template>

<script setup lang="ts">
// 「表设置 → 批次标识」: the batch settings of the sheet on screen. It shows only what the settings read answers for this
// sheet; below the stock-prep admin tier nothing is asked. Every answer and every save belongs to one sheet and session.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import StockPreparationPullBatchSheetSettings from '../../components/integration/stockPreparation/StockPreparationPullBatchSheetSettings.vue'
import { useAuth } from '../../composables/useAuth'
import { onAuthSessionSwitch } from '../../composables/authPrincipal'
import { getDefaultIntegrationScope, type IntegrationScope } from '../../services/integration/workbench'
import { stockPrepErrorCopyText, stockPrepPullBatchSettingsPlain } from '../../services/integration/stockPreparation/plainLanguage'
import { readStockPrepProjectSyncRunSession } from '../../services/integration/stockPreparation/projectSyncRunGuard'
import {
  STOCK_PREP_PULL_BATCH_VERSION_CONFLICT_CODE,
  StockPreparationPullBatchSettingsCallError,
  createStockPreparationPullBatchSettingsApi,
  loadStockPreparationPullBatchSettings,
  type StockPrepPullBatchSettingsLoad,
  type StockPrepPullBatchSettingsState,
  type StockPreparationPullBatchSettingsApi,
} from '../../services/integration/stockPreparation/pullBatchSettings'
import { canOpenStockPrepInstallView } from '../../services/integration/stockPreparation/workbenchAccess'
import { readStockPrepBrowserScope } from '../../utils/stockPrepBrowserScope'

export type PullBatchMenuState = 'none' | 'loading' | 'shown'

const props = defineProps<{ sheetId: string; isZh: boolean; menuOpen: boolean; scope?: IntegrationScope }>()
const emit = defineEmits<{
  (e: 'state', value: PullBatchMenuState): void
  (e: 'opened'): void
  (e: 'closed'): void
}>()
const label = (zh: string, en: string) => props.isZh ? zh : en
const auth = useAuth()

interface Answer {
  load: StockPrepPullBatchSettingsLoad
  scope: IntegrationScope
  api: StockPreparationPullBatchSettingsApi
  current: () => boolean
}
const answer = shallowRef<Answer>()
const panel = ref<HTMLDialogElement>()
const opened = ref(false)
const loading = ref(false)
const saving = ref(false)
let generation = 0
let owner = ''

function rowOf(state: StockPrepPullBatchSettingsState, sheetId: string) {
  const matches = state.sheets.filter(sheet => sheet.sheetId === sheetId)
  return matches.length === 1 ? matches[0] : undefined
}
const ready = computed(() => answer.value?.load.kind === 'ready' ? answer.value.load.state : undefined)
const row = computed(() => ready.value && rowOf(ready.value, props.sheetId))
const help = computed(() => ready.value?.help)
// A switch that is off (404) or a refused permission (403) shows nothing; any other failed read is said.
const refused = computed(() => answer.value?.load.kind === 'refused' && answer.value.load.status !== 403 ? answer.value.load : undefined)
const refusedText = computed(() => {
  const text = stockPrepPullBatchSettingsPlain('read_refused')
  return label(text.zh, text.en)
})
const refusedCode = computed(() => refused.value ? stockPrepErrorCopyText(refused.value.code, props.isZh) : '')

const menuState = computed<PullBatchMenuState>(() => row.value || refused.value ? 'shown' : loading.value ? 'loading' : 'none')
watch(menuState, value => emit('state', value), { immediate: true })

const allowed = () => canOpenStockPrepInstallView(auth.getAccessSnapshot())
const readOwner = () => JSON.stringify([readStockPrepProjectSyncRunSession(), readStockPrepBrowserScope()])

function clear() {
  generation++
  answer.value = undefined
  loading.value = false
  saving.value = false
}

async function read(): Promise<void> {
  if (!allowed()) {
    opened.value = false
    clear()
    return
  }
  const own = ++generation
  const sheetId = props.sheetId
  const scope = { ...(props.scope ?? getDefaultIntegrationScope()) }
  const session = readStockPrepProjectSyncRunSession()
  const browserScope = readStockPrepBrowserScope()
  owner = readOwner()
  // The workbench mounts one of these per sheet, so leaving the sheet unmounts it and `sheetId` never changes.
  const current = () => own === generation && props.sheetId === sheetId
    && session !== 'invalid' && session === readStockPrepProjectSyncRunSession()
    && browserScope !== null && browserScope === readStockPrepBrowserScope()
  const client = createStockPreparationPullBatchSettingsApi(scope)
  const api: StockPreparationPullBatchSettingsApi = {
    ...client,
    async setSheet(projectNo, ...rest) {
      // The write names a project, so make sure this sheet is still the one that project has.
      const now = rowOf(await client.get(), sheetId)
      if (!current() || now?.projectNo !== projectNo) {
        throw new StockPreparationPullBatchSettingsCallError(409, 'sheet check', { code: STOCK_PREP_PULL_BATCH_VERSION_CONFLICT_CODE })
      }
      return client.setSheet(projectNo, ...rest)
    },
  }
  loading.value = true
  const load = await loadStockPreparationPullBatchSettings(client)
  if (own !== generation) return
  loading.value = false
  answer.value = current() ? { load, scope, api, current } : undefined
}

async function open() {
  if (!answer.value?.current()) {
    clear()
    await read()
    return
  }
  opened.value = true
  emit('opened')
  await nextTick()
  if (panel.value?.showModal) panel.value.showModal()
  else panel.value?.setAttribute('open', '')
}
function close() {
  if (saving.value) return
  opened.value = false
  clear()
  // The page behind a modal dialog cannot take the focus until the dialog is gone.
  void nextTick(() => emit('closed'))
}
function restart() {
  clear()
  if (opened.value || props.menuOpen) void read()
}
// Another tab writes the shared storage without telling this one.
function storageChanged() {
  if ((opened.value || props.menuOpen) && readOwner() !== owner) restart()
}

watch(() => props.menuOpen, isOpen => {
  if (opened.value) return
  if (isOpen) void read()
  else clear()
}, { immediate: true })
watch([() => props.sheetId, () => props.scope?.tenantId, () => props.scope?.workspaceId], () => {
  opened.value = false
  restart()
}, { flush: 'sync' })
const stopSessionSwitch = onAuthSessionSwitch(restart)
onMounted(() => window.addEventListener('storage', storageChanged))
onBeforeUnmount(() => {
  generation++
  stopSessionSwitch()
  window.removeEventListener('storage', storageChanged)
})
</script>

<style scoped>
.mt-pull-batch-refused { width: max-content; max-width: min(24rem, 80vw); white-space: normal; }
.mt-pull-batch { width: min(40rem, calc(100% - 2rem)); max-height: 85vh; overflow: auto; padding: 1.25rem; border: 1px solid #d7dce2; border-radius: .75rem; color: var(--ms-color-text, #23272d); background: var(--ms-color-surface, #fff); font-size: 14px; }
.mt-pull-batch::backdrop { background: rgb(28 35 44 / 35%); }
.mt-pull-batch header { display: flex; justify-content: space-between; align-items: start; gap: 1rem; margin-bottom: 1rem; }
.mt-pull-batch h2 { margin: 0 0 .25rem; font-size: 1.2rem; }
</style>
