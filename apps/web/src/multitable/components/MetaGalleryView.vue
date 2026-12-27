<template>
  <div class="meta-gallery">
    <div v-if="fields.length" class="meta-gallery__toolbar">
      <label class="meta-gallery__toolbar-field">
        <span>{{ viewRenderLabel('gallery.title', isZh) }}</span>
        <select class="meta-gallery__toolbar-select" :disabled="settingsLocked" :title="settingsLockedTitle" :value="galleryDraft.titleFieldId ?? ''" @change="onTitleFieldChange">
          <option value="">{{ viewRenderLabel('common.auto', isZh) }}</option>
          <option v-for="field in titleFieldCandidates" :key="field.id" :value="field.id">{{ field.name }}</option>
        </select>
      </label>
      <label class="meta-gallery__toolbar-field">
        <span>{{ viewRenderLabel('gallery.cover', isZh) }}</span>
        <select class="meta-gallery__toolbar-select" :disabled="settingsLocked" :title="settingsLockedTitle" :value="galleryDraft.coverFieldId ?? ''" @change="onCoverFieldChange">
          <option value="">{{ viewRenderLabel('common.none', isZh) }}</option>
          <option v-for="field in attachmentFields" :key="field.id" :value="field.id">{{ field.name }}</option>
        </select>
      </label>
      <label class="meta-gallery__toolbar-field">
        <span>{{ viewRenderLabel('gallery.columns', isZh) }}</span>
        <select class="meta-gallery__toolbar-select" :disabled="settingsLocked" :title="settingsLockedTitle" :value="galleryDraft.columns" @change="onColumnsChange">
          <option :value="1">1</option>
          <option :value="2">2</option>
          <option :value="3">3</option>
          <option :value="4">4</option>
        </select>
      </label>
      <label class="meta-gallery__toolbar-field">
        <span>{{ viewRenderLabel('gallery.cardSize', isZh) }}</span>
        <select class="meta-gallery__toolbar-select" :disabled="settingsLocked" :title="settingsLockedTitle" :value="galleryDraft.cardSize" @change="onCardSizeChange">
          <option value="small">{{ viewSizeLabel('small', isZh) }}</option>
          <option value="medium">{{ viewSizeLabel('medium', isZh) }}</option>
          <option value="large">{{ viewSizeLabel('large', isZh) }}</option>
        </select>
      </label>
      <details class="meta-gallery__field-picker">
        <summary>{{ cardFieldsSummary(displayFields.length, isZh) }}</summary>
        <div class="meta-gallery__field-picker-list">
          <label v-for="field in configurableFields" :key="field.id" class="meta-gallery__field-picker-item">
            <input
              type="checkbox"
              :checked="galleryDraft.fieldIds.includes(field.id)"
              :disabled="settingsLocked" :title="settingsLockedTitle"
              @change="toggleFieldSelection(field.id)"
            />
            <span>{{ field.name }}</span>
          </label>
        </div>
      </details>
      <MtButton v-if="canCreate" variant="plain" class="meta-gallery__create-btn" @click="emit('create-record', {})">{{ viewRenderLabel('common.addRecord', isZh) }}</MtButton>
    </div>
    <div class="meta-gallery__grid" :style="gridStyle">
      <div
        v-for="(row, idx) in rows"
        :key="row.id"
        class="meta-gallery__card"
        :class="`meta-gallery__card--${galleryDraft.cardSize}`"
        role="article"
        tabindex="0"
        :aria-label="cardTitle(row)"
        @click="emit('select-record', row.id)"
        @keydown="onCardKeydown($event, idx)"
        >
        <div v-if="coverAttachment(row)" class="meta-gallery__cover">
          <img
            v-if="coverUrls.get(coverAttachment(row)?.id ?? '')"
            class="meta-gallery__cover-image"
            :src="coverUrls.get(coverAttachment(row)?.id ?? '')"
            :alt="cardTitle(row)"
          />
          <div v-else class="meta-gallery__cover-fallback">{{ coverAttachment(row)?.filename }}</div>
        </div>
        <div class="meta-gallery__card-header">
          <div class="meta-gallery__card-title">{{ cardTitle(row) }}</div>
          <button
            v-if="canComment"
            class="meta-gallery__comment-btn"
            :class="rowCommentButtonClass(row.id)"
            type="button"
            :aria-label="openRecordCommentsAria(cardTitle(row), isZh)"
            @click.stop="emit('open-comments', row.id)"
            @keydown="onRowCommentKeydown($event, row.id)"
          >
            <MetaCommentActionChip :label="commentsChipLabel" :state="rowCommentAffordance(row.id)" />
          </button>
        </div>
        <div class="meta-gallery__card-body">
          <div v-for="field in displayFields" :key="field.id" class="meta-gallery__field">
            <div class="meta-gallery__field-copy">
              <span class="meta-gallery__field-label">{{ field.name }}</span>
              <div v-if="field.type === 'attachment'" class="meta-gallery__field-value meta-gallery__field-value--attachment">
                <MetaAttachmentList
                  :attachments="attachmentItems(row, field)"
                  variant="compact"
                  :empty-label="metaCoreLabel('cell.noAttachments', isZh)"
                />
              </div>
              <span v-else class="meta-gallery__field-value">{{ formatValue(row, field) }}</span>
            </div>
            <button
              v-if="canComment"
              type="button"
              class="meta-gallery__field-comment-btn"
              :class="fieldCommentButtonClass(row.id, field.id)"
              :aria-label="openFieldCommentsForRecordAria(field.name, cardTitle(row), isZh)"
              @click.stop="emit('open-field-comments', { recordId: row.id, fieldId: field.id })"
              @keydown="onFieldCommentKeydown($event, row.id, field.id)"
            >
              <MetaCommentAffordance :state="fieldCommentAffordance(row.id, field.id)" />
            </button>
          </div>
        </div>
      </div>
      <div v-if="!rows.length && !loading" class="meta-gallery__empty">
        <div class="meta-gallery__empty-icon">&#x1F5BC;</div>
        <div class="meta-gallery__empty-title">{{ viewRenderLabel('gallery.noRecordsTitle', isZh) }}</div>
        <div class="meta-gallery__empty-hint">{{ viewRenderLabel('gallery.noRecordsHint', isZh) }}</div>
        <MtButton v-if="canCreate" variant="plain" class="meta-gallery__empty-action" @click="emit('create-record', {})">{{ viewRenderLabel('common.createFirstRecord', isZh) }}</MtButton>
      </div>
    </div>
    <div v-if="totalPages > 1" class="meta-gallery__pagination">
      <MtButton variant="ghost" class="meta-gallery__page-btn" :disabled="currentPage <= 1" @click="emit('go-to-page', currentPage - 1)">&lsaquo; {{ viewRenderLabel('gallery.prev', isZh) }}</MtButton>
      <span class="meta-gallery__page-info">{{ currentPage }} / {{ totalPages }}</span>
      <MtButton variant="ghost" class="meta-gallery__page-btn" :disabled="currentPage >= totalPages" @click="emit('go-to-page', currentPage + 1)">{{ viewRenderLabel('gallery.next', isZh) }} &rsaquo;</MtButton>
    </div>
    <div v-if="loading" class="meta-gallery__loading">{{ viewRenderLabel('common.loading', isZh) }}</div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { apiFetch } from '../../utils/api'
import type { LinkedRecordSummary, MetaAttachment, MetaField, MetaGalleryViewConfig, MetaRecord, MultitableCommentPresenceSummary, PersonSummary } from '../types'
import { resolveGalleryViewConfig } from '../utils/view-config'
import { formatFieldDisplay } from '../utils/field-display'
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
import {
  cardFieldsSummary,
  openFieldCommentsForRecordAria,
  openRecordCommentsAria,
  viewRenderLabel,
  viewSizeLabel,
} from '../utils/meta-view-render-labels'

const props = defineProps<{
  rows: MetaRecord[]
  fields: MetaField[]
  loading: boolean
  canCreate?: boolean
  canComment?: boolean
  currentPage: number
  totalPages: number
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
  (e: 'go-to-page', page: number): void
  (e: 'create-record', data: Record<string, unknown>): void
  (e: 'update-view-config', input: { configPatch: Record<string, unknown> }): void
}>()

const galleryConfig = computed<Required<MetaGalleryViewConfig>>(() =>
  resolveGalleryViewConfig(props.fields, props.viewConfig),
)
const pendingConfigKey = ref<string | null>(null)
const { isZh } = useLocale()
const commentsChipLabel = computed(() => commentLabel('comment.title', isZh.value))

const galleryDraft = reactive<Required<MetaGalleryViewConfig>>({
  titleFieldId: null,
  coverFieldId: null,
  fieldIds: [],
  columns: 3,
  cardSize: 'medium',
})

function normalizeGalleryConfig(config?: Partial<Required<MetaGalleryViewConfig>>) {
  return {
    titleFieldId: config?.titleFieldId ?? null,
    coverFieldId: config?.coverFieldId ?? null,
    fieldIds: [...(config?.fieldIds ?? [])],
    columns: config?.columns ?? 3,
    cardSize: (config?.cardSize ?? 'medium') as 'small' | 'medium' | 'large',
  }
}

watch(
  galleryConfig,
  (config) => {
    const normalized = normalizeGalleryConfig(config)
    const configKey = JSON.stringify(normalized)
    if (pendingConfigKey.value && pendingConfigKey.value !== configKey) return
    Object.assign(galleryDraft, normalized)
    if (pendingConfigKey.value === configKey) pendingConfigKey.value = null
  },
  { immediate: true },
)
const { settingsLocked, settingsLockedTitle } = useViewConfigDraftGuard(props, () => {
  pendingConfigKey.value = null
  Object.assign(galleryDraft, normalizeGalleryConfig(galleryConfig.value))
})

const titleFieldCandidates = computed(() =>
  props.fields.filter((field) => ['string', 'formula', 'lookup'].includes(field.type)),
)

const attachmentFields = computed(() =>
  props.fields.filter((field) => field.type === 'attachment'),
)

const titleField = computed(() => {
  const configuredId = galleryDraft.titleFieldId
  return props.fields.find((field) => field.id === configuredId) ?? props.fields.find((f) => f.type === 'string') ?? props.fields[0] ?? null
})

const displayFields = computed(() => {
  const configured = galleryDraft.fieldIds
    .map((fieldId) => props.fields.find((field) => field.id === fieldId) ?? null)
    .filter((field): field is MetaField => !!field)
    .filter((field) => field.id !== titleField.value?.id && field.id !== coverField.value?.id)
  if (configured.length > 0) return configured
  return props.fields.filter((f) => f.id !== titleField.value?.id && f.id !== coverField.value?.id).slice(0, 4)
})

const configurableFields = computed(() =>
  props.fields.filter((field) => field.id !== titleField.value?.id && field.id !== coverField.value?.id),
)

const coverField = computed(() => {
  const configuredId = galleryDraft.coverFieldId
  return configuredId ? props.fields.find((field) => field.id === configuredId) ?? null : null
})

const gridStyle = computed(() => ({
  gridTemplateColumns: `repeat(${galleryDraft.columns}, minmax(0, 1fr))`,
}))

function cardTitle(row: MetaRecord): string {
  if (!titleField.value) return row.id
  const display = formatValue(row, titleField.value)
  return display === '—' ? row.id : display
}

function coverAttachment(row: MetaRecord): MetaAttachment | null {
  if (!coverField.value) return null
  return props.attachmentSummaries?.[row.id]?.[coverField.value.id]?.[0] ?? null
}

const coverUrls = ref(new Map<string, string>())
const coverRequests = new Map<string, AbortController>()

function clearCovers(): void {
  for (const controller of coverRequests.values()) controller.abort()
  coverRequests.clear()
  for (const url of coverUrls.value.values()) URL.revokeObjectURL(url)
  coverUrls.value.clear()
}

watch(() => JSON.stringify(props.rows.map(row => coverAttachment(row))), () => {
  clearCovers()
  for (const row of props.rows) {
    const attachment = coverAttachment(row)
    if (!attachment || !(attachment.thumbnailUrl || attachment.url) || coverRequests.has(attachment.id)) continue
    const controller = new AbortController()
    coverRequests.set(attachment.id, controller)
    void loadCover(attachment.id, controller)
  }
}, { immediate: true })

async function loadCover(id: string, controller: AbortController): Promise<void> {
  try {
    if (!id || id === '.' || id === '..') return
    const response = await apiFetch(`/api/multitable/attachments/${encodeURIComponent(id)}?thumbnail=true`, { signal: controller.signal })
    if (!response.ok) return
    const blob = await response.blob()
    if (!controller.signal.aborted) coverUrls.value.set(id, URL.createObjectURL(blob))
  } catch {
    // Unavailable covers retain the existing filename fallback.
  }
}

onBeforeUnmount(clearCovers)

function formatValue(row: MetaRecord, field: MetaField): string {
  return formatFieldDisplay({
    field,
    value: row.data[field.id],
    linkSummaries: props.linkSummaries?.[row.id]?.[field.id],
    personSummaries: field.type === 'createdBy' || field.type === 'modifiedBy'
      ? props.personSummaries?.[row.id]?.[field.id]
      : undefined,
    attachmentSummaries: props.attachmentSummaries?.[row.id]?.[field.id],
    isZh: isZh.value,
  })
}

function attachmentIds(row: MetaRecord, field: MetaField): string[] {
  const rawValue = row.data[field.id]
  if (Array.isArray(rawValue)) return rawValue.map(String)
  if (rawValue) return [String(rawValue)]
  return []
}

function attachmentItems(row: MetaRecord, field: MetaField): MetaAttachment[] {
  const summaryById = new Map((props.attachmentSummaries?.[row.id]?.[field.id] ?? []).map((attachment) => [attachment.id, attachment]))
  return attachmentIds(row, field).map((id) => summaryById.get(id) ?? ({
    id,
    filename: id,
    mimeType: 'application/octet-stream',
    size: 0,
    url: '',
    thumbnailUrl: null,
    uploadedAt: '',
  }))
}

function rowCommentAffordance(recordId: string) {
  return resolveRecordCommentAffordance(props.commentPresence?.[recordId])
}

function fieldCommentAffordance(recordId: string, fieldId: string) {
  return resolveFieldCommentAffordance(props.commentPresence?.[recordId], fieldId)
}

function rowCommentButtonClass(recordId: string): string {
  return resolveCommentAffordanceStateClass('meta-gallery__comment-btn', rowCommentAffordance(recordId))
}

function fieldCommentButtonClass(recordId: string, fieldId: string): string {
  return resolveCommentAffordanceStateClass('meta-gallery__field-comment-btn', fieldCommentAffordance(recordId, fieldId))
}

function onRowCommentKeydown(event: KeyboardEvent, recordId: string) {
  handleCommentAffordanceKeydown(event, () => emit('open-comments', recordId))
}

function onFieldCommentKeydown(event: KeyboardEvent, recordId: string, fieldId: string) {
  handleCommentAffordanceKeydown(event, () => emit('open-field-comments', { recordId, fieldId }))
}

function emitConfigUpdate(next: Partial<Required<MetaGalleryViewConfig>>) {
  if (settingsLocked.value) return
  const normalized = normalizeGalleryConfig({
    titleFieldId: galleryDraft.titleFieldId,
    coverFieldId: galleryDraft.coverFieldId,
    fieldIds: galleryDraft.fieldIds,
    columns: galleryDraft.columns,
    cardSize: galleryDraft.cardSize,
    ...next,
  })
  galleryDraft.titleFieldId = normalized.titleFieldId
  galleryDraft.coverFieldId = normalized.coverFieldId
  galleryDraft.fieldIds = normalized.fieldIds
  galleryDraft.columns = normalized.columns
  galleryDraft.cardSize = normalized.cardSize
  pendingConfigKey.value = JSON.stringify(normalized)
  emit('update-view-config', {
    configPatch: normalized,
  })
}

function onTitleFieldChange(event: Event) {
  const nextTitleFieldId = ((event.target as HTMLSelectElement).value || null)
  emitConfigUpdate({ titleFieldId: nextTitleFieldId })
}

function onCoverFieldChange(event: Event) {
  const nextCoverFieldId = ((event.target as HTMLSelectElement).value || null)
  emitConfigUpdate({ coverFieldId: nextCoverFieldId })
}

function onColumnsChange(event: Event) {
  emitConfigUpdate({ columns: Number((event.target as HTMLSelectElement).value) || galleryDraft.columns })
}

function onCardSizeChange(event: Event) {
  const nextCardSize = (event.target as HTMLSelectElement).value as Required<MetaGalleryViewConfig>['cardSize']
  emitConfigUpdate({ cardSize: nextCardSize })
}

function toggleFieldSelection(fieldId: string) {
  const nextFieldIds = galleryDraft.fieldIds.includes(fieldId)
    ? galleryDraft.fieldIds.filter((id) => id !== fieldId)
    : [...galleryDraft.fieldIds, fieldId]
  emitConfigUpdate({ fieldIds: nextFieldIds })
}

const focusedCardIndex = ref(-1)

function onCardKeydown(e: KeyboardEvent, idx: number) {
  if (e.key === 'Enter') {
    e.preventDefault()
    emit('select-record', props.rows[idx].id)
    return
  }
  const cols = getColumnsCount()
  let next = idx
  if (e.key === 'ArrowRight') next = idx + 1
  else if (e.key === 'ArrowLeft') next = idx - 1
  else if (e.key === 'ArrowDown') next = idx + cols
  else if (e.key === 'ArrowUp') next = idx - cols
  else return

  e.preventDefault()
  if (next >= 0 && next < props.rows.length) {
    focusedCardIndex.value = next
    const cards = document.querySelectorAll('.meta-gallery__card[tabindex="0"]')
    ;(cards[next] as HTMLElement)?.focus()
  }
}

function getColumnsCount(): number {
  const grid = document.querySelector('.meta-gallery__grid')
  if (!grid) return 1
  const style = getComputedStyle(grid)
  const cols = style.gridTemplateColumns.split(' ').length
  return cols || 1
}
</script>

<style scoped>
.meta-gallery { display: flex; flex-direction: column; flex: 1; min-height: 0; position: relative; }
.meta-gallery__toolbar { display: flex; flex-wrap: wrap; gap: 10px; padding: 10px 16px; border-bottom: 1px solid #eef2f7; background: #fbfdff; }
.meta-gallery__toolbar-field { display: flex; flex-direction: column; gap: 3px; font-size: 11px; color: #64748b; }
.meta-gallery__toolbar-select { min-width: 104px; padding: 5px 8px; border: 1px solid #d8e1ee; border-radius: 6px; background: #fff; font-size: 12px; color: #334155; }
.meta-gallery__field-picker { margin-left: auto; align-self: end; }
/* .meta-gallery__create-btn: now <MtButton variant="plain"> (token-styled); bespoke soft-tinted
   hardcoded CSS removed (UI-P2-1c T2). Class kept on the element only for selector stability. */
.meta-gallery__create-btn { align-self: end; }
.meta-gallery__field-picker summary { list-style: none; cursor: pointer; font-size: 12px; color: #409eff; user-select: none; }
.meta-gallery__field-picker summary::-webkit-details-marker { display: none; }
.meta-gallery__field-picker-list { display: flex; flex-wrap: wrap; gap: 8px 12px; margin-top: 8px; padding: 10px 12px; border: 1px solid #d8e1ee; border-radius: 8px; background: #fff; box-shadow: 0 8px 20px rgba(15,23,42,.08); max-width: 360px; }
.meta-gallery__field-picker-item { display: flex; align-items: center; gap: 6px; font-size: 12px; color: #475569; }
.meta-gallery__grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 12px; padding: 16px; overflow-y: auto; flex: 1; }
.meta-gallery__card { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 14px 16px; cursor: pointer; transition: box-shadow 0.15s, border-color 0.15s; }
.meta-gallery__card--small { padding: 12px 14px; }
.meta-gallery__card--large { padding: 18px 20px; }
.meta-gallery__card:hover { border-color: #409eff; box-shadow: 0 2px 8px rgba(64,158,255,.15); }
.meta-gallery__card:focus-visible { outline: 2px solid #409eff; outline-offset: 1px; }
.meta-gallery__cover { margin: -14px -16px 12px; border-bottom: 1px solid #eef2f7; background: #f8fafc; height: 132px; display: flex; align-items: center; justify-content: center; overflow: hidden; border-radius: 8px 8px 0 0; }
.meta-gallery__card--small .meta-gallery__cover { height: 108px; margin: -12px -14px 10px; }
.meta-gallery__card--large .meta-gallery__cover { height: 176px; margin: -18px -20px 14px; }
.meta-gallery__cover-image { width: 100%; height: 100%; object-fit: cover; display: block; }
.meta-gallery__cover-fallback { padding: 24px; font-size: 12px; color: #64748b; text-align: center; }
.meta-gallery__card-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.meta-gallery__card-title { font-size: 14px; font-weight: 600; color: #333; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.meta-gallery__comment-btn { display: inline-flex; align-items: center; justify-content: center; min-height: 28px; padding: 2px 8px; border: 1px solid #d8e1ee; border-radius: 999px; background: #fff; cursor: pointer; color: #64748b; flex-shrink: 0; }
.meta-gallery__comment-btn:hover { border-color: #93c5fd; background: #eff6ff; color: #2563eb; }
.meta-gallery__comment-btn--active { border-color: var(--ms-color-comment-active-border); background: var(--ms-color-comment-active-bg); color: var(--ms-color-comment-active-text); }
.meta-gallery__comment-btn--idle { border-color: #d8e1ee; background: #fff; color: #64748b; }
.meta-gallery__card-body { display: flex; flex-direction: column; gap: 4px; }
.meta-gallery__field { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; font-size: 12px; }
.meta-gallery__field-copy { flex: 1; min-width: 0; display: flex; gap: 8px; }
.meta-gallery__field-label { color: #999; min-width: 60px; flex-shrink: 0; }
.meta-gallery__field-value { color: #555; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.meta-gallery__field-value--attachment { flex: 1; min-width: 0; white-space: normal; }
.meta-gallery__field-comment-btn { display: inline-flex; align-items: center; justify-content: center; min-width: 28px; height: 24px; padding: 0 6px; border: 1px solid #d8e1ee; border-radius: 999px; background: #fff; cursor: pointer; color: #64748b; flex-shrink: 0; }
.meta-gallery__field-comment-btn:hover { border-color: #93c5fd; background: #eff6ff; color: #2563eb; }
.meta-gallery__field-comment-btn--active { border-color: var(--ms-color-comment-active-border); background: var(--ms-color-comment-active-bg); color: var(--ms-color-comment-active-text); }
.meta-gallery__field-comment-btn--idle { border-color: #d8e1ee; background: #fff; color: #64748b; }
.meta-gallery__empty { grid-column: 1 / -1; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 48px; color: #999; }
.meta-gallery__empty-icon { font-size: 36px; opacity: 0.5; margin-bottom: 8px; }
.meta-gallery__empty-title { font-size: 15px; font-weight: 600; color: #666; margin-bottom: 4px; }
.meta-gallery__empty-hint { font-size: 13px; color: #aaa; }
/* .meta-gallery__empty-action: now <MtButton variant="plain"> (token-styled); bespoke soft-tinted
   hardcoded CSS removed (UI-P2-1c T2). Class kept on the element only for selector stability. */
.meta-gallery__empty-action { margin-top: 12px; }
.meta-gallery__pagination { display: flex; align-items: center; justify-content: center; gap: 12px; padding: 8px; border-top: 1px solid #e5e7eb; }
/* .meta-gallery__page-btn: prev/next now render as <MtButton variant="ghost"> (token-styled); bespoke
   hardcoded CSS removed (UI-P2-1c batch6). Class kept on the element only for selector stability. */
.meta-gallery__page-info { font-size: 12px; color: #666; }
.meta-gallery__loading { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; background: rgba(255,255,255,.7); font-size: 14px; color: #666; z-index: 10; }
</style>
