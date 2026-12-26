<template>
  <div class="meta-timeline" role="region" :aria-label="viewRenderLabel('timeline.viewAria', isZh)">
    <div v-if="loading" class="meta-timeline__loading">{{ viewRenderLabel('common.loading', isZh) }}</div>
    <template v-else>
      <div class="meta-timeline__config">
        <label class="meta-timeline__config-label">
          {{ viewRenderLabel('timeline.startDate', isZh) }}
          <select class="meta-timeline__config-select" :disabled="settingsLocked" :title="settingsLockedTitle" :value="startFieldId" @change="onStartFieldChange">
            <option value="">{{ viewRenderLabel('common.chooseField', isZh) }}</option>
            <option v-for="f in dateFields" :key="f.id" :value="f.id">{{ f.name }}</option>
          </select>
        </label>
        <label class="meta-timeline__config-label">
          {{ viewRenderLabel('timeline.endDate', isZh) }}
          <select class="meta-timeline__config-select" :disabled="settingsLocked" :title="settingsLockedTitle" :value="endFieldId" @change="onEndFieldChange">
            <option value="">{{ viewRenderLabel('common.chooseField', isZh) }}</option>
            <option v-for="f in dateFields" :key="f.id" :value="f.id">{{ f.name }}</option>
          </select>
        </label>
        <label class="meta-timeline__config-label">
          {{ managerLabel('view.labelField', isZh) }}
          <select class="meta-timeline__config-select" :disabled="settingsLocked" :title="settingsLockedTitle" :value="labelFieldId" @change="onLabelFieldChange">
            <option value="">{{ viewRenderLabel('common.auto', isZh) }}</option>
            <option v-for="f in labelFields" :key="f.id" :value="f.id">{{ f.name }}</option>
          </select>
          <span class="meta-timeline__config-hint">
            {{ labelFieldHint }}
          </span>
        </label>
        <label class="meta-timeline__config-label">
          {{ managerLabel('view.zoom', isZh) }}
          <select class="meta-timeline__config-select" :value="zoom" @change="onZoomChange">
            <option value="day">{{ viewZoomLabel('day', isZh) }}</option>
            <option value="week">{{ viewZoomLabel('week', isZh) }}</option>
            <option value="month">{{ viewZoomLabel('month', isZh) }}</option>
          </select>
          <span class="meta-timeline__config-hint">
            {{ viewRenderLabel('timeline.axisZoomHint', isZh) }}
          </span>
        </label>
        <MtButton v-if="canCreate" variant="plain" class="meta-timeline__create-btn" @click="onQuickCreate">{{ viewRenderLabel('common.addRecord', isZh) }}</MtButton>
      </div>

      <div v-if="!startFieldId || !endFieldId" class="meta-timeline__placeholder">
        {{ settingsLocked ? viewSettingsLockedHint : viewRenderLabel('timeline.selectStartEnd', isZh) }}
        <MtButton v-if="canCreate" variant="plain" class="meta-timeline__placeholder-action" @click="onQuickCreate">{{ viewRenderLabel('common.createRecord', isZh) }}</MtButton>
      </div>

      <template v-else>
        <div class="meta-timeline__header">
          <div class="meta-timeline__label-col">
            <span>{{ viewRenderLabel('timeline.record', isZh) }}</span>
            <span class="meta-timeline__header-meta">
              {{ labelFieldSummary }}
            </span>
          </div>
          <div class="meta-timeline__axis">
            <span class="meta-timeline__zoom-badge">{{ managerLabel('view.zoom', isZh) }}: {{ zoomLabel }}</span>
            <span v-for="tick in axisTicks" :key="tick.key" class="meta-timeline__tick" :style="{ left: tick.left + '%' }">
              {{ tick.label }}
            </span>
          </div>
        </div>

        <div
          v-for="item in scheduledRows"
          :key="item.record.id"
          class="meta-timeline__row"
          :class="{ 'meta-timeline__row--selected': item.record.id === selectedRecordId, 'meta-timeline__row--dragging': item.record.id === draggingRecordId }"
          tabindex="0"
          role="button"
          :aria-label="displayLabel(item.record)"
          @click="onSelect(item.record.id)"
          @keydown.enter="onSelect(item.record.id)"
        >
          <div class="meta-timeline__label-col" :class="{ 'meta-timeline__label-col--attachment': isAttachmentLabel }">
            <div class="meta-timeline__label-copy">
              <MetaAttachmentList
                v-if="isAttachmentLabel && displayField"
                :attachments="attachmentItems(item.record, displayField)"
                variant="compact"
                :empty-label="metaCoreLabel('cell.noAttachments', isZh)"
              />
              <template v-else>{{ displayLabel(item.record) }}</template>
            </div>
            <div v-if="canComment" class="meta-timeline__label-actions">
              <button
                type="button"
                class="meta-timeline__comment-btn"
                :class="rowCommentButtonClass(item.record.id)"
                :aria-label="openRecordCommentsAria(displayLabel(item.record), isZh)"
                @click.stop="emit('open-comments', item.record.id)"
                @keydown="onRowCommentKeydown($event, item.record.id)"
              >
                <MetaCommentActionChip :label="commentsChipLabel" :state="rowCommentAffordance(item.record.id)" />
              </button>
              <button
                v-if="displayField"
                type="button"
                class="meta-timeline__field-comment-btn"
                :class="fieldCommentButtonClass(item.record.id)"
                :aria-label="openFieldCommentsAria(displayField.name, isZh)"
                @click.stop="emit('open-field-comments', { recordId: item.record.id, fieldId: displayField.id })"
                @keydown="onFieldCommentKeydown($event, item.record.id, displayField.id)"
              >
                <MetaCommentAffordance :state="fieldCommentAffordance(item.record.id)" />
              </button>
            </div>
          </div>
          <div class="meta-timeline__bar-area" @dragover.prevent="onDragOver(item.record.id)" @drop="onDrop(item, $event)">
            <div
              class="meta-timeline__bar"
              :class="{ 'meta-timeline__bar--draggable': canEdit }"
              :style="{ left: item.barLeft + '%', width: item.barWidth + '%' }"
              :title="`${item.startDate} → ${item.endDate}`"
              :draggable="canEdit"
              @dragstart="onDragStart(item, $event)"
              @dragend="onDragEnd"
            ></div>
          </div>
        </div>

        <div v-if="unscheduledRows.length" class="meta-timeline__unscheduled">
          <div class="meta-timeline__unscheduled-header">{{ unscheduledCount(unscheduledRows.length, isZh) }}</div>
          <div
            v-for="row in unscheduledRows"
            :key="row.id"
            class="meta-timeline__unscheduled-row"
            :class="{ 'meta-timeline__unscheduled-row--attachment': isAttachmentLabel }"
            tabindex="0"
            role="button"
            :aria-label="displayLabel(row)"
            @click="onSelect(row.id)"
            @keydown.enter="onSelect(row.id)"
          >
            <div class="meta-timeline__label-copy">
              <MetaAttachmentList
                v-if="isAttachmentLabel && displayField"
                :attachments="attachmentItems(row, displayField)"
                variant="compact"
                :empty-label="metaCoreLabel('cell.noAttachments', isZh)"
              />
              <template v-else>{{ displayLabel(row) }}</template>
            </div>
            <div v-if="canComment" class="meta-timeline__label-actions">
              <button
                type="button"
                class="meta-timeline__comment-btn"
                :class="rowCommentButtonClass(row.id)"
                :aria-label="openRecordCommentsAria(displayLabel(row), isZh)"
                @click.stop="emit('open-comments', row.id)"
                @keydown="onRowCommentKeydown($event, row.id)"
              >
                <MetaCommentActionChip :label="commentsChipLabel" :state="rowCommentAffordance(row.id)" />
              </button>
              <button
                v-if="displayField"
                type="button"
                class="meta-timeline__field-comment-btn"
                :class="fieldCommentButtonClass(row.id)"
                :aria-label="openFieldCommentsAria(displayField.name, isZh)"
                @click.stop="emit('open-field-comments', { recordId: row.id, fieldId: displayField.id })"
                @keydown="onFieldCommentKeydown($event, row.id, displayField.id)"
              >
                <MetaCommentAffordance :state="fieldCommentAffordance(row.id)" />
              </button>
            </div>
          </div>
        </div>

        <div v-if="!scheduledRows.length && !unscheduledRows.length" class="meta-timeline__empty">
          {{ viewRenderLabel('common.noRecordsFound', isZh) }}
          <MtButton v-if="canCreate" variant="plain" class="meta-timeline__placeholder-action" @click="onQuickCreate">{{ viewRenderLabel('common.createFirstRecord', isZh) }}</MtButton>
        </div>
      </template>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import type { LinkedRecordSummary, MetaAttachment, MetaField, MetaRecord, MetaTimelineViewConfig, MultitableCommentPresenceSummary, PersonSummary } from '../types'
import { resolveTimelineViewConfig } from '../utils/view-config'
import { formatFieldDisplay, viewDateOnlyDayUtcMs, viewDayZone, viewTodayKey } from '../utils/field-display'
import { dateTimeValueToUtcMs, dayKeyInZone } from '../utils/business-timezone'
import { useLocale } from '../../composables/useLocale'
import { useViewConfigDraftGuard } from '../composables/useViewConfigDraftGuard'
import MetaAttachmentList from './MetaAttachmentList.vue'
import MetaCommentActionChip from './MetaCommentActionChip.vue'
import MetaCommentAffordance from './MetaCommentAffordance.vue'
import { MtButton } from '../ui'
import {
  handleCommentAffordanceKeydown,
  resolveCommentAffordanceStateClass,
  resolveFieldCommentAffordance,
  resolveRecordCommentAffordance,
} from '../utils/comment-affordance'
import { commentLabel } from '../utils/meta-comment-labels'
import { metaCoreLabel } from '../utils/meta-core-labels'
import { managerLabel } from '../utils/meta-manager-labels'
import {
  openFieldCommentsAria,
  openRecordCommentsAria,
  timelineAutoUsesFieldHint,
  timelineLabelSummary,
  unscheduledCount,
  viewRenderLabel,
  viewZoomLabel,
} from '../utils/meta-view-render-labels'

const props = defineProps<{
  rows: MetaRecord[]
  fields: MetaField[]
  loading: boolean
  canCreate?: boolean
  canEdit?: boolean
  canComment?: boolean
  viewConfig?: Record<string, unknown> | null
  linkSummaries?: Record<string, Record<string, LinkedRecordSummary[]>>
  personSummaries?: Record<string, Record<string, PersonSummary[]>>
  attachmentSummaries?: Record<string, Record<string, MetaAttachment[]>>
  commentPresence?: Record<string, MultitableCommentPresenceSummary | undefined>
  // The active view's id, the count of its settings writes that were refused or failed, and (non-empty) the reason this
  // member may not change its shared settings — see useViewConfigDraftGuard.
  viewId?: string | null
  viewConfigRefusals?: number
  viewSettingsLockedHint?: string | null
}>()

const emit = defineEmits<{
  (e: 'select-record', recordId: string): void
  (e: 'open-comments', recordId: string): void
  (e: 'open-field-comments', payload: { recordId: string; fieldId: string }): void
  (e: 'create-record', data: Record<string, unknown>): void
  (e: 'update-view-config', input: { configPatch: Record<string, unknown> }): void
  (e: 'patch-dates', payload: {
    recordId: string
    version: number
    startFieldId: string
    endFieldId: string
    startValue: string
    endValue: string
  }): void
}>()

const startFieldId = ref('')
const endFieldId = ref('')
const labelFieldId = ref('')
const zoom = ref<'day' | 'week' | 'month'>('week')
const pendingConfigKey = ref<string | null>(null)
// Zoom picked by a member who may not change the view's settings: kept for this view, never sent.
const localZoom = ref<'day' | 'week' | 'month' | null>(null)
const selectedRecordId = ref<string | null>(null)
const draggingRecordId = ref<string | null>(null)
const dragState = ref<{
  recordId: string
  version: number
  startMs: number
  endMs: number
} | null>(null)
const { isZh } = useLocale()
const commentsChipLabel = computed(() => commentLabel('comment.title', isZh.value))

const timelineConfig = computed<Required<MetaTimelineViewConfig>>(() =>
  resolveTimelineViewConfig(props.fields, props.viewConfig),
)

function normalizeTimelineConfig(config?: Partial<Required<MetaTimelineViewConfig>>) {
  return {
    startFieldId: config?.startFieldId ?? null,
    endFieldId: config?.endFieldId ?? null,
    labelFieldId: config?.labelFieldId ?? null,
    zoom: (config?.zoom ?? 'week') as 'day' | 'week' | 'month',
  }
}

function showTimelineConfig(normalized: ReturnType<typeof normalizeTimelineConfig>) {
  startFieldId.value = normalized.startFieldId ?? ''
  endFieldId.value = normalized.endFieldId ?? ''
  labelFieldId.value = normalized.labelFieldId ?? ''
  zoom.value = localZoom.value ?? normalized.zoom
}

watch(
  timelineConfig,
  (config) => {
    const normalized = normalizeTimelineConfig(config)
    const configKey = JSON.stringify(normalized)
    if (pendingConfigKey.value && pendingConfigKey.value !== configKey) return
    showTimelineConfig(normalized)
    if (pendingConfigKey.value === configKey) pendingConfigKey.value = null
  },
  { immediate: true },
)
const { settingsLocked, settingsLockedTitle } = useViewConfigDraftGuard(props, (viewChanged) => {
  pendingConfigKey.value = null
  if (viewChanged) localZoom.value = null
  onDragEnd()
  showTimelineConfig(normalizeTimelineConfig(timelineConfig.value))
})

const dateFields = computed(() => props.fields.filter((f) => f.type === 'date' || f.type === 'dateTime'))
// 客户反馈 2026-09-24 #4c follow-up: a date-time start / end field is put onto days in its field / business
// timezone (the day its cell shows). #6181: a `date` field is put on the day ITS cell shows (a day as written
// keeps it; a stored instant takes its business-timezone day), placed at UTC midnight of that day
// (viewDateOnlyDayUtcMs) — so the UTC-midnight day math below reads that day, not the UTC day of the instant.
const startDayField = computed(() => props.fields.find((f) => f.id === startFieldId.value))
const endDayField = computed(() => props.fields.find((f) => f.id === endFieldId.value))
const startDayZone = computed(() => viewDayZone(startDayField.value))
const endDayZone = computed(() => viewDayZone(endDayField.value))
const labelFields = computed(() => props.fields)

const displayField = computed(() =>
  props.fields.find((field) => field.id === labelFieldId.value)
    ?? props.fields.find((f) => f.type === 'string')
    ?? props.fields[0]
    ?? null,
)
const isAttachmentLabel = computed(() => displayField.value?.type === 'attachment')

const zoomLabel = computed(() => {
  return viewZoomLabel(zoom.value, isZh.value)
})

const labelFieldSummary = computed(() => {
  if (!labelFieldId.value) return timelineLabelSummary('auto', null, isZh.value)
  const field = props.fields.find((item) => item.id === labelFieldId.value)
  return field ? timelineLabelSummary('field', field.name, isZh.value) : timelineLabelSummary('custom', null, isZh.value)
})

const labelFieldHint = computed(() => {
  if (!labelFieldId.value) {
    const field = displayField.value
    return field ? timelineAutoUsesFieldHint(field.name, isZh.value) : viewRenderLabel('timeline.autoRecordIdHint', isZh.value)
  }
  return viewRenderLabel('timeline.labelFieldHint', isZh.value)
})

function rowCommentAffordance(recordId: string) {
  return resolveRecordCommentAffordance(props.commentPresence?.[recordId])
}

function fieldCommentAffordance(recordId: string) {
  if (!displayField.value) return resolveFieldCommentAffordance(null, '')
  return resolveFieldCommentAffordance(props.commentPresence?.[recordId], displayField.value.id)
}

function rowCommentButtonClass(recordId: string): string {
  return resolveCommentAffordanceStateClass('meta-timeline__comment-btn', rowCommentAffordance(recordId))
}

function fieldCommentButtonClass(recordId: string): string {
  return resolveCommentAffordanceStateClass('meta-timeline__field-comment-btn', fieldCommentAffordance(recordId))
}

function onRowCommentKeydown(event: KeyboardEvent, recordId: string) {
  handleCommentAffordanceKeydown(event, () => emit('open-comments', recordId))
}

function onFieldCommentKeydown(event: KeyboardEvent, recordId: string, fieldId: string) {
  handleCommentAffordanceKeydown(event, () => emit('open-field-comments', { recordId, fieldId }))
}

function displayLabel(record: MetaRecord): string {
  if (!displayField.value) return record.id
  const label = formatFieldDisplay({
    field: displayField.value,
    value: record.data[displayField.value.id],
    linkSummaries: props.linkSummaries?.[record.id]?.[displayField.value.id],
    personSummaries: displayField.value.type === 'createdBy' || displayField.value.type === 'modifiedBy'
      ? props.personSummaries?.[record.id]?.[displayField.value.id]
      : undefined,
    attachmentSummaries: props.attachmentSummaries?.[record.id]?.[displayField.value.id],
    isZh: isZh.value,
  })
  return label === '—' ? record.id : label
}

function attachmentIds(record: MetaRecord, field: MetaField): string[] {
  const rawValue = record.data[field.id]
  if (Array.isArray(rawValue)) return rawValue.map(String)
  if (rawValue) return [String(rawValue)]
  return []
}

function attachmentItems(record: MetaRecord, field: MetaField): MetaAttachment[] {
  const summaryById = new Map((props.attachmentSummaries?.[record.id]?.[field.id] ?? []).map((attachment) => [attachment.id, attachment]))
  return attachmentIds(record, field).map((id) => summaryById.get(id) ?? ({
    id,
    filename: id,
    mimeType: 'application/octet-stream',
    size: 0,
    url: '',
    thumbnailUrl: null,
    uploadedAt: '',
  }))
}

function parseDate(val: unknown, zone: string | null = null, field?: MetaField): Date | null {
  if (!val) return null
  // A date-time value is read in its zone (a zone-less legacy string is a business wall clock, never a
  // browser-local read); text the grammar cannot read falls back to the old parse rather than vanishing.
  const zonedMs = zone ? dateTimeValueToUtcMs(val, zone) : null
  if (zonedMs !== null) return new Date(zonedMs)
  const dayMs = viewDateOnlyDayUtcMs(field, val)
  if (dayMs !== null) return new Date(dayMs)
  const d = new Date(String(val))
  return isNaN(d.getTime()) ? null : d
}

function parseStart(row: MetaRecord): Date | null {
  return parseDate(row.data[startFieldId.value], startDayZone.value, startDayField.value)
}

function parseEnd(row: MetaRecord): Date | null {
  return parseDate(row.data[endFieldId.value], endDayZone.value, endDayField.value)
}

/**
 * `YYYY-MM-DD` of an axis position: the business day for a date-time field; otherwise the UTC day — for a `date`
 * field that is the day its cell shows, because its bars sit at UTC midnight of that day (viewDateOnlyDayUtcMs).
 */
function dayKeyOf(date: Date, zone: string | null): string {
  return zone ? dayKeyInZone(date.getTime(), zone) : date.toISOString().slice(0, 10)
}

function emitConfigUpdate(next: Partial<Required<MetaTimelineViewConfig>>) {
  if (settingsLocked.value) return showTimelineConfig(normalizeTimelineConfig(timelineConfig.value))
  const normalized = normalizeTimelineConfig({
    startFieldId: startFieldId.value || null,
    endFieldId: endFieldId.value || null,
    labelFieldId: labelFieldId.value || null,
    zoom: zoom.value,
    ...next,
  })
  pendingConfigKey.value = JSON.stringify(normalized)
  emit('update-view-config', {
    configPatch: normalized,
  })
}

function onStartFieldChange(event: Event) {
  const nextStartFieldId = ((event.target as HTMLSelectElement).value || null)
  startFieldId.value = nextStartFieldId ?? ''
  emitConfigUpdate({ startFieldId: nextStartFieldId })
}

function onEndFieldChange(event: Event) {
  const nextEndFieldId = ((event.target as HTMLSelectElement).value || null)
  endFieldId.value = nextEndFieldId ?? ''
  emitConfigUpdate({ endFieldId: nextEndFieldId })
}

function onLabelFieldChange(event: Event) {
  const nextLabelFieldId = ((event.target as HTMLSelectElement).value || null)
  labelFieldId.value = nextLabelFieldId ?? ''
  emitConfigUpdate({ labelFieldId: nextLabelFieldId })
}

function onZoomChange(event: Event) {
  const nextZoom = (event.target as HTMLSelectElement).value as 'day' | 'week' | 'month'
  zoom.value = nextZoom
  localZoom.value = settingsLocked.value ? nextZoom : null
  emitConfigUpdate({ zoom: nextZoom })
}

function onQuickCreate() {
  // Seeded with the view's "today" (viewTodayKey): a date-time field with today in its zone (read back as that
  // day's 00:00 there), a `date` field with the business today. The old seed took local midnight's UTC date —
  // the PREVIOUS day on any UTC+ browser (a Beijing laptop created yesterday's record).
  const data: Record<string, unknown> = {}
  const startField = props.fields.find((f) => f.id === startFieldId.value)
  const endField = props.fields.find((f) => f.id === endFieldId.value)
  if (startFieldId.value) data[startFieldId.value] = viewTodayKey(startField)
  if (endFieldId.value) data[endFieldId.value] = viewTodayKey(endField)
  emit('create-record', data)
}

interface ScheduledItem {
  record: MetaRecord
  startDate: string
  endDate: string
  barLeft: number
  barWidth: number
}

const timeRange = computed(() => {
  let minDate = Infinity
  let maxDate = -Infinity
  for (const row of props.rows) {
    const s = parseStart(row)
    const e = parseEnd(row)
    if (s) { minDate = Math.min(minDate, s.getTime()); maxDate = Math.max(maxDate, s.getTime()) }
    if (e) { minDate = Math.min(minDate, e.getTime()); maxDate = Math.max(maxDate, e.getTime()) }
  }
  if (minDate === Infinity) return { min: Date.now(), max: Date.now() + 86400000 * 30 }
  const pad = (maxDate - minDate) * 0.05 || 86400000
  return { min: minDate - pad, max: maxDate + pad }
})

const scheduledRows = computed<ScheduledItem[]>(() => {
  if (!startFieldId.value || !endFieldId.value) return []
  const { min, max } = timeRange.value
  const range = max - min || 1
  return props.rows
    .filter((row) => parseStart(row) && parseEnd(row))
    .map((record) => {
      const s = parseStart(record)!
      const e = parseEnd(record)!
      const barLeft = ((s.getTime() - min) / range) * 100
      const barWidth = Math.max(1, ((e.getTime() - s.getTime()) / range) * 100)
      return {
        record,
        startDate: dayKeyOf(s, startDayZone.value),
        endDate: dayKeyOf(e, endDayZone.value),
        barLeft: Math.max(0, barLeft),
        barWidth: Math.min(100 - Math.max(0, barLeft), barWidth),
      }
    })
})

const unscheduledRows = computed(() => {
  if (!startFieldId.value || !endFieldId.value) return []
  return props.rows.filter(
    (row) => !parseStart(row) || !parseEnd(row),
  )
})

const axisTicks = computed(() => {
  const { min, max } = timeRange.value
  const range = max - min || 1
  const ticks: Array<{ key: string; label: string; left: number }> = []
  const zoomMs = zoom.value === 'day' ? 86400000 : zoom.value === 'week' ? 86400000 * 7 : 86400000 * 30
  // A date-time axis labels its ticks with the business day the bars are placed on; a `date` axis keeps the
  // existing labels.
  const tickZone = startDayZone.value ?? undefined
  let t = min
  while (t <= max) {
    const d = new Date(t)
    const label = zoom.value === 'month'
      ? d.toLocaleDateString(undefined, { month: 'short', year: '2-digit', timeZone: tickZone })
      : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: tickZone })
    ticks.push({
      key: String(t),
      label,
      left: ((t - min) / range) * 100,
    })
    t += zoomMs
  }
  return ticks
})

function onSelect(recordId: string) {
  selectedRecordId.value = recordId
  emit('select-record', recordId)
}

function snapToIsoDate(timestamp: number, zone: string | null = null): string {
  // The day the drop lands on, in the SAME frame the bars are placed in (dayKeyOf): a date-time field's zone
  // day (written as that day, read back as its 00:00 there); for a `date` field the UTC day — its bars sit at
  // UTC midnight of the day its cell shows (#6181). The old `setHours(0)` + UTC date wrote the PREVIOUS day on
  // UTC+ browsers.
  return dayKeyOf(new Date(timestamp), zone)
}

function onDragStart(item: ScheduledItem, event: DragEvent) {
  if (!props.canEdit) {
    event.preventDefault()
    return
  }
  draggingRecordId.value = item.record.id
  dragState.value = {
    recordId: item.record.id,
    version: item.record.version,
    startMs: new Date(`${item.startDate}T00:00:00`).getTime(),
    endMs: new Date(`${item.endDate}T00:00:00`).getTime(),
  }
  event.dataTransfer?.setData('text/plain', item.record.id)
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
}

function onDragOver(recordId: string) {
  if (!props.canEdit || !dragState.value) return
  draggingRecordId.value = recordId
}

function onDrop(item: ScheduledItem, event: DragEvent) {
  if (!props.canEdit || !dragState.value || !startFieldId.value || !endFieldId.value) return
  const barArea = event.currentTarget as HTMLDivElement | null
  if (!barArea) return
  const rect = barArea.getBoundingClientRect()
  if (rect.width <= 0) return
  const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
  const { min, max } = timeRange.value
  const range = max - min || 1
  const nextStartMs = min + ratio * range
  const durationMs = Math.max(0, dragState.value.endMs - dragState.value.startMs)
  emit('patch-dates', {
    recordId: dragState.value.recordId,
    version: dragState.value.version,
    startFieldId: startFieldId.value,
    endFieldId: endFieldId.value,
    startValue: snapToIsoDate(nextStartMs, startDayZone.value),
    endValue: snapToIsoDate(nextStartMs + durationMs, endDayZone.value),
  })
  onDragEnd()
}

function onDragEnd() {
  draggingRecordId.value = null
  dragState.value = null
}
</script>

<style scoped>
.meta-timeline { display: flex; flex-direction: column; flex: 1; min-height: 0; overflow: auto; padding: 8px; }
.meta-timeline__loading { text-align: center; padding: 32px; color: #999; }
.meta-timeline__config { display: flex; gap: 16px; padding: 8px 0 12px; flex-wrap: wrap; }
.meta-timeline__config-label { display: flex; flex-direction: column; gap: 2px; font-size: 12px; color: #666; }
.meta-timeline__config-select { padding: 4px 8px; border: 1px solid #ddd; border-radius: 4px; font-size: 12px; }
.meta-timeline__config-hint { font-size: 11px; color: #999; line-height: 1.3; max-width: 200px; }
/* .meta-timeline__create-btn: now <MtButton variant="plain"> (token-styled); bespoke soft-tinted
   hardcoded CSS removed (UI-P2-1c T2). Class kept on the element only for selector stability. */
.meta-timeline__create-btn { align-self: flex-end; }
.meta-timeline__placeholder { text-align: center; padding: 32px; color: #999; font-size: 13px; display: flex; flex-direction: column; align-items: center; gap: 12px; }
/* .meta-timeline__placeholder-action: now <MtButton variant="plain"> (token-styled); bespoke
   soft-tinted hardcoded CSS removed (UI-P2-1c T2). Class kept on both elements only for selector
   stability. */
.meta-timeline__header { display: flex; align-items: flex-end; border-bottom: 1px solid #e5e7eb; padding-bottom: 4px; height: 40px; }
.meta-timeline__label-col { width: 180px; min-width: 180px; font-size: 12px; font-weight: 600; color: #666; padding: 0 8px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.meta-timeline__label-col--attachment { white-space: normal; overflow: visible; text-overflow: initial; }
.meta-timeline__label-copy { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; }
.meta-timeline__label-actions { display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0; }
.meta-timeline__comment-btn { display: inline-flex; align-items: center; justify-content: center; min-height: 28px; padding: 2px 8px; border: 1px solid #d8e1ee; border-radius: 999px; background: #fff; cursor: pointer; color: #64748b; }
.meta-timeline__comment-btn:hover { border-color: #93c5fd; background: #eff6ff; color: #2563eb; }
.meta-timeline__comment-btn--active { border-color: var(--ms-color-comment-active-border); background: var(--ms-color-comment-active-bg); color: var(--ms-color-comment-active-text); }
.meta-timeline__comment-btn--idle { border-color: #d8e1ee; background: #fff; color: #64748b; }
.meta-timeline__field-comment-btn { display: inline-flex; align-items: center; justify-content: center; min-width: 24px; height: 22px; padding: 0 5px; border: 1px solid #d8e1ee; border-radius: 999px; background: #fff; cursor: pointer; color: #64748b; }
.meta-timeline__field-comment-btn:hover { border-color: #93c5fd; background: #eff6ff; color: #2563eb; }
.meta-timeline__field-comment-btn--active { border-color: var(--ms-color-comment-active-border); background: var(--ms-color-comment-active-bg); color: var(--ms-color-comment-active-text); }
.meta-timeline__field-comment-btn--idle { border-color: #d8e1ee; background: #fff; color: #64748b; }
.meta-timeline__label-col--attachment :deep(.meta-attachment-list__items) { gap: 4px; }
.meta-timeline__label-col--attachment :deep(.meta-attachment-list__card) { border-color: #bfdbfe; background: #fff; }
.meta-timeline__header-meta { font-size: 10px; font-weight: 400; color: #94a3b8; }
.meta-timeline__axis { flex: 1; position: relative; height: 28px; }
.meta-timeline__zoom-badge { position: absolute; right: 0; top: -2px; font-size: 10px; color: #64748b; }
.meta-timeline__tick { position: absolute; font-size: 10px; color: #999; transform: translateX(-50%); white-space: nowrap; top: 12px; }
.meta-timeline__row { display: flex; align-items: center; min-height: 36px; padding: 4px 0; border-bottom: 1px solid #f0f0f0; cursor: pointer; outline: none; }
.meta-timeline__row:hover { background: #f5f7fa; }
.meta-timeline__row--selected { background: #ecf5ff; }
.meta-timeline__row--dragging { opacity: 0.72; }
.meta-timeline__row:focus-visible { outline: 2px solid #409eff; outline-offset: -2px; }
.meta-timeline__bar-area { flex: 1; position: relative; height: 24px; }
.meta-timeline__bar { position: absolute; top: 4px; height: 16px; background: #409eff; border-radius: 3px; min-width: 4px; }
.meta-timeline__bar--draggable { cursor: grab; }
.meta-timeline__bar--draggable:active { cursor: grabbing; }
.meta-timeline__unscheduled { margin-top: 12px; border-top: 1px solid #e5e7eb; padding-top: 8px; }
.meta-timeline__unscheduled-header { font-size: 12px; font-weight: 600; color: #999; margin-bottom: 4px; }
.meta-timeline__unscheduled-row { padding: 4px 8px; font-size: 12px; color: #666; cursor: pointer; border-radius: 3px; outline: none; }
.meta-timeline__unscheduled-row--attachment :deep(.meta-attachment-list__items) { gap: 4px; }
.meta-timeline__unscheduled-row--attachment :deep(.meta-attachment-list__card) { border-color: #bfdbfe; background: #fff; }
.meta-timeline__unscheduled-row:hover { background: #f5f7fa; }
.meta-timeline__unscheduled-row:focus-visible { outline: 2px solid #409eff; outline-offset: -2px; }
.meta-timeline__empty { text-align: center; padding: 32px; color: #999; font-size: 13px; display: flex; flex-direction: column; align-items: center; gap: 12px; }
</style>
