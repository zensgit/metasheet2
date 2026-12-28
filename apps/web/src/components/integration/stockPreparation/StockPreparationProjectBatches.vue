<template>
  <section class="project-batches" :aria-label="bi('项目批次', 'Project batches')">
    <button
      ref="toggleButton"
      type="button" class="project-batches__button" data-testid="stock-prep-project-batches-open"
      :aria-expanded="opened" @click="toggle"
    >
      {{ opened ? bi('收起批次', 'Hide batches') : bi('按批次查看', 'View by batch') }}
    </button>
    <p v-if="returnUnavailable" role="status" data-testid="stock-prep-project-batches-return-unavailable">
      {{ bi('未能重新打开原批次。请点「按批次查看」重新选择。', 'The previous batch could not be reopened. Use View by batch to select it again.') }}
    </p>
    <template v-if="opened">
      <p v-if="loading" role="status">{{ bi('正在读取批次…', 'Loading batches…') }}</p>
      <div v-else-if="failedPage !== null" role="status" class="project-batches__tools" data-testid="stock-prep-project-batches-unavailable">
        {{ bi('暂时无法读取这个项目的批次。', 'Batches for this project are unavailable.') }}
        <button type="button" class="project-batches__button" @click="load(failedPage)">{{ bi('重试', 'Retry') }}</button>
      </div>
      <template v-else-if="page">
        <p v-if="!page.batches.length" role="status">
          {{ page.page.index === 0
            ? bi('当前项目表暂无可查看的接收批次。这里仅列当前表的接收登记，换表前的记录或未登记的归档快照不会列出。',
              'No received batches are available for the current project sheet. Only receipts registered to this sheet appear here. Receipts from an earlier sheet and unregistered snapshots are excluded.')
            : bi('本页暂无可查看的接收批次，请返回上一页。', 'No received batches are available on this page. Go back to the previous page.') }}
        </p>
        <div v-if="page.batches.length || page.page.index > 0" class="project-batches__tools">
          <label v-if="page.batches.length">
            {{ bi('接收批次', 'Received batch') }}
            <select ref="batchPicker" v-model="selectedId" data-testid="stock-prep-project-batches-select">
              <option value="">{{ bi('请选择批次', 'Select a batch') }}</option>
              <option v-for="batch in page.batches" :key="batch.snapshotBatchId" :value="batch.snapshotBatchId">
                {{ bi(`第 ${batch.snapshotVersion} 批`, `Batch ${batch.snapshotVersion}`) }}
              </option>
            </select>
          </label>
          <button
            v-if="selected"
            type="button" class="project-batches__button" data-testid="stock-prep-project-batches-detail-open"
            :disabled="!batchChanges?.canLoadDetails && !batchDetails?.canLoadDetails"
            @click="openSelectedDetails"
          >{{ bi('查看本批详情', 'View batch details') }}</button>
          <template v-if="page.page.index > 0 || page.page.next !== null">
            <button
              type="button" class="project-batches__button" data-testid="stock-prep-project-batches-prev"
              :disabled="page.page.index === 0" @click="load(page.page.index - 1)"
            >{{ bi('上一页', 'Previous') }}</button>
            <span>{{ bi(`第 ${page.page.index + 1} 页`, `Page ${page.page.index + 1}`) }}</span>
            <button
              type="button" class="project-batches__button" data-testid="stock-prep-project-batches-next"
              :disabled="page.page.next === null" @click="load(page.page.next)"
            >{{ bi('下一页', 'Next') }}</button>
          </template>
        </div>
        <StockPreparationBatchChanges
          v-if="selected" ref="batchChanges" :key="'changes:' + selectionSequence"
          :batch="selected" :is-current="detailsCurrent" @access-lost="withdraw()"
        />
        <StockPreparationBatchDetails
          v-if="selected" ref="batchDetails" :key="'details:' + selectionSequence"
          :batch="selected" :scope="{ registeredProjectNo: projectNo }" :fill-progress-scope="scope"
          :initial-dispatch-history="restoredHistory ?? undefined" :available-basis-versions="availableBasisVersions"
          :processing-history-revision="processingHistoryRevision"
          :is-current="detailsCurrent" :open-dispatch-record="router ? openDispatchRecord : undefined"
          @open-dispatch-basis="openDispatchBasis" @access-lost="withdraw()"
        />
      </template>
    </template>
  </section>
</template>

<script lang="ts">
import type { Router } from 'vue-router'

const BATCH_RETURN_STATE = 'stockPrepBatchReturn'
interface BatchReturnLocator {
  projectNo: string
  registrationId: string
  sheetId: string
  snapshotBatchId: string
  snapshotVersion: number
  pageIndex: number
}
interface PendingBatchReturn {
  marker: string
  locator: BatchReturnLocator
  source: string
  departed: boolean
  returned: boolean
  scopeMatches: (tenantId?: string | null, workspaceId?: string | null) => boolean
  stop: () => void
}
const pendingBatchReturns = new WeakMap<Router, PendingBatchReturn>()

function discardBatchReturn(router: Router, pending: PendingBatchReturn): void {
  if (pendingBatchReturns.get(router) !== pending) return
  pendingBatchReturns.delete(router)
  pending.stop()
}
</script>

<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { routerKey } from 'vue-router'
import { useLocale } from '../../../composables/useLocale'
import { onAuthPrincipalChange, readAuthSessionSignature, TOKEN_KEYS } from '../../../composables/authPrincipal'
import { AppRouteNames } from '../../../router/types'
import type { IntegrationApiErrorFields, IntegrationScope } from '../../../services/integration/workbench'
import { EXPLICIT_SESSION_ORG_KEY } from '../../../utils/explicitSessionOrg'
import { readStockPrepBrowserScope } from '../../../utils/stockPrepBrowserScope'
import { randomUuid } from '../../../utils/uuid'
import {
  getStockPreparationSnapshotDispatchHistory, isStockPreparationDispatchLocatorHandle, listStockPreparationProjectBatches,
  type StockPreparationDispatchRegisteredTarget, type StockPreparationProjectBatch, type StockPreparationProjectBatchPage,
  type StockPreparationSnapshotDispatchHistory,
} from '../../../services/integration/stockPreparation/bomSnapshotDiff'
import { readVerifiedDispatchPendingTarget } from '../../../services/integration/stockPreparation/dispatchPendingTarget'
import { createMaterialRulesApi } from '../../../services/integration/stockPreparation/materialChangeRules'
import StockPreparationBatchDetails from './StockPreparationBatchDetails.vue'
import StockPreparationBatchChanges from './StockPreparationBatchChanges.vue'

const props = withDefaults(defineProps<{
  projectNo: string
  isCurrent: () => boolean
  scope?: IntegrationScope
  processingHistoryRevision?: number
  receivedArchiveRevision?: number
}>(),
  { scope: () => ({}), processingHistoryRevision: 0, receivedArchiveRevision: 0 })
const router = inject(routerKey, null)
const { locale } = useLocale()
const bi = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const toggleButton = ref<HTMLButtonElement | null>(null)
const batchPicker = ref<HTMLSelectElement | null>(null)
const opened = ref(false)
const loading = ref(false)
const failedPage = ref<number | null>(null)
const returnUnavailable = ref(false)
const page = ref<StockPreparationProjectBatchPage | null>(null)
const restoredHistory = shallowRef<StockPreparationSnapshotDispatchHistory | null>(null)
const selectedId = ref('')
const selected = computed(() => page.value?.batches.find(batch => batch.snapshotBatchId === selectedId.value))
const listedArchiveRevision = ref(props.receivedArchiveRevision)
const availableBasisVersions = computed(() => listedArchiveRevision.value === props.receivedArchiveRevision
  ? page.value?.batches.map(batch => batch.snapshotVersion) ?? []
  : [])
const batchChanges = ref<Pick<InstanceType<typeof StockPreparationBatchChanges>, 'canLoadDetails' | 'loadMissingDetails'> | null>(null)
const batchDetails = ref<Pick<InstanceType<typeof StockPreparationBatchDetails>, 'canLoadDetails' | 'loadMissingDetails'> | null>(null)
let sequence = 0
let refreshingArchive = false
const selectionSequence = ref(0)
watch(selectedId, () => {
  selectionSequence.value += 1
  restoredHistory.value = null
}, { flush: 'sync' })
const detailsCurrent = computed(() => {
  const ticket = selectionSequence.value
  return () => ticket === selectionSequence.value && opened.value && current()
})
let openSession: string | null = null

function clear(): void {
  sequence += 1
  refreshingArchive = false
  page.value = null
  failedPage.value = null
  returnUnavailable.value = false
  loading.value = false
  selectedId.value = ''
  restoredHistory.value = null
}

function withdraw(index = page.value?.page.index ?? 0): void {
  clear()
  failedPage.value = index
}

function close(): void {
  openSession = null
  opened.value = false
  clear()
}

function offerManualBatchSelection(): void {
  close()
  returnUnavailable.value = true
}

const initialScope = readStockPrepBrowserScope()
function current(): boolean {
  if (initialScope !== null && initialScope === readStockPrepBrowserScope() && props.isCurrent()
    && (openSession === null || openSession === readAuthSessionSignature())) return true
  close()
  return false
}
watch(() => props.projectNo, close, { flush: 'sync' })
watch([() => props.scope.tenantId, () => props.scope.workspaceId], close, { flush: 'sync' })
watch(() => props.receivedArchiveRevision, (revision, previous) => {
  const index = page.value?.page.index
  if (revision > previous && revision > listedArchiveRevision.value && index !== undefined) void load(index, true)
})
watch(() => router?.currentRoute.value, () => {
  close()
  void restoreBatch()
}, { flush: 'sync' })
onMounted(() => { void restoreBatch() })
const unsubscribe = onAuthPrincipalChange(close)
window.addEventListener('storage', current)
window.addEventListener('focus', current)
onBeforeUnmount(() => {
  unsubscribe()
  window.removeEventListener('storage', current)
  window.removeEventListener('focus', current)
  close()
})

function toggle(): void {
  if (opened.value) return close()
  open()
}

function open(): boolean {
  if (!current()) return false
  if (opened.value) return true
  const session = readAuthSessionSignature()
  if (session === 'invalid') return false
  openSession = session
  opened.value = true
  void load(0)
  return true
}

async function openProjectBatches(): Promise<void> {
  if (!open()) return
  await nextTick()
  if (!opened.value || !current()) return
  toggleButton.value?.focus({ preventScroll: true })
  toggleButton.value?.scrollIntoView?.({ block: 'nearest' })
}

async function openDispatchBasis(version: number): Promise<void> {
  const source = selected.value
  if (!source || version >= source.snapshotVersion || !detailsCurrent.value()
    || refreshingArchive || listedArchiveRevision.value !== props.receivedArchiveRevision) return
  // The project list validates unique versions. Resolve only within the loaded page.
  const basis = page.value?.batches.find(batch => batch.snapshotVersion === version)
  if (!basis) return
  selectedId.value = basis.snapshotBatchId
  const ticket = selectionSequence.value
  await nextTick()
  if (ticket !== selectionSequence.value || selected.value !== basis || !current()) return
  batchPicker.value?.focus({ preventScroll: true })
  batchPicker.value?.scrollIntoView?.({ block: 'nearest' })
}

function openSelectedDetails(): void {
  if (!selected.value || !detailsCurrent.value()) return
  void batchChanges.value?.loadMissingDetails()
  void batchDetails.value?.loadMissingDetails()
}

defineExpose({ openProjectBatches })

function matchesBatch(entry: StockPreparationProjectBatch, batch: StockPreparationProjectBatch): boolean {
  return entry.snapshotBatchId === batch.snapshotBatchId && entry.snapshotVersion === batch.snapshotVersion
}

async function load(index: number | null, background = false): Promise<void> {
  if (index === null || loading.value || !opened.value) return
  if (!current()) return
  if (background) {
    if (refreshingArchive) return
    refreshingArchive = true
  } else {
    clear()
    loading.value = true
  }
  const request = sequence
  const requestCurrent = () => request === sequence && opened.value && current()
  try {
    let result: StockPreparationProjectBatchPage
    let revision: number
    // A newer archive notification can arrive while any list read is pending.
    // Settle on the latest page before reconciling the current selection.
    do {
      revision = props.receivedArchiveRevision
      result = await listStockPreparationProjectBatches(props.projectNo, index)
      if (!requestCurrent()) return
    } while (props.receivedArchiveRevision > revision)
    if (result.page.index !== index) return withdraw(index)
    const selectedBatch = selected.value
    if (selectedBatch) {
      const position = result.batches.findIndex(batch => matchesBatch(batch, selectedBatch))
      if (position === -1) selectedId.value = ''
      else {
        // In-flight detail reads also use the selected object to check liveness.
        const batches = result.batches.slice()
        batches[position] = selectedBatch
        result = { ...result, batches }
      }
    }
    page.value = result
    listedArchiveRevision.value = revision
  } catch {
    if (requestCurrent()) withdraw(index)
  } finally {
    if (request === sequence) {
      loading.value = false
      refreshingArchive = false
    }
  }
}

async function restoreBatch(): Promise<void> {
  if (!router || router.currentRoute.value.name !== AppRouteNames.INTEGRATION_STOCK_PREPARATION) return
  const pending = pendingBatchReturns.get(router)
  if (!pending?.returned) return
  const history = router.options.history
  const route = router.currentRoute.value
  const { locator } = pending
  // Consume the in-memory ticket without replacing the history entry on Back.
  discardBatchReturn(router, pending)
  if (history.location !== route.fullPath || route.fullPath !== pending.source
    || locator.projectNo !== props.projectNo || !pending.scopeMatches(props.scope.tenantId, props.scope.workspaceId)
    || history.state[BATCH_RETURN_STATE] !== pending.marker || !current()) return

  const session = readAuthSessionSignature()
  if (session === 'invalid') return
  clear()
  openSession = session
  opened.value = true
  loading.value = true
  const request = sequence
  const requestCurrent = () => request === sequence && opened.value && router.currentRoute.value === route && current()
  try {
    const initialRevision = props.receivedArchiveRevision
    let revision: number
    let result: StockPreparationProjectBatchPage
    let receipt: StockPreparationSnapshotDispatchHistory | null = null
    do {
      revision = props.receivedArchiveRevision
      result = await listStockPreparationProjectBatches(locator.projectNo, locator.pageIndex)
      if (!requestCurrent()) return
      if (props.receivedArchiveRevision > revision) continue
      if (result.page.index !== locator.pageIndex) return offerManualBatchSelection()
      if (!result.batches.some(batch => matchesBatch(batch, locator))) {
        if (revision === initialRevision) return offerManualBatchSelection()
        page.value = result
        listedArchiveRevision.value = revision
        return
      }
      if (!receipt) {
        receipt = await getStockPreparationSnapshotDispatchHistory(locator.snapshotBatchId, locator.snapshotVersion,
          { registeredProjectNo: locator.projectNo })
        if (!requestCurrent()) return
        const target = receipt.registeredTarget
        if (receipt.snapshotBatchId !== locator.snapshotBatchId || receipt.snapshotVersion !== locator.snapshotVersion
          || target?.projectNo !== locator.projectNo || target.registrationId !== locator.registrationId
          || target.sheetId !== locator.sheetId) return offerManualBatchSelection()
      }
    } while (props.receivedArchiveRevision > revision)
    page.value = result
    listedArchiveRevision.value = revision
    selectedId.value = locator.snapshotBatchId
    restoredHistory.value = receipt
  } catch (error) {
    if (!requestCurrent()) return
    const status = (error as IntegrationApiErrorFields | null)?.status
    if (status === 401 || status === 403) return close()
    offerManualBatchSelection()
  } finally {
    if (request === sequence) loading.value = false
  }
}

async function openDispatchRecord(
  batch: StockPreparationProjectBatch,
  binding: StockPreparationDispatchRegisteredTarget,
  recordId: string,
  receiptCurrent: () => boolean,
): Promise<boolean> {
  if (!router || binding.projectNo !== props.projectNo || !isStockPreparationDispatchLocatorHandle(recordId)) return false
  const ticket = selectionSequence.value
  const session = readAuthSessionSignature()
  const route = router.currentRoute.value
  const scope = props.scope
  const requestCurrent = () => ticket === selectionSequence.value && opened.value
    && selected.value?.snapshotBatchId === batch.snapshotBatchId && selected.value.snapshotVersion === batch.snapshotVersion
    && props.projectNo === binding.projectNo && props.scope === scope && route === router.currentRoute.value
    && session === readAuthSessionSignature() && receiptCurrent()
  const target = await readVerifiedDispatchPendingTarget(scope, binding, createMaterialRulesApi(scope, requestCurrent), requestCurrent)
  if (!target || !requestCurrent()) return false
  const destination = {
    name: AppRouteNames.MULTITABLE,
    params: { sheetId: target.sheetId, viewId: target.viewId },
    query: { recordId },
  }
  const history = router.options.history
  const pageIndex = page.value?.page.index
  if (route.name !== AppRouteNames.INTEGRATION_STOCK_PREPARATION || history.location !== route.fullPath
    || typeof pageIndex !== 'number' || pageIndex < 0 || !Number.isSafeInteger(pageIndex) || !Number.isSafeInteger(pageIndex * 20)
    || !Number.isSafeInteger(batch.snapshotVersion) || batch.snapshotVersion < 1
    || !isStockPreparationDispatchLocatorHandle(batch.snapshotBatchId)
    || !isStockPreparationDispatchLocatorHandle(binding.sheetId) || !isStockPreparationDispatchLocatorHandle(binding.registrationId)) {
    return !(await router.push(destination))
  }

  const routerForReturn = router
  const previous = pendingBatchReturns.get(router)
  if (previous) discardBatchReturn(router, previous)
  const locator = {
    projectNo: binding.projectNo, registrationId: binding.registrationId, sheetId: binding.sheetId,
    snapshotBatchId: batch.snapshotBatchId, snapshotVersion: batch.snapshotVersion, pageIndex,
  }
  const browserScope = readStockPrepBrowserScope()
  const { tenantId, workspaceId } = scope
  const pending: PendingBatchReturn = {
    marker: randomUuid(), locator, source: route.fullPath, departed: false, returned: false,
    // A storage event can arrive after Back. Compare the originating session
    // directly in memory, keeping the signature out of browser history.
    scopeMatches: (tenant, workspace) => session !== 'invalid' && session === readAuthSessionSignature()
      && browserScope !== null && browserScope === readStockPrepBrowserScope()
      && tenant === tenantId && workspace === workspaceId,
    stop: () => {
      unlisten()
      unsubscribePrincipal()
      window.removeEventListener('storage', invalidateOnStorage)
    },
  }
  const discard = () => discardBatchReturn(routerForReturn, pending)
  const unlisten = history.listen((to, _from, change) => {
    if (pending.departed && to === pending.source && change.delta === -1) pending.returned = true
    else discard()
  })
  const unsubscribePrincipal = onAuthPrincipalChange(discard)
  const invalidateOnStorage = (event: StorageEvent) => {
    if (!event.key || [EXPLICIT_SESSION_ORG_KEY, 'tenantId', 'workspaceId', ...TOKEN_KEYS].includes(event.key)) discard()
  }
  window.addEventListener('storage', invalidateOnStorage)
  pendingBatchReturns.set(router, pending)
  try {
    history.replace(route.fullPath, { ...history.state, [BATCH_RETURN_STATE]: pending.marker })
    const expectedPath = router.resolve(destination).fullPath
    const navigated = !(await router.push(destination))
    // A guard redirect can succeed without ever opening the selected record.
    pending.departed = navigated && router.currentRoute.value.fullPath === expectedPath
    return navigated
  } finally {
    if (!pending.departed) discard()
  }
}
</script>

<style scoped>
.project-batches {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  gap: var(--ms-space-2);
}
.project-batches__tools {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--ms-space-2);
}
.project-batches__button, .project-batches select {
  justify-self: start;
  padding: 5px 10px;
  border: 1px solid var(--ms-border-light);
  border-radius: 6px;
  background: var(--ms-bg-card);
  color: var(--ms-color-primary);
  font: inherit;
  cursor: pointer;
}
.project-batches__button:disabled { opacity: .6; cursor: default; }
.project-batches p { margin: 0; }
</style>
