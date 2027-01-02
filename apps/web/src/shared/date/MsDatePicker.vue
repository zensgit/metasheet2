<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useAttrs, useId, watch, watchPostEffect } from 'vue'
import { useLocale } from '../../composables/useLocale'
import {
  addCivilDays,
  civilIso,
  classifyCivilText,
  isWithinCivilRange,
  localTodayIso,
  nextMonday,
} from './calendarDate'
import MsCalendarPanel from './MsCalendarPanel.vue'

defineOptions({ inheritAttrs: false })

const props = defineProps<{
  modelValue?: string | null
  contextKey?: string | number
  commitOnChange?: boolean
  reconfirmOnReselect?: boolean
  min?: string
  max?: string
  disabled?: boolean
  readonly?: boolean
  today?: string | (() => string | undefined)
  quick?: boolean
  dateWords?: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
  reconfirm: [value: string]
  invalid: [value: boolean]
  open: [value: boolean]
  select: [value: string]
}>()

type ErrorKind = 'confirm' | 'incomplete' | 'invalid' | 'range'

const attrs = useAttrs()
const { isZh } = useLocale()
const input = ref<HTMLInputElement | null>(null)
const root = ref<HTMLElement | null>(null)
const field = ref<HTMLElement | null>(null)
const popup = ref<HTMLElement | null>(null)
const panel = ref<{ focus: () => void } | null>(null)
const popupId = `${useId()}-popup`
const errorId = `${useId()}-error`
const accepted = ref(props.modelValue ?? '')
const draft = ref(displayValue(accepted.value))
const errorKind = ref<ErrorKind | null>(null)
const showError = ref(false)
const open = ref(false)
const placement = ref<'bottom' | 'top'>('bottom')
const align = ref<'start' | 'end'>('start')
let composing: { text: string; pending: boolean; error: ErrorKind | null; show: boolean } | null = null

function currentDay(): string {
  const today = typeof props.today === 'function' ? props.today() : props.today
  return civilIso(today ?? '') ?? localTodayIso()
}

const anchor = ref(currentDay())
watch(currentDay, value => { anchor.value = value })
const tomorrowIso = computed(() => addCivilDays(anchor.value, 1))
const nextMondayIso = computed(() => nextMonday(anchor.value))
const selectedIso = computed(() => {
  const typed = props.commitOnChange && !errorKind.value ? civilIso(draft.value) : null
  return typed ?? civilIso(accepted.value) ?? ''
})
const errorMessage = computed(() => {
  if (errorKind.value === 'confirm') return isZh.value
    ? '可选范围已更新。按回车确认输入，或按 Esc 取消。'
    : 'The allowed range changed. Press Enter to confirm or Esc to cancel.'
  if (errorKind.value === 'range') return isZh.value ? '日期超出可选范围。' : 'Date is outside the allowed range.'
  if (errorKind.value === 'invalid') return isZh.value ? '日期无效。' : 'Date is not valid.'
  if (errorKind.value === 'incomplete') {
    return isZh.value ? '请输入完整日期，例如 2026-12-25。' : 'Enter a complete date, for example 2026-12-25.'
  }
  return ''
})

function displayValue(value: string): string {
  return civilIso(value) ?? value
}

function validationError(raw: string): ErrorKind | null {
  const kind = classifyCivilText(raw)
  if (kind === 'empty') return null
  if (kind === 'incomplete' || kind === 'invalid') return kind
  return isWithinCivilRange(raw, props.min, props.max) ? null : 'range'
}

// Unconfirmed words and IME text block a stale submit without marking a complete word as malformed.
let pendingWord = false
function setError(kind: ErrorKind | null, pending = false, reportContext = false): void {
  const wasBlocked = pendingWord || errorKind.value !== null
  pendingWord = pending
  errorKind.value = kind
  const blocked = pending || kind !== null
  if (reportContext || wasBlocked !== blocked) emit('invalid', blocked)
}

function describedBy(): string | undefined {
  return [
    typeof attrs['aria-describedby'] === 'string' ? attrs['aria-describedby'] : '',
    showError.value && errorKind.value ? errorId : '',
  ].filter(Boolean).join(' ') || undefined
}

function ariaInvalid(): boolean | 'true' | 'false' | 'grammar' | 'spelling' | undefined {
  const external = attrs['aria-invalid']
  if (errorKind.value || external === true || external === 'true') return 'true'
  if (external === false || external === 'false' || external === 'grammar' || external === 'spelling') {
    return external
  }
  return undefined
}

function placeholder(): string {
  if (typeof attrs.placeholder === 'string' && attrs.placeholder) return attrs.placeholder
  if (props.dateWords) {
    return isZh.value ? '今天/明天/下周一' : 'today, tomorrow, next Monday'
  }
  return isZh.value ? '年-月-日' : 'yyyy-mm-dd'
}

function blocked(): boolean {
  return Boolean(props.disabled || props.readonly)
}

// Exact opt-in words only. A longer phrase must not commit while it passes through one of them.
function dateWordIso(raw: string): string | null {
  if (!props.dateWords) return null
  const text = raw.trim().toLowerCase()
  const todayWord = text === '今天' || text === 'today'
  const tomorrowWord = text === '明天' || text === 'tomorrow'
  const mondayWord = text === '下周一' || text === 'next monday'
  if (!todayWord && !tomorrowWord && !mondayWord) return null
  anchor.value = currentDay()
  if (todayWord) return anchor.value
  if (tomorrowWord) return tomorrowIso.value
  return nextMondayIso.value
}

function isRejectedDraft(text: string): boolean {
  return text === draft.value && (errorKind.value === 'range' || errorKind.value === 'confirm')
}

function confirmDateWord(event: Event): boolean {
  const target = event.target
  if (!(target instanceof HTMLInputElement)) return false
  const word = dateWordIso(target.value)
  if (!word) return false
  if (blocked()) {
    target.value = draft.value
    return true
  }
  const kind = validationError(word)
  if (kind) {
    draft.value = target.value
    setError(kind)
    return true
  }
  // Cancelling composition can restore a range error after the bounds have changed.
  if (event.type !== 'keydown' && isRejectedDraft(target.value)) {
    setError('confirm')
    showError.value = true
    return true
  }
  accept(word)
  target.value = draft.value
  return true
}

function onCompositionStart(): void {
  if (!props.dateWords || blocked() || composing) return
  composing = { text: draft.value, pending: pendingWord, error: errorKind.value, show: showError.value }
  setError(null, true)
}

function onCompositionEnd(event: CompositionEvent): void {
  if (!composing) return
  const before = composing
  composing = null
  // Cancelling the IME can restore the same text without confirming a date.
  if (event.data === '' && event.target instanceof HTMLInputElement && event.target.value === before.text) {
    draft.value = before.text
    showError.value = before.show
    setError(before.error, before.pending)
    return
  }
  onInput(event)
}

function onInput(event: Event): void {
  if (!props.dateWords) return commit(event)
  const target = event.target
  if (!(target instanceof HTMLInputElement)) return
  if (blocked()) {
    target.value = draft.value
    return
  }
  if (composing || (event instanceof InputEvent && event.isComposing) || dateWordIso(target.value)) {
    // Some IMEs emit a final unchanged input after cancelling composition.
    if (isRejectedDraft(target.value)) return
    draft.value = target.value
    showError.value = false
    setError(null, true)
    return
  }
  commit(event)
}

function onChange(event: Event): void {
  if (composing) return
  if (confirmDateWord(event)) return
  commit(event)
}

function onBlur(event: FocusEvent): void {
  if (composing) return
  confirmDateWord(event)
}

function accept(value: string, reconfirm = false): void {
  const confirmingHeld = pendingWord || errorKind.value !== null
  draft.value = value
  showError.value = false
  setError(null)
  if (accepted.value === value) {
    if (confirmingHeld || reconfirm) emit('reconfirm', value)
    return
  }
  accepted.value = value
  emit('update:modelValue', value)
}

function commit(event: Event): void {
  const target = event.target
  if (!(target instanceof HTMLInputElement)) return
  if (blocked()) {
    target.value = draft.value
    return
  }
  const raw = target.value
  // Bounds can make an untouched draft valid; blur's native change must not accept it.
  if (event.type === 'change' && errorKind.value === 'confirm' && raw === draft.value) return
  const kind = validationError(raw)
  if (kind) {
    draft.value = raw
    setError(kind)
    return
  }
  // In record editors an update can immediately persist. Keep intermediate keystrokes local.
  if (props.commitOnChange && event.type === 'input') {
    draft.value = raw
    setError(null)
    return
  }
  accept(displayValue(raw))
  // Re-entering the accepted day in a different format need not trigger a render.
  target.value = draft.value
}

function pickQuick(which: 'today' | 'tomorrow' | 'monday'): void {
  anchor.value = currentDay()
  const iso = which === 'today' ? anchor.value : which === 'tomorrow' ? tomorrowIso.value : nextMondayIso.value
  pick(iso)
}

function pick(value: string | null, reconfirm = false): void {
  if (blocked() || value === null || validationError(value)) return
  accept(value, reconfirm)
  emit('select', value)
  input.value?.focus()
  open.value = false
}

function openCalendar(): void {
  if (blocked()) return
  if (open.value) {
    void nextTick(() => panel.value?.focus())
    return
  }
  openPanel(true)
}

function resetDraft(): void {
  draft.value = displayValue(accepted.value)
  showError.value = false
  setError(validationError(accepted.value))
  input.value?.focus()
  open.value = false
}

function quickDisabled(iso: string | null): boolean {
  return blocked() || !iso || validationError(iso) !== null
}

function place(): void {
  const box = field.value?.getBoundingClientRect()
  const menu = popup.value
  if (!box || !menu) return
  const viewport = window.visualViewport
  const top = viewport?.offsetTop ?? 0
  const left = viewport?.offsetLeft ?? 0
  const right = left + (viewport?.width ?? window.innerWidth) - 8
  const bottom = top + (viewport?.height ?? window.innerHeight) - 8
  const below = bottom - box.bottom - 4
  const above = box.top - top - 12
  const { width, height } = menu.getBoundingClientRect()
  const flip = Math.max(menu.scrollHeight, height) > below && above > below
  const end = box.left + width > right && box.right - width >= left + 8
  placement.value = flip ? 'top' : 'bottom'
  align.value = end ? 'end' : 'start'
  menu.style.left = Math.max(left + 8, Math.min(end ? box.right - width : box.left, right - width)) + 'px'
  menu.style.maxHeight = Math.max(0, flip ? above : below) + 'px'
  menu.style.top = (flip ? box.top - menu.offsetHeight - 4 : box.bottom + 4) + 'px'
}

function openPanel(moveFocus: boolean): void {
  if (blocked()) return
  anchor.value = currentDay()
  open.value = true
  void nextTick(() => {
    place()
    if (moveFocus) panel.value?.focus()
  })
}

function onInputClick(): void {
  if (blocked() || open.value) return
  openPanel(false)
}

function onButtonClick(event: MouseEvent): void {
  if (blocked()) return
  if (open.value) {
    open.value = false
    return
  }
  if (event.currentTarget instanceof HTMLButtonElement) event.currentTarget.focus({ preventScroll: true })
  openPanel(event.detail === 0)
}

let handlingEscape = false

function onEnter(event: KeyboardEvent): void {
  if (event.isComposing || composing || event.keyCode === 229) return
  event.preventDefault()
  if (!confirmDateWord(event) && (props.commitOnChange || errorKind.value === 'confirm')) commit(event)
  revealIfLeft()
}

function onEscape(event: KeyboardEvent): void {
  const ime = event.isComposing || event.keyCode === 229 || composing !== null
  handlingEscape = (!ime || !props.dateWords) && (open.value || draft.value !== displayValue(accepted.value))
  if (!handlingEscape) return
  // Let the IME cancel its candidate without cancelling the enclosing editor.
  event.stopPropagation()
  if (ime) return
  event.preventDefault()
  resetDraft()
}

function onEscapeUp(event: KeyboardEvent): void {
  if (handlingEscape && (!props.dateWords || event.keyCode !== 229)) event.stopPropagation()
  handlingEscape = false
}

function revealIfLeft(): void {
  open.value = false
  if (errorKind.value) showError.value = true
}

async function onFocusOut(event: FocusEvent): Promise<void> {
  let next = event.relatedTarget
  if (!next && event.target instanceof HTMLButtonElement && event.target.dataset.date) {
    // Crossing a month can remove the focused day before the grid focuses its successor.
    await nextTick()
    next = document.activeElement
  }
  if (next instanceof Node && root.value?.contains(next)) return
  revealIfLeft()
}

function onPointerDown(event: Event): void {
  const target = event.target
  if (target instanceof Node && root.value?.contains(target)) return
  revealIfLeft()
}

function unbind(): void {
  if (typeof document === 'undefined') return
  document.removeEventListener('pointerdown', onPointerDown, true)
  window.visualViewport?.removeEventListener('resize', place)
  window.removeEventListener('resize', place)
  window.removeEventListener('scroll', place, true)
}

watch(
  () => [props.contextKey, props.modelValue ?? ''] as const,
  ([context, next], previous) => {
    const contextChanged = context !== previous[0]
    if (!contextChanged && next === accepted.value) return
    accepted.value = next
    draft.value = displayValue(next)
    open.value = false
    showError.value = false
    composing = null
    handlingEscape = false
    setError(validationError(next), false, contextChanged)
  },
)

watch(() => [props.min, props.max], () => {
  if (pendingWord) return
  const changed = draft.value !== displayValue(accepted.value)
  const word = changed ? dateWordIso(draft.value) : null
  setError(validationError(word ?? draft.value) ?? (changed ? 'confirm' : null))
  if (errorKind.value === 'confirm') showError.value = true
})

watch(blocked, (value) => {
  if (value) open.value = false
})

watch(open, (isOpen) => {
  emit('open', isOpen)
  if (typeof document === 'undefined') return
  if (!isOpen) {
    unbind()
    return
  }
  document.addEventListener('pointerdown', onPointerDown, true)
  window.visualViewport?.addEventListener('resize', place)
  window.addEventListener('resize', place)
  window.addEventListener('scroll', place, true)
})

watchPostEffect(() => {
  input.value?.setCustomValidity(errorMessage.value)
})

onBeforeUnmount(unbind)
setError(validationError(accepted.value))

function focus(): void {
  input.value?.focus()
}

defineExpose({ focus, openCalendar })
</script>

<template>
  <span
    ref="root"
    class="ms-date"
    data-ms-date
    :data-locale="isZh ? 'zh' : 'en'"
    :data-date-words="dateWords ? 'true' : undefined"
    @focusout="onFocusOut"
    @keydown.esc.capture="onEscape"
    @keyup.esc="onEscapeUp"
  >
    <span ref="field" class="ms-date__field">
      <input
        ref="input"
        v-bind="attrs"
        class="ms-date__input"
        type="text"
        :inputmode="dateWords ? 'text' : 'numeric'"
        autocomplete="off"
        :value="draft"
        :disabled="disabled"
        :readonly="readonly"
        :min="min || undefined"
        :max="max || undefined"
        :placeholder="placeholder()"
        :aria-invalid="ariaInvalid()"
        :aria-describedby="describedBy()"
        :aria-expanded="open ? 'true' : 'false'"
        :aria-haspopup="'dialog'"
        :aria-controls="open ? popupId : undefined"
        @click="onInputClick"
        @input="onInput"
        @change="onChange"
        @blur="onBlur"
        @compositionstart="onCompositionStart"
        @compositionend="onCompositionEnd"
        @keydown.enter="onEnter"
      />
      <button
        type="button"
        class="ms-date__button"
        data-ms-date-button
        :disabled="disabled || readonly"
        :aria-expanded="open ? 'true' : 'false'"
        :aria-controls="open ? popupId : undefined"
        :aria-label="open ? (isZh ? '关闭日历' : 'Close calendar') : (isZh ? '打开日历' : 'Open calendar')"
        @mousedown.prevent
        @click="onButtonClick"
      >
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <rect x="2" y="3" width="12" height="11" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.2" />
          <path d="M2 6.5h12M5 2v2.5M11 2v2.5" fill="none" stroke="currentColor" stroke-width="1.2" />
        </svg>
      </button>
      <div
        v-if="open"
        :id="popupId"
        ref="popup"
        class="ms-date__popup"
        data-ms-date-popup
        role="dialog"
        aria-modal="false"
        :aria-label="isZh ? '选择日期' : 'Choose a date'"
        :data-placement="placement"
        :data-align="align"
        @mousedown.prevent
      >
        <MsCalendarPanel
          ref="panel"
          :selected="selectedIso"
          :today="anchor"
          :min="min"
          :max="max"
          @select="pick($event, reconfirmOnReselect)"
          @cancel="resetDraft"
        />
        <div v-if="quick" class="ms-date__quick" role="group" :aria-label="isZh ? '快捷日期' : 'Quick dates'">
          <button type="button" data-ms-date-quick="today" :disabled="quickDisabled(anchor)" @click="pickQuick('today')">{{ isZh ? '今天' : 'Today' }}</button>
          <button type="button" data-ms-date-quick="tomorrow" :disabled="quickDisabled(tomorrowIso)" @click="pickQuick('tomorrow')">{{ isZh ? '明天' : 'Tomorrow' }}</button>
          <button type="button" data-ms-date-quick="next-monday" :disabled="quickDisabled(nextMondayIso)" @click="pickQuick('monday')">{{ isZh ? '下周一' : 'Next Monday' }}</button>
        </div>
        <button type="button" class="ms-date__clear" data-ms-date-clear @click="pick('')">{{ isZh ? '清除' : 'Clear' }}</button>
      </div>
    </span>
    <p v-if="showError && errorKind" :id="errorId" class="ms-date__error" role="alert" data-ms-date-error>
      {{ errorMessage }}
    </p>
  </span>
</template>

<style scoped>
.ms-date {
  position: relative;
  display: inline-flex;
  flex-direction: column;
  align-items: stretch;
  gap: var(--ms-space-1, 4px);
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}

.ms-date__field {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--ms-space-1, 4px);
  min-width: 0;
  max-width: 100%;
}

.ms-date__input {
  width: 11rem;
  max-width: 100%;
  min-width: 0;
  min-height: var(--ms-control-height, 32px);
  padding: var(--ms-space-1, 4px) var(--ms-space-2, 8px);
  border: 1px solid var(--ms-border, #d0d5dd);
  border-radius: var(--ms-radius-md, 8px);
  background: var(--ms-bg-card, #fff);
  color: var(--ms-text-1, #1f2329);
  font: inherit;
  box-sizing: border-box;
}

.ms-date[data-date-words='true'] .ms-date__input {
  width: 18rem;
}

.ms-date__input[aria-invalid='true'] {
  border-color: var(--ms-color-danger, #d92d20);
}

.ms-date__button,
.ms-date__quick button,
.ms-date__clear {
  min-height: var(--ms-control-height, 32px);
  border: 1px solid var(--ms-border, #d0d5dd);
  border-radius: var(--ms-radius-md, 8px);
  background: var(--ms-bg-card, #fff);
  color: var(--ms-text-1, #1f2329);
  font: inherit;
  cursor: pointer;
  touch-action: manipulation;
}

.ms-date__button {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  width: 2rem;
  padding: 0;
}

.ms-date__button svg {
  display: block;
  width: 14px;
  height: 14px;
}

.ms-date__button:disabled,
.ms-date__quick button:disabled,
.ms-date__clear:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.ms-date__button:focus-visible,
.ms-date__quick button:focus-visible,
.ms-date__clear:focus-visible,
.ms-date__input:focus-visible {
  outline: 2px solid var(--ms-color-primary, #2563eb);
  outline-offset: 1px;
}

.ms-date__popup {
  position: fixed;
  z-index: 30;
  display: grid;
  gap: var(--ms-space-2, 8px);
  width: min(18rem, calc(100vw - 16px));
  max-height: calc(100vh - 16px);
  overflow: auto;
  padding: var(--ms-space-2, 8px);
  border: 1px solid var(--ms-border, #d0d5dd);
  border-radius: var(--ms-radius-lg, 12px);
  background: var(--ms-bg-card, #fff);
  box-shadow: var(--ms-shadow-pop, 0 8px 24px rgba(16, 24, 40, 0.12));
  box-sizing: border-box;
}

.ms-date__quick {
  display: flex;
  flex-wrap: wrap;
  gap: var(--ms-space-1, 4px);
}

.ms-date__quick button,
.ms-date__clear {
  padding: 0 var(--ms-space-2, 8px);
}

.ms-date__quick button {
  flex: 1 1 4.5rem;
}

.ms-date__clear {
  width: 100%;
}

.ms-date__error {
  margin: 0;
  color: var(--ms-color-danger, #d92d20);
  font-size: 12px;
}

@media (max-width: 480px) {
  .ms-date__quick button {
    flex-basis: 40%;
  }
}
</style>
