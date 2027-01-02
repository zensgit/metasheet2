<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useAttrs, watch, watchPostEffect } from 'vue'
import { useLocale } from '../../composables/useLocale'
import MsCalendarPanel from '../../shared/date/MsCalendarPanel.vue'

defineOptions({ inheritAttrs: false })

const props = defineProps<{
  modelValue?: string
  disabled?: boolean
  readonly?: boolean
  min?: string
  max?: string
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
  input: [event: Event]
}>()

const attrs = useAttrs()
const { isZh } = useLocale()
const open = ref(false)
const input = ref<HTMLInputElement | null>(null)
const blocked = computed(() => props.disabled || props.readonly)

watch(blocked, (value) => {
  if (value) open.value = false
})

watchPostEffect(() => {
  input.value?.setCustomValidity(isOutsideRange(props.modelValue || '')
    ? (isZh.value ? '日期超出可选范围。' : 'Date is outside the allowed range.')
    : '')
})
const root = ref<HTMLElement | null>(null)

const placeholder = computed(() => {
  const fromAttrs = attrs.placeholder
  if (typeof fromAttrs === 'string' && fromAttrs) return fromAttrs
  return isZh.value ? '年-月-日' : 'yyyy-mm-dd'
})

const selectedIso = computed(() => (parseIso(props.modelValue) ? String(props.modelValue).trim() : ''))

function parseIso(value?: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec((value || '').trim())
  if (!match) return null
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  if (Number.isNaN(date.getTime())) return null
  if (date.getFullYear() !== Number(match[1]) || date.getMonth() !== Number(match[2]) - 1) return null
  return date
}

function isOutsideRange(value: string): boolean {
  if (!parseIso(value)) return false
  return Boolean((parseIso(props.min) && value < props.min!) || (parseIso(props.max) && value > props.max!))
}

function toIso(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

// Other attendance pages submit this model directly. Typed text, including text
// the calendar cannot accept, must reach the parent. Holding the previous ISO
// or clearing it here would write the old value or start an empty action.
function commit(value: string, event?: Event): void {
  if (blocked.value) return
  emit('update:modelValue', value)
  emit('input', event || new Event('input', { bubbles: true }))
}

function onTextInput(event: Event): void {
  const target = event.target
  if (!(target instanceof HTMLInputElement) || blocked.value) return
  commit(target.value, event)
}

function showCalendar(): void {
  if (blocked.value) return
  open.value = true
}

function toggle(): void {
  if (blocked.value) return
  open.value = !open.value
}

function pick(iso: string): void {
  if (blocked.value || isOutsideRange(iso)) return
  commit(iso)
  open.value = false
}

function clearValue(): void {
  commit('')
  open.value = false
}

function pickToday(): void {
  pick(toIso(new Date()))
}

function closeCalendar(): void {
  open.value = false
}

function onCalendarActivation(event: KeyboardEvent | MouseEvent): void {
  // Space activates the button with a zero-detail click after keyup.
  if (event instanceof KeyboardEvent) {
    if (event.key !== 'Enter' && event.key !== 'Escape') return
  } else if (event.detail !== 0) return
  const day = event.target
  if (!(day instanceof HTMLButtonElement) || !day.dataset.date || day !== document.activeElement) return
  // Return focus while the popup is still open. The panel handles the action and closes it.
  input.value?.focus({ preventScroll: true })
}

async function onFocusOut(event: FocusEvent): Promise<void> {
  let next = event.relatedTarget
  if (!next) {
    // Changing months can remove or disable the focused day before the panel focuses its successor.
    await nextTick()
    next = document.activeElement
  }
  if (!(next instanceof Node) || !root.value?.contains(next)) open.value = false
}

function onDocumentPointer(event: Event): void {
  const target = event.target
  if (!(target instanceof Node) || !root.value?.contains(target)) open.value = false
}

watch(open, (isOpen) => {
  if (typeof document === 'undefined') return
  if (isOpen) document.addEventListener('pointerdown', onDocumentPointer)
  else document.removeEventListener('pointerdown', onDocumentPointer)
})

onMounted(() => {
  root.value?.addEventListener('keydown', onCalendarActivation, true)
  root.value?.addEventListener('click', onCalendarActivation, true)
})

onBeforeUnmount(() => {
  root.value?.removeEventListener('keydown', onCalendarActivation, true)
  root.value?.removeEventListener('click', onCalendarActivation, true)
  if (typeof document === 'undefined') return
  document.removeEventListener('pointerdown', onDocumentPointer)
})
</script>

<template>
  <span ref="root" class="attendance-locale-date" data-attendance-locale-date :data-locale-date="isZh ? 'zh' : 'en'" @focusout="onFocusOut">
    <input
      ref="input"
      class="attendance-locale-date__input"
      v-bind="attrs"
      type="text"
      inputmode="numeric"
      autocomplete="off"
      :disabled="disabled"
      :readonly="readonly"
      :min="min"
      :max="max"
      :value="modelValue || ''"
      :placeholder="placeholder"
      @input="onTextInput"
      @focus="showCalendar"
    />
    <button class="attendance-locale-date__button" type="button" :disabled="blocked" :aria-label="isZh ? '打开日历' : 'Open calendar'" @click="toggle">
      <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <rect x="2" y="3" width="12" height="11" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.2" />
        <path d="M2 6.5h12M5 2v2.5M11 2v2.5" fill="none" stroke="currentColor" stroke-width="1.2" />
      </svg>
    </button>
    <span v-if="open" class="attendance-locale-date__popup" data-attendance-locale-date-popup @pointerdown.stop>
      <MsCalendarPanel
        :selected="selectedIso"
        :min="props.min"
        :max="props.max"
        :native-range-disabled="true"
        @select="pick"
        @cancel="closeCalendar"
      />
      <span class="attendance-locale-date__actions">
        <button type="button" data-attendance-locale-date-clear @click="clearValue">{{ isZh ? '清除' : 'Clear' }}</button>
        <button type="button" :disabled="isOutsideRange(toIso(new Date()))" data-attendance-locale-date-today @click="pickToday">{{ isZh ? '今天' : 'Today' }}</button>
      </span>
    </span>
  </span>
</template>

<style scoped>
.attendance-locale-date {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  width: 100%;
}

.attendance-locale-date__input {
  flex: 1 1 auto;
  min-width: 0;
  width: 100%;
}

.attendance-locale-date__button {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 1px solid var(--ms-border, #d0d5dd);
  border-radius: 8px;
  background: var(--ms-bg-card, #fff);
  color: var(--ms-text-3, #667085);
  cursor: pointer;
}

.attendance-locale-date__button svg {
  width: 14px;
  height: 14px;
  display: block;
}

.attendance-locale-date__popup {
  position: absolute;
  z-index: 40;
  top: calc(100% + 4px);
  left: 0;
  display: grid;
  gap: 8px;
  width: 280px;
  padding: 10px;
  border: 1px solid var(--ms-border, #d0d5dd);
  border-radius: 10px;
  background: var(--ms-bg-card, #fff);
  box-shadow: 0 8px 24px rgba(16, 24, 40, 0.12);
}

.attendance-locale-date__actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.attendance-locale-date__actions button {
  border: 0;
  background: transparent;
  color: var(--ms-text-1, #1f2329);
  cursor: pointer;
}
</style>
