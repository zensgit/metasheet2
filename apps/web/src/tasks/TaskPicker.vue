<!--
  选择父任务 / 选择任务 — the task picker of the task pages: one task, picked by its title.

  Two modes:
  - `parent` (the task page): the parent candidates of the task (`getParentCandidates`), read once each
    time the picker opens, never before; the term filters their titles here, ignoring case, and local
    pages reveal 50 matches at a time.
  - `list-item` (the list page): the tasks the viewer created and the tasks assigned to them, in any
    status (`listTasks`), searched by title 300ms after the last keystroke. The two streams continue
    independently by cursor or legacy offset. An answer to an older term is dropped, and every answer
    used together must be readable. Tasks in `excludeIds` are left out; a done task carries a mark.

  A blank term shows the "type a title" hint and sends nothing. Each page adds at most 50 rows. A row
  shows the title (the id when the title is blank), and also the id when another loaded match has the
  same title. `beforeRequest`, when given, is asked right before every read, and nothing is sent when
  it says no. Confirm hands the parent the chosen task.

  Account switches, Escape, Tab, the overlay and focus work as in the people picker
  (TaskPeoplePicker.vue): the picker holds the identity it was opened under (`readDispatchIdentity`)
  and clears its rows, its term and its choice when another one is seen: on a storage change from
  another tab, a session switch in this tab, before a read, when an answer lands, and on confirm.
  Esc closes this picker only; Tab and Shift+Tab stay inside it; on close, focus goes back to the
  control that opened it. A mousedown on the overlay is held back, so focus does not move to the page
  behind the picker before the click closes it.
-->
<template>
  <div v-if="visible" class="task-picker__overlay" @mousedown.self.prevent @click.self="emit('close')">
    <div
      ref="panelRef"
      class="task-picker"
      role="dialog"
      aria-modal="true"
      :aria-label="title"
      tabindex="-1"
      data-testid="task-picker"
      @keydown="onPanelKeydown"
    >
      <div class="task-picker__header">
        <strong>{{ title }}</strong>
      </div>
      <label class="task-picker__label" :for="inputId">{{ t.taskPickerSearchLabel }}</label>
      <input
        :id="inputId"
        ref="inputRef"
        v-model="term"
        type="search"
        class="task-picker__input"
        data-testid="task-picker-search"
        :placeholder="t.taskPickerSearchPlaceholder"
        :maxlength="TASK_SEARCH_MAX_LENGTH"
        autocomplete="off"
        @input="onInput"
      />
      <div class="task-picker__body">
        <p v-if="view.kind === 'idle'" class="task-picker__hint" data-testid="task-picker-type-hint">{{ t.taskPickerTypeToSearch }}</p>
        <p v-else-if="view.kind === 'loading'" class="task-picker__hint" data-testid="task-picker-loading">{{ t.loading }}</p>
        <p v-else-if="view.kind === 'failed'" class="task-picker__hint task-picker__hint--warn" role="alert" data-testid="task-picker-error">{{ failureText }}</p>
        <template v-else-if="okView">
          <p v-if="okView.rows.length === 0" class="task-picker__hint" data-testid="task-picker-empty">{{ t.taskPickerNoMatch }}</p>
          <ul v-else class="task-picker__list" data-testid="task-picker-list">
            <li
              v-for="row in okView.rows"
              :key="row.id"
              class="task-picker__row"
              data-testid="task-picker-row"
              :data-task-id="row.id"
            >
              <label class="task-picker__row-label">
                <input
                  type="radio"
                  :name="choiceName"
                  data-testid="task-picker-choice"
                  :checked="chosenId === row.id"
                  @change="chosenId = row.id"
                />
                <span class="task-picker__text">
                  <span class="task-picker__title" data-testid="task-picker-title">{{ rowLabel(row) }}</span>
                  <span v-if="showsId(row)" class="task-picker__id" data-testid="task-picker-id">{{ row.id }}</span>
                </span>
                <span v-if="row.status === 'done'" class="task-picker__tag" data-testid="task-picker-done">{{ t.statusDone }}</span>
              </label>
            </li>
          </ul>
          <p
            v-if="loadMoreError"
            class="task-picker__hint task-picker__hint--warn"
            role="alert"
            data-testid="task-picker-load-more-error"
          >{{ loadMoreFailureText }}</p>
          <button
            v-if="okView.hasMore"
            type="button"
            class="task-picker__load-more"
            data-testid="task-picker-load-more"
            :disabled="loadingMore"
            @click="onLoadMore"
          >{{ loadingMore ? t.loading : t.loadMore }}</button>
        </template>
      </div>
      <div class="task-picker__footer">
        <button type="button" data-testid="task-picker-cancel" @click="emit('close')">{{ t.cancel }}</button>
        <button type="button" data-testid="task-picker-confirm" :disabled="chosen === null" @click="onConfirm">{{ t.peopleConfirm }}</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useId, watch } from 'vue'
import { onAuthSessionSwitch } from '../composables/authPrincipal'
import { useLocale } from '../composables/useLocale'
import { isInputMethodKey, moveFocusWithin } from './focusTrap'
import { TASKS_EN, TASKS_ZH, type TasksText } from './labels'
import { readDispatchIdentity } from './recordTaskDispatchIdentity'
import {
  getParentCandidates,
  isPathSafeSegment,
  listTasks,
  type ListTasksResult,
  type ParentCandidatesResult,
  type TaskPage,
  type TaskStatus,
  type TaskView,
} from './tasksApi'
import { TASK_SEARCH_DEBOUNCE_MS, TASK_SEARCH_MAX_LENGTH, taskSearchTerm, titleHoldsTaskSearch } from './tasksSearch'

export type TaskPickerMode = 'parent' | 'list-item'

/** What confirm hands the parent: the chosen task. */
export interface TaskPicked {
  id: string
  title: string
}

const props = defineProps<{
  visible: boolean
  mode: TaskPickerMode
  /** Parent mode: the task whose parent is being picked. */
  taskId?: string
  /** List-item mode: tasks not to offer. */
  excludeIds?: readonly string[]
  /** Asked right before every read; nothing is sent when it answers false. */
  beforeRequest?: () => boolean
}>()

const emit = defineEmits<{
  (e: 'confirm', picked: TaskPicked): void
  (e: 'identity-change'): void
  (e: 'close'): void
}>()

/** The most rows each local or server continuation adds to the visible window. */
const MAX_ROWS = 50

interface PickerRow {
  id: string
  title: string
  /** List-item mode only. */
  status?: TaskStatus
}

interface ListedRow {
  id: string
  title: string
  status: TaskStatus
}

type FailureReason = 'forbidden' | 'org_missing' | 'error'
type ListView = Extract<TaskView, 'created' | 'assigned'>
type ListOk = Extract<ListTasksResult, { kind: 'ok' }>

interface ListStream {
  /** Raw rows consumed in this stream, including duplicates and excluded rows. */
  offset: number
  /** Every cursor this stream has returned, used to stop A-B-A and shorter cycles. */
  cursors: readonly string[]
  nextPage?: TaskPage
}

type Loaded =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'failed'; reason: FailureReason }
  | { kind: 'ok'; rows: PickerRow[]; streams?: Record<ListView, ListStream> }

type PickerView =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'failed'; reason: FailureReason }
  | { kind: 'ok'; rows: PickerRow[]; hasMore: boolean }

const { isZh } = useLocale()
const t = computed<TasksText>(() => (isZh.value ? TASKS_ZH : TASKS_EN))
const inputId = `${useId()}-task-search`
const choiceName = `${useId()}-task-choice`
const title = computed(() => (props.mode === 'parent' ? t.value.pickParent : t.value.listPickTask))

const panelRef = ref<HTMLElement | null>(null)
const inputRef = ref<HTMLInputElement | null>(null)
const term = ref('')
// Parent mode: the candidates of this opening. List-item mode: the answer to the last term searched.
const loaded = shallowRef<Loaded>({ kind: 'idle' })
const chosenId = ref<string | null>(null)
const visibleCount = ref(MAX_ROWS)
const loadingMore = ref(false)
const loadMoreError = ref<FailureReason | null>(null)
let timer: ReturnType<typeof setTimeout> | null = null
let candidatesGeneration = 0
let searchGeneration = 0
// The identity the rows, the term and the choice on screen belong to (see the header).
let identity = readDispatchIdentity()
// The element that had focus when the picker opened, and the dialog around it (if any); cleared once
// focus has been handed back.
let opener: HTMLElement | null = null
let openerDialog: HTMLElement | null = null

function clearTimer(): void {
  if (timer !== null) {
    clearTimeout(timer)
    timer = null
  }
}

function reset(): void {
  clearTimer()
  candidatesGeneration += 1
  searchGeneration += 1
  term.value = ''
  loaded.value = { kind: 'idle' }
  chosenId.value = null
  visibleCount.value = MAX_ROWS
  loadingMore.value = false
  loadMoreError.value = null
  identity = readDispatchIdentity()
}

/** Whether another identity than the one on screen is seen now; if so, everything on screen is
 *  cleared (and the pending search stopped) before this returns `true`. */
function identityChanged(): boolean {
  if (readDispatchIdentity() === identity) return false
  reset()
  emit('identity-change')
  if (props.visible && props.mode === 'parent') emit('close')
  return true
}

/** Parent mode: the candidates of this opening, read once. */
async function loadCandidates(): Promise<void> {
  if (props.beforeRequest && !props.beforeRequest()) return
  if (identityChanged()) return
  const mine = ++candidatesGeneration
  loaded.value = { kind: 'loading' }
  let result: ParentCandidatesResult | undefined
  try {
    result = await getParentCandidates(props.taskId ?? '')
  } catch {
    result = undefined
  }
  if (mine !== candidatesGeneration) return
  // An answer that lands under another identity than the one it was asked under is not shown.
  if (identityChanged()) return
  if (result && result.kind === 'ok') {
    loaded.value = { kind: 'ok', rows: result.items.map((item) => ({ id: item.id, title: item.title })) }
    return
  }
  loaded.value = { kind: 'failed', reason: result && result.kind === 'forbidden' ? 'forbidden' : 'error' }
}

function isListedRow(value: unknown): value is ListedRow {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record.id === 'string'
    && isPathSafeSegment(record.id)
    && typeof record.title === 'string'
    && (record.status === 'open' || record.status === 'done')
}

function failureOf(result: ListTasksResult | undefined): FailureReason {
  if (result && result.kind === 'org_missing') return 'org_missing'
  if (result && result.kind === 'forbidden') return 'forbidden'
  return 'error'
}

const LIST_VIEWS = ['created', 'assigned'] as const

function mergedRows(current: readonly PickerRow[], items: readonly ListedRow[]): PickerRow[] {
  const rows = new Map(current.map((row) => [row.id, row]))
  for (const item of items) {
    if (!rows.has(item.id)) rows.set(item.id, { id: item.id, title: item.title, status: item.status })
  }
  return [...rows.values()]
}

function nextStream(answer: ListOk, previous?: ListStream): ListStream {
  const offset = (previous?.offset ?? 0) + answer.items.length
  const cursors = previous?.cursors ?? []
  if (answer.items.length === 0 || answer.nextCursor === null) return { offset, cursors }
  if (typeof answer.nextCursor === 'string') {
    if (cursors.includes(answer.nextCursor)) return { offset, cursors }
    return { offset, cursors: [...cursors, answer.nextCursor], nextPage: { cursor: answer.nextCursor } }
  }
  if (answer.total !== undefined && offset < answer.total) return { offset, cursors, nextPage: { offset } }
  return { offset, cursors }
}

function deniedFailure(answer: ListTasksResult | undefined): FailureReason | null {
  if (!answer || answer.kind === 'ok') return null
  // A degraded task read cannot confirm the previous page is still visible.
  if (answer.kind === 'org_missing') return 'org_missing'
  if (answer.kind === 'predicate_error') return 'error'
  if (answer.kind === 'forbidden') return 'forbidden'
  if (answer.kind === 'not_found') return 'error'
  if (answer.kind === 'error' && (answer.status === 401 || answer.status === 403)) return 'forbidden'
  if (answer.kind === 'error' && answer.status === 404) return 'error'
  return null
}

/** List-item mode: both views must be readable before any rows from a page are kept. */
async function runSearch(query: string): Promise<void> {
  if (props.beforeRequest && !props.beforeRequest()) return
  if (identityChanged()) return
  const mine = searchGeneration
  loaded.value = { kind: 'loading' }
  loadingMore.value = false
  loadMoreError.value = null
  let answers: Array<ListTasksResult | undefined>
  try {
    answers = await Promise.all(LIST_VIEWS.map((view) => listTasks(view, undefined, 'all', query)))
  } catch {
    answers = [undefined, undefined]
  }
  if (mine !== searchGeneration) return
  if (identityChanged()) return
  const okAnswers: ListOk[] = []
  for (const answer of answers) {
    if (!answer || answer.kind !== 'ok') {
      loaded.value = { kind: 'failed', reason: failureOf(answer) }
      return
    }
    okAnswers.push(answer)
  }
  const items: unknown[] = okAnswers.flatMap((answer) => answer.items)
  if (okAnswers.length !== 2 || !items.every(isListedRow)) {
    loaded.value = { kind: 'failed', reason: 'error' }
    return
  }
  loaded.value = {
    kind: 'ok',
    rows: mergedRows([], items),
    streams: {
      created: nextStream(okAnswers[0]),
      assigned: nextStream(okAnswers[1]),
    },
  }
}

async function loadMoreList(views: readonly ListView[]): Promise<void> {
  if (props.beforeRequest && !props.beforeRequest()) return
  if (identityChanged()) return
  const current = loaded.value
  if (current.kind !== 'ok' || !current.streams) return
  const mine = searchGeneration
  const query = taskSearchTerm(term.value)
  loadingMore.value = true
  loadMoreError.value = null
  const denied: FailureReason[] = []
  const answers = await Promise.all(views.map(async (view): Promise<ListTasksResult | undefined> => {
    let answer: ListTasksResult
    try {
      answer = await listTasks(view, current.streams![view].nextPage, 'all', query)
    } catch {
      return undefined
    }
    // Revoke the choice immediately, even while the other stream is still pending.
    const reason = deniedFailure(answer)
    if (reason !== null && mine === searchGeneration && !identityChanged()) {
      denied.push(reason)
      chosenId.value = null
      loaded.value = {
        kind: 'failed',
        reason: denied.includes('forbidden') ? 'forbidden' : denied.includes('org_missing') ? 'org_missing' : 'error',
      }
    }
    return answer
  }))
  if (mine !== searchGeneration) return
  if (identityChanged()) return
  const latest = loaded.value
  if (latest.kind !== 'ok' || !latest.streams) return
  const okAnswers: ListOk[] = []
  for (const answer of answers) {
    if (!answer || answer.kind !== 'ok') {
      loadMoreError.value = failureOf(answer)
      return
    }
    okAnswers.push(answer)
  }
  const items: unknown[] = okAnswers.flatMap((answer) => answer.items)
  if (!items.every(isListedRow)) {
    loadMoreError.value = 'error'
    return
  }
  const streams = { ...latest.streams }
  views.forEach((view, index) => {
    streams[view] = nextStream(okAnswers[index], latest.streams![view])
  })
  loaded.value = { ...latest, rows: mergedRows(latest.rows, items), streams }
}

function onLoadMore(event: MouseEvent): void {
  if (identityChanged()) return
  const state = loaded.value
  if (state.kind !== 'ok' || loadingMore.value) return
  loadMoreError.value = null
  const buffered = matchingLoadedRows.value.length > visibleCount.value
  if (buffered) visibleCount.value += MAX_ROWS
  // Keep focus on a reusable button, or move it before the button disappears or is disabled.
  if (event.currentTarget === document.activeElement && (!buffered || !okView.value?.hasMore)) {
    panelRef.value?.focus({ preventScroll: true })
  }
  if (buffered || props.mode !== 'list-item' || !state.streams) return
  const views = LIST_VIEWS.filter((view) => state.streams![view].nextPage !== undefined)
  if (views.length === 0) return
  visibleCount.value = Math.min(visibleCount.value, matchingLoadedRows.value.length) + MAX_ROWS
  const mine = searchGeneration
  void loadMoreList(views).finally(() => {
    if (mine === searchGeneration) loadingMore.value = false
  })
}

watch(() => props.visible, (open, wasOpen) => {
  if (wasOpen && !open) returnFocus()
  reset()
  if (open) {
    opener = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null
    openerDialog = opener?.closest<HTMLElement>('[role="dialog"]') ?? null
    void nextTick(() => inputRef.value?.focus())
  }
  if (open && props.mode === 'parent') void loadCandidates()
}, { immediate: true })

watch(() => [props.mode, props.taskId] as const, () => {
  reset()
  if (props.visible && props.mode === 'parent') void loadCandidates()
})

const stopSessionSwitch = onAuthSessionSwitch(() => { identityChanged() })
const onStorage = () => { identityChanged() }
if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)

onBeforeUnmount(() => {
  returnFocus()
  clearTimer()
  candidatesGeneration += 1
  searchGeneration += 1
  stopSessionSwitch()
  if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage)
})

function matchingRows(state: Extract<Loaded, { kind: 'ok' }>): PickerRow[] {
  const excluded = new Set(props.excludeIds ?? [])
  return state.rows.filter((row) => !excluded.has(row.id)
    && (props.mode !== 'parent' || titleHoldsTaskSearch(row.title, term.value)))
}

const matchingLoadedRows = computed<PickerRow[]>(() => {
  const state = loaded.value
  return state.kind === 'ok' ? matchingRows(state) : []
})

const duplicateTitles = computed<ReadonlySet<string>>(() => {
  const titles = new Set<string>()
  const duplicates = new Set<string>()
  for (const row of matchingLoadedRows.value) {
    if (titles.has(row.title)) duplicates.add(row.title)
    else titles.add(row.title)
  }
  return duplicates
})

const view = computed<PickerView>(() => {
  const state = loaded.value
  if (state.kind === 'failed') return state
  if (props.mode === 'parent' && taskSearchTerm(term.value) === '') return { kind: 'idle' }
  if (state.kind !== 'ok') return state
  const matching = matchingLoadedRows.value
  const serverHasMore = props.mode === 'list-item' && state.streams !== undefined
    && LIST_VIEWS.some((view) => state.streams![view].nextPage !== undefined)
  return {
    kind: 'ok',
    rows: matching.slice(0, visibleCount.value),
    hasMore: matching.length > visibleCount.value || serverHasMore,
  }
})

const okView = computed(() => (view.value.kind === 'ok' ? view.value : null))

function isBlankTitle(row: PickerRow): boolean {
  return taskSearchTerm(row.title) === ''
}

/** The title, or the id when the title is blank. */
function rowLabel(row: PickerRow): string {
  return isBlankTitle(row) ? row.id : row.title
}

/** Whether another loaded match shares the title, including a match on a later local page. */
function showsId(row: PickerRow): boolean {
  return !isBlankTitle(row) && duplicateTitles.value.has(row.title)
}

function failureCopy(reason: FailureReason): string {
  if (reason === 'forbidden') return t.value.actionForbidden
  if (reason === 'org_missing') return t.value.orgMissing
  return t.value.taskPickerLoadFailed
}

const failureText = computed(() => {
  const current = view.value
  return current.kind === 'failed' ? failureCopy(current.reason) : ''
})
const loadMoreFailureText = computed(() => loadMoreError.value === null ? '' : failureCopy(loadMoreError.value))

// One keydown listener for the whole panel, never one on the search box as well. Vue stamps an event
// at the first of its listeners the event reaches, and skips any later one attached in that same
// millisecond or after. With a second listener on the box taking the stamp, an Esc arriving in the
// millisecond the picker opened would skip this one and close what is around the picker too.
function onPanelKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    // An Escape the input method may be using cancels the composition, not the picker. It still goes
    // no further, and its default is held back: the search box is type="search", which Chromium
    // empties on Escape.
    if (isInputMethodKey(event)) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    event.preventDefault()
    event.stopPropagation()
    emit('close')
    return
  }
  if (event.key === 'Tab') {
    // Tab stays inside the picker: nothing around it sees the key, and focus moves here (unless the
    // input method took the key, see tasks/focusTrap.ts).
    event.stopPropagation()
    moveFocusWithin(event.currentTarget as HTMLElement, event)
    return
  }
  // Enter in the search box submits nothing around the picker.
  if (event.key === 'Enter' && event.target === inputRef.value) event.preventDefault()
}

/** Hands focus back to the opener once the picker is gone (after the DOM update): only when focus
 *  was in the picker or is on the page itself, never when it has moved to another element since. An
 *  opener that is disabled (a write it started still out) or no longer in the page hands it to the
 *  dialog it was in, while that dialog is still in the page; with both gone, nothing is focused. */
function returnFocus(): void {
  const target = opener
  const dialog = openerDialog
  opener = null
  openerDialog = null
  if (!target) return
  void nextTick(() => {
    const active = document.activeElement
    if (active && active !== document.body && active.isConnected) return
    if (target.isConnected && !target.matches(':disabled')) {
      target.focus()
      return
    }
    if (dialog?.isConnected) dialog.focus()
  })
}

function onInput(event: Event): void {
  visibleCount.value = MAX_ROWS
  chosenId.value = null
  loadingMore.value = false
  loadMoreError.value = null
  if (props.mode !== 'list-item') return
  clearTimer()
  const query = taskSearchTerm((event.target as HTMLInputElement).value)
  searchGeneration += 1
  loaded.value = { kind: 'idle' }
  if (query === '') return
  timer = setTimeout(() => {
    timer = null
    void runSearch(query)
  }, TASK_SEARCH_DEBOUNCE_MS)
}

/** The chosen row while it is on screen; only an id that can be placed in a request path leaves the
 *  picker. */
const chosen = computed<PickerRow | null>(() => {
  const current = okView.value
  if (!current || chosenId.value === null) return null
  const row = current.rows.find((entry) => entry.id === chosenId.value)
  return row && isPathSafeSegment(row.id) ? row : null
})

function onConfirm(): void {
  if (identityChanged()) return
  const row = chosen.value
  if (!row) return
  emit('confirm', { id: row.id, title: row.title })
}
</script>

<style scoped>
.task-picker__overlay { position: fixed; inset: 0; z-index: 130; background: rgba(0,0,0,.2); display: flex; align-items: center; justify-content: center; padding: 0 16px; }
.task-picker { background: #fff; border-radius: 6px; width: min(480px, calc(100vw - 32px)); max-height: 70vh; box-sizing: border-box; display: flex; flex-direction: column; gap: 8px; padding: 12px 16px; box-shadow: 0 10px 40px rgba(0,0,0,.18); }
.task-picker__label { font-size: 12px; color: #909399; }
.task-picker__input { border: 1px solid #dcdfe6; border-radius: 4px; padding: 8px; font-size: 16px; min-width: 0; }
.task-picker__body { overflow-y: auto; min-height: 80px; }
.task-picker__list { list-style: none; margin: 0; padding: 0; }
.task-picker__row-label { display: flex; align-items: center; gap: 8px; min-height: 40px; cursor: pointer; }
.task-picker__text { display: flex; flex-direction: column; min-width: 0; flex: 1; }
.task-picker__title { overflow-wrap: anywhere; }
.task-picker__id { font-size: 12px; color: #909399; overflow-wrap: anywhere; }
.task-picker__tag { font-size: 12px; color: #67c23a; white-space: nowrap; }
.task-picker__hint { margin: 8px 0; font-size: 13px; color: #909399; }
.task-picker__hint--warn { color: #e6a23c; }
.task-picker__load-more { display: block; margin: 8px auto; }
.task-picker__footer { display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
</style>
