<template>
  <!--
    Date-time mouse path beside MetaDateTimeInput. Typing stays in the strict text box.
    This popover only commits a business-zone instant on 确定 / OK. The panel is the shared
    calendar plus time picker; cancel, Escape, and clicks inside it do not write.
  -->
  <MtPopover v-model:open="open" placement="bottom-start">
    <template #trigger>
      <button
        type="button"
        class="meta-datetime-picker__trigger"
        data-meta-datetime-picker-trigger=""
        :disabled="disabled"
        :aria-label="pickLabel"
        :title="pickLabel"
        :aria-expanded="open ? 'true' : 'false'"
        @mousedown.prevent
        @keydown="onTriggerKeydown"
      >&#x1F4C5;</button>
    </template>
    <div
      class="meta-datetime-picker__panel"
      :class="{ 'meta-datetime-picker__panel--grid': focusLeave }"
      data-meta-datetime-picker-panel=""
      @mousedown="onPanelMouseDown"
      @keydown="onPanelKeydown"
      @keyup="onPanelKeyup"
      @focusout="onPanelFocusOut"
    >
      <MsCalendarPanel
        ref="calendar"
        :selected="draftDate"
        :today="businessTodayKey(timezone)"
        @select="draftDate = $event"
        @cancel="close"
      />
      <MsTimePicker
        :model-value="draftTime"
        @update:model-value="draftTime = $event"
        @invalid="timeInvalid = $event"
      />
      <div class="meta-datetime-picker__footer">
        <button type="button" class="meta-datetime-picker__btn" data-meta-datetime-picker-cancel="" @click="close">{{ cancelLabel }}</button>
        <button type="button" class="meta-datetime-picker__btn meta-datetime-picker__btn--primary" data-meta-datetime-picker-confirm="" :disabled="confirmBlocked" @click="confirm">{{ okLabel }}</button>
      </div>
    </div>
  </MtPopover>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useLocale } from '../../../composables/useLocale'
import { metaCoreLabel } from '../../utils/meta-core-labels'
import { businessTodayKey, dateTimeValueToUtcMs, valueForPickerDate, wallClockInZone } from '../../utils/business-timezone'
import { isImeKeyEvent } from '../../utils/ime-keys'
import { MtPopover } from '../../ui'
import MsCalendarPanel from '../../../shared/date/MsCalendarPanel.vue'
import MsTimePicker from '../../../shared/date/MsTimePicker.vue'

const props = defineProps<{
  /** The stored value: a UTC ISO instant, or null/'' when empty. */
  modelValue: unknown
  /** IANA zone the wall clock is picked in (resolveDateTimeTimezone(field.property)). */
  timezone: string
  disabled?: boolean
  /** Grid opt-in. Off everywhere else, so a Tab out of this panel does nothing on its own. */
  focusLeave?: boolean
}>()

const emit = defineEmits<{
  /** The picked wall clock as a UTC ISO instant (only on 确定 / OK — never while browsing the panel). */
  (e: 'update:modelValue', value: string): void
  (e: 'open', value: boolean): void
  (e: 'cancel'): void
  /** Tab/Shift+Tab left the panel for another element, or for no element at all. */
  (e: 'focusLeave', event: FocusEvent): void
}>()

const { isZh } = useLocale()
const pickLabel = computed(() => metaCoreLabel('cell.dateTimePick', isZh.value))
const okLabel = computed(() => (isZh.value ? '确定' : 'OK'))
const cancelLabel = computed(() => (isZh.value ? '取消' : 'Cancel'))

const open = ref(false)
const calendar = ref<{ focus: () => void } | null>(null)
const draftDate = ref('')
const draftTime = ref('')
const seededDate = ref('')
const seededTime = ref('')
const timeInvalid = ref(false)
const confirmHeld = ref(false)
let suppressCancel = false
let pendingTab: KeyboardEvent | null = null

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0')
}

function seedDraft(): void {
  timeInvalid.value = false
  let date = ''
  let time = ''
  const ms = dateTimeValueToUtcMs(props.modelValue, props.timezone)
  if (ms !== null) {
    const clock = wallClockInZone(ms, props.timezone)
    date = `${pad(clock.year, 4)}-${pad(clock.month)}-${pad(clock.day)}`
    const hours = pad(clock.hour)
    const minutes = pad(clock.minute)
    time = clock.second ? `${hours}:${minutes}:${pad(clock.second)}` : `${hours}:${minutes}`
  }
  draftDate.value = date
  draftTime.value = time
  seededDate.value = date
  seededTime.value = time
}

function draftUntouched(): boolean {
  return draftDate.value === seededDate.value && draftTime.value === seededTime.value
}

const confirmBlocked = computed(() => Boolean(
  props.disabled || confirmHeld.value || !draftDate.value || !draftTime.value || timeInvalid.value,
))

watch([open, () => props.modelValue, () => props.timezone], ([isOpen, value, zone], previous) => {
  const contextChanged = previous !== undefined && (previous[1] !== value || previous[2] !== zone)
  if (contextChanged && isOpen) confirmHeld.value = true
  else if (!contextChanged) confirmHeld.value = false
  seedDraft()
})

watch(open, (isOpen, wasOpen) => {
  if (!isOpen) pendingTab = null
  emit('open', isOpen)
  if (!wasOpen || isOpen) return
  const suppress = suppressCancel
  suppressCancel = false
  if (!suppress) emit('cancel')
})

function openCalendar() {
  if (props.disabled) return
  open.value = true
  void nextTick(() => calendar.value?.focus())
}

function close() {
  pendingTab = null
  open.value = false
}

function onTriggerKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || !open.value || isImeKeyEvent(event)) return
  event.preventDefault()
  event.stopPropagation()
  close()
}

function onPanelMouseDown(event: MouseEvent) {
  event.stopPropagation()
  const target = event.target
  if (target instanceof Element && target.closest('input, textarea, select')) return
  event.preventDefault()
}

function atTabEdge(panel: HTMLElement, active: HTMLElement, shiftKey: boolean): boolean {
  const stops = [...panel.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input')]
    .filter(element => element.tabIndex >= 0 && !element.disabled)
  const index = stops.indexOf(active)
  return index >= 0 && index === (shiftKey ? 0 : stops.length - 1)
}

function onPanelKeydown(event: KeyboardEvent) {
  if (!props.focusLeave || event.key !== 'Tab' || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || isImeKeyEvent(event)) return
  pendingTab = event
}

function onPanelKeyup(event: KeyboardEvent) {
  const pending = pendingTab
  const origin = pending?.target
  const panel = event.currentTarget
  // Firefox can deliver keydown and keyup on a boundary stop with no focusout.
  if (
    event.key === 'Tab'
    && pending
    && !pending.defaultPrevented
    && origin instanceof HTMLElement
    && event.target === origin
    && document.activeElement === origin
    && panel instanceof HTMLElement
    && atTabEdge(panel, origin, pending.shiftKey)
  ) origin.blur()
  if (event.key === 'Tab') pendingTab = null
}

function onPanelFocusOut(event: FocusEvent) {
  const pending = pendingTab
  if (!props.focusLeave || !pending) return
  pendingTab = null
  if (pending.defaultPrevented || event.target !== pending.target) return
  const related = event.relatedTarget
  if (related instanceof Element && related.closest('[data-meta-datetime-picker-panel], [data-meta-datetime-picker-trigger]')) return
  suppressCancel = true
  close()
  emit('focusLeave', event)
}

function draftInstant(): string | null {
  if (!draftDate.value || !draftTime.value || timeInvalid.value) return null
  const ms = dateTimeValueToUtcMs(`${draftDate.value} ${draftTime.value}`, props.timezone)
  if (ms === null) return null
  return new Date(ms).toISOString()
}

/** Commit a browser-local Date bridge value. Hosts and tests only; the panel commits draftInstant. */
function applyPickedDate(picked: Date | null | undefined): string | null {
  const value = valueForPickerDate(picked, props.timezone)
  if (value !== null) emit('update:modelValue', value)
  return value
}

function confirm() {
  if (props.disabled || confirmHeld.value) return
  if (draftUntouched()) {
    close()
    return
  }
  const value = draftInstant()
  if (value === null) return
  suppressCancel = true
  emit('update:modelValue', value)
  close()
}

defineExpose({ applyPickedDate, open, openCalendar, close })
</script>

<style scoped>
.meta-datetime-picker__trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 1px solid var(--ms-border, #ddd);
  border-radius: 4px;
  background: var(--ms-bg-card, #fff);
  cursor: pointer;
  font-size: 14px;
  line-height: 1;
}
.meta-datetime-picker__trigger:disabled { cursor: not-allowed; opacity: 0.5; }
.meta-datetime-picker__panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px;
}
/* Cross-month .focus() does not match :focus-visible in Firefox or WebKit. Grid opt-in only. */
.meta-datetime-picker__panel--grid :deep(.ms-cal__day:focus) {
  outline: 2px solid var(--ms-color-primary, #2563eb);
  outline-offset: 1px;
}
.meta-datetime-picker__footer { display: flex; justify-content: flex-end; gap: 6px; padding: 0 4px 4px; }
.meta-datetime-picker__btn {
  padding: 4px 12px;
  border: 1px solid var(--ms-border, #ddd);
  border-radius: 4px;
  background: var(--ms-bg-card, #fff);
  font-size: 12px;
  cursor: pointer;
}
.meta-datetime-picker__btn--primary {
  background: var(--ms-primary, #2f6fed);
  border-color: var(--ms-primary, #2f6fed);
  color: #fff;
}
.meta-datetime-picker__btn:disabled { cursor: not-allowed; opacity: 0.5; }
</style>
