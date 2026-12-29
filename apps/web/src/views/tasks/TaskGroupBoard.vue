<template>
  <div
    v-if="model"
    ref="rootRef"
    class="tasks-group-board"
    :class="{ 'tasks-group-board--compact': narrow }"
    data-testid="tasks-list"
    :data-scope="scope"
    :aria-busy="pending ? 'true' : 'false'"
  >
    <p class="tasks-group-board__live" aria-live="polite" data-testid="tasks-groups-live">{{ liveMessage }}</p>
    <p v-if="bannerMessage" class="tasks-group-board__error" data-testid="tasks-groups-banner" role="alert">{{ bannerMessage }}</p>
    <p v-if="reorderOffNotice" class="tasks-group-board__message" data-testid="tasks-groups-reorder-off" role="status">
      {{ t.groupsReorderOff }}
    </p>
    <!-- A named list counts unplaced tasks too, so its page reports the total. -->
    <p v-if="scope === 'user' && hiddenCount > 0 && !truncated" class="tasks-group-board__message" data-testid="tasks-groups-hidden-by-filter" role="status">
      {{
        rowsDueFiltered === true ? fmt.groupsHiddenByDueFilter(hiddenCount)
          : rowsSearched === true ? fmt.groupsHiddenBySearch(hiddenCount) : fmt.groupsHiddenByFilter(hiddenCount)
      }}
    </p>
    <div class="tasks-group-board__toolbar">
      <button
        ref="refreshRef"
        type="button"
        data-testid="tasks-groups-refresh"
        :disabled="pending"
        @keydown.enter="$event.repeat && $event.preventDefault()"
        @click="onRefresh"
      >{{ t.groupsRefresh }}</button>
    </div>

    <section
      v-for="(group, groupIndex) in boardGroups"
      :key="groupKey(group)"
      :id="narrow ? `tasks-group-${groupIndex}` : undefined"
      class="tasks-group"
      data-testid="tasks-group"
      :data-group-id="group.id ?? ''"
      :data-default="group.isDefault ? 'true' : 'false'"
      :aria-labelledby="`tasks-group-heading-${groupIndex}`"
      @dragover="onDragOver"
      @drop="onDropOnGroup(groupKey(group), $event)"
    >
      <header class="tasks-group__header">
        <h3 :id="`tasks-group-heading-${groupIndex}`" class="tasks-group__name" data-testid="tasks-group-name">{{ group.name }}</h3>
        <span class="tasks-group__count" data-testid="tasks-group-count">{{ fmt.groupsItemCount(countOf(group)) }}</span>
        <template v-if="canManage">
          <button
            v-if="narrow && countOf(group)"
            type="button"
            class="tasks-view__toggle"
            data-testid="tasks-group-organize"
            :aria-controls="`tasks-group-${groupIndex}`"
            :aria-describedby="`tasks-group-heading-${groupIndex}`"
            :aria-expanded="!collapsed(groupKey(group))"
            :disabled="pending"
            @click="toggleGroup(groupKey(group), $event)"
          >{{ t.organize }}</button>
          <TaskGroupOrderControls
            :group-name="group.name"
            :up-disabled="!groupOrderEnabled || groupIndex === 0"
            :down-disabled="!groupOrderEnabled || groupIndex === boardGroups.length - 1"
            @move="onGroupStep(group, $event)"
          />
          <form
            v-if="renamingKey === groupKey(group)"
            class="tasks-group__rename"
            data-testid="tasks-group-rename-form"
            @submit.prevent="onRename(group)"
          >
            <label :for="`tasks-group-rename-input-${groupIndex}`">{{ t.groupsRenameLabel }}</label>
            <input
              :id="`tasks-group-rename-input-${groupIndex}`"
              v-model="renameDraft"
              type="text"
              autocomplete="off"
              data-testid="tasks-group-rename-input"
              :disabled="pending"
              :aria-invalid="renameError ? 'true' : undefined"
              :aria-describedby="renameError ? `tasks-group-rename-error-${groupIndex}` : undefined"
              @input="renameError = null; noteInteraction()"
            />
            <button type="submit" data-testid="tasks-group-rename-submit" :disabled="pending || renameDraft.trim().length === 0">
              {{ t.save }}
            </button>
            <button type="button" data-testid="tasks-group-rename-cancel" :disabled="pending" @click="cancelRename(group)">{{ t.cancel }}</button>
            <p
              v-if="renameError"
              :id="`tasks-group-rename-error-${groupIndex}`"
              class="tasks-group-board__error"
              data-testid="tasks-group-rename-error"
              role="alert"
            >{{ codeMessage(renameError, t) }}</p>
          </form>
          <template v-else>
            <button
              type="button"
              data-testid="tasks-group-rename"
              :aria-label="fmt.groupsRenameNamed(group.name)"
              :aria-describedby="group.id === null ? `tasks-group-rename-hint-${groupIndex}` : undefined"
              :disabled="pending || group.id === null"
              @click="openRename(group)"
            >{{ t.listRename }}</button>
            <span
              v-if="group.id === null"
              :id="`tasks-group-rename-hint-${groupIndex}`"
              class="tasks-group-board__message"
              data-testid="tasks-group-rename-hint"
            >{{ t.groupsDefaultRenameHint }}</span>
          </template>
          <template v-if="!group.isDefault">
            <button
              v-if="confirmingDeleteKey !== groupKey(group)"
              type="button"
              data-testid="tasks-group-delete"
              :aria-label="fmt.groupsDeleteNamed(group.name)"
              :disabled="pending"
              @click="openDeleteConfirm(group)"
            >{{ t.groupsDelete }}</button>
            <span v-else data-testid="tasks-group-delete-confirm">
              <span id="tasks-group-delete-prompt" data-testid="tasks-group-delete-prompt">{{ fmt.groupsDeletePrompt(group.name) }}</span>
              <button
                type="button"
                data-testid="tasks-group-delete-confirm-yes"
                aria-describedby="tasks-group-delete-prompt"
                :disabled="pending"
                @keydown.enter="$event.repeat && $event.preventDefault()"
                @keydown.esc="cancelOnEscape($event, () => cancelDeleteConfirm(group))"
                @click="onDelete(group)"
              >{{ t.groupsDeleteConfirm }}</button>
              <button
                type="button"
                data-testid="tasks-group-delete-confirm-cancel"
                :disabled="pending"
                @keydown.esc="cancelOnEscape($event, () => cancelDeleteConfirm(group))"
                @click="cancelDeleteConfirm(group)"
              >
                {{ t.cancel }}
              </button>
            </span>
          </template>
          <p
            v-if="deleteError && deleteError.key === groupKey(group)"
            class="tasks-group-board__error"
            data-testid="tasks-group-delete-error"
            role="alert"
          >{{ codeMessage(deleteError.code, t) }}</p>
        </template>
      </header>

      <ol class="tasks-group__items" data-testid="tasks-group-items" @keydown.capture="onListRemoveKey">
        <li
          v-for="(taskId, index) in orderedIds(group)"
          :key="taskId"
          class="tasks-group-board__row"
          :data-testid="rowTestid"
          :data-task-id="taskId"
          :aria-label="titleOf(taskId)"
          @dragover="onDragOver"
          @drop.stop="onDropOnRow(groupKey(group), taskId, $event)"
        >
          <span
            v-if="canManage && !collapsed(groupKey(group))"
            class="tasks-group-board__handle"
            data-testid="tasks-group-drag-handle"
            role="img"
            :aria-label="t.groupsDragHandle"
            :draggable="dragEnabled ? 'true' : 'false'"
            @dragstart="onDragStart(taskId, $event)"
            @dragend="onDragEnd"
          ></span>
          <slot name="row" :item="rowOf(taskId)" :collapsed="collapsed(groupKey(group))" />
          <span v-if="canManage && !collapsed(groupKey(group))" class="tasks-group-board__moves">
            <button
              type="button"
              data-testid="tasks-group-move-up"
              data-move="up"
              :aria-label="fmt.groupsMoveUpNamed(titleOf(taskId))"
              :disabled="!movesEnabled || index === 0"
              @click="onStep(taskId, -1)"
            >{{ t.groupsMoveUp }}</button>
            <button
              type="button"
              data-testid="tasks-group-move-down"
              data-move="down"
              :aria-label="fmt.groupsMoveDownNamed(titleOf(taskId))"
              :disabled="!movesEnabled || index === orderedIds(group).length - 1"
              @click="onStep(taskId, 1)"
            >{{ t.groupsMoveDown }}</button>
            <select
              data-testid="tasks-group-move-to"
              data-move="group"
              :aria-label="fmt.groupsMoveToNamed(titleOf(taskId))"
              :value="groupKey(group)"
              :disabled="!movesEnabled"
              @change="onPickGroup(taskId, groupKey(group), $event)"
            >
              <option v-for="option in boardGroups" :key="groupKey(option)" :value="groupKey(option)">{{ option.name }}</option>
            </select>
          </span>
        </li>
      </ol>

      <template v-if="group.isDefault && tailIds.length > 0">
        <h4 :id="`tasks-group-unsorted-heading-${groupIndex}`" class="tasks-group__unsorted-heading" data-testid="tasks-group-unsorted-heading">
          {{ t.groupsUnsorted }}
        </h4>
        <ol
          class="tasks-group__items"
          data-testid="tasks-group-unsorted"
          :aria-labelledby="`tasks-group-unsorted-heading-${groupIndex}`"
          @keydown.capture="onListRemoveKey"
        >
          <li
            v-for="taskId in tailIds"
            :key="taskId"
            class="tasks-group-board__row"
            :data-testid="rowTestid"
            :data-task-id="taskId"
            :aria-label="titleOf(taskId)"
            @dragover="onDragOver"
            @drop.stop="onDropOnRow(DEFAULT_GROUP_KEY, taskId, $event)"
          >
            <slot name="row" :item="rowOf(taskId)" :collapsed="collapsed(DEFAULT_GROUP_KEY)" />
            <span v-if="canManage && !collapsed(DEFAULT_GROUP_KEY)" class="tasks-group-board__moves">
              <button
                type="button"
                data-testid="tasks-group-add-to-order"
                data-move="join"
                :aria-label="fmt.groupsAddToOrderNamed(titleOf(taskId))"
                :disabled="!movesEnabled"
                @click="onJoinOrder(taskId)"
              >{{ t.groupsAddToOrder }}</button>
              <select
                data-testid="tasks-group-move-to"
                data-move="group"
                :aria-label="fmt.groupsMoveToNamed(titleOf(taskId))"
                :value="DEFAULT_GROUP_KEY"
                :disabled="!movesEnabled"
                @change="onPickGroup(taskId, DEFAULT_GROUP_KEY, $event)"
              >
                <option v-for="option in boardGroups" :key="groupKey(option)" :value="groupKey(option)">{{ option.name }}</option>
              </select>
            </span>
          </li>
        </ol>
      </template>

      <p v-if="countOf(group) === 0" class="tasks-group-board__message" data-testid="tasks-group-empty">{{ t.groupsEmpty }}</p>
    </section>

    <form v-if="canManage" class="tasks-group-board__create" data-testid="tasks-groups-create-form" @submit.prevent="onCreate">
      <label for="tasks-groups-create-input">{{ t.groupsCreateLabel }}</label>
      <input
        id="tasks-groups-create-input"
        v-model="newGroupName"
        type="text"
        autocomplete="off"
        data-testid="tasks-groups-create-input"
        :placeholder="t.groupsCreatePlaceholder"
        :disabled="pending || atGroupCap"
        :aria-invalid="createError ? 'true' : undefined"
        :aria-describedby="createError ? 'tasks-groups-create-error' : undefined"
        @input="createError = null; noteInteraction()"
      />
      <button type="submit" data-testid="tasks-groups-create-submit" :disabled="pending || atGroupCap || newGroupName.trim().length === 0">
        {{ t.groupsCreate }}
      </button>
      <p v-if="atGroupCap" class="tasks-group-board__message" data-testid="tasks-groups-create-limit" role="status">{{ t.codeLimitGroups }}</p>
      <p
        v-if="createErrorMessage"
        id="tasks-groups-create-error"
        class="tasks-group-board__error"
        data-testid="tasks-groups-create-error"
        role="alert"
      >{{ createErrorMessage }}</p>
    </form>
  </div>

  <template v-else>
    <p v-if="showUnavailable" class="tasks-group-board__message" data-testid="tasks-groups-unavailable" role="status">
      {{ t.groupsUnavailable }}
    </p>
    <div v-if="showUnavailable" class="tasks-group-board__toolbar">
      <button
        ref="refreshRef"
        type="button"
        data-testid="tasks-groups-refresh"
        :disabled="pending"
        @keydown.enter="$event.repeat && $event.preventDefault()"
        @click="onRefresh"
      >{{ t.groupsRefresh }}</button>
    </div>
    <button
      v-if="narrow && canManage && items.length"
      type="button"
      class="tasks-view__toggle"
      data-testid="tasks-group-organize"
      aria-controls="tasks-group-flat"
      :aria-expanded="!collapsed(null)"
      :disabled="pending"
      @click="toggleGroup(null, $event)"
    >{{ t.organize }}</button>
    <ul
      v-if="items.length > 0"
      ref="rootRef"
      :id="narrow ? 'tasks-group-flat' : undefined"
      class="tasks-group-board__flat"
      :class="{ 'tasks-group-board--compact': narrow }"
      :data-testid="flatTestid"
      @keydown.capture="onListRemoveKey"
    >
      <li v-for="item in items" :key="item.id" class="tasks-group-board__row" :data-testid="rowTestid" :data-task-id="item.id" :aria-label="item.title">
        <slot name="row" :item="item" :collapsed="collapsed(null)" />
      </li>
    </ul>
  </template>
</template>

<script setup lang="ts">
/**
 * The grouping board (M4 frontend design §4.4, §6; backend PR-3a §3.5), shared by the list page
 * (`scope: 'list'`) and the assigned view's personal groups (`scope: 'user'`).
 *
 * The host reads the rows, the groups and the placements and passes them in; the board renders,
 * moves and writes. Until both group reads are in — and when one failed, or the groups cannot hold
 * a board — the rows render as a flat list, with a notice when the groups are unavailable. Each
 * row's content comes from the host's `row` slot. Group names show as the server sends them, the
 * default group's included ([fe-41]). Order and move rules: `tasks/tasksGroupBoard.ts`.
 *
 * Moves — the handle (drag and drop) or the row's keyboard controls (up, down, join the order,
 * move to a group) — send one PUT per gesture. The board shows the move at once; an ok waits for
 * the host's re-read of the groups and the placements and then shows the server's order; a failure
 * puts the order back and says why in the board's banner: `INVALID_POSITION` and `INVALID_GROUP`
 * re-read the groups and the placements, a 404 re-reads the rows as well. Moves are offered to a
 * manager only, and only while nothing was cut short and every placement names a shown row and a
 * known group; otherwise the order still shows, the move controls are disabled and a notice says so.
 * G2-core: when the host filtered the rows by status (`rowsFiltered`), a placement whose task is not
 * a row is a hidden entry instead — counted in the move's position, not shown, and named by a
 * status line — so the filter alone never turns moves off.
 * If focus stayed put during a keyboard move and its reload, it returns to the same control of
 * the same task, or to the task's group select when that control is disabled or gone.
 *
 * Group writes (create, rename, delete, column order) wait for the server, then for the host's re-read. The
 * default group has no delete; the personal default group cannot be renamed before its row exists.
 * Opening a group's rename focuses the name input, opening its delete confirmation focuses the
 * confirm button (which the prompt describes), and cancelling either focuses the group's button
 * that comes back (`[fe-50]`).
 *
 * One write at a time across the host page and the board (`v-model:pending`; a local flag also
 * refuses a second write in the same tick). The refresh button is a write for this rule. An answer
 * that lands after the board unmounted touches nothing; a write still in flight at unmount hands
 * the shared flag back.
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import TaskGroupOrderControls from './TaskGroupOrderControls.vue'
import { TASKS_EN, TASKS_FMT_EN, TASKS_FMT_ZH, TASKS_ZH, codeMessage, type TasksText } from '../../tasks/labels'
import {
  createTaskListGroup,
  createUserGroup,
  deleteTaskListGroup,
  deleteUserGroup,
  placeTaskInListGroup,
  placeTaskInUserGroup,
  renameTaskListGroup,
  renameUserGroup,
  type TaskGroup,
  type TaskGroupScope,
  type TaskListItem,
  type TaskPlacement,
  type WriteFailure,
} from '../../tasks/tasksApi'
import { checkGroupName, normalizeUserText } from '../../tasks/tasksDraft'
import { focusAfterSwap } from '../../tasks/tasksFocus'
import { isInputMethodKey } from '../../tasks/focusTrap'
import { reorderTaskListGroups, reorderUserGroups } from '../../tasks/tasksGroupOrderApi'
import { applyGroupOrder, planGroupOrderStep } from '../../tasks/tasksGroupOrder'
import { useTaskGroupBoardRefresh } from '../../tasks/useTaskGroupBoardRefresh'
import {
  DEFAULT_GROUP_KEY,
  GROUP_CAP,
  applyMove,
  buildBoardModel,
  groupKey,
  locateTask,
  planDrop,
  planJoinOrder,
  planStep,
  planToGroup,
  shownIds,
  type BoardModel,
  type PlannedMove,
} from '../../tasks/tasksGroupBoard'

const props = defineProps<{
  scope: TaskGroupScope
  narrow?: boolean
  identityHolds: () => boolean
  /** Host interactions also supersede an automatic read that started before them. */
  hostInteractionGeneration?: () => number
  /** The list every list-scope request goes to (the page's route id). */
  listId?: string
  /** The rows, in the server's order. */
  items: TaskListItem[]
  /** `null` until the read is in, and after it failed. */
  groups: TaskGroup[] | null
  placements: TaskPlacement[] | null
  /** A group read failed. */
  unavailable: boolean
  /** The rows, the groups or the placements stopped short of their `total`. */
  truncated: boolean
  /** G2-core: the host filtered the rows by status, so a placement whose task is not a row is a
   *  hidden entry of the server's index space (design task-g2-core-design-20261011.md §4.1). */
  rowsFiltered?: boolean
  dragDisabled?: boolean
  /** The rows are also narrowed by the list page's title search, so the line about hidden entries
   *  names the search rather than the status filter. */
  rowsSearched?: boolean
  /** The rows are also narrowed by the due filter: the line then names the filters as a whole, since
   *  any of them may be what hides an entry. */
  rowsDueFiltered?: boolean
  /** Group writes and moves are offered. */
  canManage: boolean
  /** Shared with the host through `v-model:pending`. */
  pending: boolean
  /** The host's quiet re-read of the groups and the placements — and of the rows with `items`. */
  reload: (options?: { items?: boolean; isCurrent?: () => boolean }) => Promise<void>
  /** `data-testid` of the flat list. */
  flatTestid: string
  /** `data-testid` of every row. */
  rowTestid: string
}>()

const emit = defineEmits<{
  'update:pending': [value: boolean]
  'org-missing': []
  'refresh-unmount': []
  'board-ready': [refresh: HTMLButtonElement | null]
}>()

// [fe-33] each row's content is the host's: the flat list and the board render the same slot.
defineSlots<{ row(props: { item: TaskListItem; collapsed: boolean }): unknown }>()

const { isZh } = useLocale()
const t = computed<TasksText>(() => (isZh.value ? TASKS_ZH : TASKS_EN))
const fmt = computed(() => (isZh.value ? TASKS_FMT_ZH : TASKS_FMT_EN))

type MoveControl = 'up' | 'down' | 'join' | 'group'

type Banner = { kind: 'not_found' } | { kind: 'forbidden' } | { kind: 'error' } | { kind: 'code'; code: string }

const rootRef = ref<HTMLElement | null>(null)
const refreshRef = ref<HTMLButtonElement | null>(null)
/** A move's order, shown from the click until the re-read it waits for is back. */
const override = ref<BoardModel | null>(null)
const banner = ref<Banner | null>(null)
const liveMessage = ref('')
const newGroupName = ref('')
const createError = ref<string | null>(null)
const renamingKey = ref<string | null>(null)
const renameDraft = ref('')
const renameError = ref<string | null>(null)
const confirmingDeleteKey = ref<string | null>(null)
const deleteError = ref<{ key: string; code: string } | null>(null)
const dragTaskId = ref<string | null>(null)

// Late-result guard: a write compares its token; unmounting advances it.
let writeToken = 0
let writing = false
let interactionGeneration = 0

function noteInteraction(): void {
  interactionGeneration += 1
}

watch(() => props.pending, (pending) => {
  if (pending) noteInteraction()
})

const baseModel = computed<BoardModel | null>(() =>
  props.groups !== null && props.placements !== null
    ? buildBoardModel(props.groups, props.placements, props.items, { rowsFiltered: props.rowsFiltered === true })
    : null,
)
const model = computed<BoardModel | null>(() => override.value ?? baseModel.value)
const boardGroups = computed<TaskGroup[]>(() => model.value?.groups ?? [])
const tailIds = computed<string[]>(() => (model.value?.tail ?? []).filter(isLoaded))

// [fe-37] groups that cannot hold a board read as unavailable.
const showUnavailable = computed(
  () => props.unavailable || (props.groups !== null && props.placements !== null && baseModel.value === null),
)

// The rows can arrive before the group reads decide which toolbar to show.
watch(refreshRef, (button) => {
  if (button && !props.pending) emit('board-ready', model.value ? button : null)
})

const rowsById = computed(() => new Map(props.items.map((item) => [item.id, item])))

// The pending order cannot show rows that were absent when the move started.
watch(rowsById, (_rows, previous) => {
  if (override.value && props.items.some((item) => !previous.has(item.id))) override.value = null
})

/** A move in flight shows the order it started from, and the rows may be read again meanwhile. */
function isLoaded(taskId: string): boolean {
  return rowsById.value.has(taskId)
}

function rowOf(taskId: string): TaskListItem {
  return rowsById.value.get(taskId) as TaskListItem
}

function titleOf(taskId: string): string {
  return rowsById.value.get(taskId)?.title ?? taskId
}

/** The group's placed rows as shown: its order without the hidden entries. */
function orderedIds(group: TaskGroup): string[] {
  return model.value === null ? [] : shownIds(model.value, groupKey(group)).filter(isLoaded)
}

/** Placements kept in the index space but not shown, because the rows are status-filtered. */
const hiddenCount = computed(() => model.value?.hidden.length ?? 0)

function countOf(group: TaskGroup): number {
  return orderedIds(group).length + (group.isDefault ? tailIds.value.length : 0)
}

// The flat list has no group key. The unsorted tail shares the default group's key.
const openGroups = ref(new Set<string | null>())

function collapsed(key: string | null): boolean {
  return props.narrow === true && !openGroups.value.has(key)
}

function toggleGroup(key: string | null, event: MouseEvent): void {
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus()
  if (openGroups.value.has(key)) openGroups.value.delete(key)
  else openGroups.value.add(key)
}

function revealTask(taskId: string): void {
  if (!model.value) openGroups.value.add(null)
  else {
    const location = locateTask(model.value, taskId)
    if (location) openGroups.value.add(location.key)
  }
}

// Disabling the confirm button can blur it before the rows change.
function pendingRemoval(): Element | null {
  return props.pending ? rootRef.value?.querySelector('[data-testid="tasks-list-detail-item-remove-confirm"]') ?? null : null
}

watch(() => props.canManage, () => openGroups.value.clear())

watch(() => props.narrow, async (small) => {
  const active = document.activeElement
  if (small && props.canManage) {
    if (!props.pending) openGroups.value.clear()
    const control = pendingRemoval() ?? (active?.matches('button, select') ? active : null)
    const taskId = control?.closest<HTMLElement>('[data-task-id]')?.dataset.taskId
    if (taskId) revealTask(taskId)
  } else if (active?.matches('[data-testid="tasks-group-organize"]')) {
    const group = document.getElementById(active.getAttribute('aria-controls') ?? '')
    await nextTick()
    if (document.activeElement !== document.body) return
    const first = group?.querySelector<HTMLElement>('[data-task-id] :is(button:enabled, select:enabled)')
    ;(first ?? group?.querySelector<HTMLElement>('a[href]'))?.focus()
  }
})

// [fe-35] the board's index space must be the server's for a move to count right. Under a status
// filter the hidden entries keep it so (`tasks/tasksGroupBoard.ts`, G2-core design §4.1).
const movesAllowed = computed(
  () => props.canManage && model.value !== null && model.value.consistent && !props.truncated,
)
const movesEnabled = computed(() => movesAllowed.value && !props.pending)
const dragEnabled = computed(() => movesEnabled.value && !props.dragDisabled)
watch(dragEnabled, enabled => { if (!enabled) dragTaskId.value = null })
const reorderOffNotice = computed(() => props.canManage && model.value !== null && !props.pending && !movesAllowed.value)
const groupOrderAllowed = computed(
  () => movesAllowed.value && boardGroups.value.length > 1 && boardGroups.value.every((group) => group.id !== null),
)
const groupOrderEnabled = computed(
  () => groupOrderAllowed.value && !props.pending && renamingKey.value === null && confirmingDeleteKey.value === null,
)
const atGroupCap = computed(() => boardGroups.value.length >= GROUP_CAP)

// [fe-34] the board's failures take its own banner, not the host page's.
const bannerMessage = computed<string | null>(() => {
  const current = banner.value
  if (current === null) return null
  switch (current.kind) {
    case 'not_found':
      return t.value.groupsNotFound
    case 'forbidden':
      return t.value.groupsForbidden
    case 'code':
      return codeMessage(current.code, t.value)
    default:
      return t.value.actionFailed
  }
})

const createErrorMessage = computed<string | null>(() => {
  const code = createError.value
  if (code === null) return null
  // ASSUMPTION(task-m4-fe): [D14] — `LIMIT` here is the group cap.
  if (code === 'LIMIT') return t.value.codeLimitGroups
  return codeMessage(code, t.value)
})

// ---- writes ----------------------------------------------------------------------------------

/** The token of a write allowed to start now, or `null` while another write is in flight. */
function beginWrite(): number | null {
  if (props.pending || writing) return null
  if (!props.identityHolds()) return null
  noteInteraction()
  writing = true
  emit('update:pending', true)
  banner.value = null
  createError.value = null
  renameError.value = null
  deleteError.value = null
  liveMessage.value = ''
  writeToken += 1
  return writeToken
}

// An observed switch unmounts the board; a silent one may first be noticed by the reply.
function writeIsCurrent(token: number): boolean {
  return token === writeToken && props.identityHolds()
}

function endWrite(token: number): void {
  if (token !== writeToken) return
  writing = false
  emit('update:pending', false)
}

/** A failed write: `ORG_MISSING` goes to the host's guidance block, a 422 / 409 code to the
 *  caller's spot, a 403 / any other failure to the banner; a 404 takes the banner and re-reads the
 *  rows, the groups and the placements. */
async function applyFailure(result: WriteFailure, onCode: (code: string) => void): Promise<void> {
  switch (result.kind) {
    case 'org_missing':
      emit('org-missing')
      return
    case 'validation':
    case 'conflict':
      onCode(result.code)
      return
    case 'forbidden':
      banner.value = { kind: 'forbidden' }
      return
    case 'not_found':
      banner.value = { kind: 'not_found' }
      await props.reload({ items: true })
      return
    default:
      banner.value = { kind: 'error' }
  }
}

function groupNameOf(board: BoardModel, key: string): string {
  return board.groups.find((group) => groupKey(group) === key)?.name ?? ''
}

// RULED(2026-10-07): [R11] — one default group per container; a task sits in at most one
// group; the placement PUT names the default group with `null` in both scopes.
// [fe-05] one PUT per gesture; the unsorted tail joins the order one row at a time.
async function runMove(move: PlannedMove | null, control: MoveControl | null): Promise<void> {
  const board = model.value
  if (move === null || board === null || !movesAllowed.value) return
  const from = locateTask(board, move.taskId)
  const token = beginWrite()
  if (token === null) return
  if (control !== null) watchMoveFocus(move.taskId, control)
  if (props.scope === 'list') openGroups.value.add(move.key)
  const applied = applyMove(board, move)
  // The place the user sees: the shown index, which the PUT position exceeds by the hidden entries
  // before it.
  // Sorting inside a group says nothing about which group the task belongs to: if a colleague has moved
  // it since this board was read, the server refuses. Choosing another group is a decision of its own.
  const expected = from !== null && from.key === move.key ? move.groupId : undefined
  const shownPlace = shownIds(applied, move.key).indexOf(move.taskId) + 1
  override.value = applied
  liveMessage.value = t.value.groupsSaving
  try {
    const result =
      props.scope === 'list'
        ? await placeTaskInListGroup(props.listId ?? '', move.taskId, move.groupId, move.position, expected)
        : await placeTaskInUserGroup(move.taskId, move.groupId, move.position, expected)
    if (!writeIsCurrent(token)) return
    if (result.kind === 'ok') {
      // The server renumbers the target group and may land the default group's row: both reads.
      await props.reload()
      if (!writeIsCurrent(token)) return
      override.value = null
      liveMessage.value =
        from !== null && from.key === move.key
          ? fmt.value.groupsMovedTo(shownPlace)
          : fmt.value.groupsMovedToGroup(groupNameOf(board, move.key), shownPlace)
      return
    }
    override.value = null
    liveMessage.value = ''
    if (result.kind === 'validation' || result.kind === 'conflict') {
      // [fe-43] both codes read the code table's copy and re-read the groups and the placements.
      banner.value = { kind: 'code', code: result.code }
      if (['INVALID_POSITION', 'INVALID_GROUP', 'TASK_GROUP_CHANGED'].includes(result.code)) await props.reload()
      return
    }
    await applyFailure(result, () => undefined)
  } finally {
    endWrite(token)
    // A failed move can return to another group after the user has focused something else.
    if (token === writeToken && props.scope === 'list' && props.canManage) revealTask(move.taskId)
    if (control !== null) void restoreFocus(token, move.taskId, control)
  }
}

/** [fe-38] after a keyboard move: the same control of the same task, or the task's group select
 *  when that control is disabled or gone. */
async function restoreFocus(token: number, taskId: string, control: MoveControl): Promise<void> {
  await nextTick()
  if (!takeMoveFocus(token)) return
  const root = rootRef.value
  if (root === null) return
  const row = Array.from(root.querySelectorAll<HTMLElement>('[data-task-id]')).find(
    (element) => element.getAttribute('data-task-id') === taskId,
  )
  if (row === undefined) return
  const preferred = row.querySelector<HTMLButtonElement | HTMLSelectElement>(`[data-move="${control}"]`)
  const target = preferred !== null && !preferred.disabled ? preferred : row.querySelector<HTMLSelectElement>('[data-move="group"]')
  target?.focus()
}

watch(() => model.value !== null, async (shown) => {
  const active = document.activeElement
  if (props.pending && props.canManage && props.scope === 'list') {
    const prompt = pendingRemoval()
    const removing = prompt?.closest<HTMLElement>('[data-task-id]')?.dataset.taskId
    if (removing) revealTask(removing)
    else if (shown && openGroups.value.has(null)) {
      for (const group of boardGroups.value) if (countOf(group)) openGroups.value.add(groupKey(group))
    } else if (!shown && openGroups.value.size) openGroups.value.add(null)
    // The list restores focus after removal finishes.
    if (prompt?.contains(active)) return
  }
  // An automatic refresh can replace the focused button without a click.
  if (active && active === refreshRef.value && !props.pending) {
    await nextTick()
    if (document.activeElement === document.body) refreshRef.value?.focus()
    return
  }
  if (!shown) return
  // Keep the task, or the first position if none of the old tasks survived the reload.
  const taskId = active?.closest<HTMLElement>('[data-task-id]')?.dataset.taskId
  if (taskId === undefined) return
  const first = active?.hasAttribute('data-focus-first')
  const answer = active?.closest('.tasks-view__complete-confirm') ? active.getAttribute('data-testid') : null
  const onTitle = active?.matches('a')
  await nextTick()
  if (document.activeElement !== document.body) return
  const rows = Array.from(rootRef.value?.querySelectorAll<HTMLElement>('[data-task-id]') ?? [])
  const row = first ? rows[0] : rows.find((element) => element.dataset.taskId === taskId)
  if (row === undefined) return
  // Keep the answer that had the focus. A question the page opened meanwhile starts on its last button, cancel.
  const answers = Array.from(row.querySelectorAll<HTMLElement>('.tasks-view__complete-confirm button'))
  const question = answers.find((button) => button.dataset.testid === answer) ?? answers[answers.length - 1]
  if (question && !onTitle) {
    question.focus()
    return
  }
  row.tabIndex = -1
  row.focus()
})

async function restoreGroupFocus(token: number, groupId: string, step: -1 | 1): Promise<void> {
  await nextTick()
  if (!takeMoveFocus(token)) return
  const root = rootRef.value
  if (root === null) return
  const section = Array.from(root.querySelectorAll<HTMLElement>('[data-group-id]')).find(
    (element) => element.getAttribute('data-group-id') === groupId,
  )
  if (section === undefined) return
  const preferred = section.querySelector<HTMLButtonElement>(`[data-column-move="${step < 0 ? 'up' : 'down'}"]`)
  const fallback = section.querySelector<HTMLButtonElement>(`[data-column-move="${step < 0 ? 'down' : 'up'}"]`)
  const target = preferred !== null && !preferred.disabled ? preferred : fallback
  if (target !== null && !target.disabled) target.focus()
}

async function runGroupOrder(group: TaskGroup, step: -1 | 1): Promise<void> {
  const board = model.value
  const groupId = group.id
  if (board === null || groupId === null || !groupOrderEnabled.value) return
  const plan = planGroupOrderStep(board.groups, groupId, step)
  if (plan === null) return
  const token = beginWrite()
  if (token === null) return
  watchMoveFocus(groupId, step)
  override.value = applyGroupOrder(board, plan.order)
  liveMessage.value = t.value.groupsSaving
  try {
    const result = props.scope === 'list'
      ? await reorderTaskListGroups(props.listId ?? '', { expectedOrder: plan.expectedOrder, order: plan.order })
      : await reorderUserGroups({ expectedOrder: plan.expectedOrder, order: plan.order })
    if (!writeIsCurrent(token)) return
    if (result.kind === 'ok') {
      await props.reload()
      if (!writeIsCurrent(token)) return
      override.value = null
      liveMessage.value = fmt.value.groupsColumnMovedTo(group.name, plan.order.indexOf(groupId) + 1)
      return
    }
    override.value = null
    liveMessage.value = ''
    if (result.kind === 'validation' || result.kind === 'conflict') {
      banner.value = { kind: 'code', code: result.code }
      if (result.code === 'INVALID_GROUP_ORDER' || result.code === 'GROUP_ORDER_CONFLICT') await props.reload()
      return
    }
    await applyFailure(result, () => undefined)
  } finally {
    endWrite(token)
    void restoreGroupFocus(token, groupId, step)
  }
}

function onGroupStep(group: TaskGroup, step: -1 | 1): void {
  void runGroupOrder(group, step)
}

function onStep(taskId: string, step: -1 | 1): void {
  const board = model.value
  if (board === null) return
  void runMove(planStep(board, taskId, step), step < 0 ? 'up' : 'down')
}

function onJoinOrder(taskId: string): void {
  const board = model.value
  if (board === null) return
  void runMove(planJoinOrder(board, taskId), 'join')
}

function onPickGroup(taskId: string, currentKey: string, event: Event): void {
  const select = event.target as HTMLSelectElement
  const picked = select.value
  // A pick is a request: the select shows the task's group until the board moves the task.
  select.value = currentKey
  const board = model.value
  if (board === null) return
  void runMove(planToGroup(board, taskId, picked), 'group')
}

// [fe-36] the handle starts a drag; a row takes a drop before it, or after it on its lower half;
// a group's free space and the unsorted tail take a drop at the end of the group's order.
function onDragStart(taskId: string, event: DragEvent): void {
  if (!dragEnabled.value) {
    event.preventDefault()
    return
  }
  noteInteraction()
  dragTaskId.value = taskId
  const transfer = event.dataTransfer
  if (transfer) {
    transfer.effectAllowed = 'move'
    transfer.setData('text/plain', taskId)
    const row = (event.currentTarget as HTMLElement | null)?.closest('li')
    if (row) transfer.setDragImage(row, 16, 16)
  }
}

function onDragEnd(): void {
  dragTaskId.value = null
}

function onDragOver(event: DragEvent): void {
  if (dragTaskId.value === null) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
}

function onDropOnRow(key: string, rowId: string, event: DragEvent): void {
  const taskId = dragTaskId.value
  if (taskId === null) return
  event.preventDefault()
  dragTaskId.value = null
  const board = model.value
  if (board === null) return
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const after = typeof event.clientY === 'number' && event.clientY > box.top + box.height / 2
  void runMove(planDrop(board, taskId, key, rowId, after), null)
}

function onDropOnGroup(key: string, event: DragEvent): void {
  const taskId = dragTaskId.value
  if (taskId === null) return
  event.preventDefault()
  dragTaskId.value = null
  const board = model.value
  if (board === null) return
  void runMove(planDrop(board, taskId, key, null, false), null)
}

// ASSUMPTION(task-m4-fe): [D14] — a group name is 1–100 code points after normalization; the
// pre-check only saves a round trip.
async function onCreate(): Promise<void> {
  if (!props.canManage || atGroupCap.value) return
  createError.value = null
  const check = checkGroupName(newGroupName.value)
  if (check !== 'ok') {
    createError.value = check
    return
  }
  const name = normalizeUserText(newGroupName.value) ?? ''
  const token = beginWrite()
  if (token === null) return
  try {
    const result = props.scope === 'list' ? await createTaskListGroup(props.listId ?? '', name) : await createUserGroup(name)
    if (!writeIsCurrent(token)) return
    if (result.kind === 'ok') {
      newGroupName.value = ''
      await props.reload()
      return
    }
    await applyFailure(result, (code) => {
      createError.value = code
    })
  } finally {
    endWrite(token)
  }
}

// ASSUMPTION(task-m4-fe): [own-24] (PR-3a) — the personal default group has no id before its row
// exists and cannot be renamed until then.
function openRename(group: TaskGroup): void {
  if (props.pending || group.id === null) return
  noteInteraction()
  renamingKey.value = groupKey(group)
  renameDraft.value = group.name
  renameError.value = null
  void focusAfterSwap(() => rootRef.value, 'tasks-group-rename-input')
}

function closeRename(): void {
  renamingKey.value = null
  renameDraft.value = ''
  renameError.value = null
}

/** [fe-50] the group's section, where its rename and delete controls come back. */
function sectionOf(group: TaskGroup): { attr: string; value: string } {
  return { attr: 'data-group-id', value: group.id ?? '' }
}

/** The rename form's cancel button: the group's rename button comes back and takes focus. */
function cancelRename(group: TaskGroup): void {
  closeRename()
  void focusAfterSwap(() => rootRef.value, 'tasks-group-rename', sectionOf(group))
}

function openDeleteConfirm(group: TaskGroup): void {
  noteInteraction()
  confirmingDeleteKey.value = groupKey(group)
  void focusAfterSwap(() => rootRef.value, 'tasks-group-delete-confirm-yes', sectionOf(group))
}

function cancelDeleteConfirm(group: TaskGroup): void {
  confirmingDeleteKey.value = null
  void focusAfterSwap(() => rootRef.value, 'tasks-group-delete', sectionOf(group))
}

function cancelOnEscape(event: KeyboardEvent, cancel: () => void): void {
  if (props.pending || writing || isInputMethodKey(event)) return
  event.preventDefault()
  event.stopPropagation()
  cancel()
}

// The list page supplies its own remove confirmation through the row slot in both layouts.
function onListRemoveKey(event: KeyboardEvent): void {
  if (props.scope !== 'list' || !(event.target instanceof HTMLButtonElement)) return
  if (event.key === 'Enter' && event.repeat && event.target.dataset.testid === 'tasks-list-detail-item-remove-confirm-yes') {
    event.preventDefault()
  }
  if (event.key !== 'Escape') return
  const prompt = event.target.closest('[data-testid="tasks-list-detail-item-remove-confirm"]')
  const cancel = prompt?.querySelector<HTMLButtonElement>('[data-testid="tasks-list-detail-item-remove-confirm-cancel"]')
  if (cancel) cancelOnEscape(event, () => cancel.click())
}

async function onRename(group: TaskGroup): Promise<void> {
  const groupId = group.id
  if (groupId === null) return
  renameError.value = null
  const check = checkGroupName(renameDraft.value)
  if (check !== 'ok') {
    renameError.value = check
    return
  }
  const name = normalizeUserText(renameDraft.value) ?? ''
  const token = beginWrite()
  if (token === null) return
  try {
    const result =
      props.scope === 'list' ? await renameTaskListGroup(props.listId ?? '', groupId, name) : await renameUserGroup(groupId, name)
    if (!writeIsCurrent(token)) return
    if (result.kind === 'ok') {
      closeRename()
      await props.reload()
      return
    }
    await applyFailure(result, (code) => {
      renameError.value = code
    })
  } finally {
    endWrite(token)
  }
}

// RULED(2026-10-07): [R11] — deleting a group sends its tasks back to the default group; the
// default group is never deleted.
async function onDelete(group: TaskGroup): Promise<void> {
  const groupId = group.id
  if (groupId === null || group.isDefault) return
  const key = groupKey(group)
  const token = beginWrite()
  if (token === null) return
  try {
    const result = props.scope === 'list' ? await deleteTaskListGroup(props.listId ?? '', groupId) : await deleteUserGroup(groupId)
    if (!writeIsCurrent(token)) return
    confirmingDeleteKey.value = null
    if (result.kind === 'ok') {
      await props.reload()
      return
    }
    await applyFailure(result, (code) => {
      deleteError.value = { key, code }
    })
  } finally {
    endWrite(token)
  }
}

// Focus may move elsewhere and back to the body before the reply arrives.
let restoreFor: 'refresh' | 'move' | null = null
function watchFocus(action: 'refresh' | 'move'): void {
  restoreFor = action
  document.addEventListener('focusin', cancelFocusRestore, true)
  if (action === 'move') {
    // Some browsers don't focus clicked buttons. Capture skips the click that started this move.
    document.addEventListener('click', cancelFocusRestore, true)
    window.addEventListener('blur', cancelFocusRestore)
  }
}

function cancelFocusRestore(): void {
  restoreFor = null
  document.removeEventListener('focusin', cancelFocusRestore, true)
  document.removeEventListener('click', cancelFocusRestore, true)
  window.removeEventListener('blur', cancelFocusRestore)
}

function watchMoveFocus(id: string, control: MoveControl | -1 | 1): void {
  const active = document.activeElement
  const onControl = typeof control === 'string'
    ? active?.getAttribute('data-move') === control &&
      active.closest<HTMLElement>('[data-task-id]')?.dataset.taskId === id
    : active?.getAttribute('data-column-move') === (control < 0 ? 'up' : 'down') &&
      active.closest<HTMLElement>('[data-group-id]')?.dataset.groupId === id
  if (active === document.body || (onControl && rootRef.value?.contains(active))) watchFocus('move')
}

function takeMoveFocus(token: number): boolean {
  if (token !== writeToken || restoreFor !== 'move') return false
  cancelFocusRestore()
  return props.identityHolds()
}

async function onRefresh(event: MouseEvent): Promise<void> {
  const token = beginWrite()
  if (token === null) return
  if (event.currentTarget === document.activeElement) watchFocus('refresh')
  try {
    await props.reload({ items: true })
  } finally {
    endWrite(token)
    // The new button may still be disabled while the rows load.
    await nextTick()
    if (restoreFor === 'refresh' && document.activeElement === document.body) {
      refreshRef.value?.focus()
    }
    cancelFocusRestore()
  }
}

useTaskGroupBoardRefresh({
  identityHolds: props.identityHolds,
  interactionGeneration: () => interactionGeneration + (props.hostInteractionGeneration?.() ?? 0),
  canRefresh: () =>
    !props.pending && !writing && override.value === null && dragTaskId.value === null &&
    renamingKey.value === null && confirmingDeleteKey.value === null && newGroupName.value.trim() === '',
  reload: props.reload,
})

onBeforeUnmount(() => {
  if (restoreFor === 'refresh') emit('refresh-unmount')
  cancelFocusRestore()
  noteInteraction()
  writeToken += 1
  // A write still in flight hands the shared flag back here: its answer never reaches the host.
  if (writing) {
    writing = false
    emit('update:pending', false)
  }
})
</script>

<style scoped>
.tasks-group-board {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.tasks-group-board__live {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.tasks-group-board__toolbar {
  display: flex;
  justify-content: flex-end;
}

.tasks-group {
  padding: 8px 12px;
  border: 1px solid var(--el-border-color-lighter, #eee);
  border-radius: 6px;
}

.tasks-group__header,
.tasks-group__rename,
.tasks-group-board__create {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.tasks-group__name {
  margin: 0;
  font-size: 15px;
}

.tasks-group__count,
.tasks-group-board__message,
.tasks-group__unsorted-heading {
  color: var(--el-text-color-secondary, #666);
}

.tasks-group__unsorted-heading {
  margin: 8px 0 0;
  font-size: 13px;
}

.tasks-group__items,
.tasks-group-board__flat {
  list-style: none;
  margin: 0;
  padding: 0;
}

.tasks-group-board__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  padding: 8px 0;
  border-bottom: 1px solid var(--el-border-color-lighter, #eee);
}

.tasks-group-board__handle {
  cursor: grab;
  color: var(--el-text-color-secondary, #666);
  user-select: none;
}

.tasks-group-board__handle::before {
  content: '\22EE\22EE';
}

.tasks-group-board__handle[draggable='false'] {
  cursor: default;
  opacity: 0.4;
}

.tasks-group-board__moves {
  display: inline-flex;
  gap: 4px;
  margin-left: auto;
}

/* Up to 960px: long words in block text break instead of widening the board (`break-word` leaves
   min-content sizes alone, so labels in the rows keep their words). The group header row wraps, so
   its labels keep their width and only a part wider than the whole line, such as a long group name
   in the delete prompt, breaks. The move controls wrap, and the move-to select (which sizes itself
   to the longest group name) and the create input are capped at the row. */
@media (max-width: 960px) {
  .tasks-group-board {
    overflow-wrap: break-word;
  }

  .tasks-group__header {
    overflow-wrap: anywhere;
  }

  .tasks-group__name {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .tasks-group-board__moves {
    flex-wrap: wrap;
    max-width: 100%;
  }

  .tasks-group-board__moves select,
  .tasks-group-board__create input {
    max-width: 100%;
    min-width: 0;
  }
}

/* Narrow screens: the move controls (the fallback for dragging rows) take a line of their own
   under the row content, left-aligned, with the select filling what is left of that line. */
@media (max-width: 720px) {
  .tasks-group {
    padding: 8px;
  }

  .tasks-group-board__moves {
    flex: 1 1 100%;
    margin-left: 0;
  }

  .tasks-group-board__moves select {
    flex: 1 1 8em;
  }
}

.tasks-group-board__error {
  flex-basis: 100%;
  margin: 0;
  color: var(--el-color-danger, #c45656);
}

@media (max-width: 640px) {
  .tasks-group-board--compact {
    overflow-wrap: anywhere;
  }

  .tasks-group-board--compact .tasks-group-board__row {
    gap: 4px 8px;
    padding: 4px 0;
  }

  .tasks-group-board--compact .tasks-group__rename,
  .tasks-group-board--compact .tasks-group__column-moves {
    flex-wrap: wrap;
    min-width: 0;
  }
}
</style>
