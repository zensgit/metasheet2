<template>
  <details ref="detailsEl" class="batch-push-records" @toggle="syncOpen">
    <summary @click="onSummaryClick">{{ tr('查看记录明细', 'View records') }}</summary>
    <div v-if="open" class="batch-push-records-panel">
      <div class="batch-push-records-toolbar">
        <input
          ref="searchInput"
          v-model="searchQuery"
          type="search"
          data-testid="batch-push-record-search"
          :aria-label="tr('搜索记录', 'Search records')"
          :placeholder="tr('搜索显示的文字', 'Search displayed text')"
          @keydown="onSearchKeydown"
          @compositionstart="searchComposing = true"
          @compositionend="searchComposing = false"
        />
        <button v-if="searchQuery" type="button" data-testid="batch-push-clear-search" @click="clearSearch">{{ tr('清空', 'Clear') }}</button>
        <label class="batch-push-records-field">
          <span>{{ tr('列显示', 'Columns') }}</span>
          <select v-model="columnMode" data-testid="batch-push-column-mode" :aria-label="tr('列显示', 'Columns')">
            <option value="all">{{ tr('全部字段', 'All fields') }}</option>
            <option value="filled">{{ tr('只看有内容的字段', 'Fields with content') }}</option>
            <option value="different" :disabled="records.length < 2">{{ tr('只看各行不同的字段', 'Fields that differ') }}</option>
          </select>
        </label>
        <input
          v-model="fieldQuery"
          type="search"
          data-testid="batch-push-field-find"
          :aria-label="tr('查找字段', 'Find a field')"
          :placeholder="tr('查找字段', 'Find a field')"
          @keydown="onFieldKeydown"
          @compositionstart="fieldComposing = true"
          @compositionend="fieldComposing = false"
        />
        <div class="batch-push-layout" role="group" :aria-label="tr('排列方式', 'Layout')">
          <button type="button" :aria-pressed="layout === 'horizontal'" @click="layout = 'horizontal'">{{ tr('横排', 'Horizontal') }}</button>
          <button type="button" :aria-pressed="layout === 'vertical'" @click="layout = 'vertical'">{{ tr('竖排', 'Vertical') }}</button>
        </div>
        <label v-if="hasChanged" class="batch-push-changed-only">
          <input v-model="changedOnly" type="checkbox" data-testid="batch-push-changed-only" />
          {{ tr('只看已变化', 'Changed only') }}
        </label>
        <p class="batch-push-review-note" data-testid="batch-push-review-note">{{ tr('搜索只影响查看，不改变下推范围', 'Search only changes what you see. It does not change what gets pushed.') }}</p>
      </div>
      <p data-testid="batch-push-match-count" role="status">{{ tr(`匹配 ${filteredRecords.length} / 共 ${records.length} 条`, `Matched ${filteredRecords.length} / ${records.length}`) }}</p>
      <p class="batch-push-column-count" data-testid="batch-push-column-count" role="status" :class="{ 'is-partial': hiddenFields.length > 0 }" :title="hiddenFieldNames || undefined">{{ columnCountText }}</p>
      <p v-if="unavailableFields.length" class="batch-push-review-hint" data-testid="batch-push-unavailable-fields">{{ unavailableFieldText }}</p>
      <p v-if="records.length < 2" class="batch-push-review-hint">{{ tr('只有 1 条记录，不能比较各行是否不同。', 'Only one record, so differences across rows are unavailable.') }}</p>
      <p v-if="searchQuery.trim() && filteredRecords.length === 0" data-testid="batch-push-no-match" role="status">{{ tr('没有匹配的记录', 'No matching records') }}</p>
      <p v-if="hiddenHit" data-testid="batch-push-hidden-hit" role="status">{{ hiddenHitText }}</p>
      <p v-if="verticalTruncated" data-testid="batch-push-vertical-limit" role="status">{{ tr(`竖排一次最多显示 ${VERTICAL_RECORD_LIMIT} 条，当前匹配 ${filteredRecords.length} 条。请先搜索，缩小范围后再看。`, `Vertical view shows at most ${VERTICAL_RECORD_LIMIT} records. ${filteredRecords.length} match now. Search to narrow the list.`) }}</p>
      <div class="batch-push-scroll" :class="{ 'is-fill': fill }">
        <table v-if="layout === 'horizontal'" class="batch-push-table" data-testid="batch-push-records-table">
          <thead>
            <tr>
              <th class="is-rowhead" scope="col">{{ tr('序号', '#') }}</th>
              <th v-for="(field, index) in shownFields" :key="field.id" scope="col" :class="{ 'is-first': index === 0 }">{{ field.name }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="record in shownRecords" :key="record.id" :class="{ 'is-changed': record.changed }" :data-record-id="record.id">
              <th class="is-rowhead" scope="row">
                {{ rowNumber(record) }}
                <span v-if="record.changed" class="batch-push-changed-mark">{{ record.missing ? tr('已删除', 'Deleted') : tr('已变化', 'Changed') }}</span>
              </th>
              <td v-for="(field, index) in shownFields" :key="field.id" :class="{ 'is-hit': isHit(record, field), 'is-first': index === 0 }">{{ cellText(record, field) }}</td>
            </tr>
          </tbody>
        </table>
        <table v-else class="batch-push-table is-vertical" data-testid="batch-push-records-table">
          <thead>
            <tr>
              <th scope="col">{{ tr('字段', 'Field') }}</th>
              <th v-for="record in shownRecords" :key="record.id" scope="col" :class="{ 'is-changed': record.changed }" :data-record-id="record.id">
                {{ rowNumber(record) }}<template v-if="titleField"> · {{ cellText(record, titleField) }}</template>
                <span v-if="record.changed" class="batch-push-changed-mark">{{ record.missing ? tr('已删除', 'Deleted') : tr('已变化', 'Changed') }}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="field in shownFields" :key="field.id">
              <th scope="row">{{ field.name }}</th>
              <td v-for="record in shownRecords" :key="record.id" :class="{ 'is-hit': isHit(record, field) }">{{ cellText(record, field) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </details>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { isImeKeyEvent } from '../utils/ime-keys'
import {
  VERTICAL_RECORD_LIMIT,
  filterReviewRecords,
  reviewCellMatches,
  reviewCellText,
  reviewRecordMatches,
  reviewSearchTerms,
  visibleReviewFields,
  type BatchPushColumnMode,
  type BatchPushFormatValue,
  type BatchPushReviewField,
  type BatchPushReviewRecord,
} from '../utils/batch-push-review'

const props = defineProps<{
  fields: BatchPushReviewField[]
  records: Array<{ id: string; data: Record<string, unknown>; changed: boolean; missing?: boolean }>
  formatValue: BatchPushFormatValue
  /** Set while the dialog is maximized so the table is no longer capped at 260px. */
  fill?: boolean
}>()

const { isZh } = useLocale()
const tr = (zh: string, en: string) => isZh.value ? zh : en

// The batch payload does not carry these. An empty cell would make "fields with content"
// and "fields that differ" drop them even when the table itself has a value.
const UNAVAILABLE_REVIEW_FIELD_TYPES: ReadonlySet<string> = new Set([
  'lookup',
  'rollup',
  'createdTime',
  'modifiedTime',
  'createdBy',
  'modifiedBy',
])

const detailsEl = ref<HTMLDetailsElement | null>(null)
const searchInput = ref<HTMLInputElement | null>(null)
const open = ref(false)
const searchQuery = ref('')
const fieldQuery = ref('')
const searchComposing = ref(false)
const fieldComposing = ref(false)
const columnMode = ref<BatchPushColumnMode>('all')
const layout = ref<'horizontal' | 'vertical'>('horizontal')
const changedOnly = ref(false)

// jsdom applies the details default action without a toggle event. Read `open` after the click.
function syncOpen() {
  open.value = detailsEl.value?.open ?? false
}
function onSummaryClick() {
  queueMicrotask(syncOpen)
}

const hasChanged = computed(() => props.records.some(record => record.changed))
watch(hasChanged, value => { if (!value) changedOnly.value = false })
// One row cannot differ from itself. Drop the mode so the control does not stay on a disabled option.
watch(() => props.records.length, count => {
  if (count < 2 && columnMode.value === 'different') columnMode.value = 'all'
})

const displayFields = computed(() => props.fields.filter(field => !UNAVAILABLE_REVIEW_FIELD_TYPES.has(field.type)))
const unavailableFields = computed(() => props.fields.filter(field => UNAVAILABLE_REVIEW_FIELD_TYPES.has(field.type)))
const unavailableFieldText = computed(() => {
  const names = unavailableFields.value.map(field => field.name).join(tr('、', ', '))
  return tr(`以下字段请在表格中查看：${names}`, `See these fields in the table: ${names}`)
})
const effectiveMode = computed<BatchPushColumnMode>(() =>
  props.records.length < 2 && columnMode.value === 'different' ? 'all' : columnMode.value,
)
const shownFields = computed(() => visibleReviewFields(
  displayFields.value,
  props.records,
  effectiveMode.value,
  fieldQuery.value,
  props.formatValue,
))
const hiddenFields = computed(() => {
  const shown = new Set(shownFields.value.map(field => field.id))
  return displayFields.value.filter(field => !shown.has(field.id))
})
const filteredRecords = computed(() => filterReviewRecords(
  props.records,
  displayFields.value,
  searchQuery.value,
  props.formatValue,
  changedOnly.value,
))
// The search reads every displayed field, so a row can match only through a hidden one. Say so: nothing in it is highlighted.
const hiddenHit = computed(() => {
  const terms = reviewSearchTerms(searchQuery.value)
  return terms.length > 0 && hiddenFields.value.length > 0
    && filteredRecords.value.some(record => !reviewRecordMatches(record, shownFields.value, terms, props.formatValue))
})
const hiddenHitText = computed(() => {
  // Name only what has to be reset for every match to show.
  const enough = (mode: BatchPushColumnMode, query: string) => {
    const fields = visibleReviewFields(displayFields.value, props.records, mode, query, props.formatValue)
    const terms = reviewSearchTerms(searchQuery.value)
    return filteredRecords.value.every(record => reviewRecordMatches(record, fields, terms, props.formatValue))
  }
  const finder = enough(effectiveMode.value, '')
  if (!finder && !enough('all', fieldQuery.value)) {
    return tr(
      '部分记录的匹配内容在已隐藏的字段里，选「全部字段」并清空「查找字段」可查看。',
      'Some records match in a hidden field. Choose All fields and clear Find a field to see it.',
    )
  }
  if (finder) {
    return tr(
      '部分记录的匹配内容在已隐藏的字段里，清空「查找字段」可查看。',
      'Some records match in a hidden field. Clear Find a field to see it.',
    )
  }
  return tr(
    '部分记录的匹配内容在已隐藏的字段里，选「全部字段」可查看。',
    'Some records match in a hidden field. Choose All fields to see it.',
  )
})
const shownRecords = computed(() => layout.value === 'vertical'
  ? filteredRecords.value.slice(0, VERTICAL_RECORD_LIMIT)
  : filteredRecords.value,
)
const verticalTruncated = computed(() => layout.value === 'vertical' && filteredRecords.value.length > VERTICAL_RECORD_LIMIT)
const columnCountText = computed(() => {
  const shown = shownFields.value.length
  const total = displayFields.value.length
  const hidden = hiddenFields.value
  if (hidden.length === 0) return tr(`显示 ${shown} / 共 ${total} 列`, `Showing ${shown} / ${total} columns`)
  return tr(
    `显示 ${shown} / 共 ${total} 列，已隐藏 ${hidden.length} 列`,
    `Showing ${shown} / ${total} columns, ${hidden.length} hidden`,
  )
})

const hiddenFieldNames = computed(() => hiddenFields.value.map(field => field.name).join(tr('、', ', ')))

// Names a record in the vertical layout: the first text field, as the server picks it, but shown through formatValue
// like every other cell.
const titleField = computed(() => displayFields.value.find(field => field.type === 'string' || field.type === 'longText') ?? displayFields.value[0])

function cellText(record: BatchPushReviewRecord, field: BatchPushReviewField) {
  return reviewCellText(record, field, props.formatValue)
}
function isHit(record: BatchPushReviewRecord, field: BatchPushReviewField) {
  return reviewCellMatches(cellText(record, field), reviewSearchTerms(searchQuery.value))
}
function rowNumber(record: { id: string }) {
  return props.records.findIndex(item => item.id === record.id) + 1
}
async function clearSearch() {
  searchQuery.value = ''
  // The button unmounts with the query and the browser drops focus to the page.
  // Escape closes this window only while focus stays inside the dialog.
  await nextTick()
  searchInput.value?.focus()
}
function onSearchKeydown(event: KeyboardEvent) {
  // While an input method is composing, Escape cancels the composition. Do not clear or close.
  if (searchComposing.value || isImeKeyEvent(event)) {
    event.stopPropagation()
    return
  }
  if (event.key !== 'Escape' || searchQuery.value === '') return
  event.preventDefault()
  event.stopPropagation()
  searchQuery.value = ''
}
function onFieldKeydown(event: KeyboardEvent) {
  if (fieldComposing.value || isImeKeyEvent(event)) {
    event.stopPropagation()
    return
  }
  if (event.key !== 'Escape' || fieldQuery.value === '') return
  event.preventDefault()
  event.stopPropagation()
  fieldQuery.value = ''
}
</script>

<style scoped>
.batch-push-records { min-width: 0; max-width: 100%; }
.batch-push-records-panel { min-width: 0; max-width: 100%; }
.batch-push-records-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ms-space-2, 8px);
  align-items: center;
  min-width: 0;
  max-width: 100%;
  margin-top: var(--ms-space-2, 8px);
}
.batch-push-records-toolbar input[type="search"],
.batch-push-records-toolbar select {
  flex: 1 1 8rem;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}
.batch-push-records-field { display: inline-flex; align-items: center; gap: var(--ms-space-1, 4px); min-width: 0; max-width: 100%; }
.batch-push-layout { display: inline-flex; flex-wrap: wrap; gap: var(--ms-space-1, 4px); }
.batch-push-layout button {
  background: transparent;
  color: var(--ms-text-2, #4b5563);
  border: 1px solid var(--ms-border, #d1d5db);
  border-radius: var(--ms-radius-sm, 6px);
  padding: 4px 8px;
}
.batch-push-layout button[aria-pressed="true"] {
  background: var(--ms-bg-page, #f5f6f8);
  color: var(--ms-text-1, #111827);
}
.batch-push-changed-only { display: inline-flex; align-items: center; gap: var(--ms-space-1, 4px); }
.batch-push-review-note {
  flex: 1 1 100%;
  margin: 0;
  color: var(--ms-text-2, #4b5563);
  font-size: 12px;
}
.batch-push-review-hint { margin: var(--ms-space-1, 4px) 0; color: var(--ms-text-3, #9ca3af); font-size: 12px; }
.batch-push-column-count { margin: var(--ms-space-1, 4px) 0; }
.is-partial { color: var(--ms-color-warning, #d97706); font-weight: var(--ms-font-weight-title, 600); }
.batch-push-scroll {
  overflow: auto;
  max-height: 260px;
  max-width: 100%;
  min-width: 0;
  margin: var(--ms-space-2, 8px) 0;
}
/* Leaves room for the dialog's header, footer, group summary and this toolbar, so the body rarely scrolls as well. */
.batch-push-scroll.is-fill { max-height: max(260px, calc(100dvh - 400px)); }
.batch-push-table {
  border-collapse: separate;
  border-spacing: 0;
  min-width: 100%;
}
.batch-push-table th,
.batch-push-table td {
  text-align: start;
  padding: 6px 10px;
  border-bottom: 1px solid var(--ms-border, #d1d5db);
  border-inline-end: 1px solid var(--ms-border, #d1d5db);
  min-width: 90px;
  max-width: 260px;
  overflow-wrap: anywhere;
  background: var(--ms-bg-card, #fff);
  vertical-align: top;
}
.batch-push-table thead th {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--ms-bg-card, #fff);
}
.batch-push-table .is-rowhead {
  position: sticky;
  left: 0;
  z-index: 2;
  min-width: 8.5rem;
  width: 8.5rem;
  max-width: 8.5rem;
  background: var(--ms-bg-card, #fff);
}
.batch-push-table .is-first {
  position: sticky;
  left: 8.5rem;
  z-index: 2;
  background: var(--ms-bg-card, #fff);
}
.batch-push-table thead .is-rowhead,
.batch-push-table thead .is-first { z-index: 3; }
.batch-push-table tr.is-changed > th,
.batch-push-table tr.is-changed > td {
  background: var(--ms-bg-page, #f5f6f8);
  color: var(--ms-color-warning, #d97706);
}
.batch-push-changed-mark {
  display: inline-block;
  margin-inline-start: var(--ms-space-1, 4px);
  color: var(--ms-color-warning, #d97706);
  font-weight: var(--ms-font-weight-title, 600);
}
.batch-push-table .is-hit {
  background: var(--ms-bg-page, #f5f6f8);
  box-shadow: inset 0 0 0 2px var(--ms-color-primary, #2563eb);
}
.batch-push-table.is-vertical thead th:first-child,
.batch-push-table.is-vertical tbody th {
  position: sticky;
  left: 0;
  z-index: 2;
  background: var(--ms-bg-card, #fff);
}
.batch-push-table.is-vertical thead th:first-child { z-index: 3; }
.batch-push-table.is-vertical thead th.is-changed {
  background: var(--ms-bg-page, #f5f6f8);
  color: var(--ms-color-warning, #d97706);
}
</style>
