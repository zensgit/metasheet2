<template>
  <section
    v-if="available" class="reduction-history" :aria-label="title"
    @keydown.esc.stop="close"
  >
    <div class="controls">
      <button
        ref="loadButton" type="button" data-testid="stock-prep-reduction-history-load"
        data-capability-control="stock-prep-reduction-history-load"
        :disabled="busy" :aria-expanded="view === 'history'" @click="open('history')"
      >{{ view === 'history' ? bi('重新读取扣减历史', 'Reload reductions') : title }}</button>
      <button
        v-if="!batch" ref="mineButton" type="button" data-testid="stock-prep-reduction-recover-mine"
        data-capability-control="stock-prep-reduction-recover-mine"
        :disabled="busy" :aria-expanded="view === 'mine'" @click="open('mine')"
      >{{ bi('找回我的扣减回执', 'Find my reduction receipts') }}</button>
      <button v-if="view" type="button" data-testid="stock-prep-reduction-history-close" @click="close">
        {{ view === 'mine' ? bi('收起我的回执', 'Hide my receipts') : bi('收起扣减历史', 'Hide reductions') }}
      </button>
    </div>
    <div v-if="view" class="panel" data-testid="stock-prep-reduction-history-panel" :aria-busy="busy">
      <template v-if="view === 'mine'">
        <p data-testid="stock-prep-reduction-recovery-hint">
          {{ bi('只显示你在本项目已提交的扣减回执。请核对操作编号、批次和数量，核实前请勿重复扣减。',
            'Only your committed reductions in this project are shown. Check the operation ID, batch and quantities before making another reduction.') }}
        </p>
        <div class="controls lookup">
          <label>
            {{ bi('操作编号（选填）', 'Operation ID (optional)') }}
            <input
              v-model="operationId" type="text" data-testid="stock-prep-reduction-recovery-id"
              autocomplete="off" autocapitalize="none" :spellcheck="false"
              :placeholder="bi('留空查询我的全部回执', 'Leave blank for all my receipts')"
              :aria-invalid="invalidId" :disabled="busy" @keydown.enter.prevent="load(0)"
            >
          </label>
          <button
            type="button" data-testid="stock-prep-reduction-recovery-search"
            :disabled="busy || invalidId" @click="load(0)"
          >{{ bi('查询回执', 'Find receipts') }}</button>
        </div>
        <p v-if="invalidId" role="alert">
          {{ bi('请填写完整的操作编号（小写字母、数字和连字符），或留空。', 'Enter a complete lowercase operation ID with hyphens, or leave it blank.') }}
        </p>
      </template>
      <p v-if="busy" role="status">{{ bi('正在核对扣减回执…', 'Checking reduction receipts…') }}</p>
      <p v-else-if="failed" role="alert" data-testid="stock-prep-reduction-history-error">
        {{ bi('暂时无法核实扣减回执。请重新读取，核实前请勿重复扣减。',
          'Reduction receipts could not be verified. Reload and check them before making another reduction.') }}
      </p>
      <template v-else-if="result">
        <p v-if="!result.rows.length" role="status" data-testid="stock-prep-reduction-history-empty">
          {{ view === 'mine' ? bi('暂未查到你的回执，无法确认是否已扣减。', 'No receipts were found for you. The outcome is still unknown.')
            : batch ? bi('本批次暂无扣减回执。', 'No reduction receipts for this batch.')
            : bi('本项目暂无扣减回执。', 'No reduction receipts for this project.') }}
        </p>
        <template v-else>
          <p class="hint">{{ bi('数量为扣减当时的记录。时间按本地时区显示。',
            'Quantities are recorded at the time of each reduction. Times are local.') }}</p>
          <article v-for="row in result.rows" :key="row.operationId" data-testid="stock-prep-reduction-history-row">
            <header>
              <strong>{{ bi('第 ' + row.snapshotVersion + ' 批', 'Batch ' + row.snapshotVersion) }}</strong>
              <time :datetime="row.committedAt">{{ new Date(row.committedAt).toLocaleString(locale) }}</time>
              <strong>{{ row.beforeQuantity }} → {{ row.afterQuantity }} {{ row.designUnit }}</strong>
              <span>{{ bi('共扣减', 'Reduced by') }} {{ row.requestedReduction }} {{ row.designUnit }}</span>
            </header>
            <div class="table-wrap" tabindex="0" role="region" :aria-label="bi('逐行扣减明细', 'Reduction breakdown')">
              <table>
                <thead>
                  <tr>
                    <th scope="col">{{ bi('型号', 'Model') }}</th>
                    <th scope="col">{{ bi('扣减前', 'Before') }}</th>
                    <th scope="col">{{ bi('本次扣减', 'Reduction') }}</th>
                    <th scope="col">{{ bi('扣减后', 'After') }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="item in row.allocations" :key="item.recordId" data-testid="stock-prep-reduction-history-allocation">
                    <th scope="row">{{ item.model }}<small>{{ bi('行编号', 'Row ID') }} {{ item.recordId }}</small></th>
                    <td>{{ item.beforeQuantity }}</td>
                    <td>{{ item.reduceBy || bi('保留原量', 'Unchanged') }}</td>
                    <td>{{ item.afterQuantity }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <small>{{ bi('操作编号', 'Operation ID') }} {{ row.operationId }}</small>
          </article>
          <div v-if="result.page.index || result.page.next !== null" class="controls">
            <button
              type="button" data-testid="stock-prep-reduction-history-prev" :disabled="!result.page.index"
              @click="load(result.page.index - 1, true)"
            >{{ bi('上一页', 'Previous') }}</button>
            <span role="status">{{ bi('第 ' + (result.page.index + 1) + ' 页', 'Page ' + (result.page.index + 1)) }}</span>
            <button
              type="button" data-testid="stock-prep-reduction-history-next" :disabled="result.page.next === null"
              @click="load(result.page.next, true)"
            >{{ bi('下一页', 'Next') }}</button>
          </div>
        </template>
      </template>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { onAuthPrincipalChange } from '../../../composables/authPrincipal'
import { useLocale } from '../../../composables/useLocale'
import { useStockPrepSessionGuard } from '../../../composables/useStockPrepSessionGuard'
import type { IntegrationScope } from '../../../services/integration/workbench'
import type { StockPreparationProjectBatch } from '../../../services/integration/stockPreparation/bomSnapshotDiff'
import {
  isReductionOperationId, readReductionHistory, recoverMyReductions, type ReductionHistoryPage,
} from '../../../services/integration/stockPreparation/reductionHistory'
import { refreshReadRefusal, type RefreshReadRefusal } from '../../../services/integration/stockPreparation/refreshReadAccess'

const props = defineProps<{
  projectNo: string
  scope: IntegrationScope
  batch?: StockPreparationProjectBatch
  isCurrent: () => boolean
}>()
const emit = defineEmits<{ (e: 'access-lost', refusal: RefreshReadRefusal): void }>()
const { locale } = useLocale()
const bi = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const title = computed(() => props.batch ? bi('查看本批次扣减历史', 'View batch reductions')
  : bi('查看项目扣减历史', 'View project reductions'))
const { expired, current: sessionCurrent } = useStockPrepSessionGuard()
const available = computed(() => !expired.value && !!props.projectNo.trim() && props.isCurrent())
const result = shallowRef<ReductionHistoryPage>()
const loadButton = ref<HTMLButtonElement>()
const mineButton = ref<HTMLButtonElement>()
const busy = ref(false)
const failed = ref(false)
type View = 'history' | 'mine'
const view = ref<View>()
const operationId = ref('')
const invalidId = computed(() => !!operationId.value && !isReductionOperationId(operationId.value.trim()))
let generation = 0

function clearResults() {
  generation++
  busy.value = failed.value = false
  result.value = undefined
}

function reset() {
  clearResults()
  view.value = undefined
  operationId.value = ''
}

function open(next: View) {
  if (busy.value || (next === 'mine' && props.batch)) return
  if (view.value !== next) reset()
  view.value = next
  void load(result.value?.page.index ?? 0)
}

async function close() {
  const trigger = view.value === 'mine' ? mineButton : loadButton
  reset()
  await nextTick()
  trigger.value?.focus()
}

async function load(index: number | null, paging = false) {
  if (index === null || busy.value || !view.value || invalidId.value) return
  if (!sessionCurrent() || !props.isCurrent()) return reset()
  const ticket = ++generation
  const current = () => ticket === generation && sessionCurrent() && props.isCurrent()
  const previous = paging || index === result.value?.page.index ? result.value : undefined
  result.value = undefined
  busy.value = true
  failed.value = false
  try {
    const query = { projectNo: props.projectNo, index }
    const page = view.value === 'mine'
      ? await recoverMyReductions(props.scope, { ...query, operationId: operationId.value.trim() || undefined }, current, previous)
      : await readReductionHistory(props.scope, { ...query, batch: props.batch }, current, previous)
    if (current()) result.value = page
  } catch (error) {
    if (!current()) return
    const refusal = refreshReadRefusal(error)
    if (refusal) {
      reset()
      emit('access-lost', refusal)
    } else failed.value = true
  } finally {
    if (ticket === generation) busy.value = false
  }
}

watch(operationId, clearResults, { flush: 'sync' })
watch([available, () => props.projectNo, () => props.scope.tenantId, () => props.scope.workspaceId,
  () => props.batch?.snapshotBatchId, () => props.batch?.snapshotVersion], reset, { flush: 'sync' })
const unsubscribe = onAuthPrincipalChange(reset)
onBeforeUnmount(() => {
  unsubscribe()
  reset()
})
</script>

<style scoped>
.reduction-history { min-width: 0; color: var(--ms-text-1); font-size: 14px; line-height: 1.6; }
.controls, header { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; }
button, input { font: inherit; color: inherit; background: var(--ms-bg-page); border: 1px solid var(--ms-border-1, #dce4ee); border-radius: 5px; padding: 5px 10px; }
.lookup { margin-block: 8px; }
.lookup label { display: flex; flex-wrap: wrap; gap: 4px; align-items: baseline; min-width: 0; }
.lookup input { box-sizing: border-box; width: 39ch; max-width: 100%; min-width: 0; }
button { cursor: pointer; }
button:disabled { opacity: .6; cursor: default; }
:is(button, input, .table-wrap):focus-visible { outline: 2px solid var(--ms-color-primary, #2563eb); outline-offset: 2px; }
.panel { margin-top: 8px; padding: 12px; border-radius: 8px; border: 1px solid var(--ms-border-1, #dce4ee); overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
p { margin: 0; }
article { margin: 10px 0; padding-top: 10px; border-top: 1px solid var(--ms-border-1, #dce4ee); }
.hint, time, small { color: var(--ms-text-2); font-size: 13px; }
small { display: block; font-weight: 400; }
.table-wrap { overflow-x: auto; margin-block: 6px; }
table { border-collapse: collapse; width: 100%; min-width: 340px; font-size: 13px; }
th, td { padding: 5px 8px; text-align: end; white-space: nowrap; border-bottom: 1px solid var(--ms-border-light); }
th:first-child { text-align: start; white-space: normal; min-width: 8em; }
thead { color: var(--ms-text-2); background: var(--ms-bg-page); }
</style>
