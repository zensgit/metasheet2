<template>
  <TaskGroupBoard
    v-model:pending="pending"
    scope="user"
    :items="items"
    :groups="groupsResult.kind === 'ok' ? groupsResult.groups : null"
    :placements="placementsResult.kind === 'ok' ? placementsResult.placements : null"
    :unavailable="groupsResult.kind === 'unavailable' || placementsResult.kind === 'unavailable'"
    :truncated="truncated"
    :rows-filtered="rowsFiltered === true && rowsTruncated !== true"
    :rows-searched="rowsSearched"
    :rows-due-filtered="rowsDueFiltered"
    :can-manage="true"
    :identity-holds="identityHolds"
    :reload="reload"
    flat-testid="tasks-list"
    row-testid="tasks-list-item"
    @org-missing="emit('org-missing')"
  >
    <template #row="{ item }"><slot name="row" :item="item" /></template>
  </TaskGroupBoard>
</template>

<script setup lang="ts">
/**
 * The assigned view's personal groups on `/tasks` (M4 frontend design §2.4, §4.6; backend
 * `GET /api/task-groups`, `GET /api/task-groups/items`, PR-3a S8). TasksView mounts it only for the
 * assigned view with a non-empty list and hands it that list's rows; the rows' content comes from
 * TasksView's `row` slot, so the row actions stay TasksView's.
 *
 * Reads: the groups and the placements, in parallel when it mounts, each under its own generation.
 * Until both are in the rows render flat — the same `tasks-list` list and `tasks-list-item` rows as
 * the other views; when either read fails, flat with the "groups unavailable" notice; when both are
 * in, the board. Automatic transient failures retain the last good board for a later retry.
 * Automatic reads can report lost access even when the task rows span several pages.
 *
 * Writes go through the board, under this component's own `pending` (nothing else on `/tasks`
 * shares it). The board's re-read after a write is quiet: the groups and the placements, and — for
 * the refresh button and after a 404 — the rows as well, through TasksView's quiet list read.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import TaskGroupBoard from './TaskGroupBoard.vue'
import { listUserGroupItems, listUserGroups, type TaskGroup, type TaskListItem, type TaskPlacement } from '../../tasks/tasksApi'

const props = defineProps<{
  identityHolds: () => boolean
  /** The assigned view's rows, in the server's order. */
  items: TaskListItem[]
  /** TasksView's quiet re-read of the assigned view's rows. */
  reloadItems: (isCurrent?: () => boolean) => Promise<void>
  /** G2-core: the rows are filtered by status (未完成 / 已完成); the placements read is not, so the
   *  board keeps the placements of the hidden tasks in its index space (design §4.1). */
  rowsFiltered?: boolean
  /** Title search narrows the rows as well (the status filter may be 全部 meanwhile). */
  rowsSearched?: boolean
  /** The due filter narrows the rows as well. */
  rowsDueFiltered?: boolean
  /** More task pages remain. Keep all moves off until those rows have loaded. */
  rowsTruncated?: boolean
}>()

const emit = defineEmits<{ 'org-missing': []; forbidden: [] }>()

defineSlots<{ row(props: { item: TaskListItem }): unknown }>()

type GroupsState = { kind: 'loading' } | { kind: 'ok'; groups: TaskGroup[]; truncated: boolean } | { kind: 'unavailable' }
type PlacementsState =
  | { kind: 'loading' }
  | { kind: 'ok'; placements: TaskPlacement[]; truncated: boolean }
  | { kind: 'unavailable' }

const groupsResult = ref<GroupsState>({ kind: 'loading' })
const placementsResult = ref<PlacementsState>({ kind: 'loading' })
const pending = ref(false)

// Late-result guards: each read compares its generation; unmounting advances both.
let groupsGeneration = 0
let placementsGeneration = 0

const truncated = computed(
  () =>
    props.rowsTruncated === true ||
    (groupsResult.value.kind === 'ok' && groupsResult.value.truncated) ||
    (placementsResult.value.kind === 'ok' && placementsResult.value.truncated),
)

// RULED(2026-10-07): [R11] — personal groups belong to the assigned view only; the reads list
// the viewer's groups (exactly one default) and the placements of the tasks still assigned to the
// viewer.
// ASSUMPTION(task-m4-fe): [own-24] (PR-3a) — the default group's `id` is `null` before its row
// exists.
function keepAutomaticResult(result: { kind: string; status?: number }): boolean {
  if (result.kind === 'org_missing') emit('org-missing')
  if (result.kind === 'forbidden' || result.kind === 'not_found' || result.status === 401) emit('forbidden')
  return result.kind === 'ok'
}

/** `quiet` keeps what is showing until the answer lands. */
async function loadGroups(options: { quiet?: boolean; isCurrent?: () => boolean } = {}): Promise<void> {
  groupsGeneration += 1
  const mine = groupsGeneration
  if (!options.quiet) groupsResult.value = { kind: 'loading' }
  const result = await listUserGroups()
  if (mine !== groupsGeneration || !props.identityHolds() || options.isCurrent?.() === false) return
  if (options.isCurrent && !keepAutomaticResult(result)) return
  groupsResult.value =
    result.kind === 'ok' ? { kind: 'ok', groups: result.items, truncated: result.items.length < result.total } : { kind: 'unavailable' }
}

async function loadPlacements(options: { quiet?: boolean; isCurrent?: () => boolean } = {}): Promise<void> {
  placementsGeneration += 1
  const mine = placementsGeneration
  if (!options.quiet) placementsResult.value = { kind: 'loading' }
  const isSuperseded = () => mine !== placementsGeneration || !props.identityHolds() || options.isCurrent?.() === false
  const result = await listUserGroupItems({ isSuperseded })
  if (isSuperseded() || (options.isCurrent && !keepAutomaticResult(result))) return
  placementsResult.value =
    result.kind === 'ok'
      ? { kind: 'ok', placements: result.items, truncated: result.items.length < result.total }
      : { kind: 'unavailable' }
}

/** The board's re-read. [fe-40] the rows are TasksView's: `items` re-reads them through it. */
async function reload(options: { items?: boolean; isCurrent?: () => boolean } = {}): Promise<void> {
  await Promise.all([
    options.items ? props.reloadItems(options.isCurrent) : undefined,
    loadGroups({ quiet: true, isCurrent: options.isCurrent }),
    loadPlacements({ quiet: true, isCurrent: options.isCurrent }),
  ])
}

onMounted(() => {
  void loadGroups()
  void loadPlacements()
})

onBeforeUnmount(() => {
  groupsGeneration += 1
  placementsGeneration += 1
})
</script>
