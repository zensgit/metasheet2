<script setup lang="ts">
/**
 * Custom reminder for the task detail editor. The shared date-time picker holds the text draft.
 * The task still stores one instant: none is the parent's hidden state, `''` is an incomplete
 * choice, and an ISO string is a committed local date and time. Seconds already on that instant
 * stay there until the viewer changes the clock. A local slot that does not round-trip is kept
 * on screen and marked invalid instead of being shifted into a different minute.
 */
import { computed, ref, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { isInputMethodKey } from '../../tasks/focusTrap'
import MsDateTimePicker from '../../shared/date/MsDateTimePicker.vue'

const props = defineProps<{
  remindAt: string
  disabled?: boolean
  ariaInvalid?: boolean
  describedBy?: string
}>()

const emit = defineEmits<{
  'update:remindAt': [value: string]
  invalid: [value: boolean]
}>()

const { isZh } = useLocale()
const datePart = ref('')
const timePart = ref('')
const sourceIso = ref<string | null>(null)
/** The external instant whose local slot must come back unchanged, including a repeated hour. */
const anchorIso = ref<string | null>(null)
const pickerInvalid = ref(false)
const slotInvalid = ref(false)
let lastEmitted: string | null = null
const held = { date: false, time: false }
let heldPair: { date: string; time: string } | null = null

const pad = (value: number, width = 2): string => String(value).padStart(width, '0')

function splitLocal(iso: string): { date: string; time: string } | null {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  return {
    date: `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    time: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
  }
}

function sameSlot(iso: string | null, date: string, time: string): boolean {
  if (!iso) return false
  const shown = splitLocal(iso)
  return shown !== null && shown.date === date && shown.time === time
}

/**
 * Local date plus the picker's clock. `null` when that civil time does not survive a local
 * round-trip. The anchor instant is returned as stored when its displayed slot matches.
 */
function compose(date: string, time: string): string | null {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  const clock = /^(\d{2}):(\d{2})$/.exec(time)
  if (!day || !clock) return null
  if (sameSlot(anchorIso.value, date, time)) return anchorIso.value
  let seconds = 0
  let millis = 0
  const previous = sourceIso.value
  if (previous) {
    const prev = new Date(previous)
    if (!Number.isNaN(prev.getTime())) {
      const prevClock = `${pad(prev.getHours())}:${pad(prev.getMinutes())}`
      if (prevClock === time) {
        seconds = prev.getSeconds()
        millis = prev.getMilliseconds()
      }
    }
  }
  const next = new Date(0)
  next.setFullYear(Number(day[1]), Number(day[2]) - 1, Number(day[3]))
  next.setHours(Number(clock[1]), Number(clock[2]), seconds, millis)
  if (Number.isNaN(next.getTime())) return null
  const built = next.toISOString()
  return sameSlot(built, date, time) ? built : null
}

function readInstant(value: string): void {
  const parts = value ? splitLocal(value) : null
  datePart.value = parts?.date ?? ''
  timePart.value = parts?.time ?? ''
  sourceIso.value = parts ? value : null
  setSlotInvalid(false)
}

function cancelSkippedTime(event: KeyboardEvent): void {
  if (!slotInvalid.value || isInputMethodKey(event)) return
  event.preventDefault()
  event.stopPropagation()
  readInstant(props.remindAt)
}

const described = computed(() => [
  props.describedBy,
  slotInvalid.value ? 'tasks-detail-editor-remind-at-gap' : undefined,
].filter(Boolean).join(' ') || undefined)
const markedInvalid = computed(() => (props.ariaInvalid || slotInvalid.value ? 'true' : undefined))

function reportInvalid(): void {
  emit('invalid', pickerInvalid.value || slotInvalid.value)
}

function holdPair(): void {
  heldPair ??= { date: datePart.value, time: timePart.value }
}

// Each picker reports its own validity before accepting a correction. The combined
// invalid event arrives after rendering and cannot identify which part is still held.
function onPartInvalid(part: 'date' | 'time', value: boolean): void {
  held[part] = value
  if (held.date && held.time) holdPair()
}

function onPickerInvalid(value: boolean): void {
  if (pickerInvalid.value === value) return
  // An explicit completion already published. Escape leaves the pair uncommitted.
  if (!value && heldPair) {
    datePart.value = heldPair.date
    timePart.value = heldPair.time
    heldPair = null
  }
  pickerInvalid.value = value
  reportInvalid()
}

function setSlotInvalid(value: boolean): void {
  if (slotInvalid.value === value) return
  slotInvalid.value = value
  reportInvalid()
}

watch(() => props.remindAt, (value) => {
  if (value !== lastEmitted) {
    readInstant(value)
    anchorIso.value = sourceIso.value
  }
  lastEmitted = null
}, { immediate: true })

// A corrected draft or a deliberate calendar reselection can confirm the same instant.
// Publish would drop it, even if a reload moved or cleared the draft underneath.
function reconfirm(date: string, time: string): void {
  if (!date || !time) return
  if (heldPair) return publish()
  const next = compose(date, time)
  if (next === null) return
  emit('update:remindAt', next)
}

function onDateReconfirm(date: string): void {
  reconfirm(date, timePart.value)
}

function onTimeReconfirm(time: string): void {
  reconfirm(datePart.value, time)
}

const dateAttrs = computed(() => ({
  dateWords: true,
  // While the clock is incomplete, timePart still holds its last accepted minute.
  reconfirmOnReselect: !pickerInvalid.value && !slotInvalid.value,
  onInvalid: (value: boolean) => onPartInvalid('date', value),
  onReconfirm: onDateReconfirm,
  id: 'tasks-detail-editor-remind-at-input',
  'data-testid': 'tasks-detail-editor-remind-at-input',
  'aria-invalid': markedInvalid.value,
  'aria-describedby': described.value,
}))

const timeAttrs = computed(() => ({
  onInvalid: (value: boolean) => onPartInvalid('time', value),
  onReconfirm: onTimeReconfirm,
  id: 'tasks-detail-editor-remind-at-time',
  'data-testid': 'tasks-detail-editor-remind-at-time',
  'aria-invalid': markedInvalid.value,
  'aria-describedby': described.value,
}))

function publish(): void {
  const completingPair = heldPair !== null
  // The clock accepts an empty value, but the pair still requires a time until the date is cleared.
  if (completingPair && datePart.value && (!timePart.value || held.date || held.time)) return
  heldPair = null
  const next = datePart.value && timePart.value ? compose(datePart.value, timePart.value) : ''
  const wasSlotInvalid = slotInvalid.value
  setSlotInvalid(next === null)
  if (next === null) return
  if (next === (lastEmitted ?? props.remindAt)) {
    // A pinned instant can differ from the reloaded parent draft. The parent dedupes it.
    if ((wasSlotInvalid || completingPair) && next !== '') emit('update:remindAt', next)
    return
  }
  sourceIso.value = next || null
  lastEmitted = next
  emit('update:remindAt', next)
}

function onDate(value: string): void {
  if (value && held.time) holdPair()
  datePart.value = value
  if (value === '') timePart.value = ''
  publish()
}

function onTime(value: string): void {
  // An empty or valid time does not report invalid, but the date may still be unfinished.
  if (held.date) holdPair()
  timePart.value = value
  publish()
}
</script>

<template>
  <MsDateTimePicker
    require-time
    :date="datePart"
    :time="timePart"
    :disabled="disabled"
    :date-attrs="dateAttrs"
    :time-attrs="timeAttrs"
    @update:date="onDate"
    @update:time="onTime"
    @invalid="onPickerInvalid"
    @keydown.esc="cancelSkippedTime"
  />
  <p
    v-if="slotInvalid"
    id="tasks-detail-editor-remind-at-gap"
    data-testid="tasks-detail-editor-remind-at-gap"
    role="alert"
  >{{ isZh ? '本地时区不存在这个时间，请另选提醒时间。' : 'This time does not exist in your time zone. Choose a different reminder time.' }}</p>
</template>
