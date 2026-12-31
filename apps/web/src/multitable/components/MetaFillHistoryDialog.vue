<template>
  <Teleport to="body">
    <div class="fill-history-overlay" @click.self="close">
      <section
        ref="panel" class="fill-history" role="dialog" aria-modal="true" tabindex="-1"
        data-testid="fill-history-dialog" :aria-label="label('title')" @keydown="onKeydown">
        <header>
          <strong>{{ label('title') }}</strong>
          <MtIconButton data-testid="fill-history-close" :disabled="saving" :aria-label="bulkEditLabel('bulk.close', isZh)" @click="close">×</MtIconButton>
        </header>
        <div class="fill-history__body" tabindex="0">
          <p v-if="error" role="alert">{{ label(error) }}</p>
          <p v-else-if="!preview" role="status">{{ label('loading') }}</p>
          <template v-else-if="single">
            <strong>{{ label('row') }} · {{ single.label }}</strong>
            <p v-if="single.reason" role="status">{{ label(single.reason) }}</p>
            <template v-else>
              <p>{{ label('singleHint') }}</p>
              <button
                v-for="(entry, index) in single.entries" :key="index" class="fill-history__card"
                type="button" data-testid="fill-history-candidate" :disabled="saving || !entry.changes.length" @click="apply(entry.changes)">
                <span class="fill-history__source">
                  <strong>{{ label('project') }} {{ entry.projectNo }}</strong>
                  <span v-if="entry.sameProject">{{ label('sameProject') }}</span>
                  <span>{{ label('updated') }} {{ formatBusinessTimestamp(entry.updatedAt) }}</span>
                </span>
                <span v-if="entry.componentName || entry.componentSpec || entry.specDiffers" class="fill-history__source">
                  <span v-if="entry.componentName">{{ label('componentName') }} · {{ entry.componentName }}</span>
                  <span v-if="entry.componentSpec">{{ label('componentSpec') }} · {{ entry.componentSpec }}</span>
                  <strong v-if="entry.specDiffers" class="fill-history__warning">{{ label('specDiffers') }}</strong>
                </span>
                <span v-for="cell in entry.cells" :key="cell.fieldId" :class="{ 'fill-history__kept': !cell.fill }">
                  {{ cell.name }} · {{ cell.value }} <small v-if="!cell.fill">({{ label('kept') }})</small>
                </span>
                <span v-for="field in entry.missingOptions" :key="field" class="fill-history__warning">{{ field }} · {{ label('missingOption') }}</span>
                <small v-if="!entry.changes.length && !entry.missingOptions.length">{{ label('unchanged') }}</small>
              </button>
            </template>
          </template>
          <template v-else>
            <div class="fill-history__tools">
              <span>{{ label('bulkHint') }}</span>
              <MtButton
                v-if="differentRows.length" size="sm" variant="plain" data-testid="fill-history-exclude-different"
                :disabled="saving || !differentRows.some(row => selectedIds.has(row.id))" @click="excludeDifferent">
                {{ label('excludeDifferent') }}
              </MtButton>
            </div>
            <table>
              <thead><tr>
                <th scope="col">
                  <label class="fill-history__choice" :title="label('selectAll')">
                    <input
                      ref="selectAllBox" type="checkbox" data-testid="fill-history-select-all" :aria-label="label('selectAll')"
                      :disabled="saving || !fillableRows.length" :checked="rowCount > 0 && rowCount === fillableRows.length"
                      :indeterminate="rowCount > 0 && rowCount < fillableRows.length"
                      @change="selectAll(($event.target as HTMLInputElement).checked)" />
                    <span class="fill-history__heading">{{ label('row') }}</span>
                    <span class="fill-history__compact">{{ label('selectAll') }}</span>
                  </label>
                </th>
                <th scope="col">{{ label('project') }}</th>
                <th scope="col">{{ label('updated') }}</th>
                <th scope="col">{{ label('preview') }}</th>
              </tr></thead>
              <tbody>
                <tr v-for="row in preview" :key="row.id">
                  <th scope="row">
                    <label v-if="row.entries[0]?.changes.length" class="fill-history__choice">
                      <input
                        v-model="selectedIds" type="checkbox" data-testid="fill-history-select-row" :value="row.id"
                        :aria-label="rowSelectionLabel(row.label, row.entries[0].specDiffers)" :disabled="saving" />
                      <span>{{ row.label }}</span>
                    </label>
                    <template v-else>{{ row.label }}</template>
                  </th>
                  <td v-if="row.reason" colspan="3">{{ label(row.reason) }}</td>
                  <template v-for="entry in row.entries" :key="entry.updatedAt">
                    <td>
                      <span class="fill-history__compact">{{ label('project') }} · </span>
                      {{ entry.projectNo }} <small v-if="entry.sameProject">{{ label('sameProject') }}</small>
                      <div v-if="entry.componentName">{{ label('componentName') }} · {{ entry.componentName }}</div>
                      <div v-if="entry.componentSpec">{{ label('componentSpec') }} · {{ entry.componentSpec }}</div>
                    </td>
                    <td>
                      <span class="fill-history__compact">{{ label('updated') }} · </span>
                      {{ formatBusinessTimestamp(entry.updatedAt) }}
                    </td>
                    <td>
                      <div v-if="entry.specDiffers" class="fill-history__warning">{{ label('specDiffers') }}</div>
                      <div v-for="cell in entry.cells.filter(cell => cell.fill)" :key="cell.fieldId">{{ cell.name }} · {{ cell.value }}</div>
                      <div v-for="field in entry.missingOptions" :key="field" class="fill-history__warning">{{ field }} · {{ label('missingOption') }}</div>
                      <span v-if="!entry.changes.length && !entry.missingOptions.length">{{ label('unchanged') }}</span>
                    </td>
                  </template>
                </tr>
              </tbody>
            </table>
          </template>
        </div>
        <footer>
          <strong v-if="preview && !single && !error" class="fill-history__summary" data-testid="fill-history-summary" role="status">
            {{ fillHistorySummary(rowCount, changes.length, isZh) }}
          </strong>
          <span v-if="saving" role="status">{{ label('saving') }}</span>
          <MtButton :disabled="saving" @click="close">{{ bulkEditLabel('bulk.cancel', isZh) }}</MtButton>
          <MtButton
            v-if="preview && !single && !error" variant="primary" data-testid="fill-history-apply"
            :disabled="saving || !changes.length" @click="apply(changes)">{{ label('apply') }}</MtButton>
        </footer>
      </section>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { isInputMethodKey, moveFocusWithin } from '../../tasks/focusTrap'
import { previewFillHistory, type FillHistorySession } from '../utils/fill-history-plan'
import { MtButton, MtIconButton } from '../ui'
import { formatBusinessTimestamp } from '../utils/business-timezone'
import type { RangeChange } from '../utils/grid-range-fill'
import { bulkEditLabel, fillHistoryLabel, fillHistorySummary, type FillHistoryLabelKey } from '../utils/meta-bulk-edit-labels'

const props = defineProps<{ session: FillHistorySession }>()
const emit = defineEmits<{ close: []; saved: [] }>()
const { isZh } = useLocale()
const label = (key: FillHistoryLabelKey) => fillHistoryLabel(key, isZh.value)
const panel = ref<HTMLElement | null>(null)
const selectAllBox = ref<HTMLInputElement | null>(null)
const preview = shallowRef<ReturnType<typeof previewFillHistory> | null>(null)
const error = ref<FillHistoryLabelKey | null>(null)
const saving = ref(false)
const single = computed(() => preview.value?.length === 1 ? preview.value[0] : null)
const selectedIds = ref(new Set<string>())
const fillableRows = computed(() => preview.value?.filter(row => row.entries[0]?.changes.length) ?? [])
const differentRows = computed(() => fillableRows.value.filter(row => row.entries[0].specDiffers))
// Keep the preview order even when a row is selected again.
const selectedRows = computed(() => fillableRows.value.filter(row => selectedIds.value.has(row.id)))
const rowCount = computed(() => selectedRows.value.length)
const changes = computed(() => selectedRows.value.flatMap(row => row.entries[0].changes))
const controller = new AbortController()
const session = props.session
let opener: HTMLElement | null = null

function rowSelectionLabel(row: string, specDiffers: boolean) {
  const name = `${label('selectRow')} ${row}`
  return specDiffers ? `${name} · ${label('specDiffers')}` : name
}

function selectAll(checked: boolean) {
  selectedIds.value = new Set(checked ? fillableRows.value.map(row => row.id) : [])
}

function excludeDifferent() {
  for (const row of differentRows.value) selectedIds.value.delete(row.id)
  // The exclude button disables itself. Keep keyboard focus in the dialog.
  selectAllBox.value?.focus({ preventScroll: true })
}

function close() {
  if (saving.value || controller.signal.aborted) return
  controller.abort()
  emit('close')
}

function current() {
  if (controller.signal.aborted) return false
  if (session.current()) return true
  controller.abort()
  emit('close')
  return false
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Tab' && panel.value) moveFocusWithin(panel.value, event)
  if (event.key !== 'Escape' || isInputMethodKey(event)) return
  event.preventDefault()
  event.stopPropagation()
  close()
}

// A preview closed a moment ago may still be finishing on the server.
const busyRetryMs = 2000
const isBusy = (cause: unknown) => {
  const { code, status } = (cause ?? {}) as { code?: string; status?: number }
  return status === 429 && code === 'HISTORY_BUSY'
}

async function readOnceMoreIfBusy() {
  try {
    return await session.read(controller.signal)
  } catch (cause) {
    if (!isBusy(cause)) throw cause
    await new Promise(resolve => setTimeout(resolve, busyRetryMs))
    if (!current()) throw cause
    return session.read(controller.signal)
  }
}

const scopeEvents = ['storage', 'focus', 'popstate']
onMounted(async () => {
  for (const event of scopeEvents) window.addEventListener(event, current)
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
  panel.value?.focus()
  if (!current()) return
  try {
    const rows = await readOnceMoreIfBusy()
    if (!current()) return
    preview.value = previewFillHistory(session, rows)
    if (!single.value) selectAll(true)
  } catch (cause) {
    if (!current()) return
    const { code, status } = (cause ?? {}) as { code?: string; status?: number }
    if (isBusy(cause)) error.value = 'loadBusy'
    else if (status === 503 && code === 'HISTORY_TIMEOUT') error.value = 'loadTimeout'
    else error.value = 'loadFailed'
  }
})

onBeforeUnmount(() => {
  for (const event of scopeEvents) window.removeEventListener(event, current)
  controller.abort()
  if (opener?.isConnected && panel.value?.contains(document.activeElement)) opener.focus({ preventScroll: true })
})

async function apply(cells: RangeChange[]) {
  if (saving.value || error.value || !cells.length) return
  if (!current()) return
  saving.value = true
  panel.value?.focus()
  try {
    await session.commit(cells)
    if (current()) emit('saved')
  } catch (cause) {
    if (!current()) return
    const { code, status, message } = (cause ?? {}) as { code?: string; status?: number; message?: string }
    error.value = status === 409 || code === 'VERSION_CONFLICT' || message === 'RANGE_STALE' || message === 'RANGE_READ_ONLY'
      ? 'changed' : 'saveFailed'
  } finally {
    saving.value = false
  }
}
</script>

<style scoped>
.fill-history-overlay { position: fixed; inset: 0; z-index: 110; display: grid; grid-template-columns: minmax(0, 1fr); place-items: center; padding: 16px; background: #0005; }
.fill-history { width: min(860px, 100%); max-height: calc(100dvh - 32px); min-width: 0; display: flex; flex-direction: column; border-radius: 10px; background: var(--ms-bg-card); color: var(--ms-text-1); box-shadow: 0 8px 36px #0003; }
.fill-history header, .fill-history footer { padding: 12px 16px; display: flex; align-items: center; gap: 12px; }
.fill-history header { justify-content: space-between; border-bottom: 1px solid var(--ms-border); }
.fill-history footer { justify-content: flex-end; flex-wrap: wrap; border-top: 1px solid var(--ms-border); }
.fill-history__summary { margin-inline-end: auto; font-size: 14px; }
.fill-history__body { padding: 16px; overflow: auto; overflow-wrap: anywhere; scroll-padding-top: 48px; }
.fill-history__body p { margin: 0 0 12px; }
.fill-history__tools { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 12px; }
.fill-history__tools button { max-width: 100%; white-space: normal; height: auto; min-height: var(--ms-control-height); line-height: 1.4; }
.fill-history__choice { display: flex; align-items: center; gap: 8px; min-height: 24px; cursor: pointer; }
.fill-history__choice input { flex: none; width: 16px; height: 16px; margin: 0; accent-color: var(--ms-color-primary); }
.fill-history__compact { display: none; }
.fill-history__card { display: grid; width: 100%; gap: 6px; margin-top: 10px; padding: 12px; border-radius: 8px; border: 1px solid var(--ms-border); color: inherit; background: inherit; text-align: left; font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
.fill-history__card:enabled { cursor: pointer; }
.fill-history__card:enabled:hover, .fill-history__card:focus-visible { border-color: var(--ms-color-primary); background: var(--ms-bg-page); }
.fill-history__source { display: flex; flex-wrap: wrap; gap: 8px 16px; margin-bottom: 4px; }
.fill-history__kept, .fill-history__card:disabled { color: var(--ms-text-2); }
.fill-history table { width: 100%; border-collapse: collapse; font-size: 13px; }
.fill-history td, .fill-history th { max-width: 300px; min-width: 85px; text-align: left; vertical-align: top; padding: 8px; border-bottom: 1px solid var(--ms-border); white-space: pre-wrap; }
.fill-history thead th { position: sticky; top: -16px; background: var(--ms-bg-page); }
.fill-history tbody tr:has(input:not(:checked)) { color: var(--ms-text-2); }
.fill-history__warning, .fill-history [role="alert"] { color: var(--ms-color-danger, #b42318); }
@media (max-width: 640px) {
  .fill-history table, .fill-history thead, .fill-history tbody, .fill-history tr { display: block; }
  .fill-history thead { position: sticky; top: -16px; }
  .fill-history thead th { position: static; display: block; }
  .fill-history .fill-history__heading, .fill-history thead th:not(:first-child) { display: none; }
  .fill-history__compact { display: inline; }
  .fill-history td, .fill-history th { max-width: none; }
  .fill-history tbody tr { padding: 10px 8px; border-bottom: 1px solid var(--ms-border); }
  .fill-history tbody th, .fill-history td { display: block; padding: 0; border: 0; }
  .fill-history td { margin: 4px 0 0 24px; }
}
@media (max-width: 480px) {
  .fill-history__summary { flex-basis: 100%; }
}
</style>
