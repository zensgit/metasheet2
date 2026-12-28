<template>
  <th
    class="meta-field-header"
    :class="{ 'meta-field-header--sortable': sortable, 'meta-field-header--drag-over': isDragOver }"
    :style="headerStyle"
    :aria-sort="analysisOnly && sortDirection ? (sortDirection === 'asc' ? 'ascending' : 'descending') : undefined"
    :draggable="!analysisOnly"
    @click="sortable && emit('toggle-sort')"
    @dragstart="onDragStart"
    @dragover.prevent="onDragOver"
    @dragleave="isDragOver = false"
    @drop.prevent="onDrop"
  >
    <span class="meta-field-header__icon">{{ fieldTypeIcon }}</span>
    <button
      v-if="analysisOnly && sortable"
      type="button"
      class="meta-field-header__name meta-field-header__sort-button"
      :title="headerTitle"
      :data-meta-datetime-zone-hint="dateTimeHint || undefined"
      @click.stop="emit('toggle-sort')"
    >{{ field.name }}</button>
    <span
      v-else
      class="meta-field-header__name"
      :title="headerTitle"
      :data-meta-datetime-zone-hint="dateTimeHint || undefined"
    >{{ field.name }}</span>
    <span v-if="sortDirection" class="meta-field-header__sort">
      {{ sortDirection === 'asc' ? '\u25B2' : '\u25BC' }}
    </span>
    <button
      v-if="!analysisOnly"
      type="button"
      class="meta-field-header__pin"
      :class="{ 'meta-field-header__pin--on': frozen }"
      :aria-label="pinLabel"
      :title="freezeLockedHint || pinLabel"
      :disabled="!!freezeLockedHint"
      @click.stop="emit('toggle-freeze')"
      @mousedown.stop
    >&#x1F4CC;</button>
    <div
      v-if="!analysisOnly"
      class="meta-field-header__resize meta-field-header__resize--before"
      @mousedown.stop.prevent="passToColumnBefore"
    />
    <div
      v-if="!analysisOnly"
      class="meta-field-header__resize"
      @mousedown.stop.prevent="onResizeStart"
    />
  </th>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue'
import type { MetaField } from '../types'
import { useLocale } from '../../composables/useLocale'
import { metaCoreLabel } from '../utils/meta-core-labels'
import { dateTimeZoneHint } from '../utils/business-timezone'
import { dateTimeFieldTimezone, isDateTimeLikeFieldType } from '../utils/field-display'

const FIELD_ICONS: Record<string, string> = {
  string: 'Aa', longText: '\u00B6', number: '#', boolean: '\u2611', date: '\u{1F4C5}', dateTime: '\u{1F552}', select: '\u25CF', multiSelect: '\u25C9',
  link: '\u21C4', person: '\u{1F464}', lookup: '\u2197', rollup: '\u03A3', formula: 'fx', attachment: '\uD83D\uDCCE',
  currency: '\u00A4', percent: '%', rating: '\u2605', url: '\u{1F517}', email: '\u2709', phone: '\u260E', barcode: '\u25A5', qrcode: '\u25A6', location: '\u{1F4CD}',
  autoNumber: '#+', createdTime: 'CT', modifiedTime: 'MT', createdBy: 'CB', modifiedBy: 'MB', button: '\u{1F518}',
}

const props = defineProps<{
  field: MetaField
  sortDirection?: 'asc' | 'desc' | null
  sortable?: boolean
  analysisOnly?: boolean
  width?: number
  frozen?: boolean
  frozenLeft?: number | null
  // Non-empty ⇒ the pin is disabled with this reason (the view's shared settings are read-only for this member).
  freezeLockedHint?: string | null
}>()

const emit = defineEmits<{
  (e: 'toggle-sort'): void
  (e: 'resize', fieldId: string, width: number): void
  (e: 'reorder', fromFieldId: string, toFieldId: string): void
  (e: 'toggle-freeze'): void
}>()

const { isZh } = useLocale()
const pinLabel = computed(() => metaCoreLabel(props.frozen ? 'grid.unfreezeColumns' : 'grid.freezeUpToColumn', isZh.value))

const isDragOver = ref(false)

function onDragStart(e: DragEvent) {
  e.dataTransfer?.setData('text/plain', props.field.id)
  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
}

function onDragOver() {
  if (!props.analysisOnly) isDragOver.value = true
}

function onDrop(e: DragEvent) {
  isDragOver.value = false
  const fromId = e.dataTransfer?.getData('text/plain')
  if (!props.analysisOnly && fromId && fromId !== props.field.id) {
    emit('reorder', fromId, props.field.id)
  }
}

const fieldTypeIcon = computed(() => FIELD_ICONS[props.field.type] ?? '?')

// 客户反馈 2026-09-24 #4c (N6): a date-time column's cells show the BUSINESS wall clock (北京时间), not the
// browser's. Rather than a hint in every cell, the column header's tooltip says so ONCE — and only when
// the browser's clock actually differs from the business zone (a Beijing laptop sees no hint).
const dateTimeHint = computed(() =>
  isDateTimeLikeFieldType(props.field.type) ? dateTimeZoneHint(dateTimeFieldTimezone(props.field), isZh.value) : '')
const headerTitle = computed(() => (dateTimeHint.value ? `${props.field.name} · ${dateTimeHint.value}` : props.field.name))

const headerStyle = computed(() => {
  // #5863: the header row is ALWAYS sticky to the top of the grid's scroll container
  // (`.meta-grid__table-wrap`, the nearest `overflow: auto` ancestor) — not just when a
  // column is frozen. zIndex 3 sits above a frozen body cell's zIndex 2 (MetaGridTable.vue
  // cellStyle) so the header paints over body content scrolling underneath it.
  const style: Record<string, string> = {
    position: 'sticky',
    top: '0',
    zIndex: '3',
    background: 'var(--ms-bg-card, #fff)',
  }
  if (props.width) {
    style.width = `${props.width}px`
    style.minWidth = `${props.width}px`
    style.maxWidth = `${props.width}px`
  }
  // frozen header: also sticks horizontally (left), with a HIGHER zIndex than a plain sticky
  // header cell — this cell is the intersection of the frozen-left stack and the sticky-top
  // header, so it must paint over both a frozen body cell (zIndex 2) and a plain header cell
  // (zIndex 3) when they'd otherwise overlap during diagonal scroll.
  if (props.frozenLeft != null) {
    style.left = `${props.frozenLeft}px`
    style.zIndex = '4'
  }
  return style
})

const MIN_WIDTH = 60, MAX_WIDTH = 600, DEFAULT_WIDTH = 160

// This header lies over the right half of the handle before it: a drag that starts there is meant for that column.
function passToColumnBefore(e: MouseEvent) {
  const before = (e.currentTarget as HTMLElement).closest('th')?.previousElementSibling
  before?.querySelector('.meta-field-header__resize:not(.meta-field-header__resize--before)')
    ?.dispatchEvent(new MouseEvent('mousedown', { clientX: e.clientX, button: e.button, buttons: e.buttons }))
}

function onResizeStart(e: MouseEvent) {
  const startX = e.clientX
  const th = (e.currentTarget as HTMLElement).closest('th')
  // A column that was never resized has no width of its own: the table stretches it to fill the screen, so the drag
  // starts from what is on screen. A stored width, or a frozen column's default, stays the start: a table whose columns
  // all have one stretches them too, and storing the stretched number would make the column jump.
  const startWidth = props.width ?? ((!props.frozen && th?.offsetWidth) || DEFAULT_WIDTH)
  const max = Math.max(MAX_WIDTH, startWidth)
  function stop() {
    document.removeEventListener('mousemove', onMouseMove)
    document.removeEventListener('mouseup', onMouseUp)
  }
  function onMouseMove(ev: MouseEvent) {
    // The button was released where the page could not see it (another window): the drag is over.
    if (!ev.buttons) return stop()
    emit('resize', props.field.id, Math.max(MIN_WIDTH, Math.min(max, startWidth + ev.clientX - startX)))
  }
  function onMouseUp() {
    stop()
    // The browser follows the release with a click, on this header or on the next one: it is not a sort.
    const row = th?.parentElement, swallow = (click: MouseEvent) => click.stopImmediatePropagation()
    row?.addEventListener('click', swallow, { capture: true, once: true })
    setTimeout(() => row?.removeEventListener('click', swallow, true))
  }
  document.addEventListener('mousemove', onMouseMove)
  document.addEventListener('mouseup', onMouseUp)
}
</script>

<style scoped>
.meta-field-header {
  padding: 8px 12px; text-align: left; font-weight: 500; font-size: 13px;
  border-bottom: 1px solid var(--ms-border-light, #e7e8ec); background: var(--ms-bg-card, #fff); white-space: nowrap;
  user-select: none;
  /* #5863: position/top/z-index are now set inline (headerStyle, always-on sticky-top) so they
   * stay in sync with the frozen-left zIndex bump; this rule only carries the non-positioning
   * look. `position: relative` keeps the absolute resize handle anchored when headerStyle hasn't
   * applied yet (e.g. SSR/no-JS fallback). */
  position: relative;
}
.meta-field-header--sortable { cursor: pointer; }
.meta-field-header--sortable:hover { background: var(--ms-bg-page, #f5f6f8); }
.meta-field-header__icon { display: inline-block; width: 22px; text-align: center; color: #999; font-size: 12px; margin-right: 4px; }
.meta-field-header__name { overflow: hidden; text-overflow: ellipsis; }
.meta-field-header__sort-button { padding: 0; border: 0; background: none; color: inherit; font: inherit; cursor: pointer; }
.meta-field-header__sort { margin-left: 4px; font-size: 10px; color: #409eff; }
.meta-field-header__pin { border: none; background: none; cursor: pointer; padding: 0 2px; margin-left: 4px; font-size: 11px; line-height: 1; opacity: 0; transition: opacity 0.12s; vertical-align: middle; }
.meta-field-header:hover .meta-field-header__pin { opacity: 0.4; }
.meta-field-header__pin:hover { opacity: 0.85; }
.meta-field-header__pin--on { opacity: 0.9; }
.meta-field-header__pin:disabled { cursor: not-allowed; }
.meta-field-header__resize { position: absolute; top: 0; right: -4px; width: 9px; height: 100%; cursor: col-resize; z-index: 2; }
.meta-field-header__resize--before { left: 0; right: auto; width: 4px; }
/* The cell before the first column (row numbers) has no width to change. */
th:not(:has(.meta-field-header__resize)) + .meta-field-header > .meta-field-header__resize--before { display: none; }
.meta-field-header__resize:hover { background: #409eff; opacity: 0.5; }
.meta-field-header__resize::after { content: ''; position: absolute; top: 25%; left: 3px; width: 3px; height: 50%; border-left: 1px solid transparent; border-right: 1px solid transparent; }
.meta-field-header__resize--before::after { left: 0; }
.meta-field-header__resize:hover::after { border-left-color: #fff; border-right-color: #fff; }
.meta-field-header--drag-over { background: #ecf5ff; border-left: 2px solid #409eff; }
</style>
