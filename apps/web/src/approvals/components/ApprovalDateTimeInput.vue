<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import MsDateTimePicker from '../../shared/date/MsDateTimePicker.vue'

const props = defineProps<{
  modelValue: unknown
  defaultTime: Date
  placeholder?: string
}>()

const emit = defineEmits<{
  'update:modelValue': [value: Date | null]
  invalid: [value: boolean]
}>()

const { isZh } = useLocale()
const composeErrorId = `${useId()}-compose-error`
const datePart = ref('')
const timePart = ref('')
const childInvalid = ref(false)
const composeInvalid = ref(false)

const composeMessage = computed(() => (
  isZh.value
    ? '这个日期和时间在当地不存在，请改为实际存在的时刻。'
    : 'This date and time does not exist in the local timezone. Enter a time that does.'
))

const composeAttrs = computed(() => (
  composeInvalid.value
    ? { 'aria-invalid': 'true', 'aria-describedby': composeErrorId }
    : {}
))

const dateAttrs = computed(() => ({
  ...(props.placeholder ? { placeholder: props.placeholder } : {}),
  ...composeAttrs.value,
}))

const timeAttrs = computed(() => composeAttrs.value)

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

function padYear(value: number): string {
  return String(value).padStart(4, '0')
}

function clockFromDate(value: Date): string {
  const clock = `${pad(value.getHours())}:${pad(value.getMinutes())}`
  return value.getSeconds() === 0 ? clock : `${clock}:${pad(value.getSeconds())}`
}

function partsFromDate(value: Date): { date: string; time: string } | null {
  if (Number.isNaN(value.getTime())) return null
  return {
    date: `${padYear(value.getFullYear())}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`,
    time: clockFromDate(value),
  }
}

function readModel(value: unknown): { date: string; time: string } {
  if (value instanceof Date) return partsFromDate(value) ?? { date: '', time: '' }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return partsFromDate(new Date(value)) ?? { date: '', time: '' }
  }
  if (typeof value === 'string' && value.trim() && !Number.isNaN(Date.parse(value))) {
    return partsFromDate(new Date(value)) ?? { date: '', time: '' }
  }
  return { date: '', time: '' }
}

function defaultClock(): string {
  if (Number.isNaN(props.defaultTime.getTime())) return '00:00'
  return `${pad(props.defaultTime.getHours())}:${pad(props.defaultTime.getMinutes())}`
}

function compose(date: string, time: string): Date | null {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  const clock = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(time)
  if (!day || !clock) return null
  const year = Number(day[1])
  const month = Number(day[2])
  const dayOfMonth = Number(day[3])
  const hours = Number(clock[1])
  const minutes = Number(clock[2])
  const seconds = clock[3] ? Number(clock[3]) : 0
  const next = new Date(0)
  next.setFullYear(year, month - 1, dayOfMonth)
  next.setHours(hours, minutes, seconds, 0)
  if (
    next.getFullYear() !== year
    || next.getMonth() !== month - 1
    || next.getDate() !== dayOfMonth
    || next.getHours() !== hours
    || next.getMinutes() !== minutes
    || next.getSeconds() !== seconds
  ) return null
  return next
}

function syncComposeInvalid(date: string, time: string): void {
  const failed = date !== '' && time !== '' && compose(date, time) === null
  if (composeInvalid.value === failed) return
  composeInvalid.value = failed
  emit('invalid', childInvalid.value || failed)
}

function onChildInvalid(value: boolean): void {
  childInvalid.value = value
  emit('invalid', value || composeInvalid.value)
}

function sameInstant(next: Date): boolean {
  const current = props.modelValue
  const millis = current instanceof Date
    ? current.getTime()
    : typeof current === 'number' && Number.isFinite(current)
      ? current
      : typeof current === 'string' && current.trim()
        ? Date.parse(current)
        : Number.NaN
  return !Number.isNaN(millis) && millis === next.getTime()
}

function emitInstant(date: string, time: string): void {
  const next = compose(date, time)
  if (!next || sameInstant(next)) return
  emit('update:modelValue', next)
}

function emitCleared(): void {
  if (props.modelValue == null || props.modelValue === '') return
  emit('update:modelValue', null)
}

function onDate(value: string): void {
  datePart.value = value
  if (!value) {
    timePart.value = ''
    syncComposeInvalid('', '')
    emitCleared()
    return
  }
  const time = timePart.value || defaultClock()
  timePart.value = time
  syncComposeInvalid(value, time)
  emitInstant(value, time)
}

function onTime(value: string): void {
  timePart.value = value
  syncComposeInvalid(datePart.value, value)
  if (!datePart.value || !value) {
    emitCleared()
    return
  }
  emitInstant(datePart.value, value)
}

function restoreModel(value: unknown): void {
  const next = readModel(value)
  if (next.date === datePart.value && next.time === timePart.value) return
  datePart.value = next.date
  timePart.value = next.time
  syncComposeInvalid(next.date, next.time)
}

function onEscape(event: KeyboardEvent): void {
  // Both inputs can be valid on their own while the local instant does not exist.
  if (!composeInvalid.value || event.isComposing) return
  event.preventDefault()
  event.stopPropagation()
  restoreModel(props.modelValue)
}

watch(() => props.modelValue, (value) => {
  if ((value == null || value === '') && datePart.value !== '' && timePart.value === '') return
  restoreModel(value)
}, { immediate: true })
</script>

<template>
  <div class="approval-datetime" @keydown.esc="onEscape">
    <MsDateTimePicker
      :date="datePart"
      :time="timePart"
      require-time
      :date-attrs="dateAttrs"
      :time-attrs="timeAttrs"
      @update:date="onDate"
      @update:time="onTime"
      @invalid="onChildInvalid"
    />
    <p v-if="composeInvalid" :id="composeErrorId" class="approval-datetime__error" role="alert">
      {{ composeMessage }}
    </p>
  </div>
</template>

<style scoped>
.approval-datetime__error {
  flex-basis: 100%;
  margin: 0;
  color: var(--ms-color-danger, #d92d20);
  font-size: 12px;
}
</style>
