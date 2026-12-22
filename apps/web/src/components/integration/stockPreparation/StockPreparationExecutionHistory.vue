<template>
  <section class="execution-history" @keydown.esc.stop="closeAndFocus">
    <button
      ref="toggleButton" type="button" :aria-expanded="open"
      data-testid="stock-prep-execution-history-toggle"
      data-capability-control="stock-prep-refresh-executions"
      @click="toggle"
    >{{ open ? bi('收起执行历史', 'Hide execution history') : bi('执行历史', 'Execution history') }}</button>
    <span v-if="!open" class="hint">{{ bi('查看写入记录会留下审计记录。', 'Viewing these writes is audited.') }}</span>
    <div v-else class="panel" data-testid="stock-prep-execution-history-panel">
      <header>
        <h4>{{ bi('拉取执行记录', 'Pull executions') }}</h4>
        <button type="button" data-testid="stock-prep-execution-history-reload" :disabled="busy" @click="read(false)">
          {{ bi('重读执行记录', 'Reload executions') }}
        </button>
      </header>
      <p class="hint">
        {{ bi('这里只列出受管控的写入执行。新增、更新和停用按每次执行确认写入的表格行数统计，无法据此确定物料总量或实际下发件数。时间按本地时区显示。',
          'Only governed writes are listed. Counts show rows reported written per execution. They do not establish material totals or quantities dispatched. Times are local.') }}
      </p>
      <p v-if="busy" role="status">{{ bi('正在读取执行记录…', 'Loading executions…') }}</p>
      <p v-if="failed" role="alert" data-testid="stock-prep-execution-history-error">
        {{ bi('执行记录暂时无法读取或列表已变化，请重读执行记录。', 'Executions are unavailable or the list changed. Reload the list.') }}
      </p>
      <template v-else-if="page">
        <p v-if="!page.items.length" data-testid="stock-prep-execution-history-empty">
          {{ bi('当前项目暂无可显示的写入执行记录。', 'No write executions are available for this project.') }}
        </p>
        <template v-else>
          <div class="tools">
            <label v-if="batchOptions.length">
              {{ bi('按批号筛选', 'Filter by batch number') }}
              <select v-model="filter" data-testid="stock-prep-execution-history-filter">
                <option value="">{{ bi('全部', 'All') }}</option>
                <option v-for="option in batchOptions" :key="option.key" :value="option.key">{{ option.label }}</option>
              </select>
            </label>
            <label v-if="canChooseGroup">
              {{ bi('区分同号批次', 'Distinguish reused numbers') }}
              <select v-model="groupFilter" data-testid="stock-prep-execution-history-ledger">
                <option value="">{{ bi('全部同号记录', 'All with this number') }}</option>
                <option v-for="group in groups.values()" :key="group.key" :value="group.key">
                  {{ groupLabel(group.key) }} · {{ batchStatus(group.status) }} · {{ executionCount(group.count) }}
                </option>
                <option v-if="unverifiedCount" value="unverified">
                  {{ bi('归属未核实', 'Unverified assignment') }} · {{ executionCount(unverifiedCount) }}
                </option>
              </select>
            </label>
            <span role="status">{{ bi(`已加载 ${page.items.length} / ${page.total} 次，显示 ${visible.length} 次`,
              `Loaded ${page.items.length} of ${page.total} executions, showing ${visible.length}`) }}</span>
          </div>
          <p v-if="batchOptions.length" class="hint" data-testid="stock-prep-execution-history-context">
            {{ batchContext }}
          </p>
          <ul>
            <li v-for="item in visible" :key="item.id" data-testid="stock-prep-execution-history-item">
              <details
                :open="expanded === item.id" data-testid="stock-prep-execution-history-details"
                @toggle="onRowToggle(item.id, $event)"
              >
                <summary @click.prevent="expanded = expanded === item.id ? null : item.id">
                  <span class="summary-line">
                    <strong>{{ statusText(item) }}</strong>
                    <time :datetime="item.startedAt ?? undefined">{{ timeText(item.startedAt) }}</time>
                    <span v-if="item.batch !== undefined" data-testid="stock-prep-execution-history-batch">
                      {{ batchText(item) }}
                      <span v-if="canChooseGroup" class="group">{{ groupFor(item) }}</span>
                    </span>
                    <span>{{ bi('执行时确认写入', 'Rows reported written') }} {{ count(item.written) }}{{ bi(' 行', '') }}</span>
                    <span v-if="item.writeCounts" class="write-counts" data-testid="stock-prep-execution-history-counts">
                      <span>{{ bi(`新增 ${item.writeCounts.created} 行`, `${item.writeCounts.created} added`) }}</span>
                      <span>{{ bi(`更新 ${item.writeCounts.updated} 行`, `${item.writeCounts.updated} updated`) }}</span>
                      <span>{{ bi(`停用 ${item.writeCounts.inactive} 行`, `${item.writeCounts.inactive} deactivated`) }}</span>
                    </span>
                  </span>
                </summary>
                <p v-if="item.batch?.status === 'void'" class="hint">
                  {{ bi('这条批次记录已作废。写入行数只反映当时的执行记录。', 'This batch record is void. Row counts describe the original execution only.') }}
                </p>
                <dl>
                  <dt>{{ bi('尝试写入行数', 'Rows attempted') }}</dt>
                  <dd>{{ count(item.attemptedWrites) }}</dd>
                  <template v-if="!item.writeCounts">
                    <dt>{{ bi('写入分项', 'Write breakdown') }}</dt>
                    <dd data-testid="stock-prep-execution-history-counts-unavailable">
                      {{ item.status === 'verified_closed'
                        ? bi('关闭时的核验结果无法还原各类写入行数。上方行数保留执行当时的记录。', 'Closure checks cannot establish the row breakdown. The count above is the original report.')
                        : item.status === 'succeeded'
                          ? bi('缺少可核实的分项统计。', 'No verified breakdown is available.')
                          : bi('执行尚未结束或结果待核对，暂不显示分项。', 'The execution is still running or needs verification.') }}
                    </dd>
                  </template>
                  <dt>{{ bi('变更计划', 'Change plan') }}</dt>
                  <dd>{{ item.binding.changePlanBound ? bi('已关联', 'Linked') : bi('未关联', 'Not linked') }}</dd>
                  <template v-if="item.status === 'verified_closed'">
                    <dt>{{ bi('关闭前状态', 'Status before closure') }}</dt>
                    <dd>{{ item.preCloseStatus ? executionStatusLabel(item.preCloseStatus) : bi('未记录', 'Not recorded') }}</dd>
                  </template>
                  <dt>{{ bi('执行结束时间', 'Execution finished') }}</dt>
                  <dd v-if="item.preCloseStatus === 'running'">
                    {{ bi('原时间未记录，系统以关闭时间补记。', 'No original finish time. The time was recorded at closure.') }}
                  </dd>
                  <dd v-else-if="item.status === 'verified_closed' && !item.preCloseStatus">
                    {{ timeText(item.finishedAt) }} · {{ bi('实际结束时间未核实', 'The actual finish time is unknown') }}
                  </dd>
                  <dd v-else>{{ timeText(item.finishedAt) }}</dd>
                  <template v-if="item.status === 'verified_closed'">
                    <dt>{{ bi('结束方式', 'Closure') }}</dt>
                    <dd>{{ closeText(item) }}</dd>
                    <dt>{{ bi('核验结果', 'Verification result') }}</dt>
                    <dd>{{ resultText(item) }}</dd>
                    <dt>{{ bi('关闭记录时间', 'Closure recorded') }}</dt>
                    <dd>{{ timeText(item.verifiedAt) }}</dd>
                  </template>
                  <dt>{{ bi('执行编号', 'Execution ID') }}</dt>
                  <dd>{{ item.id }}</dd>
                </dl>
                <p v-if="expanded === item.id && item.binding.changePlanBound && item.status === 'running'">
                  {{ item.recoverable
                    ? bi('本次执行没有结束记录。请核对执行结果后重读执行记录。', 'No finish was recorded. Check the outcome and reload execution history.')
                    : bi('本次执行尚未结束。结束后请重新读取执行记录，再查看确认内容。', 'This execution is still running. Reload execution history once it finishes to view its confirmation.') }}
                </p>
                <p v-else-if="expanded === item.id && retainedConfirmation(item)">
                  {{ bi('关闭时保留了已确认的计划，本次执行没有可单独查看的确认明细。', 'The confirmed plan was retained at closure. There are no confirmation details tied to this attempt.') }}
                </p>
                <StockPreparationExecutionConfirmation
                  v-else-if="expanded === item.id && item.binding.changePlanBound && typeof api.readExecutionConfirmation === 'function'"
                  :project-no="projectNo" :execution-id="item.id" :read-confirmation="api.readExecutionConfirmation"
                  :session-current="sessionCurrent"
                  @access-lost="withdrawHistory"
                />
              </details>
            </li>
          </ul>
          <button v-if="page.nextCursor" type="button" data-testid="stock-prep-execution-history-more" :disabled="busy" @click="read(true)">
            {{ bi('加载更多执行记录', 'Load more executions') }}
          </button>
        </template>
      </template>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import { onAuthPrincipalChange, readAuthSessionSignature } from '../../../composables/authPrincipal'
import StockPreparationExecutionConfirmation from './StockPreparationExecutionConfirmation.vue'
import { sharedScopeRefusal, type RefreshReadRefusal } from '../../../services/integration/stockPreparation/refreshReadAccess'
import type { ExecutionConfirmationCalls } from '../../../services/integration/stockPreparation/executionConfirmation'
import {
  mergeExecutionHistory, retainedConfirmation, type ExecutionHistoryItem, type ExecutionHistoryPage,
} from '../../../services/integration/stockPreparation/executionHistory'
import { stockPrepRecoveryCount as count, type StockPrepRecoveryCalls } from '../../../services/integration/stockPreparation/refreshRecovery'
import {
  STOCK_PREP_EXECUTION_CLOSED_MODE_PLAIN, STOCK_PREP_EXECUTION_STATUS_PLAIN, stockPrepRefreshTokenPlain,
} from '../../../services/integration/stockPreparation/plainLanguage'

const props = defineProps<{ projectNo: string; api: Pick<StockPrepRecoveryCalls, 'listExecutions'> & Partial<ExecutionConfirmationCalls> }>()
const emit = defineEmits<{ (e: 'access-lost', refusal: RefreshReadRefusal): void }>()
const { locale } = useLocale()
const bi = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const open = ref(false)
const busy = ref(false)
const failed = ref(false)
const page = shallowRef<ExecutionHistoryPage | null>(null)
const filter = ref('')
const groupFilter = ref('')
const expanded = ref<string | null>(null)
const toggleButton = ref<HTMLButtonElement>()
let generation = 0
let session = ''

function reset() {
  generation++
  session = ''
  open.value = busy.value = failed.value = false
  page.value = null
  expanded.value = null
  filter.value = ''
  groupFilter.value = ''
}
function withdrawHistory(refusal: RefreshReadRefusal) {
  reset()
  emit('access-lost', refusal)
}
function closeAndFocus() {
  if (!open.value) return
  reset()
  toggleButton.value?.focus()
}
function toggle() {
  if (open.value) return reset()
  session = readAuthSessionSignature()
  open.value = true
  void read(false)
}
function sessionChanged() {
  if (!open.value || session === readAuthSessionSignature()) return false
  reset()
  return true
}
function sessionCurrent() {
  return open.value && !sessionChanged()
}
function onRowToggle(id: string, event: Event) {
  const details = event.currentTarget as HTMLDetailsElement
  if (details.open) expanded.value = id
  else if (expanded.value === id) expanded.value = null
}
async function read(append: boolean) {
  if (!open.value || busy.value || !props.projectNo.trim() || (append && !page.value?.nextCursor) || sessionChanged()) return
  const ticket = ++generation
  const previous = append ? page.value : null
  if (!append) {
    page.value = null
    expanded.value = null
    filter.value = ''
  }
  busy.value = true
  failed.value = false
  try {
    const result = await props.api.listExecutions(props.projectNo, { cursor: previous?.nextCursor ?? null })
    if (generation === ticket && !sessionChanged()) page.value = mergeExecutionHistory(previous, result)
  } catch (error) {
    if (generation !== ticket || sessionChanged()) return
    const refusal = sharedScopeRefusal(error)
    if (refusal) return withdrawHistory(refusal)
    // A refused or inconsistent page must not leave a stale partial list on screen.
    page.value = null
    expanded.value = null
    failed.value = true
  } finally {
    if (generation === ticket) busy.value = false
  }
}
watch([() => props.api, () => props.projectNo], reset, { flush: 'sync' })
// A same-tab session change can bypass storage events. Filtering can leave a private row mounted.
watch([filter, groupFilter, expanded], sessionChanged, { flush: 'sync' })
watch(filter, () => { groupFilter.value = '' }, { flush: 'sync' })
const unsubscribe = onAuthPrincipalChange(reset)
onMounted(() => window.addEventListener('storage', sessionChanged))
onBeforeUnmount(() => {
  unsubscribe()
  window.removeEventListener('storage', sessionChanged)
  reset()
})

function batchKey(item: ExecutionHistoryItem) {
  if (item.batch === undefined) return ''
  if (item.batch === null) return 'none'
  return item.batch.batchNo === null ? 'unknown' : String(item.batch.batchNo)
}
function batchText(item: ExecutionHistoryItem) {
  if (item.batch === null) return bi('未关联批次', 'No linked batch')
  if (!item.batch?.label) return bi('批次信息不可用', 'Batch unavailable')
  return `${item.batch.label} · ${batchStatus(item.batch.status)}`
}
function batchStatus(status: string) {
  return status === 'void' ? bi('已作废', 'Void')
    : status === 'closed' ? bi('已结束', 'Closed')
      : status === 'open' ? bi('未结束', 'Open') : bi('状态未知', 'Unknown status')
}
const batchOptions = computed(() => {
  const labels = new Map<string, string>()
  for (const item of page.value?.items ?? []) {
    const key = batchKey(item)
    if (!key || labels.has(key)) continue
    labels.set(key, item.batch?.batchNo != null ? bi(`第 ${key} 批`, `Batch ${key}`) : batchText(item))
  }
  return Array.from(labels, ([key, label]) => ({ key, label }))
})
const numbered = computed(() => (page.value?.items ?? []).filter(item => !filter.value || batchKey(item) === filter.value))
const numberSelected = computed(() => /^[1-9]\d*$/.test(filter.value))
// Ordinals are local to one number and this read. Appending older executions
// never renumbers the ones already displayed. No ledger handles enter the DOM.
const groups = computed(() => {
  const result = new Map<string, { key: string; status: string; count: number }>()
  if (!numberSelected.value) return result
  for (const { batch } of numbered.value) {
    if (!batch?.groupRef) continue
    const entry = result.get(batch.groupRef)
    if (entry) entry.count++
    else result.set(batch.groupRef, { key: String(result.size + 1), status: batch.status, count: 1 })
  }
  return result
})
const unverifiedCount = computed(() => numberSelected.value ? numbered.value.filter(item => !item.batch?.groupRef).length : 0)
const canChooseGroup = computed(() => groups.value.size > 1 || (groups.value.size === 1 && unverifiedCount.value > 0))
function executionCount(n: number) {
  return bi(`${n} 次执行`, n === 1 ? '1 execution' : `${n} executions`)
}
function groupLabel(key: string) {
  return bi(`记录 ${key}`, `Record ${key}`)
}
function groupFor(item: ExecutionHistoryItem) {
  const key = item.batch?.groupRef && groups.value.get(item.batch.groupRef)?.key
  return key ? groupLabel(key) : bi('归属未核实', 'Unverified assignment')
}
const batchContext = computed(() => {
  if (filter.value === 'none') return bi('这些执行没有关联到批次。请按执行记录核对结果。', 'These executions have no batch link. Check each execution for its outcome.')
  if (filter.value === 'unknown') return bi('批次信息不可用，无法确认这些执行的归属。', 'Batch information is unavailable. The assignments could not be verified.')
  if (!numberSelected.value) return bi('仅筛选已加载的执行。批号可以重复使用，批号与 BOM 快照版本分别记录。', 'Filters apply to loaded executions. Batch numbers can be reused and are separate from BOM snapshot versions.')
  if (!groups.value.size) return bi('仅有批号，无法确认是否属于同一次拉取。', 'The number alone cannot establish whether these executions share a batch.')
  if (canChooseGroup.value) {
    const n = groups.value.size
    const note = n > 1
      ? bi(`已加载的执行中，同一批号对应 ${n} 条批次记录。序号仅用于本页区分。`, `Loaded executions link this number to ${n} batch records. Record numbers are local to this list.`)
      : bi('部分执行已核实批次归属。', 'Only some executions have a verified batch assignment.')
    return note + (unverifiedCount.value
      ? bi(`另有 ${unverifiedCount.value} 次执行归属未核实。`, ` Another ${executionCount(unverifiedCount.value)} with unverified assignment.`) : '')
  }
  return bi('已加载的同号执行关联同一条批次记录。', 'Loaded executions with this number link to the same batch record.')
})
const visible = computed(() => {
  if (!groupFilter.value) return numbered.value
  return numbered.value.filter(({ batch }) => batch?.groupRef
    ? groups.value.get(batch.groupRef)?.key === groupFilter.value
    : groupFilter.value === 'unverified')
})
watch(visible, items => {
  if (expanded.value && !items.some(item => item.id === expanded.value)) expanded.value = null
}, { flush: 'sync' })
function timeText(value: string | null) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString(locale.value === 'zh-CN' ? 'zh-CN' : 'en-US')
}
function statusText(item: ExecutionHistoryItem) {
  // A successful run can still have held rows. Recovery closes do not rewrite original counts.
  if (item.status === 'succeeded') return bi('本次执行已结束', 'Execution finished')
  if (item.closedMode === 'self_verified') return bi('已自动关闭 · 未尝试写入', 'Automatically closed · No writes attempted')
  if (item.status === 'verified_closed') return `${bi('已关闭', 'Closed')} · ${resultText(item)}`
  if (item.status === 'running' && item.recoverable) return bi('执行结果待核对', 'Execution needs a check')
  return executionStatusLabel(item.status)
}
function executionStatusLabel(status: string) {
  const label = stockPrepRefreshTokenPlain(STOCK_PREP_EXECUTION_STATUS_PLAIN, status)
  return label ? bi(label.zh, label.en) : bi('状态未知', 'Unknown status')
}
function closeText(item: ExecutionHistoryItem) {
  const label = stockPrepRefreshTokenPlain(STOCK_PREP_EXECUTION_CLOSED_MODE_PLAIN, item.closedMode)
  return label ? bi(label.zh, label.en) : bi('未记录', 'Not recorded')
}
function resultText(item: ExecutionHistoryItem) {
  switch (item.verifiedResult) {
    case 'landed': return bi('计划写入的行全部已写入', 'All intended rows landed')
    case 'nothing_landed': return bi('计划写入的行均未写入', 'No intended rows landed')
    case 'mixed': return bi('计划写入的行部分已写入', 'Some intended rows landed')
    default: return bi('结果未知', 'Unknown result')
  }
}
</script>

<style scoped>
.execution-history { min-width: 0; font-size: 14px; color: var(--ms-text-1); line-height: 1.6; }
button, select { font: inherit; color: inherit; background: var(--ms-bg-page); border: 1px solid var(--ms-border-1, #dce4ee); border-radius: 5px; padding: 5px 10px; max-width: 100%; }
button, summary { cursor: pointer; }
button:disabled { opacity: .6; cursor: wait; }
:is(button, summary, select):focus-visible { outline: 2px solid var(--ms-color-primary, #2563eb); outline-offset: 2px; }
.hint { color: var(--ms-text-2); font-size: 13px; }
span.hint { margin-inline-start: 8px; }
.panel { margin-top: 8px; padding: 12px; border-radius: 8px; border: 1px solid var(--ms-border-1, #dce4ee); overflow-wrap: anywhere; }
header, .tools { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
h4, p { margin: 4px 0; }
.tools { margin: 10px 0; }
.tools label { min-width: 0; max-width: 100%; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.tools select { min-width: 0; }
.group { display: inline-block; white-space: nowrap; margin-inline-start: 4px; font-size: 13px; font-weight: 600; color: var(--ms-color-primary, #2458b7); }
ul { margin: 10px 0; padding: 0; list-style: none; }
li { padding-block: 8px; border-top: 1px solid var(--ms-border-1, #dce4ee); }
.summary-line { display: inline-flex; vertical-align: top; flex-wrap: wrap; align-items: baseline; gap: 3px 14px; width: calc(100% - 24px); }
.summary-line strong { min-width: 9em; }
.write-counts { display: inline-flex; flex-wrap: wrap; gap: 2px 12px; font-variant-numeric: tabular-nums; }
.write-counts > span { white-space: nowrap; }
dl { display: grid; grid-template-columns: minmax(0, 9em) minmax(0, 1fr); gap: 5px 12px; margin: 8px 0 0 18px; padding: 10px 12px; border-radius: 6px; background: var(--ms-bg-page); }
dt { color: var(--ms-text-2); }
dd { margin: 0; }
@media (max-width: 560px) {
  span.hint { display: block; margin: 4px 0; }
  dl { grid-template-columns: minmax(0, 1fr); gap: 0; }
  dt { margin-top: 4px; }
}
</style>
