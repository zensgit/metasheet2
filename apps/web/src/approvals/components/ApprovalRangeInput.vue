<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import MsDateRangePicker from '../../shared/date/MsDateRangePicker.vue'
import MsDateTimePicker from '../../shared/date/MsDateTimePicker.vue'
import { dateRangeElapsedMs, isDateRangeEndpointValid, offsetFreeWallClockMs } from '../dateRangeField'

const props = defineProps<{
  modelValue: unknown
  dateType: unknown
  startLabel: string
  endLabel: string
}>()

const emit = defineEmits<{
  'update:modelValue': [value: { start: string; end: string }]
  invalid: [value: boolean]
}>()

const { isZh } = useLocale()
const errorId = `${useId()}-range-error`
const dateRangeInvalid = ref(false)
const startDateTimeInvalid = ref(false)
const endDateTimeInvalid = ref(false)

const startText = computed(() => props.startLabel.trim() || (isZh.value ? '开始' : 'Start'))
const endText = computed(() => props.endLabel.trim() || (isZh.value ? '结束' : 'End'))
const wholeDay = computed(() => props.dateType === 'date')
const supportedDateType = computed(() => wholeDay.value
  || props.dateType === 'date_half_day'
  || props.dateType === 'date_minute')

const malformedModel = computed(() => {
  if (props.modelValue == null) return false
  if (typeof props.modelValue !== 'object' || Array.isArray(props.modelValue)) return true
  const value = props.modelValue as { start?: unknown; end?: unknown }
  return (value.start != null && typeof value.start !== 'string')
    || (value.end != null && typeof value.end !== 'string')
})

function endpoint(modelValue: unknown, key: 'start' | 'end'): string {
  if (modelValue == null || typeof modelValue !== 'object' || Array.isArray(modelValue)) return ''
  const value = (modelValue as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : ''
}

const start = ref(endpoint(props.modelValue, 'start'))
const end = ref(endpoint(props.modelValue, 'end'))

watch(() => props.modelValue, (value) => {
  start.value = endpoint(value, 'start')
  end.value = endpoint(value, 'end')
}, { deep: true })

// The shared clock displays through seconds. Keep the remaining precision and offset on the model.
const TIMED_ENDPOINT = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}(?::\d{2})?)(\.\d+)?(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?$/

function splitDateTime(value: string) {
  const match = TIMED_ENDPOINT.exec(value)
  if (match) {
    const [, date, time, fraction = '', offset = ''] = match
    if (offsetFreeWallClockMs(`${date}T${time}${fraction}`) !== null) {
      return { date, time, fraction, offset }
    }
  }
  return { date: value, time: '', fraction: '', offset: '' }
}

const startDateTime = computed(() => splitDateTime(start.value))
const endDateTime = computed(() => splitDateTime(end.value))

function validEndpoint(value: string, time: string): boolean {
  if (!value) return true
  return (wholeDay.value || Boolean(time)) && isDateRangeEndpointValid(props.dateType, value)
}

const malformedEndpoints = computed(() => supportedDateType.value
  && (!validEndpoint(start.value, startDateTime.value.time) || !validEndpoint(end.value, endDateTime.value.time)))
const incomplete = computed(() => Boolean(start.value) !== Boolean(end.value))
const reversedDateTime = computed(() => !wholeDay.value
  && supportedDateType.value
  && Boolean(start.value && end.value)
  && !malformedEndpoints.value
  && dateRangeElapsedMs(props.dateType, start.value, end.value) < 0)

const rangeError = computed(() => {
  if (!supportedDateType.value || malformedModel.value || malformedEndpoints.value) {
    return isZh.value ? '请输入有效的起止日期。' : 'Enter valid start and end dates.'
  }
  if (incomplete.value) {
    return isZh.value ? '请填写完整的起止日期。' : 'Complete both start and end dates.'
  }
  if (reversedDateTime.value) {
    return isZh.value ? '结束时间不得早于开始时间。' : 'End time must not be before start time.'
  }
  return ''
})

const invalid = computed(() => !supportedDateType.value
  || malformedModel.value
  || malformedEndpoints.value
  || incomplete.value
  || reversedDateTime.value
  || (wholeDay.value
    ? dateRangeInvalid.value
    : startDateTimeInvalid.value || endDateTimeInvalid.value))

function endpointAttrs(label: string, testId: string): Record<string, unknown> {
  return {
    'data-testid': testId,
    placeholder: label,
    'aria-label': label,
    'aria-invalid': rangeError.value ? 'true' : undefined,
    'aria-describedby': rangeError.value ? errorId : undefined,
  }
}

const startDateAttrs = computed(() => endpointAttrs(startText.value, 'approval-date-range-start'))
const endDateAttrs = computed(() => endpointAttrs(endText.value, 'approval-date-range-end'))
const startTimeAttrs = computed(() => ({
  'data-testid': 'approval-date-range-start-time',
  'aria-label': isZh.value ? `${startText.value}时间` : `${startText.value} time`,
  'aria-invalid': rangeError.value ? 'true' : undefined,
  'aria-describedby': rangeError.value ? errorId : undefined,
}))
const endTimeAttrs = computed(() => ({
  'data-testid': 'approval-date-range-end-time',
  'aria-label': isZh.value ? `${endText.value}时间` : `${endText.value} time`,
  'aria-invalid': rangeError.value ? 'true' : undefined,
  'aria-describedby': rangeError.value ? errorId : undefined,
}))

function updateEndpoint(key: 'start' | 'end', value: string): void {
  const next = {
    start: key === 'start' ? value : start.value,
    end: key === 'end' ? value : end.value,
  }
  start.value = next.start
  end.value = next.end
  emit('update:modelValue', next)
}

const clearingDate = { start: false, end: false }

function updateDateTime(key: 'start' | 'end', part: 'date' | 'time', value: string): void {
  if (part === 'date' && !value) {
    clearingDate[key] = true
    queueMicrotask(() => { clearingDate[key] = false })
    updateEndpoint(key, '')
    return
  }
  if (part === 'time' && clearingDate[key]) return
  const current = key === 'start' ? startDateTime.value : endDateTime.value
  const date = part === 'date' ? value : current.date
  const time = part === 'time' ? value : current.time
  if (!date || !time) {
    updateEndpoint(key, date)
    return
  }
  const clock = part === 'date' ? time + current.fraction : time.length === 5 ? `${time}:00` : time
  updateEndpoint(key, `${date}T${clock}${current.offset}`)
}

watch(invalid, value => emit('invalid', value), { immediate: true })
</script>

<template>
  <div class="approval-range-input">
    <MsDateRangePicker
      v-if="wholeDay"
      :start="start"
      :end="end"
      :start-attrs="startDateAttrs"
      :end-attrs="endDateAttrs"
      @update:start="updateEndpoint('start', $event)"
      @update:end="updateEndpoint('end', $event)"
      @invalid="dateRangeInvalid = $event"
    />
    <div v-else class="approval-range-input__date-times">
      <MsDateTimePicker
        :date="startDateTime.date"
        :time="startDateTime.time"
        require-time
        :date-attrs="startDateAttrs"
        :time-attrs="startTimeAttrs"
        @update:date="updateDateTime('start', 'date', $event)"
        @update:time="updateDateTime('start', 'time', $event)"
        @invalid="startDateTimeInvalid = $event"
      />
      <span
        v-if="startDateTime.offset"
        class="approval-range-input__offset"
        data-testid="approval-date-range-start-offset"
      >{{ startDateTime.offset }}</span>
      <span class="approval-range-input__separator" aria-hidden="true">–</span>
      <MsDateTimePicker
        :date="endDateTime.date"
        :time="endDateTime.time"
        require-time
        :date-attrs="endDateAttrs"
        :time-attrs="endTimeAttrs"
        @update:date="updateDateTime('end', 'date', $event)"
        @update:time="updateDateTime('end', 'time', $event)"
        @invalid="endDateTimeInvalid = $event"
      />
      <span
        v-if="endDateTime.offset"
        class="approval-range-input__offset"
        data-testid="approval-date-range-end-offset"
      >{{ endDateTime.offset }}</span>
    </div>
    <p v-if="rangeError" :id="errorId" class="approval-range-input__error" role="alert">
      {{ rangeError }}
    </p>
  </div>
</template>

<style scoped>
.approval-range-input,
.approval-range-input__date-times {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: var(--ms-space-2, 8px);
  min-width: 0;
}

.approval-range-input__separator,
.approval-range-input__offset {
  padding-top: 6px;
  color: var(--ms-text-3, #667085);
}

.approval-range-input__error {
  flex-basis: 100%;
  margin: 0;
  color: var(--ms-color-danger, #d92d20);
  font-size: 12px;
}
</style>
