<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useAttrs, useId, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import {
  attendanceZoneClockChange,
  formatTimezoneOptionLabel,
  isRecognizedAttendanceTimeZone,
  parseTimezoneOffsetQuery,
  resolveAttendanceTimezoneText,
  timezoneChoiceMatchesQuery,
  type TimezoneChoice,
} from './attendanceTimezones'

defineOptions({ inheritAttrs: false })

type TimezoneGroup = {
  id: string
  label?: string
  labelEn?: string
  labelZh?: string
  options: readonly TimezoneChoice[]
}

const props = defineProps<{
  id?: string
  name?: string
  modelValue?: string
  options?: readonly TimezoneChoice[]
  groups?: readonly TimezoneGroup[]
  emptyLabel?: string
  emptyDisabled?: boolean
  tr?: (en: string, zh: string) => string
  /** Ids of the parent's own messages. They stay in front of the notes of this field. */
  ariaDescribedby?: string
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
}>()

const attrs = useAttrs()
const { isZh } = useLocale()
const open = ref(false)
const editing = ref(false)
const query = ref('')
const activeIndex = ref(0)
const highlightMoved = ref(false)
const commitMessage = ref('')
const root = ref<HTMLElement | null>(null)
const generatedId = useId()

const searchPlaceholder = computed(() => (isZh.value ? '+8、-5 或城市' : '+8, -5, or a city'))
const placeholder = computed(() => (!String(props.modelValue || '').trim() && props.emptyLabel) ? props.emptyLabel : searchPlaceholder.value)
const queryLabel = computed(() => (isZh.value ? '搜索时区' : 'Search timezones'))

const flatOptions = computed(() => {
  if (props.groups && props.groups.length > 0) {
    return props.groups.flatMap(group => group.options)
  }
  return props.options ?? []
})

const selectedChoice = computed(() => flatOptions.value.find(option => option.value === (props.modelValue || '')))
const selectedLabel = computed(() => {
  if (selectedChoice.value?.label) return selectedChoice.value.label
  const raw = String(props.modelValue || '')
  if (!raw.trim() || !isRecognizedAttendanceTimeZone(raw)) return raw
  return formatTimezoneOptionLabel(raw, new Date(), isZh.value ? 'zh' : 'en') || raw
})
const displayValue = computed(() => (editing.value ? query.value : selectedLabel.value))

function groupLabel(group: TimezoneGroup): string {
  if (group.label) return group.label
  const en = group.labelEn || group.id
  const zh = group.labelZh || en
  if (props.tr) return props.tr(en, zh)
  return isZh.value ? zh : en
}

function matches(choice: TimezoneChoice): boolean {
  return timezoneChoiceMatchesQuery(choice, query.value)
}

type VisibleGroup = { id: string; label: string; options: TimezoneChoice[] }

const visibleGroups = computed<VisibleGroup[]>(() => {
  if (props.groups && props.groups.length > 0) {
    return props.groups
      .map(group => ({
        id: group.id,
        label: groupLabel(group),
        options: group.options.filter(matches),
      }))
      .filter(group => group.options.length > 0)
  }
  const options = (props.options ?? []).filter(matches)
  return options.length > 0 ? [{ id: 'all', label: '', options: [...options] }] : []
})

const visibleOptions = computed(() => visibleGroups.value.flatMap(group => group.options))

const noteId = computed(() => `${props.id || generatedId}-clock-note`)
const messageId = computed(() => `${props.id || generatedId}-tz-message`)

const clockChange = computed(() => {
  const zone = String(props.modelValue || '').trim()
  if (!zone) return null
  return attendanceZoneClockChange(zone, new Date().getFullYear())
})

const clockNote = computed(() => {
  const change = clockChange.value
  if (!change) return ''
  const en = `Clocks change: ${change.winter} in winter, ${change.summer} in summer.`
  const zh = `有夏令时：冬季 ${change.winter}，夏季 ${change.summer}。`
  if (props.tr) return props.tr(en, zh)
  return isZh.value ? zh : en
})

function unmatchedCopy(): string {
  const en = 'No unique match. Kept the previous value.'
  const zh = '没有唯一匹配，已保留原来的值。'
  if (props.tr) return props.tr(en, zh)
  return isZh.value ? zh : en
}

const describedBy = computed(() => {
  const ids: string[] = props.ariaDescribedby ? [props.ariaDescribedby] : []
  if (commitMessage.value) ids.push(messageId.value)
  if (clockNote.value) ids.push(noteId.value)
  return ids.length > 0 ? ids.join(' ') : undefined
})

function emitValue(value: string): void {
  emit('update:modelValue', value)
}

function commitFromText(text: string, live = false): void {
  const trimmed = text.trim()
  if (!trimmed) return
  const resolved = resolveAttendanceTimezoneText(trimmed, flatOptions.value)
  if (!resolved) {
    if (!live) commitMessage.value = unmatchedCopy()
    return
  }
  if (live && resolved.kind !== 'exact') return
  commitMessage.value = ''
  emitValue(resolved.id)
}

function choose(option: TimezoneChoice): void {
  commitMessage.value = ''
  emitValue(option.value)
  editing.value = false
  query.value = ''
  open.value = false
  highlightMoved.value = false
}

function onFocus(): void {
  if (attrs.disabled) return
  editing.value = true
  query.value = ''
  open.value = true
  highlightMoved.value = false
  commitMessage.value = ''
  activeIndex.value = Math.max(0, visibleOptions.value.findIndex(option => option.value === props.modelValue))
}

function onInput(event: Event): void {
  const text = (event.target as HTMLInputElement).value
  editing.value = true
  query.value = text
  open.value = true
  activeIndex.value = 0
  highlightMoved.value = false
  commitMessage.value = ''
  commitFromText(text, true)
}

function onChange(event: Event): void {
  const text = (event.target as HTMLInputElement).value
  query.value = text
  editing.value = true
  if (!text.trim()) {
    commitMessage.value = ''
    emitValue('')
    return
  }
  commitFromText(text)
}

function onBlur(): void {
  window.setTimeout(() => {
    if (root.value?.contains(document.activeElement)) return
    if (editing.value) commitFromText(query.value)
    editing.value = false
    query.value = ''
    open.value = false
  }, 0)
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    open.value = true
    highlightMoved.value = true
    activeIndex.value = Math.min(activeIndex.value + 1, Math.max(visibleOptions.value.length - 1, 0))
    return
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault()
    open.value = true
    highlightMoved.value = true
    activeIndex.value = Math.max(activeIndex.value - 1, 0)
    return
  }
  if (event.key === 'Escape') {
    editing.value = false
    query.value = ''
    open.value = false
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    const trimmed = query.value.trim()
    const picked = open.value ? visibleOptions.value[activeIndex.value] : undefined
    const offsetQuery = parseTimezoneOffsetQuery(trimmed) !== null
    if (picked && trimmed && (highlightMoved.value || offsetQuery)) {
      choose(picked)
      return
    }
    commitFromText(query.value)
    editing.value = false
    query.value = ''
    open.value = false
    highlightMoved.value = false
  }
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

onBeforeUnmount(() => {
  if (typeof document === 'undefined') return
  document.removeEventListener('pointerdown', onDocumentPointer)
})
</script>

<template>
  <span ref="root" class="attendance-tz" data-attendance-timezone-field>
    <input
      :id="id"
      :name="name"
      class="attendance-tz__input"
      type="text"
      role="combobox"
      autocomplete="off"
      spellcheck="false"
      data-attendance-timezone-query
      :data-attendance-timezone-value="modelValue || ''"
      :value="displayValue"
      :placeholder="placeholder"
      :aria-label="queryLabel"
      :aria-expanded="open ? 'true' : 'false'"
      aria-autocomplete="list"
      v-bind="attrs"
      :aria-describedby="describedBy"
      @focus="onFocus"
      @input="onInput"
      @change="onChange"
      @blur="onBlur"
      @keydown="onKeydown"
    />
    <span
      v-if="commitMessage"
      :id="messageId"
      class="attendance-tz__note"
      data-attendance-timezone-unmatched
    >{{ commitMessage }}</span>
    <span
      v-if="clockNote"
      :id="noteId"
      class="attendance-tz__note"
      data-attendance-timezone-clock-note
    >{{ clockNote }}</span>
    <ul v-if="open" class="attendance-tz__menu" role="listbox" data-attendance-timezone-menu>
      <template v-for="group in visibleGroups" :key="group.id">
        <li v-if="group.label" class="attendance-tz__group" data-attendance-timezone-group>{{ group.label }}</li>
        <li v-for="option in group.options" :key="`${group.id}-${option.value}`">
          <button
            type="button"
            class="attendance-tz__option"
            role="option"
            data-attendance-timezone-option
            :data-value="option.value"
            :class="{ 'is-active': option.value === modelValue }"
            :aria-selected="option.value === modelValue ? 'true' : 'false'"
            @mousedown.prevent
            @click="choose(option)"
          >
            {{ option.label }}
          </button>
        </li>
      </template>
      <li v-if="query.trim() && visibleOptions.length === 0" class="attendance-tz__empty" data-attendance-search-empty>
        {{ props.tr ? props.tr('No matches', '搜索不到') : (isZh ? '搜索不到' : 'No matches') }}
      </li>
    </ul>
  </span>
</template>

<style scoped>
.attendance-tz {
  position: relative;
  display: block;
  width: 100%;
  min-width: 0;
}

.attendance-tz__input {
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
  padding: 6px 10px;
  border: 1px solid var(--ms-border, #d0d0d0);
  border-radius: 6px;
  background: #fff;
  color: inherit;
  font: inherit;
}

.attendance-tz__menu {
  position: absolute;
  z-index: 30;
  top: calc(100% + 4px);
  left: 0;
  right: 0;
  max-height: 240px;
  margin: 0;
  padding: 4px;
  overflow: auto;
  list-style: none;
  border: 1px solid var(--ms-border, #d0d5dd);
  border-radius: 8px;
  background: #fff;
  box-shadow: 0 8px 24px rgba(16, 24, 40, 0.12);
}

.attendance-tz__group {
  padding: 6px 8px 2px;
  color: #667085;
  font-size: 12px;
}

.attendance-tz__option {
  width: 100%;
  padding: 6px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.attendance-tz__option:hover,
.attendance-tz__option.is-active {
  background: #eff4ff;
}

.attendance-tz__empty {
  padding: 6px 8px;
  color: #667085;
  font-size: 12px;
}

.attendance-tz__note {
  display: block;
  margin: 0;
  padding: 0;
  color: #667085;
  font-size: 12px;
  line-height: 16px;
}
</style>
