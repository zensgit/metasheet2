<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import MsDatePicker from './MsDatePicker.vue'
import MsTimePicker from './MsTimePicker.vue'

const props = defineProps<{
  date?: string | null
  time?: string | null
  contextKey?: string | number
  requireTime?: boolean
  disabled?: boolean
  readonly?: boolean
  min?: string
  max?: string
  today?: string
  quick?: boolean
  dateAttrs?: Record<string, unknown>
  timeAttrs?: Record<string, unknown>
}>()

const emit = defineEmits<{
  'update:date': [value: string]
  'update:time': [value: string]
  invalid: [value: boolean]
}>()

const { isZh } = useLocale()
const errorId = `${useId()}-time-error`
const timePicker = ref<InstanceType<typeof MsTimePicker> | null>(null)
const dateInvalid = ref(false)
const timeInvalid = ref(false)
const timeError = computed<'required' | 'orphan' | null>(() => {
  if (props.date) return props.requireTime && !props.time ? 'required' : null
  return props.time ? 'orphan' : null
})
const invalid = computed(() => dateInvalid.value || timeInvalid.value || timeError.value !== null)

const dateInputAttrs = computed(() => ({
  'aria-label': isZh.value ? '日期' : 'Date',
  ...props.dateAttrs,
}))
const timeInputAttrs = computed(() => {
  const externalDescription = props.timeAttrs?.['aria-describedby']
  const externalInvalid = props.timeAttrs?.['aria-invalid']
  return {
    'aria-label': props.requireTime
      ? isZh.value ? '时间（必填）' : 'Time (required)'
      : isZh.value ? '时间（可选）' : 'Time (optional)',
    ...props.timeAttrs,
    'aria-invalid': timeError.value || externalInvalid === true || externalInvalid === 'true'
      ? 'true'
      : externalInvalid,
    'aria-describedby': [
      typeof externalDescription === 'string' ? externalDescription : '',
      timeError.value ? errorId : '',
    ].filter(Boolean).join(' ') || undefined,
  }
})

function onDate(value: string): void {
  if (value === (props.date ?? '')) return
  emit('update:date', value)
  if (value === '') {
    // An unfinished time may still be visible even when the accepted time is empty.
    timePicker.value?.reset()
    if (props.time) emit('update:time', '')
  }
}

function onTime(value: string): void {
  if (value !== (props.time ?? '')) emit('update:time', value)
}

watch(
  [invalid, () => props.contextKey],
  ([value]) => emit('invalid', value),
  { immediate: true, flush: 'post' },
)
</script>

<template>
  <div class="ms-date-time-picker" role="group" :aria-label="isZh ? '日期和时间' : 'Date and time'">
    <MsDatePicker
      v-bind="dateInputAttrs"
      :context-key="contextKey"
      :model-value="date ?? ''"
      :disabled="disabled"
      :readonly="readonly"
      :min="min"
      :max="max"
      :today="today"
      :quick="quick"
      @update:model-value="onDate"
      @invalid="dateInvalid = $event"
    />
    <MsTimePicker
      ref="timePicker"
      v-bind="timeInputAttrs"
      :context-key="contextKey"
      :model-value="time ?? ''"
      :disabled="disabled || !date"
      :readonly="readonly"
      @update:model-value="onTime"
      @invalid="timeInvalid = $event"
    />
    <p v-if="timeError" :id="errorId" class="ms-date-time-picker__error" role="alert">
      {{ timeError === 'orphan'
        ? isZh ? '请先选择日期，再设置时间。' : 'Select a date before entering a time.'
        : isZh ? '请选择时间。' : 'Select a time.' }}
    </p>
  </div>
</template>

<style scoped>
.ms-date-time-picker {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: var(--ms-space-2, 8px);
}

.ms-date-time-picker__error {
  flex-basis: 100%;
  margin: 0;
  color: var(--ms-color-danger, #d92d20);
  font-size: 12px;
}
</style>
