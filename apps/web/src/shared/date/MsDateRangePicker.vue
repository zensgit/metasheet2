<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { civilIso } from './calendarDate'
import MsDatePicker from './MsDatePicker.vue'

const props = defineProps<{
  start?: string | null
  end?: string | null
  contextKey?: string | number
  disabled?: boolean
  readonly?: boolean
  min?: string
  max?: string
  today?: string
  quick?: boolean
  startAttrs?: Record<string, unknown>
  endAttrs?: Record<string, unknown>
}>()

const emit = defineEmits<{
  'update:start': [value: string]
  'update:end': [value: string]
  invalid: [value: boolean]
}>()

const { isZh } = useLocale()
const errorId = `${useId()}-range-error`
const startInvalid = ref(false)
const endInvalid = ref(false)
const reversed = computed(() => {
  const startIso = civilIso(props.start ?? '')
  const endIso = civilIso(props.end ?? '')
  return Boolean(startIso && endIso && endIso < startIso)
})
const invalid = computed(() => startInvalid.value || endInvalid.value || reversed.value)

function endpointAttrs(
  own: Record<string, unknown> | undefined,
  label: string,
): Record<string, unknown> {
  const description = own?.['aria-describedby']
  const externalInvalid = own?.['aria-invalid']
  return {
    'aria-label': label,
    ...own,
    'aria-invalid': reversed.value || externalInvalid === true || externalInvalid === 'true'
      ? 'true'
      : externalInvalid,
    'aria-describedby': [
      typeof description === 'string' ? description : '',
      reversed.value ? errorId : '',
    ].filter(Boolean).join(' ') || undefined,
  }
}

const startInputAttrs = computed(() => endpointAttrs(
  props.startAttrs,
  isZh.value ? '开始日期' : 'Start date',
))
const endInputAttrs = computed(() => endpointAttrs(
  props.endAttrs,
  isZh.value ? '结束日期' : 'End date',
))

function onStart(value: string): void {
  if (value !== (props.start ?? '')) emit('update:start', value)
}

function onEnd(value: string): void {
  if (value !== (props.end ?? '')) emit('update:end', value)
}

watch(
  [invalid, () => props.contextKey],
  ([value]) => emit('invalid', value),
  { immediate: true, flush: 'post' },
)
</script>

<template>
  <div class="ms-date-range-picker" role="group" :aria-label="isZh ? '日期范围' : 'Date range'">
    <MsDatePicker
      v-bind="startInputAttrs"
      :context-key="contextKey"
      :model-value="start ?? ''"
      :disabled="disabled"
      :readonly="readonly"
      :min="min"
      :max="max"
      :today="today"
      :quick="quick"
      @update:model-value="onStart"
      @invalid="startInvalid = $event"
    />
    <span class="ms-date-range-picker__separator" aria-hidden="true">–</span>
    <MsDatePicker
      v-bind="endInputAttrs"
      :context-key="contextKey"
      :model-value="end ?? ''"
      :disabled="disabled"
      :readonly="readonly"
      :min="min"
      :max="max"
      :today="today"
      :quick="quick"
      @update:model-value="onEnd"
      @invalid="endInvalid = $event"
    />
    <p v-if="reversed" :id="errorId" class="ms-date-range-picker__error" role="alert">
      {{ isZh ? '结束日期不得早于开始日期。' : 'End date must not be before start date.' }}
    </p>
  </div>
</template>

<style scoped>
.ms-date-range-picker {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: var(--ms-space-2, 8px);
}

.ms-date-range-picker__separator {
  padding-top: 6px;
  color: var(--ms-text-3, #667085);
}

.ms-date-range-picker__error {
  flex-basis: 100%;
  margin: 0;
  color: var(--ms-color-danger, #d92d20);
  font-size: 12px;
}
</style>
