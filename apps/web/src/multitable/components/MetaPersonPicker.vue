<template>
  <div v-if="visible" class="meta-person-picker__overlay" @click.self="emit('close')">
    <div class="meta-person-picker" @keydown.esc.stop.prevent="emit('close')" @keydown.enter.stop.prevent="onConfirm">
      <div class="meta-person-picker__header">
        <h4 class="meta-person-picker__title">{{ titleText }}</h4>
        <MtIconButton class="meta-person-picker__close" :aria-label="pp('personPicker.close')" @click="emit('close')">&times;</MtIconButton>
      </div>
      <div class="meta-person-picker__search">
        <input v-model="search" class="meta-person-picker__input" :placeholder="searchPlaceholder" @input="onSearch" />
      </div>
      <div v-if="selectedSummaries.length" class="meta-person-picker__selected">
        <div class="meta-person-picker__selected-header">
          <span class="meta-person-picker__selected-label">{{ pp('personPicker.selected') }}</span>
          <button class="meta-person-picker__clear" @click="clearSelection">{{ pp('personPicker.clear') }}</button>
        </div>
        <div class="meta-person-picker__chips">
          <span v-for="item in selectedSummaries" :key="item.id" class="meta-person-picker__chip">
            <span>{{ item.display || item.id }}</span>
            <button type="button" class="meta-person-picker__chip-remove" @click="removeSelected(item.id)">&times;</button>
          </span>
        </div>
      </div>
      <div class="meta-person-picker__body">
        <div v-if="loading" class="meta-person-picker__loading">{{ pp('personPicker.loading') }}</div>
        <div v-else-if="errorMessage" class="meta-person-picker__error">{{ errorMessage }}</div>
        <label v-for="member in members" :key="member.id" class="meta-person-picker__item" data-test="person-picker-member">
          <input type="checkbox" :checked="selected.has(member.id)" @change="toggleSelect(member.id)" />
          <span class="meta-person-picker__item-label">{{ member.display }}</span>
          <span v-if="member.subtitle" class="meta-person-picker__item-sub">{{ member.subtitle }}</span>
        </label>
        <!-- #5781: a term-less directory call answers `requiresQuery` + an empty list (the endpoint no
             longer dumps the roster). That is a PROMPT, not an empty result — never show "no members". -->
        <div
          v-if="!loading && !errorMessage && requiresQuery"
          class="meta-person-picker__hint"
          data-test="person-picker-search-required"
        >{{ pp('personPicker.typeToSearch') }}</div>
        <div v-else-if="!loading && !errorMessage && !members.length" class="meta-person-picker__empty">{{ pp('personPicker.empty') }}</div>
        <div
          v-if="!loading && !errorMessage && hasMore"
          class="meta-person-picker__hint"
          data-test="person-picker-truncated"
        >{{ pp('personPicker.refineSearch') }}</div>
      </div>
      <div class="meta-person-picker__footer">
        <span class="meta-person-picker__count">{{ selectedCountText }}</span>
        <div class="meta-person-picker__actions">
          <MtButton class="meta-person-picker__cancel" @click="emit('close')">{{ pp('personPicker.cancel') }}</MtButton>
          <MtButton variant="primary" class="meta-person-picker__confirm" data-test="person-picker-confirm" @click="onConfirm">{{ pp('personPicker.confirm') }}</MtButton>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { MtButton, MtIconButton } from '../ui'
import type { MetaField, PersonSummary } from '../types'
import { multitableClient } from '../api/client'
import { isPersonSingleRecordField } from '../utils/person-fields'
import {
  personPickerLabel,
  personPickerSelectedCount,
  personPickerTitle,
  type MetaPersonPickerLabelKey,
} from '../utils/meta-person-picker-labels'

// Native person (人员) picker. The offered set is the field's assignable member-group DIRECTORY
// (2c-S3, GET .../person-fields/:fieldId/directory) — the SAME active, member-group-scoped set the
// write-time validator accepts (display parity). Stored chips render independently of this list, so
// historical inactive / out-of-restriction values are never dropped. (Dedicated picker-chip marking
// of such no-longer-assignable values was 2c-S4 picker polish — closed not-landed as #2877; the
// shipped S4 affordance is the read-only cell/summary inactive cue, #2874.)
// Emits userId[] (NOT recordIds) + a personSummaries echo so the chip renders immediately.
const props = defineProps<{
  visible: boolean
  field?: MetaField | null
  sheetId: string
  currentValue?: unknown
  /** #5781 follow-up — the display names the OPENER already holds for `currentValue`
   *  (grid.personSummaries[recordId][fieldId]). Load-bearing since #5781: the directory endpoint no
   *  longer answers the term-less open call with the roster, so the fetch below can no longer be the
   *  place an ALREADY-ASSIGNED id learns its name. Without this the "Selected" chip — and, on
   *  confirm, the grid cell and the drawer — fall back to the raw userId for every assignee the user
   *  did not happen to type a search for. Passing summaries the client ALREADY has discloses nothing
   *  new (deliberately NOT an ids→names lookup on the server, which would re-widen the read #5781
   *  just bounded). Optional: an opener with nothing cached keeps the raw-id fallback. */
  currentSummaries?: PersonSummary[] | null
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'confirm', payload: { userIds: string[]; summaries: PersonSummary[] }): void
}>()

type PersonMember = { id: string; display: string; subtitle?: string | null }

const search = ref('')
const members = ref<PersonMember[]>([])
const loading = ref(false)
const errorMessage = ref('')
// #5781 directory response markers: `requiresQuery` = the server refused to answer without a search
// term (empty list is a prompt, not a result); `hasMore` = the answer was clamped to the server ceiling.
const requiresQuery = ref(false)
const hasMore = ref(false)
const selected = reactive(new Set<string>())
const summaryById = reactive<Record<string, PersonSummary>>({})
const { isZh } = useLocale()
const pp = (key: MetaPersonPickerLabelKey) => personPickerLabel(key, isZh.value)

// limitSingleRecord default TRUE (matches the codec / legacy person) → single-select unless
// explicitly multi. (No FE permission mirror; the server re-validates membership + the cap.)
const singleSelect = computed(() => isPersonSingleRecordField(props.field))
const titleText = computed(() => personPickerTitle(props.field?.name, isZh.value))
const searchPlaceholder = computed(() => pp('personPicker.searchPlaceholder'))
const selectedCountText = computed(() => personPickerSelectedCount(selected.size, isZh.value))

let requestVersion = 0
let debounceTimer: ReturnType<typeof setTimeout> | null = null

function invalidateDirectory() {
  ++requestVersion
  if (debounceTimer) clearTimeout(debounceTimer)
  members.value = []
  requiresQuery.value = false
  hasMore.value = false
  loading.value = false
  errorMessage.value = ''
}

onBeforeUnmount(invalidateDirectory)

watch([() => props.visible, () => props.sheetId, () => props.field?.id], ([visible]) => {
  invalidateDirectory()
  if (!visible) return
  selected.clear()
  Object.keys(summaryById).forEach((id) => delete summaryById[id])
  const currentValue = props.currentValue
  const ids = Array.isArray(currentValue) ? currentValue.map(String) : currentValue ? [String(currentValue)] : []
  // Seed from the opener's cached summaries (see `currentSummaries`): since #5781 the term-less open
  // fetch returns NOTHING, so this is the only display source a pre-selected id has. A cached entry
  // that is itself a raw-id placeholder is NOT pinned — it stays the same fallback, so a later
  // directory answer can still upgrade it. `inactive` rides along (2c-S4 cue survives a confirm).
  const known = new Map(
    (Array.isArray(props.currentSummaries) ? props.currentSummaries : [])
      .filter((entry): entry is PersonSummary => !!entry && typeof entry.id === 'string')
      .map((entry) => [entry.id, entry] as const),
  )
  ids.forEach((id) => {
    selected.add(id)
    const cached = known.get(id)
    summaryById[id] = cached && cached.display && cached.display !== id ? { ...cached, id } : { id, display: id }
  })
  search.value = ''
  void loadMembers(requestVersion)
}, { immediate: true })

async function loadMembers(version: number) {
  const fieldId = props.field?.id
  if (!props.visible || !props.sheetId || !fieldId) return
  loading.value = true
  errorMessage.value = ''
  try {
    const data = await multitableClient.listPersonFieldDirectory(props.sheetId, fieldId, {
      q: search.value || undefined,
    })
    if (version !== requestVersion) return
    requiresQuery.value = data.requiresQuery === true
    hasMore.value = data.hasMore === true
    members.value = (data.items ?? []).map((item) => ({
      id: item.userId,
      display: item.name || item.email || item.userId,
      subtitle: item.email ?? null,
    }))
    for (const member of members.value) {
      if (selected.has(member.id) || summaryById[member.id]) {
        summaryById[member.id] = { id: member.id, display: member.display }
      }
    }
  } catch (error: any) {
    if (version !== requestVersion) return
    members.value = []
    requiresQuery.value = false
    hasMore.value = false
    errorMessage.value = error?.message ?? pp('personPicker.errorLoad')
  } finally {
    if (version === requestVersion) loading.value = false
  }
}

function onSearch() {
  invalidateDirectory()
  const version = requestVersion
  loading.value = Boolean(props.sheetId && props.field?.id)
  debounceTimer = setTimeout(() => { void loadMembers(version) }, 300)
}

function toggleSelect(id: string) {
  if (selected.has(id)) {
    selected.delete(id)
    return
  }
  if (singleSelect.value) selected.clear()
  selected.add(id)
  const member = members.value.find((item) => item.id === id)
  if (member) summaryById[id] = { id, display: member.display }
}

const selectedSummaries = computed<PersonSummary[]>(() =>
  Array.from(selected).map((id) => summaryById[id] ?? { id, display: id }),
)

function clearSelection() {
  selected.clear()
}

function removeSelected(id: string) {
  selected.delete(id)
}

function onConfirm() {
  const userIds = Array.from(selected)
  emit('confirm', {
    userIds,
    summaries: userIds.map((id) => summaryById[id] ?? { id, display: id }),
  })
}
</script>

<style scoped>
.meta-person-picker__overlay { position: fixed; inset: 0; background: rgba(0,0,0,.3); z-index: 100; display: flex; align-items: center; justify-content: center; }
.meta-person-picker { width: 480px; max-height: 70vh; background: #fff; border-radius: 8px; box-shadow: 0 8px 24px rgba(0,0,0,.15); display: flex; flex-direction: column; }
.meta-person-picker__header { display: flex; justify-content: space-between; align-items: center; padding: 12px 16px; border-bottom: 1px solid #eee; }
.meta-person-picker__title { font-size: 14px; font-weight: 600; margin: 0; }
/* .meta-person-picker__close: now <MtIconButton> (ghost, token-styled; the &times; glyph char
   passes through its default-slot icon fallback, size token-normalized to the icon control).
   Bespoke hardcoded CSS removed (UI-P2-1c T1 batch-3). Class kept on the element only for
   selector stability. */
.meta-person-picker__search { padding: 8px 16px; }
.meta-person-picker__input { width: 100%; padding: 6px 10px; border: 1px solid #ddd; border-radius: 4px; font-size: 13px; }
.meta-person-picker__selected { padding: 0 16px 8px; border-bottom: 1px solid #f0f0f0; }
.meta-person-picker__selected-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
.meta-person-picker__selected-label { font-size: 12px; font-weight: 600; color: #606266; }
.meta-person-picker__clear { border: none; background: none; color: #909399; font-size: 12px; cursor: pointer; }
.meta-person-picker__chips { display: flex; flex-wrap: wrap; gap: 6px; }
.meta-person-picker__chip { display: inline-flex; align-items: center; gap: 6px; padding: 2px 8px; border-radius: 999px; background: #ecf5ff; color: #409eff; font-size: 12px; }
.meta-person-picker__chip-remove { border: none; background: none; color: inherit; cursor: pointer; font-size: 14px; line-height: 1; padding: 0; }
.meta-person-picker__body { flex: 1; overflow-y: auto; padding: 0 16px; max-height: 300px; }
.meta-person-picker__item { display: flex; align-items: center; gap: 8px; padding: 6px 0; font-size: 13px; cursor: pointer; }
.meta-person-picker__item-sub { color: #909399; font-size: 12px; margin-left: auto; }
.meta-person-picker__loading, .meta-person-picker__empty, .meta-person-picker__error, .meta-person-picker__hint { text-align: center; padding: 20px; color: #999; font-size: 13px; }
.meta-person-picker__hint { padding: 12px 20px; }
.meta-person-picker__error { color: #f56c6c; }
.meta-person-picker__footer { display: flex; justify-content: space-between; align-items: center; padding: 10px 16px; border-top: 1px solid #eee; }
.meta-person-picker__count { font-size: 12px; color: #666; }
.meta-person-picker__actions { display: flex; gap: 8px; }
/* .meta-person-picker__cancel / __confirm: the footer action controls are now <MtButton>
   (token-styled; confirm = variant="primary"). Bespoke button rules removed in UI-P2-1c. */
</style>
