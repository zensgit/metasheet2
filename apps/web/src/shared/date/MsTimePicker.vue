<script setup lang="ts">
import { computed, ref, useAttrs, useId, watch, watchPostEffect } from 'vue'
import { useLocale } from '../../composables/useLocale'

defineOptions({ inheritAttrs: false })

const props = defineProps<{
  modelValue?: string | null
  contextKey?: string | number
  min?: string
  max?: string
  disabled?: boolean
  readonly?: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
  reconfirm: [value: string]
  invalid: [value: boolean]
}>()

type ErrorKind = 'confirm' | 'format' | 'min' | 'max'
type ParsedTime = { value: string; seconds: number }

const attrs = useAttrs()
const { isZh } = useLocale()
const input = ref<HTMLInputElement | null>(null)
const uid = useId()
const listId = `${uid}-times`
const errorId = `${uid}-error`
const accepted = ref(props.modelValue ?? '')
const draft = ref(displayValue(accepted.value))
const errorKind = ref<ErrorKind | null>(null)
const suggestions = Array.from({ length: 48 }, (_, index) => {
  const hour = String(Math.floor(index / 2)).padStart(2, '0')
  return `${hour}:${index % 2 === 0 ? '00' : '30'}`
})

const errorMessage = computed(() => {
  if (errorKind.value === 'confirm') return isZh.value
    ? '可选范围已更新。按回车确认输入，或按 Esc 取消。'
    : 'The allowed range changed. Press Enter to confirm or Esc to cancel.'
  if (!errorKind.value) return ''
  if (errorKind.value === 'min') return isZh.value ? `时间不得早于 ${props.min}。` : `Time must not be before ${props.min}.`
  if (errorKind.value === 'max') return isZh.value ? `时间不得晚于 ${props.max}。` : `Time must not be after ${props.max}.`
  return isZh.value
    ? '请输入完整的 24 小时时间：HH:mm、HHmm，或秒数为 00 的 HH:mm:ss。'
    : 'Enter a complete 24-hour time as HH:mm, HHmm, or HH:mm:ss with 00 seconds.'
})
function describedBy(): string | undefined {
  return [
    typeof attrs['aria-describedby'] === 'string' ? attrs['aria-describedby'] : '',
    errorKind.value ? errorId : '',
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

function ariaLabel(): string {
  return typeof attrs['aria-label'] === 'string'
    ? attrs['aria-label']
    : isZh.value ? '时间（24 小时制）' : 'Time (24-hour)'
}

function parseTime(raw: string): ParsedTime | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(raw.trim())
    ?? /^([01]\d|2[0-3])([0-5]\d)$/.exec(raw.trim())
  if (!match) return null
  const seconds = match[3] ? Number(match[3]) : 0
  return {
    value: seconds === 0 ? `${match[1]}:${match[2]}` : `${match[1]}:${match[2]}:${match[3]}`,
    seconds: Number(match[1]) * 3600 + Number(match[2]) * 60 + seconds,
  }
}

function displayValue(value: string): string {
  return parseTime(value)?.value ?? value
}

function validationError(raw: string, stored = false): ErrorKind | null {
  if (!raw) return null
  const parsed = parseTime(raw)
  const nonZeroSeconds = parsed?.value.length === 8 && !parsed.value.endsWith(':00')
  if (!parsed || (nonZeroSeconds && !stored)) return 'format'
  const min = props.min ? parseTime(props.min) : null
  const max = props.max ? parseTime(props.max) : null
  if (min && parsed.seconds < min.seconds) return 'min'
  if (max && parsed.seconds > max.seconds) return 'max'
  return null
}

function setError(kind: ErrorKind | null, reportContext = false): void {
  const wasInvalid = errorKind.value !== null
  errorKind.value = kind
  if (reportContext || wasInvalid !== (kind !== null)) emit('invalid', kind !== null)
}

function resetDraft(): void {
  draft.value = displayValue(accepted.value)
  setError(validationError(accepted.value, true))
}

let escapeHandled = false

function onEnter(event: KeyboardEvent): void {
  if (event.isComposing || errorKind.value !== 'confirm') return
  event.preventDefault()
  event.stopPropagation()
  commit(event)
}

function onEscapeKeydown(event: KeyboardEvent): void {
  escapeHandled = draft.value !== displayValue(accepted.value)
  if (!escapeHandled) return
  event.stopPropagation()
  if (event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  resetDraft()
}

function onEscapeKeyup(event: KeyboardEvent): void {
  if (!escapeHandled) return
  event.stopPropagation()
  escapeHandled = false
}

function commit(event: Event): void {
  const target = event.target
  if (props.disabled || props.readonly) {
    if (target instanceof HTMLInputElement) target.value = draft.value
    return
  }
  const raw = target instanceof HTMLInputElement ? target.value : draft.value
  // Bounds can make an untouched draft valid; blur's native change must not accept it.
  if (event.type === 'change' && errorKind.value === 'confirm' && raw === draft.value) return
  if (raw === '') {
    const previous = accepted.value
    accepted.value = ''
    draft.value = ''
    setError(null)
    if (previous !== '') emit('update:modelValue', '')
    return
  }

  const heldDraft = draft.value
  const heldError = errorKind.value
  draft.value = raw
  const kind = validationError(raw, raw.trim() === accepted.value)
  if (kind) {
    setError(kind)
    return
  }

  const value = parseTime(raw)!.value
  const previous = accepted.value
  const confirmingHeld = heldError !== null
    && heldDraft !== ''
    && heldDraft !== displayValue(previous)
  accepted.value = value
  draft.value = value
  setError(null)
  if (previous !== value) emit('update:modelValue', value)
  else if (confirmingHeld && value !== '') emit('reconfirm', value)
}

watch(
  () => [props.contextKey, props.modelValue ?? ''] as const,
  ([context, next], previous) => {
    const contextChanged = context !== previous[0]
    if (!contextChanged && next === accepted.value) return
    accepted.value = next
    draft.value = displayValue(next)
    setError(validationError(next, true), contextChanged)
  },
)
setError(validationError(accepted.value, true))

watch(() => [props.min, props.max], () => {
  const changed = draft.value !== displayValue(accepted.value)
  setError(validationError(draft.value, !changed) ?? (changed ? 'confirm' : null))
})

watchPostEffect(() => {
  input.value?.setCustomValidity(errorMessage.value)
})

function focus(): void {
  input.value?.focus()
}

defineExpose({ focus, reset: resetDraft })
</script>

<template>
  <span class="ms-time-picker">
    <input
      ref="input"
      v-bind="attrs"
      type="text"
      inputmode="numeric"
      autocomplete="off"
      :list="listId"
      :value="draft"
      :disabled="disabled"
      :readonly="readonly"
      :placeholder="typeof attrs.placeholder === 'string' ? attrs.placeholder : 'HH:mm'"
      :aria-label="ariaLabel()"
      :aria-invalid="ariaInvalid()"
      :aria-describedby="describedBy()"
      @input="commit"
      @change="commit"
      @keydown.enter="onEnter"
      @keydown.escape="onEscapeKeydown"
      @keyup.escape="onEscapeKeyup"
    />
    <datalist :id="listId">
      <option v-for="suggestion in suggestions" :key="suggestion" :value="suggestion" />
    </datalist>
    <span v-if="errorKind" :id="errorId" class="ms-time-picker__error" role="alert">
      {{ errorMessage }}
    </span>
  </span>
</template>

<style scoped>
.ms-time-picker {
  display: inline-flex;
  flex-direction: column;
  gap: var(--ms-space-1, 4px);
  min-width: 0;
}

.ms-time-picker input {
  width: 7rem;
  min-height: 32px;
  padding: var(--ms-space-1, 4px) var(--ms-space-2, 8px);
  border: 1px solid var(--ms-border, #d0d5dd);
  border-radius: var(--ms-radius-md, 8px);
  background: var(--ms-bg-card, #fff);
  color: var(--ms-text-1, #1f2329);
}

.ms-time-picker input[aria-invalid='true'] {
  border-color: var(--ms-color-danger, #d92d20);
}

.ms-time-picker__error {
  color: var(--ms-color-danger, #d92d20);
  font-size: 12px;
}
</style>
