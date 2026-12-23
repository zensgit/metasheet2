<template>
  <section ref="panel" class="private-grades" data-testid="gradebook-private-table" aria-labelledby="private-grade-title">
    <h3 id="private-grade-title">{{ sharing || role ? text('Grade table', '成绩多维表') : text('My private grade table', '我的私有成绩多维表') }}</h3>
    <p v-if="role === 'viewer'">{{ text('Viewer access. Refresh for the latest results.', '查看者权限，表内数据只读。刷新可查看最新成绩。') }}</p>
    <p v-else-if="sharing || role">{{ text('Double-click an added text or number cell to edit. Changes save automatically. Original grades and formulas are read-only.', '双击浅蓝色单元格编辑，修改自动保存。原始成绩和公式列只读。') }}</p>
    <p v-else>{{ text('Only you can open this table. Sharing is disabled. Refresh for the latest grades. Double-click added text and number cells to edit. Changes save automatically.', '仅你可见，禁止分享。刷新可查看最新成绩。双击浅蓝色单元格编辑，修改自动保存，原始成绩和公式列只读。') }}</p>
    <ElearningGradeColumns v-if="role === undefined" :columns="table.columns" :fields="fields" :saving="saving" @edit="emit('edit', $event)" />
    <div class="filters">
      <input
        v-model.trim="query" type="search" autocomplete="off" data-testid="gradebook-private-search"
        :aria-label="searchLabel" :placeholder="searchLabel"
      >
      <select v-model="filter" data-testid="gradebook-private-filter" :aria-label="text('Result', '筛选结果')">
        <option value="all">{{ text('All results', '全部结果') }}</option>
        <option v-for="(label, key) in results" :key="key" :value="key">{{ label }}</option>
      </select>
      <span role="status">{{ text(`${matches.length} submissions`, `共 ${matches.length} 次交卷`) }}</span>
    </div>
    <p v-if="cellError" role="alert">{{ cellError }}</p>
    <p v-if="!matches.length">{{ text('No matching submissions.', '没有符合条件的交卷记录。') }}</p>
    <MetaGridTable
      v-else
      :rows="pageRows" :visible-fields="fields" :sort-rules="[sort]"
      :current-page="page" :total-pages="Math.ceil(matches.length / size)" :start-index="offset"
      :column-widths="columnWidths" :frozen-left-column-ids="['learnerName']"
      :loading="false" :can-edit="canEdit" :field-read-only-ids="locked" disable-collaboration
      :can-delete="false" :can-create="false"
      :can-comment="false" :can-bulk-edit="false" :can-bulk-restore="false" :enable-multi-select="false"
      @patch-cell="patch" @toggle-sort="toggleSort" @go-to-page="page = $event" @dragstart.prevent
    />
    <div class="filters summary">
      <span>{{ text('All filtered rows', '全部筛选结果') }}</span>
      <select v-model="summaryColumn" data-testid="gradebook-summary-column" :aria-label="text('Summary column', '统计列')">
        <option v-for="f in summaryFields" :key="f.id" :value="f.id">{{ f.name }}</option>
      </select>
      <select v-model="operation" data-testid="gradebook-summary-op" :aria-label="text('Summary function', '统计方式')">
        <option value="avg">{{ text('Average', '平均值') }}</option>
        <option value="sum">{{ text('Sum', '总计') }}</option>
      </select>
      <output data-testid="gradebook-summary-value">{{ summary }}</output>
      <span>{{ text('Blanks excluded', '空值不计入统计') }}</span>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useLocale } from '../composables/useLocale'
import MetaGridTable from '../multitable/components/MetaGridTable.vue'
import type { MetaField, MetaRecord } from '../multitable/types'
import type { GradeTableChange, GradeTableRole, PrivateGradeRow, PrivateGradeTable } from '../services/elearningGradebook'
import ElearningGradeColumns from './ElearningGradeColumns.vue'

const props = defineProps<{
  table: PrivateGradeTable; headers: string[]; saving: boolean; role?: GradeTableRole; sharing?: boolean
}>()
const canEdit = computed(() => !props.saving && (props.role === undefined || props.role === 'editor'))
const emit = defineEmits<{ edit: [change: GradeTableChange] }>()
const { isZh } = useLocale()
const text = (en: string, zh: string) => isZh.value ? zh : en
const searchLabel = computed(() => text('Search by learner or exam', '搜索学员姓名或试卷'))
const results = computed(() => isZh.value
  ? { passed: '通过', failed: '未通过', pending: '待阅卷' }
  : { passed: 'Passed', failed: 'Failed', pending: 'Pending' })
const query = ref('')
const filter = ref('all')
const page = ref(1)
const size = 20
const offset = computed(() => (page.value - 1) * size)
const widths = {
  learnerName: 108, earnedScore: 88, passed: 100, paperMaxScore: 82, autoScore: 96,
  manualScore: 96, attemptNo: 90, examTitle: 180, submittedAt: 200,
}
const originalIds = Object.keys(widths)
const columnWidths = computed(() => ({
  ...widths, ...Object.fromEntries(props.table.columns.map(c => [c.id, c.type === 'text' ? 144 : 120])),
}))
const fields = computed(() => {
  const columns = originalIds.map((id, index): MetaField => ({
    id, name: props.headers[index],
    type: ['learnerName', 'examTitle', 'submittedAt', 'passed'].includes(id) ? 'string' : 'number',
  }))
  columns.splice(3, 0, ...props.table.columns.map(({ id, name, type }): MetaField => ({
    id, name, type: type === 'text' ? 'string' : type,
    property: type === 'text' ? { plainText: true } : undefined,
  })))
  return columns
})
const locked = computed(() => originalIds.concat(props.table.columns.filter(c => c.type === 'formula').map(c => c.id)))
const sort = ref<{ fieldId: string; direction: 'asc' | 'desc' }>({ fieldId: 'submittedAt', direction: 'desc' })
function toggleSort(id: string) {
  const descending = sort.value.fieldId === id && sort.value.direction === 'asc'
  sort.value = { fieldId: id, direction: descending ? 'desc' : 'asc' }
}
watch([query, filter, sort], () => { page.value = 1 })
function outcome(row: PrivateGradeRow) {
  return row.status === 'awaiting_manual' ? 'pending' : row.passed ? 'passed' : 'failed'
}

function cell(row: PrivateGradeRow, id: string) {
  return originalIds.includes(id) ? row[id as keyof typeof widths] : row.cells[id] ?? null
}
const matches = computed(() => {
  const needle = query.value.toLowerCase()
  const { fieldId, direction } = sort.value
  const collator = new Intl.Collator(isZh.value ? 'zh-CN' : 'en', { numeric: true })
  return props.table.items.filter(row =>
    (filter.value === 'all' || outcome(row) === filter.value)
    && (!needle || row.learnerName.toLowerCase().includes(needle) || row.examTitle.toLowerCase().includes(needle)),
  ).sort((a, b) => {
    const left = cell(a, fieldId)
    const right = cell(b, fieldId)
    if (left === null || right === null) return Number(left === null) - Number(right === null)
    const result = typeof left === 'number' && typeof right === 'number' ? left - right
      : collator.compare(String(left), String(right))
    return direction === 'asc' ? result : -result
  })
})

const pageRows = computed<MetaRecord[]>(() =>
  matches.value.slice(offset.value, offset.value + size).map(row => ({
    id: row.attemptId, version: props.table.revision,
    data: {
      ...row, ...row.cells, passed: results.value[outcome(row)],
      submittedAt: new Date(row.submittedAt).toLocaleString(isZh.value ? 'zh-CN' : 'en-US'),
    },
  })),
)
const cellError = ref('')
function patch(attemptId: string, columnId: string, value: unknown) {
  const col = props.table.columns.find(c => c.id === columnId)
  if (!canEdit.value || !col || col.type === 'formula') return
  cellError.value = ''
  if (value === null || value === '') {
    emit('edit', { op: 'setCell', attemptId, columnId, value: null })
  } else if (col.type === 'text' && typeof value === 'string' && value.length <= 500
    || col.type === 'number' && typeof value === 'number' && Math.abs(value) <= Number.MAX_SAFE_INTEGER) {
    emit('edit', { op: 'setCell', attemptId, columnId, value })
  } else {
    cellError.value = col.type === 'text'
      ? text('Not saved. Text must be at most 500 characters.', '未保存，文本最多 500 个字符。')
      : text('Not saved. Enter a valid number.', '未保存，请输入有效数字。')
  }
}

const summaryFields = computed(() => fields.value.filter(f => f.type === 'number' || f.type === 'formula'))
const summaryColumn = ref('earnedScore')
const operation = ref('avg')
const summary = computed(() => {
  let sum = 0
  let count = 0
  for (const row of matches.value) {
    const value = cell(row, summaryColumn.value)
    if (typeof value !== 'number') continue
    sum += value
    count++
  }
  if (!count || !Number.isFinite(sum)) return '—'
  return Number((operation.value === 'avg' ? sum / count : sum).toFixed(2))
})
watch(fields, current => {
  if (!current.some(c => c.id === summaryColumn.value)) summaryColumn.value = 'earnedScore'
  if (!current.some(c => c.id === sort.value.fieldId)) sort.value = { fieldId: 'submittedAt', direction: 'desc' }
})
watch(() => matches.value.length, count => { page.value = Math.min(page.value, Math.max(Math.ceil(count / size), 1)) })

// Reveal the new column on narrow screens, keeping the learner name pinned.
const panel = ref<HTMLElement>()
watch(() => props.table.columns.length, (count, previous) => {
  if (count <= previous) return
  const added = panel.value?.querySelectorAll<HTMLElement>('.meta-field-header')[count + 2]
  added?.scrollIntoView?.({ block: 'nearest', inline: 'end' })
}, { flush: 'post' })
</script>

<style scoped>
.private-grades { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; gap: 10px; }
h3, p { margin: 0; }
p, .filters span { color: #5f7088; font-size: 0.88rem; }
[role="alert"] { color: #a12b2b; }
.filters { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
input, select { border: 1px solid #cbd5e1; border-radius: 8px; padding: 8px 10px; font: inherit; color: inherit; background: white; min-width: 0; max-width: 100%; }
input { flex: 1 1 210px; }
.summary { font-size: .9rem; }
output { font-weight: 600; color: #1d4ed8; }
.meta-grid { max-height: 65vh; }
@media (max-width: 640px) {
  .private-grades :deep(.meta-grid__row-num) { display: none; }
  .private-grades :deep(.meta-grid__row-num + *) { left: 0 !important; }
  .private-grades :deep(.meta-field-header__icon) { display: none; }
  .private-grades :deep(.meta-cell-editor__input) { font-size: 16px; }
  .private-grades :deep(.meta-grid__cell) { padding-block: 10px; }
}
.private-grades :deep(.meta-grid__cell:not(.meta-grid__cell--readonly)) { background: #f0f7ff; touch-action: manipulation; }
.private-grades :deep(.meta-cell-renderer--positive) { color: #123154; }
.private-grades :deep(.meta-grid__row-num button),
.private-grades :deep(.meta-field-header__pin),
.private-grades :deep(.meta-field-header__resize) { display: none; }
</style>
