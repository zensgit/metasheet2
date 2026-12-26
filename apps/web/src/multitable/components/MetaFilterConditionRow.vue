<!--
  A single filter CONDITION row (field · operator · value · remove), shared by flat and recursive nested-group
  editors. Date values use the D1 controls while other operators keep their established value controls. Emits
  the whole updated rule (not an index) and reports invalid drafts separately so every host can block applying.
-->
<template>
  <div ref="rowElement" class="meta-toolbar__filter-rule">
    <select :value="rule.fieldId" :aria-label="l('toolbar.filterField')" @change="onFieldChange(($event.target as HTMLSelectElement).value)">
      <option v-for="f in fields" :key="f.id" :value="f.id">{{ f.name }}</option>
    </select>
    <span class="meta-toolbar__field-type">{{ getFilterFieldTypeLabel(rule.fieldId) }}</span>
    <select :value="rule.operator" :aria-label="l('toolbar.filterOperator')" @change="onOperatorChange(($event.target as HTMLSelectElement).value)">
      <option v-for="op in getOperatorsForField(rule.fieldId)" :key="op.value" :value="op.value">{{ op.label }}</option>
    </select>
    <span v-if="isNoValueOp(rule.operator)" class="meta-toolbar__filter-empty-hint">{{ l('toolbar.noValueNeeded') }}</span>
    <select
      v-else-if="isArrayOp(rule.operator) && isSelectLikeField(rule.fieldId)"
      class="meta-toolbar__filter-value"
      multiple
      :aria-label="l('toolbar.filterValue')"
      data-filter-multi-value="true"
      @change="onMultiValueChange($event)"
    >
      <option
        v-for="option in getSelectOptions(rule.fieldId)"
        :key="option.value"
        :value="option.value"
        :selected="Array.isArray(rule.value) && rule.value.includes(option.value)"
      >{{ option.label }}</option>
    </select>
    <template v-else-if="isBetweenOp(rule.operator)">
      <MsDateRangePicker
        v-if="getFieldType(rule.fieldId) === 'date'"
        :key="pickerResetKey"
        class="meta-toolbar__filter-range"
        :start="displayFilterValue(rule.fieldId, Array.isArray(rule.value) ? rule.value[0] : '')"
        :end="displayFilterValue(rule.fieldId, Array.isArray(rule.value) ? rule.value[1] : '')"
        :start-attrs="{
          class: 'meta-toolbar__filter-value',
          'aria-label': l('toolbar.filterValue'),
          'data-filter-between-min': 'true',
        }"
        :end-attrs="{
          class: 'meta-toolbar__filter-value',
          'aria-label': l('toolbar.filterValue'),
          'data-filter-between-max': 'true',
        }"
        @update:start="onBetweenChange(0, $event)"
        @update:end="onBetweenChange(1, $event)"
        @invalid="reportInvalid"
      />
      <template v-else>
        <input
          class="meta-toolbar__filter-value"
          :type="getInputType(rule.fieldId)"
          :value="Array.isArray(rule.value) ? (rule.value[0] ?? '') : ''"
          :aria-label="l('toolbar.filterValue')"
          data-filter-between-min="true"
          @change="onBetweenChange(0, ($event.target as HTMLInputElement).value)"
        />
        <span class="meta-toolbar__filter-between-sep">–</span>
        <input
          class="meta-toolbar__filter-value"
          :type="getInputType(rule.fieldId)"
          :value="Array.isArray(rule.value) ? (rule.value[1] ?? '') : ''"
          :aria-label="l('toolbar.filterValue')"
          data-filter-between-max="true"
          @change="onBetweenChange(1, ($event.target as HTMLInputElement).value)"
        />
      </template>
    </template>
    <input
      v-else-if="isNDaysOp(rule.operator)"
      class="meta-toolbar__filter-value"
      type="number"
      min="1"
      step="1"
      :value="rule.value ?? ''"
      :aria-label="l('toolbar.filterValue')"
      data-filter-ndays="true"
      @change="onNDaysChange(($event.target as HTMLInputElement).value)"
    />
    <select
      v-else-if="isSelectLikeField(rule.fieldId)"
      class="meta-toolbar__filter-value"
      :value="String(rule.value ?? '')"
      :aria-label="l('toolbar.filterValue')"
      @change="onValueChange(($event.target as HTMLSelectElement).value)"
    >
      <option value="" disabled>{{ getSelectOptions(rule.fieldId).length ? l('toolbar.chooseOption') : l('toolbar.noOptions') }}</option>
      <option v-for="option in getSelectOptions(rule.fieldId)" :key="option.value" :value="option.value">{{ option.label }}</option>
    </select>
    <select
      v-else-if="getFieldType(rule.fieldId) === 'boolean'"
      class="meta-toolbar__filter-value"
      :value="String(rule.value ?? 'true')"
      :aria-label="l('toolbar.filterValue')"
      @change="onValueChange(($event.target as HTMLSelectElement).value)"
    >
      <option value="true">{{ l('toolbar.checkedTrue') }}</option>
      <option value="false">{{ l('toolbar.uncheckedFalse') }}</option>
    </select>
    <MsDatePicker
      v-else-if="getFieldType(rule.fieldId) === 'date'"
      :key="pickerResetKey"
      v-model="dateValue"
      class="meta-toolbar__filter-value"
      :placeholder="getValuePlaceholder(rule.fieldId)"
      :aria-label="l('toolbar.filterValue')"
      @invalid="reportInvalid"
    />
    <span v-else-if="getFieldType(rule.fieldId) === 'dateTime'" class="meta-toolbar__filter-datetime">
      <input
        class="meta-toolbar__filter-value"
        type="text"
        :placeholder="getValuePlaceholder(rule.fieldId)"
        :value="dateTimeDraft"
        :aria-label="l('toolbar.filterValue')"
        :aria-invalid="dateTimeDraftInvalid ? 'true' : undefined"
        :aria-describedby="dateTimeDraftInvalid ? dateTimeErrorId : undefined"
        data-filter-datetime="true"
        @input="onDateTimeDraftInput(($event.target as HTMLInputElement).value)"
        @change="onValueChange(($event.target as HTMLInputElement).value)"
      />
      <MetaDateTimePicker
        :key="pickerResetKey"
        :model-value="rule.value"
        :timezone="dateTimeZoneFor(rule.fieldId)"
        @update:model-value="onDateTimePicked"
      />
      <p
        v-if="dateTimeDraftInvalid"
        :id="dateTimeErrorId"
        class="meta-toolbar__filter-error"
        role="alert"
      >{{ isZh ? '日期时间无效，请输入 YYYY-MM-DD HH:mm。' : 'Invalid date and time. Use YYYY-MM-DD HH:mm.' }}</p>
    </span>
    <input
      v-else
      class="meta-toolbar__filter-value"
      :type="getInputType(rule.fieldId)"
      :placeholder="getValuePlaceholder(rule.fieldId)"
      :value="displayFilterValue(rule.fieldId, rule.value)"
      :aria-label="l('toolbar.filterValue')"
      @change="onValueChange(($event.target as HTMLInputElement).value)"
    />
    <button class="meta-toolbar__remove" @click="onRemove">&times;</button>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, toRaw, useId, watch } from 'vue'
import type { MetaField } from '../types'
import type { FilterRule } from '../composables/useMultitableGrid'
import { FILTER_OPERATORS_BY_TYPE, effectiveFilterTypeKey } from '../composables/useMultitableGrid'
import { useLocale } from '../../composables/useLocale'
import { metaCoreLabel, fieldTypeLabel, filterValuePlaceholder, type MetaCoreLabelKey } from '../utils/meta-core-labels'
import { formatDateOnlyValue, formatDateTimeInZone, parseDateTimeInput, resolveDateTimeTimezone } from '../utils/business-timezone'
import MsDatePicker from '../../shared/date/MsDatePicker.vue'
import MsDateRangePicker from '../../shared/date/MsDateRangePicker.vue'
import { civilIso } from '../../shared/date/calendarDate'
import MetaDateTimePicker from './cells/MetaDateTimePicker.vue'

type FilterDraftSnapshot = {
  kind: 'date' | 'range' | 'dateTime'
  value: string
  endValue?: string
  invalid: true
}

const props = defineProps<{ rule: FilterRule; fields: MetaField[]; draft?: FilterDraftSnapshot }>()
const emit = defineEmits<{
  (e: 'update', rule: FilterRule): void
  (e: 'remove'): void
  (e: 'invalid', value: boolean): void
  (e: 'draft', rule: FilterRule, draft: FilterDraftSnapshot): void
}>()

const { isZh } = useLocale()
const l = (key: MetaCoreLabelKey) => metaCoreLabel(key, isZh.value)
const dateTimeErrorId = `${useId()}-datetime-error`
const pickerResetKey = ref(0)
const rowElement = ref<HTMLElement | null>(null)
let restoringDraft = Boolean(props.draft?.invalid)
const currentInvalid = ref(restoringDraft)
let lastEmittedRule: FilterRule | null = null

function reportInvalid(value: boolean): void {
  if (restoringDraft && !value) return
  currentInvalid.value = value
  emit('invalid', value)
}
function updateRule(rule: FilterRule): void {
  lastEmittedRule = rule
  emit('update', rule)
}
function onRemove(): void {
  reportInvalid(false)
  emit('remove')
}

// --- value-mode predicates (mirror the backend operator families) ---
const UNARY = new Set(['isEmpty', 'isNotEmpty'])
const isUnaryOp = (op: string) => UNARY.has(op)
const ARRAY_OPS = new Set(['isAnyOf', 'isNoneOf'])
const isArrayOp = (op: string) => ARRAY_OPS.has(op)
const isBetweenOp = (op: string) => op === 'between'
const RELATIVE_DATE_NOVALUE_OPS = new Set(['isToday', 'isYesterday', 'isTomorrow', 'isThisWeek', 'isThisMonth', 'isOverdue'])
const RELATIVE_DATE_NDAYS_OPS = new Set(['isLastNDays', 'isNextNDays'])
const isRelativeNoValueOp = (op: string) => RELATIVE_DATE_NOVALUE_OPS.has(op)
const isNDaysOp = (op: string) => RELATIVE_DATE_NDAYS_OPS.has(op)
const isNoValueOp = (op: string) => isUnaryOp(op) || isRelativeNoValueOp(op)
const DEFAULT_RELATIVE_DAYS = 7

// --- field helpers (computed from the fields prop) ---
const getField = (id: string) => props.fields.find((f) => f.id === id)
const getFieldType = (id: string) => getField(id)?.type ?? 'string'
const isSelectLikeField = (id: string) => {
  const type = String(getFieldType(id))
  return type === 'select' || type === 'multiSelect'
}
const getOperatorsForField = (id: string) => {
  const type = String(getFieldType(id))
  if (type === 'multiSelect') return FILTER_OPERATORS_BY_TYPE.multiSelect ?? FILTER_OPERATORS_BY_TYPE.select
  return FILTER_OPERATORS_BY_TYPE[effectiveFilterTypeKey(getField(id))] ?? FILTER_OPERATORS_BY_TYPE.string
}
const getInputType = (id: string) => {
  const t = getFieldType(id)
  if (t === 'number') return 'number'
  if (t === 'date') return 'date'
  return 'text'
}
const getFilterFieldTypeLabel = (id: string) => fieldTypeLabel(String(getFieldType(id)), isZh.value)
const getValuePlaceholder = (id: string) => filterValuePlaceholder(String(getFieldType(id)), isZh.value)
function getSelectOptions(id: string): Array<{ value: string; label: string }> {
  const field = getField(id)
  const rawOptions = field?.options ?? (Array.isArray(field?.property?.options) ? field.property.options : [])
  return rawOptions
    .map((option) => {
      if (typeof option === 'string') return { value: option, label: option }
      if (option && typeof option === 'object' && 'value' in option) {
        const value = String((option as { value?: unknown }).value ?? '')
        return value ? { value, label: value } : null
      }
      return null
    })
    .filter((option): option is { value: string; label: string } => option !== null)
}
function getDefaultFilterValue(fieldId: string): unknown {
  const type = getFieldType(fieldId)
  if (String(type) === 'select' || String(type) === 'multiSelect') return getSelectOptions(fieldId)[0]?.value ?? ''
  if (type === 'boolean') return true
  return ''
}

// --- handlers (emit the whole updated rule) ---
function onFieldChange(fieldId: string) {
  pickerResetKey.value += 1
  const ops = getOperatorsForField(fieldId)
  reportInvalid(false)
  dateTimeDraft.value = ''
  updateRule({ ...props.rule, fieldId, operator: ops[0]?.value ?? 'is', value: getDefaultFilterValue(fieldId) })
}
function onOperatorChange(operator: string) {
  const r: FilterRule = { ...props.rule, operator }
  const previous = props.rule.operator
  const fieldType = getFieldType(r.fieldId)
  const single = (op: string) => !isNoValueOp(op) && !isBetweenOp(op) && !isNDaysOp(op)
  if ((fieldType === 'date' || fieldType === 'dateTime') && single(previous) && single(operator)) {
    // The same input (and possibly an uncommitted draft) stays mounted.
    updateRule(r)
    return
  }
  if (isNoValueOp(operator)) r.value = undefined
  else if (isArrayOp(operator) || isBetweenOp(operator)) r.value = Array.isArray(r.value) ? r.value : []
  else if (isNDaysOp(operator)) r.value = isNDaysOp(previous) ? r.value : DEFAULT_RELATIVE_DAYS
  else if (isNDaysOp(previous) || r.value === undefined || Array.isArray(r.value)) r.value = getDefaultFilterValue(r.fieldId)
  reportInvalid(isNDaysOp(operator) && !validDayCount(r.value))
  dateTimeDraft.value = getFieldType(r.fieldId) === 'dateTime' && !isNoValueOp(operator) && !isBetweenOp(operator)
    ? displayFilterValue(r.fieldId, r.value)
    : ''
  updateRule(r)
}
function onMultiValueChange(event: Event) {
  const sel = event.target as HTMLSelectElement
  updateRule({ ...props.rule, value: Array.from(sel.selectedOptions).map((o) => o.value) })
}
function onBetweenChange(slot: 0 | 1, value: string) {
  const cur = Array.isArray(props.rule.value) ? [...props.rule.value] : []
  cur[slot] = value
  updateRule({ ...props.rule, value: [cur[0], cur[1]] })
}
function validDayCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}
function onNDaysChange(text: string) {
  const value = text === '' ? '' : Number(text)
  reportInvalid(!validDayCount(value))
  updateRule({ ...props.rule, value })
}
// 客户反馈 2026-09-24 #4c (S2): a dateTime filter value is typed and shown as the SAME business wall clock
// the grid shows (`2026-09-24 09:00`, zone rule: explicit non-UTC field zone, else the business zone) and
// STORED as the absolute UTC instant it denotes, so the backend compares instants with no zone guesswork
// (and a field with its own zone is honoured here, where the field is known). Text the parser rejects is
// kept verbatim so the draft remains correctable; the invalid event makes every toolbar host refuse to apply it.
const dateTimeZoneFor = (id: string) => resolveDateTimeTimezone(getField(id)?.property)
function displayFilterValue(fieldId: string, value: unknown): string {
  if (value === null || value === undefined) return ''
  if (getFieldType(fieldId) === 'dateTime') return formatDateTimeInZone(value, dateTimeZoneFor(fieldId)) ?? String(value)
  if (getFieldType(fieldId) === 'date') return formatDateOnlyValue(value) ?? String(value)
  return String(value)
}
const dateValue = computed({
  get: () => displayFilterValue(props.rule.fieldId, props.rule.value),
  set: (value: string) => updateRule({ ...props.rule, value }),
})
const dateTimeDraft = ref(displayFilterValue(props.rule.fieldId, props.rule.value))
const dateTimeDraftInvalid = computed(() => dateTimeDraft.value !== ''
  && !parseDateTimeInput(dateTimeDraft.value, dateTimeZoneFor(props.rule.fieldId)).ok)
function onDateTimeDraftInput(value: string): void {
  dateTimeDraft.value = value
  reportInvalid(value !== displayFilterValue(props.rule.fieldId, props.rule.value) || dateTimeDraftInvalid.value)
}
function onDateTimePicked(value: string): void {
  dateTimeDraft.value = formatDateTimeInZone(value, dateTimeZoneFor(props.rule.fieldId)) ?? ''
  reportInvalid(false)
  updateRule({ ...props.rule, value })
}
function isUnparseableDateTimeValue(fieldId: string, value: unknown): boolean {
  if (getFieldType(fieldId) !== 'dateTime') return false
  if (value === null || value === undefined || value === '') return false
  return formatDateTimeInZone(value, dateTimeZoneFor(fieldId)) === null
}
function hasInvalidStoredValue(): boolean {
  if (isNoValueOp(props.rule.operator)) return false
  if (isNDaysOp(props.rule.operator)) return !validDayCount(props.rule.value)
  if (getFieldType(props.rule.fieldId) === 'date' && !isBetweenOp(props.rule.operator)) {
    const value = displayFilterValue(props.rule.fieldId, props.rule.value)
    return value !== '' && civilIso(value) === null
  }
  return isUnparseableDateTimeValue(props.rule.fieldId, props.rule.value)
}
function onValueChange(value: string) {
  const ft = getFieldType(props.rule.fieldId)
  let nextValue: unknown = value
  if (ft === 'number' && value !== '') nextValue = Number(value)
  if (ft === 'boolean') nextValue = value === 'true'
  if (ft === 'dateTime') {
    const parsed = parseDateTimeInput(value, dateTimeZoneFor(props.rule.fieldId))
    dateTimeDraft.value = parsed.ok && parsed.value
      ? formatDateTimeInZone(parsed.value, dateTimeZoneFor(props.rule.fieldId)) ?? value
      : value
    reportInvalid(!parsed.ok)
    nextValue = parsed.ok ? parsed.value ?? '' : value
  } else {
    reportInvalid(false)
  }
  updateRule({ ...props.rule, value: nextValue })
}

watch(() => props.rule, (rule, previousRule) => {
  if (previousRule && toRaw(rule) === toRaw(previousRule)) return
  if (lastEmittedRule && toRaw(rule) === toRaw(lastEmittedRule)) {
    lastEmittedRule = null
    return
  }
  lastEmittedRule = null
  pickerResetKey.value += 1
  dateTimeDraft.value = displayFilterValue(rule.fieldId, rule.value)
  reportInvalid(hasInvalidStoredValue())
})
// Only external values use the historical parser. A bare day typed into a time field stays invalid.
reportInvalid(hasInvalidStoredValue())

function restoreInput(selector: string, value: string): void {
  const input = rowElement.value?.querySelector<HTMLInputElement>(selector)
  if (!input) return
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

onMounted(() => {
  const draft = props.draft
  if (!draft) return
  void nextTick(() => {
    if (!rowElement.value) return
    const type = getFieldType(props.rule.fieldId)
    if (draft.kind === 'dateTime' && type === 'dateTime') {
      dateTimeDraft.value = draft.value
      restoringDraft = false
      reportInvalid(true)
      return
    }
    if (draft.kind === 'range' && type === 'date' && isBetweenOp(props.rule.operator)) {
      restoreInput('input[data-filter-between-min="true"]', draft.value)
      restoreInput('input[data-filter-between-max="true"]', draft.endValue ?? '')
      restoringDraft = false
      reportInvalid(true)
      return
    }
    if (draft.kind === 'date' && type === 'date' && !isBetweenOp(props.rule.operator)) {
      restoreInput('input[aria-label]', draft.value)
      restoringDraft = false
      reportInvalid(true)
      return
    }
    restoringDraft = false
    reportInvalid(hasInvalidStoredValue())
  })
})

onBeforeUnmount(() => {
  if (!currentInvalid.value) return
  const type = getFieldType(props.rule.fieldId)
  if (type === 'dateTime') {
    emit('draft', props.rule, { kind: 'dateTime', value: dateTimeDraft.value, invalid: true })
    return
  }
  if (type !== 'date') return
  if (isBetweenOp(props.rule.operator)) {
    const start = rowElement.value?.querySelector<HTMLInputElement>('input[data-filter-between-min="true"]')?.value
      ?? displayFilterValue(props.rule.fieldId, Array.isArray(props.rule.value) ? props.rule.value[0] : '')
    const end = rowElement.value?.querySelector<HTMLInputElement>('input[data-filter-between-max="true"]')?.value
      ?? displayFilterValue(props.rule.fieldId, Array.isArray(props.rule.value) ? props.rule.value[1] : '')
    emit('draft', props.rule, { kind: 'range', value: start, endValue: end, invalid: true })
    return
  }
  const value = rowElement.value?.querySelector<HTMLInputElement>('input[aria-label]')?.value
    ?? displayFilterValue(props.rule.fieldId, props.rule.value)
  emit('draft', props.rule, { kind: 'date', value, invalid: true })
})
</script>

<style scoped>
.meta-toolbar__filter-rule { display: flex; gap: 4px; margin-bottom: 4px; align-items: center; }
.meta-toolbar__filter-rule select { padding: 2px 6px; font-size: 12px; border: 1px solid #ddd; border-radius: 3px; }
.meta-toolbar__filter-value { flex: 1; min-width: 80px; padding: 2px 6px; font-size: 12px; border: 1px solid #ddd; border-radius: 3px; }
.meta-toolbar__filter-range { flex: 1; min-width: 240px; }
.meta-toolbar__filter-datetime { display: flex; flex: 1; flex-wrap: wrap; gap: 4px; min-width: 80px; }
.meta-toolbar__filter-datetime input { flex: 1; min-width: 120px; box-sizing: border-box; }
.meta-toolbar__filter-error { flex-basis: 100%; margin: 4px 0 0; color: var(--ms-color-danger, #d92d20); font-size: 12px; }
.meta-toolbar__filter-empty-hint { flex: 1; min-width: 80px; color: #999; font-size: 12px; }
.meta-toolbar__field-type { font-size: 10px; color: #aaa; margin-left: auto; }
.meta-toolbar__remove { border: none; background: none; color: #999; cursor: pointer; font-size: 16px; }
.meta-toolbar__remove:hover { color: #f56c6c; }
</style>
