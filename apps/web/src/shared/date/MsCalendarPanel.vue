<script setup lang="ts">
import { computed, inject, nextTick, ref, useId, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import {
  addCivilDays,
  civilIso,
  daysInCivilMonth,
  formatCivilDate,
  isWithinCivilRange,
  localTodayIso,
  monthGrid,
  parseCivilDate,
  shiftCivilMonth,
} from './calendarDate'
import { calendarDayMarksKey } from './calendarDayMarks'

const props = defineProps<{
  selected?: string
  today?: string
  min?: string
  max?: string
  nativeRangeDisabled?: boolean
}>()

const emit = defineEmits<{
  select: [iso: string]
  cancel: []
  navigate: [target: { year: number, month: number }]
}>()

const { isZh } = useLocale()
const dayMarks = inject(calendarDayMarksKey, undefined)
const root = ref<HTMLElement | null>(null)
const titleId = useId()
const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

// nativeRangeDisabled keeps the roving tab stop on a day inside min/max.
// Selection and today keep their own values. Seeding does not emit select.
function placeInRange(base: { year: number, month: number, day: number }): { year: number, month: number, day: number } {
  if (!props.nativeRangeDisabled) return base
  const value = formatCivilDate(base.year, base.month, base.day)
  if (isWithinCivilRange(value, props.min, props.max)) return base
  const minIso = props.min?.trim() ? civilIso(props.min) : null
  const maxIso = props.max?.trim() ? civilIso(props.max) : null
  if (minIso && maxIso && minIso > maxIso) return base
  if (minIso && value < minIso) return parseCivilDate(minIso) ?? base
  if (maxIso && value > maxIso) return parseCivilDate(maxIso) ?? base
  return base
}

function seed(): { year: number, month: number, cursor: string } {
  const selected = parseCivilDate(props.selected || '')
  const today = parseCivilDate(props.today || '')
  const fallback = parseCivilDate(localTodayIso()) ?? { year: 1970, month: 1, day: 1 }
  const base = selected || today || fallback
  const placed = placeInRange(base)
  return {
    year: placed.year,
    month: placed.month,
    cursor: formatCivilDate(placed.year, placed.month, placed.day),
  }
}

const seeded = seed()
const year = ref(seeded.year)
const month = ref(seeded.month)
const cursor = ref(seeded.cursor)

const todayIso = computed(() => civilIso(props.today || '') ?? localTodayIso())
const weekStartsOn = computed(() => (isZh.value ? 1 : 0) as 0 | 1)
const weekdayHeaders = computed(() => (
  isZh.value ? ['一', '二', '三', '四', '五', '六', '日'] : ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa']
))
const title = computed(() => (
  isZh.value ? `${year.value}年${month.value}月` : `${monthNames[month.value - 1]} ${year.value}`
))

const weeks = computed(() => {
  const marks = dayMarks?.value
  const cells = monthGrid(year.value, month.value, weekStartsOn.value).map((iso, index) => {
    const parsed = iso ? parseCivilDate(iso) : null
    const label = parsed
      ? (isZh.value ? `${parsed.year}年${parsed.month}月${parsed.day}日` : `${monthNames[parsed.month - 1]} ${parsed.day}, ${parsed.year}`)
      : (isZh.value ? '不可选' : 'Unavailable')
    const mark = iso ? marks?.get(iso) : undefined
    const markLabel = mark
      ? (isZh.value ? (mark === 'work' ? '班' : '休') : (mark === 'work' ? 'Work' : 'Rest'))
      : ''
    return {
      // Keep the focused button mounted until focusCursor moves focus across months.
      key: index,
      iso,
      day: parsed ? String(parsed.day) : '',
      label: markLabel ? `${label} ${markLabel}` : label,
      mark,
      markLabel,
      outside: !parsed || parsed.year !== year.value || parsed.month !== month.value,
      disabled: !iso || !isWithinCivilRange(iso, props.min, props.max),
      selected: Boolean(iso && iso === civilIso(props.selected || '')),
      today: Boolean(iso && iso === todayIso.value),
    }
  })
  return Array.from({ length: 6 }, (_, index) => cells.slice(index * 7, index * 7 + 7))
})

watch(() => props.selected, (value) => {
  const parsed = parseCivilDate(value || '')
  if (!parsed) return
  const placed = placeInRange(parsed)
  const iso = formatCivilDate(placed.year, placed.month, placed.day)
  if (props.nativeRangeDisabled && !isWithinCivilRange(iso, props.min, props.max)) return
  year.value = placed.year
  month.value = placed.month
  cursor.value = iso
})

// A later min/max change can disable the open tab stop. Move that stop onto a
// legal day. Today and selection stay put, and focus moves only when the day had it.
// Cross-month keeps the old grid until paint, so skip its enabled outside day.
watch([() => props.min, () => props.max], () => {
  if (!props.nativeRangeDisabled) return
  const current = parseCivilDate(cursor.value)
  if (!current) return
  const placed = placeInRange(current)
  const iso = formatCivilDate(placed.year, placed.month, placed.day)
  if (iso === cursor.value || !isWithinCivilRange(iso, props.min, props.max)) return
  const dayHadFocus = typeof document !== 'undefined'
    && document.activeElement === root.value?.querySelector(`[data-date="${cursor.value}"]`)
  const crossesMonth = placed.year !== year.value || placed.month !== month.value
  year.value = placed.year
  month.value = placed.month
  cursor.value = iso
  if (!dayHadFocus) return
  const nextButton = root.value?.querySelector<HTMLButtonElement>(`[data-date="${iso}"]`)
  if (nextButton && !nextButton.disabled && !crossesMonth) {
    nextButton.focus()
    return
  }
  root.value?.querySelector<HTMLButtonElement>('.ms-cal__nav button')?.focus()
  void nextTick(focusCursor)
})

function focusCursor(): void {
  root.value?.querySelector<HTMLButtonElement>(`[data-date="${cursor.value}"]`)?.focus()
}

watch(cursor, () => {
  if (root.value?.querySelector('[data-date]:focus')) void nextTick(focusCursor)
})

function shift(delta: number): void {
  const next = shiftCivilMonth(year.value, month.value, delta)
  if (!next) return
  const length = daysInCivilMonth(next.year, next.month)
  if (length < 1) return
  const current = parseCivilDate(cursor.value)
  const day = Math.min(current?.day ?? 1, length)
  const placed = placeInRange({ year: next.year, month: next.month, day })
  const iso = formatCivilDate(placed.year, placed.month, placed.day)
  if (props.nativeRangeDisabled && (!isWithinCivilRange(iso, props.min, props.max) || placed.year !== next.year || placed.month !== next.month)) return
  year.value = placed.year
  month.value = placed.month
  cursor.value = iso
  emit('navigate', next)
}

function move(delta: number): void {
  const next = addCivilDays(cursor.value, delta)
  if (!next || (props.nativeRangeDisabled && !isWithinCivilRange(next, props.min, props.max))) return
  const parsed = parseCivilDate(next)
  if (!parsed) return
  cursor.value = next
  if (parsed.year !== year.value || parsed.month !== month.value) {
    year.value = parsed.year
    month.value = parsed.month
    emit('navigate', { year: parsed.year, month: parsed.month })
  }
}

function choose(iso: string | null, disabled: boolean): void {
  if (!iso || disabled) return
  emit('select', iso)
}

function onGridKeydown(event: KeyboardEvent): void {
  const target = event.target instanceof HTMLElement ? event.target : null
  const iso = target?.getAttribute('data-date') || ''
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    emit('cancel')
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    choose(parseCivilDate(iso) ? iso : null, target?.getAttribute('aria-disabled') === 'true')
    return
  }
  const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key]
  if (delta === undefined) return
  event.preventDefault()
  if (parseCivilDate(iso) && (!props.nativeRangeDisabled || isWithinCivilRange(iso, props.min, props.max))) cursor.value = iso
  move(delta)
}

defineExpose({ focus: focusCursor })
</script>

<template>
  <div ref="root" class="ms-cal" data-ms-calendar>
    <div class="ms-cal__nav">
      <button type="button" :aria-label="isZh ? '上个月' : 'Previous month'" @click="shift(-1)">‹</button>
      <span :id="titleId" class="ms-cal__title">{{ title }}</span>
      <button type="button" :aria-label="isZh ? '下个月' : 'Next month'" @click="shift(1)">›</button>
    </div>
    <div class="ms-cal__weekdays" aria-hidden="true">
      <span v-for="label in weekdayHeaders" :key="label">{{ label }}</span>
    </div>
    <div role="grid" :aria-labelledby="titleId" @keydown="onGridKeydown">
      <div v-for="(week, weekIndex) in weeks" :key="weekIndex" class="ms-cal__week" role="row">
        <button
          v-for="cell in week"
          :key="cell.key"
          type="button"
          role="gridcell"
          class="ms-cal__day"
          :data-date="cell.iso || undefined"
          :tabindex="cell.iso === cursor ? 0 : -1"
          :aria-label="cell.label"
          :aria-selected="cell.selected ? 'true' : 'false'"
          :aria-disabled="cell.disabled ? 'true' : undefined"
          :disabled="nativeRangeDisabled ? cell.disabled : undefined"
          :aria-current="cell.today ? 'date' : undefined"
          :class="{ 'has-mark': cell.mark, 'is-outside': cell.outside, 'is-selected': cell.selected, 'is-today': cell.today, 'is-disabled': cell.disabled }"
          @click="choose(cell.iso, cell.disabled)"
        >
          {{ cell.day }}
          <span v-if="cell.mark" class="ms-cal__mark" aria-hidden="true">{{ cell.markLabel }}</span>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.ms-cal {
  display: grid;
  gap: var(--ms-space-2, 8px);
  min-width: 0;
}

.ms-cal__nav,
.ms-cal__weekdays,
.ms-cal__week {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 2px;
  align-items: center;
}

.ms-cal__nav {
  grid-template-columns: 2rem minmax(0, 1fr) 2rem;
}

.ms-cal__title,
.ms-cal__weekdays {
  color: var(--ms-text-2, #4b5563);
  font-size: 12px;
  text-align: center;
}

.ms-cal__title {
  color: var(--ms-text-1, #111827);
  font-weight: 600;
}

.ms-cal button {
  min-height: 2rem;
  padding: 0;
  border: 0;
  border-radius: var(--ms-radius-sm, 6px);
  background: transparent;
  color: var(--ms-text-1, #111827);
  font: inherit;
  cursor: pointer;
  touch-action: manipulation;
}

.ms-cal button:focus-visible {
  outline: 2px solid var(--ms-color-primary, #2563eb);
  outline-offset: 1px;
}

.ms-cal__day.has-mark {
  line-height: 1.1;
}

.ms-cal__mark {
  display: block;
  font-size: 0.625rem;
  font-weight: 600;
  pointer-events: none;
}

.ms-cal__day:not(.is-selected):not(.is-disabled) .ms-cal__mark {
  color: var(--ms-text-2, #4b5563);
}

.ms-cal__day.is-outside {
  color: var(--ms-text-3, #9ca3af);
}

.ms-cal__day.is-today {
  box-shadow: inset 0 0 0 1px var(--ms-color-primary, #2563eb);
}

.ms-cal__day.is-selected {
  background: var(--ms-color-primary, #2563eb);
  color: var(--ms-bg-card, #fff);
  box-shadow: none;
}

.ms-cal__day.is-disabled {
  color: var(--ms-text-3, #9ca3af);
  cursor: default;
}

.ms-cal__day:hover:not(.is-disabled):not(.is-selected) {
  background: var(--ms-bg-page, #f5f6f8);
}
</style>
