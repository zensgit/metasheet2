<template>
  <section class="confirmation" @keydown.esc="onEscape">
    <button
      ref="toggleButton" type="button" :aria-expanded="open" data-testid="stock-prep-execution-confirmation-open"
      data-capability-control="stock-prep-execution-confirmation-open" @click="toggle"
    >
      {{ open ? bi('收起确认内容', 'Hide confirmation') : bi('查看当时确认内容', 'View original confirmation') }}
    </button>
    <div v-if="open" data-testid="stock-prep-execution-confirmation-panel" @focusin="checkSession" @click.capture="checkSession">
      <p v-if="busy" role="status">{{ bi('正在读取确认内容…', 'Loading confirmation…') }}</p>
      <p v-if="failed" role="alert" data-testid="stock-prep-execution-confirmation-error">
        {{ bi('无法核实这次执行的原始确认内容。没有可核对的原计划或读取失败时，这里不会显示当前计划的值。', 'The original confirmation could not be verified. If it is missing or unreadable, current plan values are never substituted.') }}
      </p>
      <template v-if="page">
        <div v-if="page.queueEvidence" class="queue-origin" data-testid="stock-prep-execution-confirmation-queue">
          <strong>{{ bi(`${page.queueEvidence.holdCount} 条待确认项，涉及 ${page.recordCount} 条记录`,
            `Queue items: ${page.queueEvidence.holdCount} · Confirmed records: ${page.recordCount}`) }}</strong>
          <div>{{ sourceCounts }}</div>
          <div class="hint queue-period">
            <span>{{ bi('首次进入待确认（本地时间）', 'First queued for review (local time)') }}</span>
            <time :datetime="page.queueEvidence.firstOpenedAt">{{ new Date(page.queueEvidence.firstOpenedAt).toLocaleString(locale) }}</time>
            <span v-if="page.queueEvidence.firstOpenedAt !== page.queueEvidence.lastOpenedAt">
              {{ bi('至', 'to') }}
              <time :datetime="page.queueEvidence.lastOpenedAt">{{ new Date(page.queueEvidence.lastOpenedAt).toLocaleString(locale) }}</time>
            </span>
          </div>
        </div>
        <p><strong>{{ bi('确认时间（本地）', 'Confirmed at (local time)') }}
          <time :datetime="page.confirmedAt">{{ new Date(page.confirmedAt).toLocaleString(locale) }}</time></strong>
        </p>
        <p>{{ bi('仅列出当时计划确认写入的变更，不含仅供复核的字段。实际下发数量和本次写入结果须另行核对。',
          'This view excludes review-only fields. Check actual dispatch quantities and write results separately.') }}</p>
        <p class="hint">{{ bi('计划未记录确认时的处置方案版本。不能用现行方案推断当时的分级。已确认的字段值也可能与 PLM 原始接收值不同。',
          'The rule version at confirmation is unavailable. Current rules cannot establish past priorities. Confirmed values may differ from the original PLM input.') }}</p>
        <div v-if="page.records.length > 1" class="filter">
          <label>
            {{ bi('查找已加载的物料', 'Find loaded materials') }}
            <input
              v-model="keyword" type="search" autocomplete="off" spellcheck="false"
              :placeholder="bi('标识、上级位置、名称、图号、规格或材质', 'Key, parent path, name, code, spec or material')"
              data-testid="stock-prep-execution-confirmation-search" />
          </label>
          <label v-if="choices.length > 1">
            {{ bi('筛选已加载的记录', 'Filter loaded records') }}
            <select v-model="filter" data-testid="stock-prep-execution-confirmation-filter">
              <option v-for="item in choices" :key="item.id" :value="item.id">{{ item.label }} ({{ item.count }})</option>
            </select>
          </label>
          <button v-if="keyword || filter !== 'all'" type="button" data-testid="stock-prep-execution-confirmation-reset" @click="resetFilters">
            {{ bi('清除筛选', 'Clear filters') }}
          </button>
        </div>
        <p v-if="page.records.length > 1" class="hint">
          {{ bi('可按物料标识、上级位置或下表中有变更的物料信息查找，也可粘贴完整原始标识。分类数量按已加载记录计算，同一条记录可归入多类。',
            'Search by material key, parent path or changed material details, or paste a complete source key. Counts cover all loaded records and may overlap.') }}
        </p>
        <p role="status" data-testid="stock-prep-execution-confirmation-coverage">
          {{ bi(`已加载 ${page.records.length} / ${page.recordCount} 条记录，显示 ${visible.length} 条记录，${fieldCount} 处变化`,
            `Loaded ${page.records.length} of ${page.recordCount} records. Showing ${visible.length} records with ${fieldCount} field changes.`) }}
        </p>
        <p v-if="!visible.length" data-testid="stock-prep-execution-confirmation-no-results">
          {{ page.nextCursor !== null
            ? bi('已加载的记录中没有匹配项，仍有记录未加载。', 'No match in loaded records. More are available.')
            : bi('没有符合当前筛选条件的确认记录。', 'No confirmed records match these filters.') }}
        </p>
        <table v-else>
          <caption>{{ bi('计划确认的字段变更', 'Field changes confirmed in the plan') }}</caption>
          <thead><tr>
            <th scope="col">{{ bi('记录', 'Record') }}</th>
            <th scope="col">{{ bi('字段', 'Field') }}</th>
            <th scope="col">{{ bi('变更前', 'Before') }}</th>
            <th scope="col">{{ bi('确认后', 'Confirmed after') }}</th>
          </tr></thead>
          <tbody v-for="{ row, delta, fields } in visible" :key="row.key">
            <tr v-for="([fieldId, pair], index) in fields" :key="fieldId">
              <th v-if="index === 0" scope="rowgroup" :rowspan="fields.length">
                <StockPreparationPlanRecordKey :value="row.key" :project-no="projectNo" :is-zh="locale === 'zh-CN'" />
              </th>
              <td class="field">{{ fieldLabel(fieldId) }}</td>
              <td :data-label="bi('变更前', 'Before')">{{ valueText(pair.before) }}</td>
              <td :data-label="bi('确认后', 'After')">{{ valueText(pair.after) }}<strong
                v-if="fieldId === 'totalQuantity' && delta" class="delta"
              >{{ bi('总量差', 'Total change') }} {{ delta }}</strong></td>
            </tr>
          </tbody>
        </table>
        <button v-if="page.nextCursor !== null" type="button" :disabled="busy" data-testid="stock-prep-execution-confirmation-more" @click="read">
          {{ bi('加载更多确认记录', 'Load more confirmed records') }}
        </button>
      </template>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import StockPreparationPlanRecordKey from './StockPreparationPlanRecordKey.vue'
import { sharedScopeRefusal, type RefreshReadRefusal } from '../../../services/integration/stockPreparation/refreshReadAccess'
import { mergeExecutionConfirmation, type ExecutionConfirmationPage, type ReadExecutionConfirmation } from '../../../services/integration/stockPreparation/executionConfirmation'
import { planRecordCaption } from '../../../services/integration/stockPreparation/refreshChangePlan'
import { totalQuantityDelta } from '../../../services/integration/stockPreparation/proposalDisposition'
import { STOCK_PREP_REFRESH_FIELD_OTHER, STOCK_PREP_REFRESH_FIELD_PLAIN, stockPrepRefreshTokenPlain } from '../../../services/integration/stockPreparation/plainLanguage'

const props = defineProps<{
  projectNo: string
  executionId: string
  expectedConfirmation?: Pick<ExecutionConfirmationPage, 'planFingerprint' | 'confirmedAt' | 'recordCount'>
  readConfirmation: ReadExecutionConfirmation
  sessionCurrent: () => boolean
}>()
const emit = defineEmits<{ (e: 'access-lost', refusal: RefreshReadRefusal): void }>()
const { locale } = useLocale()
const bi = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const open = ref(false)
const busy = ref(false)
const failed = ref(false)
const page = shallowRef<ExecutionConfirmationPage | null>(null)
const sourceCounts = computed(() => {
  const source = page.value?.queueEvidence
  if (!source) return ''
  return [
    source.directCount && bi(`常规变更 ${source.directCount}`, `Direct changes: ${source.directCount}`),
    source.candidateCount && bi(`疑似换位 ${source.candidateCount}`, `Possible moves: ${source.candidateCount}`),
    source.relationshipCount && bi(`沿用变更 ${source.relationshipCount}`, `Changes in existing mappings: ${source.relationshipCount}`),
  ].filter(Boolean).join(' · ')
})
type Filter = 'all' | 'increase' | 'decrease' | 'spec' | 'other'
const filter = ref<Filter>('all')
const keyword = ref('')
const materialFields = new Set(['componentName', 'componentCode', 'componentSpec', 'material'])
// Categorize only fields from the historical confirmation. No current rule or current sheet is applied.
const grouped = computed(() => (page.value?.records ?? []).map(row => {
  const total = row.fields.totalQuantity
  const delta = totalQuantityDelta('totalQuantity', total?.before, total?.after)
  const kinds = new Set<Filter>(['all'])
  for (const field of Object.keys(row.fields)) {
    if (field === 'totalQuantity' && delta) kinds.add(delta.startsWith('+') ? 'increase' : 'decrease')
    else if (field === 'componentSpec' || field === 'material') kinds.add('spec')
    else kinds.add('other')
  }
  const fields = Object.entries(row.fields)
  // Preserve every field of a match. A total, if present, leads the record.
  if (total) fields.sort(([a], [b]) => Number(b === 'totalQuantity') - Number(a === 'totalQuantity'))
  const caption = planRecordCaption(row.key, props.projectNo.trim())
  const position = caption ? [...caption.parents, caption.part].join(' / ') : row.key
  return { row, delta, kinds, fields, position }
}))
const choices = computed(() => {
  const labels: Record<Filter, string> = {
    all: bi('全部', 'All'), increase: bi('总量增加', 'Total increased'), decrease: bi('总量减少', 'Total decreased'),
    spec: bi('规格或材质', 'Specification or material'), other: bi('其他变化', 'Other changes'),
  }
  return (Object.keys(labels) as Filter[]).map(id => ({
    id, label: labels[id], count: grouped.value.filter(item => item.kinds.has(id)).length,
  })).filter(item => item.count)
})
const visible = computed(() => {
  const input = keyword.value.trim()
  const term = input.toLowerCase()
  const matches = (value: unknown) => typeof value === 'string' && value.toLowerCase().includes(term)
  return grouped.value.filter(({ kinds, row, fields, position }) => kinds.has(filter.value) && (!term
    || matches(position) || row.key === input
    || fields.some(([id, pair]) => materialFields.has(id) && (matches(pair.before) || matches(pair.after)))))
})
const fieldCount = computed(() => visible.value.reduce((sum, item) => sum + item.fields.length, 0))
const toggleButton = ref<HTMLButtonElement>()
let generation = 0

function resetFilters() {
  keyword.value = ''
  filter.value = 'all'
}
function checkSession() {
  if (open.value && !props.sessionCurrent()) clear()
}
watch([keyword, filter], checkSession, { flush: 'sync' })
function clear() {
  generation++
  open.value = busy.value = failed.value = false
  resetFilters()
  page.value = null
}
function toggle() {
  if (open.value) return clear()
  if (!props.sessionCurrent()) return
  open.value = true
  void read()
}
async function read() {
  if (!open.value || busy.value || page.value?.nextCursor === null || !props.sessionCurrent()) return
  const ticket = ++generation
  busy.value = true
  try {
    const response = await props.readConfirmation(props.projectNo, props.executionId, { recordCursor: page.value?.nextCursor ?? 0 })
    if (generation !== ticket || !props.sessionCurrent()) return
    const next = mergeExecutionConfirmation(page.value, props.executionId, response)
    const expected = props.expectedConfirmation
    if (expected && (next.planFingerprint !== expected.planFingerprint || next.confirmedAt !== expected.confirmedAt
      || next.recordCount !== expected.recordCount)) throw new Error('Invalid execution confirmation')
    page.value = next
  } catch (error) {
    if (generation !== ticket || !props.sessionCurrent()) return
    page.value = null
    resetFilters()
    failed.value = true
    const refusal = sharedScopeRefusal(error)
    if (refusal) emit('access-lost', refusal)
  } finally {
    if (generation === ticket) busy.value = false
  }
}
function onEscape(event: KeyboardEvent) {
  if (!open.value) return
  event.stopPropagation()
  clear()
  toggleButton.value?.focus()
}
watch([
  () => props.projectNo, () => props.executionId, () => props.readConfirmation,
  () => props.expectedConfirmation?.planFingerprint, () => props.expectedConfirmation?.confirmedAt,
  () => props.expectedConfirmation?.recordCount,
], clear, { flush: 'sync' })
onBeforeUnmount(clear)

function fieldLabel(id: string) {
  const label = stockPrepRefreshTokenPlain(STOCK_PREP_REFRESH_FIELD_PLAIN, id)
  return label ? bi(label.zh, label.en) : `${bi(STOCK_PREP_REFRESH_FIELD_OTHER.zh, STOCK_PREP_REFRESH_FIELD_OTHER.en)} (${id})`
}
function valueText(value: string | number | boolean | null) {
  if (value === null) return bi('（空值）', '(null)')
  if (value === '') return bi('（空文本）', '(empty text)')
  return String(value)
}
</script>

<style scoped>
.confirmation { margin: 8px 0 0 18px; }
.queue-origin { margin-top: 10px; padding-inline-start: 10px; border-inline-start: 3px solid var(--ms-color-primary, #2563eb); overflow-wrap: anywhere; }
.queue-period { display: flex; flex-wrap: wrap; column-gap: 5px; }
p { margin: 6px 0; }
.hint { font-size: 13px; color: var(--ms-text-2); }
.filter { display: flex; align-items: end; flex-wrap: wrap; gap: 8px; margin: 10px 0; }
.filter label { display: grid; gap: 3px; min-width: 0; }
.filter label:first-child { width: min(100%, 19rem); }
.filter input, .filter select { box-sizing: border-box; width: 100%; min-width: 0; min-height: 34px; border: 1px solid var(--ms-border-1, #dce4ee); border-radius: 5px; padding: 4px 6px; color: inherit; font: inherit; background: var(--ms-bg-page); }
.delta { display: block; font-size: .9em; }
button { font: inherit; color: inherit; cursor: pointer; padding: 5px 10px; border: 1px solid var(--ms-border-1, #dce4ee); border-radius: 5px; background: var(--ms-bg-page); }
:is(button, input, select):focus-visible { outline: 2px solid var(--ms-color-primary, #2563eb); outline-offset: 2px; }
button:disabled { opacity: .6; cursor: wait; }
table { width: 100%; table-layout: fixed; border-collapse: collapse; }
caption { text-align: start; font-weight: 600; }
td, th { padding: 4px; border-bottom: 1px solid var(--ms-border-1, #dce4ee); text-align: start; vertical-align: top; overflow-wrap: anywhere; white-space: pre-wrap; }
tbody + tbody { border-top: 2px solid var(--ms-border-1, #dce4ee); }
@media (max-width: 560px) {
  .confirmation { margin-inline-start: 0; }
  .filter label, .filter label:first-child { width: 100%; }
  thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  table, caption, tbody { display: block; }
  tbody tr { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  tbody th, .field { grid-column: 1 / -1; border: 0; }
  tbody th { padding-block: 8px; }
  .field { font-weight: 600; }
  td[data-label]::before { display: block; content: attr(data-label); font-size: 12px; color: var(--ms-text-2); }
}
</style>
