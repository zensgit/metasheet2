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

function seed(): { year: number, month: number, cursor: string } {
  const selected = parseCivilDate(props.selected || '')
  const today = parseCivilDate(props.today || '')
  const fallback = parseCivilDate(localTodayIso()) ?? { year: 1970, month: 1, day: 1 }
  const base = selected || today || fallback
  return {
    year: base.year,
    month: base.month,
    cursor: formatCivilDate(base.year, base.month, base.day),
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
  const cells = monthGrid(year.value, month.value, weekStartsOn.value).map((iso, index) => {
    const parsed = iso ? parseCivilDate(iso) : null
    const label = parsed
      ? (isZh.value ? `${parsed.year}年${parsed.month}月${parsed.day}日` : `${monthNames[parsed.month - 1]} ${parsed.day}, ${parsed.year}`)
      : (isZh.value ? '不可选' : 'Unavailable')
    const mark = iso ? dayMarks?.value.get(iso) : undefined
    const markLabel = mark
      ? (isZh.value ? (mark === 'work' ? '班' : '休') : (mark === 'work' ? 'Work' : 'Rest'))
      : ''
    return {
      key: iso ?? `empty-${index}`,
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
  year.value = parsed.year
  month.value = parsed.month
  cursor.value = formatCivilDate(parsed.year, parsed.month, parsed.day)
})

function focusCursor(): void {
  root.value?.querySelector<HTMLButtonElement>(`[data-date="${cursor.value}"]`)?.focus()
}

function shift(delta: number): void {
  const next = shiftCivilMonth(year.value, month.value, delta)
  if (!next) return
  const length = daysInCivilMonth(next.year, next.month)
  if (length < 1) return
  const current = parseCivilDate(cursor.value)
  const day = Math.min(current?.day ?? 1, length)
  year.value = next.year
  month.value = next.month
  cursor.value = formatCivilDate(next.year, next.month, day)
  emit('navigate', next)
}

function move(delta: number): void {
  const next = addCivilDays(cursor.value, delta)
  if (!next) return
  const parsed = parseCivilDate(next)
  if (!parsed) return
  cursor.value = next
  if (parsed.year !== year.value || parsed.month !== month.value) {
    year.value = parsed.year
    month.value = parsed.month
    emit('navigate', { year: parsed.year, month: parsed.month })
  }
  void nextTick(focusCursor)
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
  if (parseCivilDate(iso)) cursor.value = iso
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
