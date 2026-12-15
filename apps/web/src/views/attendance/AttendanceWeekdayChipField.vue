<script setup lang="ts">
import { computed, useAttrs } from 'vue'
import { parseAttendanceWorkingDays, workingDaysFormatError } from './attendanceWorkingDays'
import { useLocale } from '../../composables/useLocale'

defineOptions({ inheritAttrs: false })

const props = defineProps<{
  id?: string
  name?: string
  modelValue?: string
  requireSelection?: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
  input: [event: Event]
}>()

const attrs = useAttrs()
const { isZh } = useLocale()

const displayOrder = [1, 2, 3, 4, 5, 6, 0]
const labelsEn = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const labelsZh = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

const parsed = computed(() => parseAttendanceWorkingDays(props.modelValue ?? ''))
const selected = computed(() => parsed.value ?? [])
const tr = (en: string, zh: string) => isZh.value ? zh : en
const error = computed(() => {
  if (parsed.value === null) return workingDaysFormatError(tr)
  if (props.requireSelection && !parsed.value.length) return tr('At least one working day is required', '至少需要一个工作日')
  return ''
})

function toggle(day: number): void {
  const next = selected.value.includes(day)
    ? selected.value.filter((item) => item !== day)
    : [...selected.value, day]
  emit('update:modelValue', next.sort((a, b) => a - b).join(','))
}

function onValueInput(event: Event): void {
  // Preserve invalid input until submit can reject it; never silently save a partial selection.
  emit('update:modelValue', (event.target as HTMLInputElement).value)
  emit('input', event)
}

function label(day: number): string {
  return isZh.value ? labelsZh[day] : labelsEn[day]
}
</script>

<template>
  <span
    class="weekday-chips"
    data-attendance-weekday-field
    role="group"
    :aria-invalid="!!error"
    :aria-describedby="!selected.length && id ? id + '-hint' : undefined"
  >
    <input
      :id="id"
      :name="name"
      class="attendance-locale-time__value"
      type="text"
      :value="modelValue"
      v-bind="attrs"
      tabindex="-1"
      @input="onValueInput"
    />
    <button
      v-for="day in displayOrder"
      :key="day"
      type="button"
      class="weekday-chips__chip"
      :class="{ 'weekday-chips__chip--on': selected.includes(day) }"
      :aria-pressed="selected.includes(day)"
      :data-attendance-weekday="day"
      @click="toggle(day)"
    >
      {{ label(day) }}
    </button>
    <small v-if="error" :id="id ? id + '-hint' : undefined" role="alert">
      {{ error }}
    </small>
    <small v-else-if="!selected.length" :id="id ? id + '-hint' : undefined">
      {{ tr('No working days selected; this setting schedules no regular attendance.', '未选择工作日，此设置不安排常规出勤。') }}
    </small>
  </span>
</template>

<style scoped>
.weekday-chips {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  width: fit-content;
  max-width: 100%;
}

.attendance-locale-time__value {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  border: 0;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
}

.weekday-chips__chip {
  min-height: 28px;
  padding: 2px 8px;
  border: 1px solid var(--ms-border, #d0d5dd);
  border-radius: 999px;
  background: var(--ms-bg-card, #fff);
  color: var(--ms-text-2, #667085);
  font-size: 12px;
  cursor: pointer;
}

.weekday-chips__chip--on {
  border-color: #2563eb;
  background: #dbeafe;
  color: #1e3a8a;
}
</style>
