<template>
  <div class="tasks-list-members__backdrop">
    <div
      ref="dialogRef"
      class="tasks-list-members"
      role="dialog"
      aria-modal="true"
      aria-labelledby="tasks-list-members-title"
      data-testid="tasks-list-members-dialog"
      :aria-busy="pending ? 'true' : 'false'"
      :inert="pickerOpen || undefined"
      @keydown="onKeydown"
    >
      <h2 id="tasks-list-members-title" ref="titleRef" tabindex="-1" data-testid="tasks-list-members-title">{{ t.membersTitle }}</h2>

      <p v-if="bannerMessage" class="tasks-list-members__error" data-testid="tasks-list-members-error" role="alert">{{ bannerMessage }}</p>

      <p v-if="readState.kind === 'loading'" class="tasks-list-members__message" data-testid="tasks-list-members-loading">{{ t.loading }}</p>
      <p
        v-else-if="readState.kind === 'not_found'"
        class="tasks-list-members__message"
        data-testid="tasks-list-members-not-found"
        role="status"
      >{{ t.listWriteNotFound }}</p>
      <p
        v-else-if="readState.kind === 'forbidden'"
        class="tasks-list-members__message"
        data-testid="tasks-list-members-forbidden"
        role="status"
      >{{ t.listForbidden }}</p>
      <p
        v-else-if="readState.kind === 'error'"
        class="tasks-list-members__message"
        data-testid="tasks-list-members-load-error"
        role="alert"
      >{{ t.membersLoadFailed }}</p>

      <!-- [fe-31] every write control needs the roster: none renders before the read is ok. -->
      <template v-else>
        <p v-if="readState.members.length === 0" class="tasks-list-members__message" data-testid="tasks-list-members-empty">
          {{ t.membersEmpty }}
        </p>
        <ul v-else class="tasks-list-members__list" data-testid="tasks-list-members">
          <li
            v-for="row in readState.members"
            :key="row.userId"
            class="tasks-list-members__row"
            data-testid="tasks-list-member"
            :data-user-id="row.userId"
            :data-role="row.role"
          >
            <span data-testid="tasks-list-member-id">{{ memberLabel(row.userId) }}</span>
            <span data-testid="tasks-list-member-role">{{ roleLabel(row.role) }}</span>
            <span v-if="row.userId === list.createdBy" data-testid="tasks-list-member-creator">{{ t.membersCreatorMark }}</span>
            <!-- The select shows the server's role: `:value` follows the row, and only a server answer
                 replaces the row. -->
            <select
              v-if="canChangeRole(row)"
              data-testid="tasks-list-member-role-select"
              :aria-label="fmt.membersRoleFor(memberLabel(row.userId))"
              :value="row.role"
              :disabled="pending"
              @change="onRoleChange(row, $event)"
            >
              <option value="read">{{ t.listRoleRead }}</option>
              <option value="edit">{{ t.listRoleEdit }}</option>
            </select>
            <template v-if="canTransferTo(row)">
              <button
                v-if="confirmingTransferId !== row.userId"
                type="button"
                data-testid="tasks-list-member-transfer"
                :aria-label="fmt.membersTransferNamed(memberLabel(row.userId))"
                :disabled="pending"
                @click="openTransferConfirm(row.userId)"
              >{{ t.membersTransfer }}</button>
              <span v-else data-testid="tasks-list-member-transfer-confirm">
                <span id="tasks-list-member-transfer-prompt" role="status" data-testid="tasks-list-member-transfer-prompt">{{
                  fmt.membersTransferPrompt(memberLabel(row.userId))
                }}</span>
                <button
                  type="button"
                  data-testid="tasks-list-member-transfer-confirm-yes"
                  aria-describedby="tasks-list-member-transfer-prompt"
                  :disabled="pending"
                  @click="onTransfer(row.userId)"
                >{{ t.membersTransferConfirm }}</button>
                <button
                  type="button"
                  data-testid="tasks-list-member-transfer-confirm-cancel"
                  :disabled="pending"
                  @click="cancelTransferConfirm(row.userId)"
                >{{ t.cancel }}</button>
              </span>
            </template>
            <button
              v-if="canRemove(row)"
              type="button"
              data-testid="tasks-list-member-remove"
              :aria-label="fmt.membersRemoveNamed(memberLabel(row.userId))"
              :disabled="pending"
              @click="onRemove(row.userId)"
            >{{ t.remove }}</button>
            <p
              v-if="rowError !== null && rowError.userId === row.userId"
              class="tasks-list-members__error"
              data-testid="tasks-list-member-error"
              role="alert"
            >{{ codeMessage(rowError.code, t) }}</p>
          </li>
        </ul>

        <form v-if="canAddMembers" class="tasks-list-members__add" data-testid="tasks-list-add-member-form" @submit.prevent="onAdd">
          <button
            ref="pickButton"
            type="button"
            data-testid="tasks-list-add-member-pick"
            aria-haspopup="dialog"
            :disabled="pending || remainingSlots === 0"
            @click="openPicker"
          >{{ t.membersPickByName }}</button>
          <button
            type="button"
            class="tasks-list-members__toggle"
            data-testid="tasks-list-add-member-toggle"
            :aria-expanded="addByIdOpen"
            :disabled="pending || atMemberCap || (!addByIdOpen && remainingSlots === 0)"
            @click="addByIdOpen = !addByIdOpen"
          >{{ t.addByIdToggle }}</button>
          <strong v-if="pendingPeople.length" id="tasks-list-pending-title" class="tasks-list-members__pending">{{ t.peoplePendingMember }}</strong>
          <ul
            v-if="pendingPeople.length"
            class="tasks-list-members__list tasks-list-members__pending"
            aria-labelledby="tasks-list-pending-title"
          >
            <li
              v-for="person in pendingPeople"
              :key="person.id"
              class="tasks-list-members__row"
              data-testid="tasks-list-add-member-pending"
              :data-pending-id="person.id"
            >
              <span>{{ pendingLabel(person) }}</span>
              <button
                type="button"
                data-testid="tasks-list-add-member-discard"
                :aria-label="fmt.membersRemovePending(pendingLabel(person))"
                :disabled="pending"
                @click="discardPerson(person.id)"
              >{{ t.remove }}</button>
            </li>
          </ul>
          <template v-if="addByIdOpen">
            <label for="tasks-list-add-member-input">{{ t.membersAddLabel }}</label>
            <input
              id="tasks-list-add-member-input"
              v-model="newMemberId"
              type="text"
              autocomplete="off"
              data-testid="tasks-list-add-member-input"
              :placeholder="t.membersAddPlaceholder"
              :disabled="pending || atMemberCap || (!typedId && remainingSlots === 0)"
              :aria-invalid="typedIdError ? 'true' : undefined"
              :aria-describedby="typedIdError ? 'tasks-list-add-member-error' : undefined"
              @input="clearAddFeedback"
            />
          </template>
          <label for="tasks-list-add-member-role">{{ t.membersAddRoleLabel }}</label>
          <select
            id="tasks-list-add-member-role"
            v-model="newMemberRole"
            data-testid="tasks-list-add-member-role"
            :disabled="pending || atMemberCap"
          >
            <option value="read">{{ t.listRoleRead }}</option>
            <option value="edit">{{ t.listRoleEdit }}</option>
          </select>
          <button
            type="submit"
            data-testid="tasks-list-add-member-submit"
            :disabled="pending || atMemberCap || pendingIds.size === 0"
          >{{ t.membersAdd }}</button>
          <p v-if="atMemberCap" class="tasks-list-members__message" data-testid="tasks-list-add-member-cap" role="status">
            {{ t.codeLimitMembers }}
          </p>
          <p
            v-if="addErrorMessage"
            id="tasks-list-add-member-error"
            class="tasks-list-members__error"
            data-testid="tasks-list-add-member-error"
            role="alert"
          >{{ addErrorMessage }}</p>
        </form>

        <div v-if="canLeave" class="tasks-list-members__leave">
          <button
            v-if="!confirmingLeave"
            type="button"
            data-testid="tasks-list-leave"
            :disabled="pending"
            @click="openLeaveConfirm"
          >{{ t.membersLeave }}</button>
          <span v-else data-testid="tasks-list-leave-confirm">
            <span id="tasks-list-leave-prompt" role="status" data-testid="tasks-list-leave-prompt">{{ t.membersLeavePrompt }}</span>
            <button
              type="button"
              data-testid="tasks-list-leave-confirm-yes"
              aria-describedby="tasks-list-leave-prompt"
              :disabled="pending"
              @click="onLeave"
            >{{ t.membersLeaveConfirm }}</button>
            <button type="button" data-testid="tasks-list-leave-confirm-cancel" :disabled="pending" @click="cancelLeaveConfirm">
              {{ t.cancel }}
            </button>
          </span>
          <p v-if="leaveError !== null" class="tasks-list-members__error" data-testid="tasks-list-leave-error" role="alert">
            {{ codeMessage(leaveError, t) }}
          </p>
        </div>
      </template>

      <p v-if="addResultMessage" class="tasks-list-members__message" data-testid="tasks-list-add-member-result" role="status">
        {{ addResultMessage }}
      </p>
      <button type="button" class="tasks-list-members__close" data-testid="tasks-list-members-close" :disabled="pending" @click="close">
        {{ t.membersClose }}
      </button>
    </div>
    <TaskPeoplePicker
      v-if="pickerOpen"
      visible
      mode="list-member"
      :member-ids="memberIds"
      :pending-ids="pendingIds"
      :remaining-slots="remainingSlots"
      :before-request="canSearch"
      @identity-change="memberNames.identityHolds"
      @confirm="onPeoplePicked"
      @close="pickerOpen = false"
    />
  </div>
</template>

<script setup lang="ts">
/**
 * The members dialog of `/task-lists/:id` (M4 frontend design §5; backend `GET` / `POST
 * /api/task-lists/:id/members`, `PATCH` / `DELETE …/members/:userId`, `POST …/transfer-owner`,
 * PR-3a S6). Mounted by TaskListView while open; it reads the roster when it mounts.
 *
 * Abilities. The list carries `myRole`, `createdBy` and `ownerId` and no ability flags, so the
 * controls follow the design's inference (§5.1); the server still decides every write, and a 404 /
 * 422 it answers renders as usual:
 *   - add a member, change a role, remove a member: `myRole` is `edit` or `owner`;
 *   - a row's role can change unless it is the owner's row or the viewer's own row;
 *   - a row can be removed unless it is the creator's, the owner's or the viewer's own row;
 *   - those two row controls wait for the viewer's own id (hidden while it is pending or could not
 *     be resolved: the viewer's own row cannot be told apart before);
 *   - transfer: the viewer is the owner, on every row but the owner's;
 *   - leave: the viewer's id is known, the viewer is not the creator and not the owner.
 *
 * Writes. One at a time across the page and this dialog (`v-model:pending`; a local flag also
 * refuses a second write in the same tick, before the page's flag reaches this component). A
 * write's ok replaces the roster with the response's `members` — no re-read. A transfer's ok also
 * has the page re-read the list (its `ownerId` and `myRole` changed) and holds `pending` until
 * that read lands. A leave's ok tells the page, which closes the dialog and goes to `/tasks`. A
 * 404 says the list is not available, has the page re-read the list, and — when the dialog is
 * still showing — re-reads the roster. A transfer or leave that succeeded tells the lists bus even
 * when its answer lands after the dialog closed: the viewer's own role or membership changed.
 *
 * Errors land next to what caused them: the add form, the row acted on (role, remove, transfer),
 * the leave button; a 404 / 403 / any other failure takes the dialog's banner; `ORG_MISSING`
 * switches the page to its guidance block.
 *
 * Names. A paged row with displayName shows that list name, or the id when it is null or blank, and
 * is not looked up in the directory. A row that omits the field keeps the directory lookup. Two rows
 * with the same name show the name and the id; the row controls and the transfer prompt use that
 * text. A member write's roster has no names: a row already named keeps that name, and a new id is
 * looked up. Another account or org drops the names, and a roster that lands after that change, or
 * after the dialog has moved on to another list, does not put the old names back.
 *
 * Focus: the title takes focus on open; Tab and Shift+Tab move through the dialog's controls and
 * wrap inside it (every Tab is moved by the shared trap, `[fe-12]`, except one the input method
 * took); Escape and the close button close it (both inert while a write is in flight) and the page
 * puts focus back on the button that opened it. Once a write lands, focus that ended up outside the
 * dialog comes back in (`[fe-48]`): to the control the write started from while it is still there
 * and usable, else to the title. The transfer and leave confirmations swap out the button that
 * opened them (`[fe-49]`): opening one focuses its confirm button, which its prompt describes (the
 * prompt is also a status message); cancelling it focuses the button that comes back.
 */
import { computed, nextTick, onBeforeUnmount, onBeforeUpdate, onMounted, onUpdated, ref, shallowRef, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { TASKS_EN, TASKS_FMT_EN, TASKS_FMT_ZH, TASKS_ZH, codeMessage, type TasksText } from '../../tasks/labels'
import { isInputMethodKey, moveFocusWithin } from '../../tasks/focusTrap'
import { focusAfterSwap } from '../../tasks/tasksFocus'
import TaskPeoplePicker, { type TaskPeoplePicked } from '../../tasks/TaskPeoplePicker.vue'
import {
  addTaskListMember,
  changeTaskListMemberRole,
  listTaskListMembers,
  removeTaskListMember,
  transferTaskListOwner,
  type TaskList,
  type TaskListAssignableRole,
  type TaskListMember,
  type TaskListMembership,
  type TaskListRole,
  type WriteFailure,
} from '../../tasks/tasksApi'
import { notifyListsChanged } from '../../tasks/tasksListsBus'
import { createTaskPeopleNames } from '../../tasks/taskPeopleNames'

const props = defineProps<{
  /** The id every request of this dialog goes to (the page's route id). */
  listId: string
  /** The list as the page last read it. */
  list: TaskList
  currentUserId: string | null
  currentUserStatus: 'pending' | 'known' | 'unavailable'
  /** Shared with the page through `v-model:pending`. */
  pending: boolean
  /** The page's quiet re-read of the list; awaited while `pending` is held. */
  reloadList: () => Promise<void>
}>()

const emit = defineEmits<{
  'update:pending': [value: boolean]
  close: []
  left: []
  'org-missing': []
  'identity-change': []
}>()

const { isZh } = useLocale()
const t = computed<TasksText>(() => (isZh.value ? TASKS_ZH : TASKS_EN))
const fmt = computed(() => (isZh.value ? TASKS_FMT_ZH : TASKS_FMT_EN))

// ASSUMPTION(task-m4-fe): [D14] — at most 100 members per list.
const MEMBER_CAP = 100

type ReadState =
  | { kind: 'loading' }
  | { kind: 'ok'; members: TaskListMembership[] }
  | { kind: 'not_found' }
  | { kind: 'forbidden' }
  | { kind: 'error' }

type Banner = 'not_found' | 'forbidden' | 'error'

const readState = ref<ReadState>({ kind: 'loading' })
const banner = ref<Banner | null>(null)
const rowError = ref<{ userId: string; code: string } | null>(null)
const addError = ref<string | null>(null)
const leaveError = ref<string | null>(null)

type PendingPerson = { id: string; name: string }
type AddResult = { count: number; remaining: number; keptRole: number; failed?: PendingPerson & { shared: boolean }; unknown?: boolean }

const pickButton = ref<HTMLButtonElement | null>(null)
const pickerOpen = ref(false)
const pendingPeople = ref<PendingPerson[]>([])
const addResult = ref<AddResult | null>(null)
const addByIdOpen = ref(false)
const newMemberId = ref('')
const typedId = computed(() => addByIdOpen.value ? newMemberId.value.trim() : '')
const typedIdError = computed(() => addError.value !== null && pendingPeople.value.length === 0)
let addGeneration = 0
// [fe-29] a new member starts with the narrower role.
const newMemberRole = ref<TaskListAssignableRole>('read')
const confirmingTransferId = ref<string | null>(null)
const confirmingLeave = ref(false)
// List names from the paged roster. A write roster does not carry them. Dropped when the account
// or org changes (see the header).
const scopedMemberNames = shallowRef<ReadonlyMap<string, string | null>>(new Map())

function clearScopedMemberNames(): void {
  scopedMemberNames.value = new Map()
}

const memberNames = createTaskPeopleNames({
  onSwitch() {
    resetAdd()
    clearScopedMemberNames()
    emit('identity-change')
  },
})

function acceptMemberNames(items: readonly TaskListMember[], switches: number): void {
  if (!memberNames.identityHolds() || memberNames.identitySwitches() !== switches) return
  const next = new Map<string, string | null>()
  const legacyIds: string[] = []
  for (const item of items) {
    if (item.displayName === undefined) legacyIds.push(item.userId)
    else next.set(item.userId, item.displayName?.trim() || null)
  }
  scopedMemberNames.value = next
  if (legacyIds.length) void memberNames.request(legacyIds)
}

const dialogRef = ref<HTMLElement | null>(null)
const titleRef = ref<HTMLElement | null>(null)

// Late-result guards: the read compares its generation, a write its token; unmounting advances both.
let readGeneration = 0
// The list the page held when the roster was last asked for.
let rosterReadUnder: TaskList | null = null
let writeToken = 0
let writing = false
// [fe-48] the control a write started from. While the write is out every control is disabled, and
// a browser moves focus off a disabled control to <body> (the focus fixup rule; jsdom does not); a
// transfer or a removal also takes its control away. Focus left on <body> sits outside this modal,
// where neither Escape nor the Tab wrap is heard — seen in a real browser in FE-8.
let focusBeforeWrite: HTMLElement | null = null

// RULED(2026-10-07): [R12] — the list's role rules (design §5.1): `edit` manages members like
// the owner, only the owner transfers, the creator and the owner are never removed, `owner` is
// never given directly.
const canManageMembers = computed(() => props.list.myRole === 'edit' || props.list.myRole === 'owner')

/** The viewer's own id once resolved; `null` while it is pending or could not be resolved. */
const viewerId = computed(() => (props.currentUserStatus === 'known' ? props.currentUserId : null))

const rosterSaysReadOnly = computed(() => {
  const state = readState.value
  return state.kind === 'ok' && state.members.some((row) => row.userId === viewerId.value && row.role === 'read')
})

// The roster can show a demotion before the page next reads the list.
const canAddMembers = computed(() => canManageMembers.value && readState.value.kind === 'ok' && !rosterSaysReadOnly.value)

// [fe-28] never the viewer's own row, and no row before the viewer's id is known.
function canChangeRole(row: TaskListMembership): boolean {
  return canManageMembers.value && row.role !== 'owner' && viewerId.value !== null && row.userId !== viewerId.value
}

function canRemove(row: TaskListMembership): boolean {
  return (
    canManageMembers.value &&
    row.userId !== props.list.createdBy &&
    row.role !== 'owner' &&
    viewerId.value !== null &&
    row.userId !== viewerId.value
  )
}

function canTransferTo(row: TaskListMembership): boolean {
  return props.list.myRole === 'owner' && row.userId !== props.list.ownerId
}

// ASSUMPTION(task-m4-fe): [own-14] (PR-3a) — a member leaves through the same DELETE; the creator
// cannot, and the owner transfers first.
const canLeave = computed(
  () => viewerId.value !== null && viewerId.value !== props.list.createdBy && props.list.myRole !== 'owner',
)

const atMemberCap = computed(() => readState.value.kind === 'ok' && readState.value.members.length >= MEMBER_CAP)
const memberIds = computed(() => new Set(readState.value.kind === 'ok' ? readState.value.members.map((row) => row.userId) : []))
const pendingIds = computed(() => {
  const ids = new Set(pendingPeople.value.map((person) => person.id))
  if (typedId.value) ids.add(typedId.value)
  return ids
})
const remainingSlots = computed(() => {
  if (readState.value.kind !== 'ok') return 0
  let slots = MEMBER_CAP - readState.value.members.length
  for (const id of pendingIds.value) {
    if (!memberIds.value.has(id)) slots -= 1
  }
  return Math.max(0, slots)
})

function roleLabel(role: TaskListRole): string {
  if (role === 'owner') return t.value.listRoleOwner
  if (role === 'edit') return t.value.listRoleEdit
  return t.value.listRoleRead
}

/** The name a row shows before the shared-name suffix: a list name, or the directory name when the
 *  paged row omitted displayName. A present null or blank list name is no name. */
function baseName(userId: string): string {
  const scoped = scopedMemberNames.value
  if (scoped.has(userId)) return scoped.get(userId) ?? ''
  return memberNames.nameOf(userId)
}

// How many roster rows show each name, so that a name two rows share can be told apart by the id.
const nameCounts = computed(() => {
  const counts = new Map<string, number>()
  const state = readState.value
  if (state.kind !== 'ok') return counts
  for (const row of state.members) {
    const name = baseName(row.userId)
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return counts
})

/** A member as the dialog shows them: the name, the id when there is none, and the name with the id
 *  when another row shows the same name. Rows, their controls' names and the transfer prompt all
 *  use it. */
function memberLabel(userId: string): string {
  const name = baseName(userId)
  if (!name) return userId
  return (nameCounts.value.get(name) ?? 0) > 1 ? `${name} · ${userId}` : name
}

function pendingLabel(person: PendingPerson): string {
  if (!person.name) return person.id
  const shared = pendingPeople.value.some((other) => other.id !== person.id && other.name === person.name)
  return shared || nameCounts.value.has(person.name) ? `${person.name} · ${person.id}` : person.name
}

const addResultMessage = computed(() => {
  const result = addResult.value
  if (!result) return null
  const { count, failed, remaining, keptRole } = result
  const kept = keptRole > 0 ? fmt.value.membersRoleKept(keptRole) : ''
  if (!failed) return fmt.value.membersAddResult(count, remaining) + kept
  // A namesake added in the same batch may get their name on the roster only later.
  const label = failed.name && failed.shared ? `${failed.name} · ${failed.id}` : pendingLabel(failed)
  return (result.unknown
    ? fmt.value.membersAddUnknown(count, label, remaining)
    : fmt.value.membersAddFailed(count, label, remaining)) + kept
})

const bannerMessage = computed<string | null>(() => {
  switch (banner.value) {
    case 'not_found':
      return t.value.listWriteNotFound
    case 'forbidden':
      return t.value.listWriteForbidden
    case 'error':
      return t.value.actionFailed
    default:
      return null
  }
})

const addErrorMessage = computed<string | null>(() => {
  const code = addError.value
  if (code === null) return null
  // ASSUMPTION(task-m4-fe): [D14] — `LIMIT` here is the member cap.
  if (code === 'LIMIT') return t.value.codeLimitMembers
  return codeMessage(code, t.value)
})

// ---- the roster read -------------------------------------------------------------------------

/** The roster (one page: the member cap fits in it); true once a roster is shown. `quiet` keeps the rows until the answer
 *  lands. A 404 has the page re-read the list unless `reloadListOnNotFound` is false. */
async function loadMembers(options: {
  quiet?: boolean
  reloadListOnNotFound?: boolean
  keepOnError?: boolean
  isCurrent?: () => boolean
} = {}): Promise<boolean> {
  if (!memberNames.identityHolds()) return false
  const mine = ++readGeneration
  rosterReadUnder = props.list
  const switches = memberNames.identitySwitches()
  if (!options.quiet) readState.value = { kind: 'loading' }
  const isSuperseded = () => mine !== readGeneration || options.isCurrent?.() === false
    || !memberNames.identityHolds() || memberNames.identitySwitches() !== switches
  const result = await listTaskListMembers(props.listId, { isSuperseded })
  if (isSuperseded()) return false
  switch (result.kind) {
    case 'ok':
      readState.value = { kind: 'ok', members: result.items.map(({ userId, role }) => ({ userId, role })) }
      acceptMemberNames(result.items, switches)
      return true
    case 'org_missing':
      emit('org-missing')
      break
    case 'not_found':
      readState.value = { kind: 'not_found' }
      if (options.reloadListOnNotFound !== false) await props.reloadList()
      break
    case 'forbidden':
      readState.value = { kind: 'forbidden' }
      break
    default:
      if (!options.keepOnError) readState.value = { kind: 'error' }
  }
  return false
}

// ---- writes ----------------------------------------------------------------------------------

let writeIdentitySwitches = 0

function writeAccountHolds(): boolean {
  return memberNames.identityHolds() && memberNames.identitySwitches() === writeIdentitySwitches
}

/** The token of a write allowed to start now, or `null` while another write is in flight. */
function beginWrite(): number | null {
  if (props.pending || writing) return null
  if (!memberNames.identityHolds()) return null
  writeIdentitySwitches = memberNames.identitySwitches()
  writing = true
  const active = document.activeElement
  focusBeforeWrite = active instanceof HTMLElement && dialogRef.value?.contains(active) ? active : null
  emit('update:pending', true)
  banner.value = null
  rowError.value = null
  clearAddFeedback()
  leaveError.value = null
  writeToken += 1
  return writeToken
}

function endWrite(token: number): void {
  if (token !== writeToken) return
  memberNames.identityHolds()
  writing = false
  emit('update:pending', false)
  void returnFocus()
}

/** [fe-48] After a write: focus already inside the dialog stays; focus outside it goes back to the
 *  control the write started from when that control is still in the dialog and enabled, else to
 *  the title. A dialog that closed in the meantime (a leave) is left alone. */
async function returnFocus(): Promise<void> {
  const target = focusBeforeWrite
  focusBeforeWrite = null
  await nextTick()
  const dialog = dialogRef.value
  if (!dialog) return
  const active = document.activeElement
  if (active instanceof HTMLElement && dialog.contains(active)) return
  if (target && target.isConnected && dialog.contains(target) && !(target as HTMLButtonElement).disabled) {
    target.focus()
    return
  }
  titleRef.value?.focus()
}

/** [fe-31] A failed write: `ORG_MISSING` goes to the page's guidance block, a 422 / 409 code to
 *  the caller's spot, a 403 / any other failure to the banner. A 404 takes the banner and has the
 *  page re-read the list (design §5.3); when the dialog is still showing after that, the roster is
 *  read again too, and the answer is true when that read showed a roster. */
async function applyFailure(result: WriteFailure, token: number, onCode: (code: string) => void, isCurrent?: () => boolean): Promise<boolean> {
  switch (result.kind) {
    case 'org_missing':
      emit('org-missing')
      break
    case 'validation':
    case 'conflict':
      onCode(result.code)
      break
    case 'forbidden':
      banner.value = 'forbidden'
      break
    case 'not_found':
      banner.value = 'not_found'
      await props.reloadList()
      if (token !== writeToken || !writeAccountHolds() || isCurrent?.() === false) return false
      return loadMembers({ quiet: true, reloadListOnNotFound: false, keepOnError: isCurrent !== undefined, isCurrent })
    default:
      banner.value = 'error'
  }
  return false
}

/** A write's ok: the response carries the whole roster ([fe-04]) and no names. Rows that already
 *  have a list name keep it; anyone else stays on the directory lookup. */
function replaceRoster(members: TaskListMembership[]): void {
  // A read sent before this write may still be out, with the roster as it was.
  readGeneration += 1
  const prev = scopedMemberNames.value
  const next = new Map<string, string | null>()
  for (const member of members) {
    if (prev.has(member.userId)) next.set(member.userId, prev.get(member.userId) ?? null)
  }
  scopedMemberNames.value = next
  readState.value = { kind: 'ok', members: members.map(({ userId, role }) => ({ userId, role })) }
}

function clearAddFeedback(): void {
  addError.value = null
  addResult.value = null
}

function resetAdd(): void {
  addGeneration += 1
  pickerOpen.value = false
  pendingPeople.value = []
  addByIdOpen.value = false
  newMemberId.value = ''
  newMemberRole.value = 'read'
  clearAddFeedback()
}

// Only an answer from the server drops the draft: the list's role or a roster. The viewer's own id
// can arrive while an old roster is on screen, which hides the form but says nothing new.
watch([canManageMembers, readState], () => {
  if (!canAddMembers.value) resetAdd()
})

// The picker cannot search or confirm once the form is gone.
watch(canAddMembers, (allowed) => {
  if (!allowed) pickerOpen.value = false
})

watch(() => props.listId, () => {
  // A write to the previous list is let go: its answer must not reach this one.
  if (writing) {
    endWrite(writeToken)
    writeToken += 1
  }
  resetAdd()
  banner.value = null
  clearScopedMemberNames()
  memberNames.clear()
  void loadMembers()
})

// The roster is read again when it failed to load or contradicts the list's role, and the list is
// newer than the last roster read. So each list refresh leads to at most one such read.
watch([() => props.list, () => props.pending, viewerId, readState], () => {
  if (writing || props.pending || props.list === rosterReadUnder) return
  if (readState.value.kind === 'error' || (canManageMembers.value && rosterSaysReadOnly.value)) {
    void loadMembers({ quiet: true, keepOnError: true })
  }
})

function canPick(): boolean {
  return canAddMembers.value && !props.pending && !writing && remainingSlots.value > 0 && memberNames.identityHolds()
}

function canSearch(): boolean {
  return pickerOpen.value && canPick()
}

function openPicker(): void {
  if (!canPick()) return
  // Safari does not focus a clicked button. The picker remembers the focused opener.
  pickButton.value?.focus()
  pickerOpen.value = true
}

function focusPickerButton(): void {
  if (pickButton.value && !pickButton.value.disabled) pickButton.value.focus()
  else titleRef.value?.focus()
}

watch(pickerOpen, async (open) => {
  if (open) return
  await nextTick()
  if (!pickerOpen.value) focusPickerButton()
})

function onPeoplePicked(picked: TaskPeoplePicked): void {
  if (!canSearch()) return
  pickerOpen.value = false
  clearAddFeedback()
  const names = new Map(Object.entries(picked.names))
  for (const id of picked.ids) {
    if (remainingSlots.value === 0) break
    if (!memberIds.value.has(id) && !pendingIds.value.has(id)) {
      pendingPeople.value.push({ id, name: names.get(id) ?? '' })
    }
  }
}

async function discardPerson(id: string): Promise<void> {
  if (props.pending || writing || !memberNames.identityHolds()) return
  const index = pendingPeople.value.findIndex((person) => person.id === id)
  if (index < 0) return
  pendingPeople.value.splice(index, 1)
  if (newMemberId.value.trim() === id) newMemberId.value = ''
  clearAddFeedback()
  const next = pendingPeople.value[index]
  if (next) {
    await focusAfterSwap(() => dialogRef.value, 'tasks-list-add-member-discard', { attr: 'data-pending-id', value: next.id })
    return
  }
  await nextTick()
  focusPickerButton()
}

async function onAdd(): Promise<void> {
  if (pickerOpen.value || !canAddMembers.value || atMemberCap.value) return
  const batch = pendingIds.value
  if (batch.size === 0) return
  const listId = props.listId
  const role = newMemberRole.value
  const generation = addGeneration
  const people = pendingPeople.value
  const typed = typedId.value
  const token = beginWrite()
  if (token === null) return
  // An old roster may say the viewer can no longer add. This write's own answer can correct that,
  // so the right to add is asked only once the answer is in.
  const isCurrent = () => token === writeToken && writeAccountHolds() && props.listId === listId
    && generation === addGeneration
  try {
    let failed: AddResult['failed']
    let unknown = false
    // Only an answer from this batch says who is on the list now. The roster on screen may be older.
    let answered: ReadonlySet<string> = new Set()
    // Always from the whole batch: a later answer can lack someone an earlier one showed.
    const keepUnanswered = () => {
      pendingPeople.value = people.filter((person) => !answered.has(person.id))
      if (typed) newMemberId.value = answered.has(typed) ? '' : typed
    }
    for (const id of batch) {
      if (!isCurrent()) return
      if (answered.has(id)) continue
      const before = memberIds.value
      if (atMemberCap.value) break
      const result = await addTaskListMember(listId, id, role)
      if (!isCurrent()) return
      if (result.kind === 'ok') {
        replaceRoster(result.members)
        answered = memberIds.value
        if (!canAddMembers.value) return
        keepUnanswered()
        const added = result.members.filter((row) => !before.has(row.userId)).map((row) => row.userId)
        if (added.length) void memberNames.request(added)
        continue
      }
      let reread = await applyFailure(result, token, (code) => { addError.value = code }, isCurrent)
      if (!isCurrent()) return
      unknown = result.kind === 'error'
      if (unknown) {
        // A lost response may hide a committed write. Check the roster before offering a retry.
        reread = await loadMembers({ quiet: true, keepOnError: true, isCurrent })
        if (!isCurrent()) return
      }
      if (reread) answered = memberIds.value
      if (!answered.has(id)) {
        const name = people.find((row) => row.id === id)?.name ?? ''
        failed = { id, name, shared: people.some((row) => row.id !== id && row.name === name) }
      } else if (unknown) {
        banner.value = null
      }
      break
    }
    if (!isCurrent()) return
    keepUnanswered()
    const roster = readState.value.kind === 'ok' ? readState.value.members : []
    const listed = roster.filter((row) => batch.has(row.userId) && answered.has(row.userId))
    const keptRole = listed.filter((row) => row.role !== role).length
    addResult.value = { count: listed.length, keptRole, remaining: pendingIds.value.size - (failed ? 1 : 0), failed, unknown }
  } finally {
    endWrite(token)
  }
}

function onRoleChange(row: TaskListMembership, event: Event): void {
  const select = event.target as HTMLSelectElement
  const picked = select.value
  // A pick is a request, not a change: the select keeps the server's role until an answer
  // replaces the row.
  select.value = row.role
  if ((picked === 'read' || picked === 'edit') && picked !== row.role) void changeRole(row.userId, picked)
}

async function changeRole(userId: string, role: TaskListAssignableRole): Promise<void> {
  const token = beginWrite()
  if (token === null) return
  try {
    const result = await changeTaskListMemberRole(props.listId, userId, role)
    if (token !== writeToken || !writeAccountHolds()) return
    if (result.kind === 'ok') {
      replaceRoster(result.members)
      return
    }
    await applyFailure(result, token, (code) => {
      rowError.value = { userId, code }
    })
  } finally {
    endWrite(token)
  }
}

async function onRemove(userId: string): Promise<void> {
  const token = beginWrite()
  if (token === null) return
  try {
    const result = await removeTaskListMember(props.listId, userId)
    if (token !== writeToken || !writeAccountHolds()) return
    if (result.kind === 'ok') {
      // Left waiting, the person would be added back by the next batch.
      pendingPeople.value = pendingPeople.value.filter((person) => person.id !== userId)
      if (newMemberId.value.trim() === userId) newMemberId.value = ''
      if (confirmingTransferId.value === userId) confirmingTransferId.value = null
      replaceRoster(result.members)
      return
    }
    await applyFailure(result, token, (code) => {
      rowError.value = { userId, code }
    })
  } finally {
    endWrite(token)
  }
}

// [fe-49] the two confirmations: the control the viewer used is swapped out, which would leave
// focus on the page body, outside this modal, where neither Escape nor the Tab wrap is heard.
function openTransferConfirm(userId: string): void {
  confirmingTransferId.value = userId
  void focusAfterSwap(() => dialogRef.value, 'tasks-list-member-transfer-confirm-yes', { attr: 'data-user-id', value: userId })
}

function cancelTransferConfirm(userId: string): void {
  confirmingTransferId.value = null
  void focusAfterSwap(() => dialogRef.value, 'tasks-list-member-transfer', { attr: 'data-user-id', value: userId })
}

function openLeaveConfirm(): void {
  confirmingLeave.value = true
  void focusAfterSwap(() => dialogRef.value, 'tasks-list-leave-confirm-yes')
}

function cancelLeaveConfirm(): void {
  confirmingLeave.value = false
  void focusAfterSwap(() => dialogRef.value, 'tasks-list-leave')
}

// [fe-27] reached through the row's two-step confirmation.
async function onTransfer(userId: string): Promise<void> {
  const token = beginWrite()
  if (token === null) return
  try {
    const result = await transferTaskListOwner(props.listId, userId)
    // [fe-32] the viewer's own role changed: the lists bus hears it even when the answer is late.
    const sameAccount = writeAccountHolds()
    if (result.kind === 'ok' && sameAccount) notifyListsChanged()
    if (token !== writeToken || !sameAccount) return
    confirmingTransferId.value = null
    if (result.kind === 'ok') {
      replaceRoster(result.members)
      await props.reloadList()
      return
    }
    await applyFailure(result, token, (code) => {
      rowError.value = { userId, code }
    })
  } finally {
    endWrite(token)
  }
}

async function onLeave(): Promise<void> {
  const viewer = viewerId.value
  if (viewer === null || !canLeave.value) return
  const token = beginWrite()
  if (token === null) return
  try {
    const result = await removeTaskListMember(props.listId, viewer)
    // [fe-32] the viewer is no longer a member: the lists bus hears it even when the answer is late.
    const sameAccount = writeAccountHolds()
    if (result.kind === 'ok' && sameAccount) notifyListsChanged()
    if (token !== writeToken || !sameAccount) return
    confirmingLeave.value = false
    if (result.kind === 'ok') {
      emit('left')
      return
    }
    await applyFailure(result, token, (code) => {
      leaveError.value = code
    })
  } finally {
    endWrite(token)
  }
}

// ---- closing and focus -----------------------------------------------------------------------

// [fe-30] a write in flight keeps the dialog open until its answer lands.
function close(): void {
  if (props.pending || writing) return
  resetAdd()
  emit('close')
}

// [fe-12] the focus trap: every Tab and Shift+Tab is moved by the shared task dialog trap
// (tasks/focusTrap.ts; one the input method took aside), not only the ones at the ends, since macOS
// Safari leaves buttons out of its default Tab order. Past the last control wraps to the first,
// before the first to the last; the set is taken at keydown time, disabled controls left out. The
// dialog root takes no focus (no tabindex), so with every control disabled the Tab is held and focus
// stays where it is. An Escape the input method may be using cancels the composition, not the dialog.
function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    if (isInputMethodKey(event)) {
      event.stopPropagation()
      return
    }
    // A held Escape that closed the picker must not go on to close this dialog.
    if (!event.repeat) close()
    return
  }
  // A held Enter must not press the control that focus moves to, nor send a failed add again.
  if (event.key === 'Enter' && event.repeat && !isInputMethodKey(event)) event.preventDefault()
  if (event.key !== 'Tab' || !dialogRef.value) return
  moveFocusWithin(dialogRef.value, event)
}

// An update can take the focused control away (a row someone else removed, the add form), which
// leaves focus on <body>, outside this modal. Code that swaps a control on purpose has already moved
// focus by the time this looks.
let focusBeforeUpdate: Element | null = null
onBeforeUpdate(() => {
  const active = document.activeElement
  if (active && dialogRef.value?.contains(active)) focusBeforeUpdate = active
})
onUpdated(async () => {
  const before = focusBeforeUpdate
  focusBeforeUpdate = null
  if (!before || before.isConnected) return
  await nextTick()
  if (document.activeElement === document.body) titleRef.value?.focus()
})

onMounted(() => {
  titleRef.value?.focus()
  void loadMembers()
})

onBeforeUnmount(() => {
  resetAdd()
  readGeneration += 1
  writeToken += 1
  memberNames.dispose()
  // A write still in flight hands the shared flag back here: an answer that lands after unmount
  // never reaches the page (the page can leave its list body — a re-read that ends in not_found —
  // while this dialog holds the flag).
  if (writing) {
    writing = false
    emit('update:pending', false)
  }
})
</script>

<style scoped>
.tasks-list-members__backdrop {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 48px 16px;
  background: rgba(0, 0, 0, 0.35);
}

.tasks-list-members {
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: min(640px, 100%);
  max-height: calc(100vh - 96px);
  overflow: auto;
  padding: 20px 24px;
  border-radius: 8px;
  background: var(--el-bg-color, #fff);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.2);
}

.tasks-list-members h2 {
  margin: 0;
}

.tasks-list-members__list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.tasks-list-members__row,
.tasks-list-members__add,
.tasks-list-members__leave {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.tasks-list-members__row {
  padding: 6px 0;
  border-bottom: 1px solid var(--el-border-color-lighter, #eee);
}

.tasks-list-members__toggle {
  border: 0;
  background: none;
  color: var(--el-color-primary, #409eff);
  cursor: pointer;
}

.tasks-list-members__toggle:disabled {
  color: var(--el-text-color-disabled, #aaa);
  cursor: not-allowed;
}

.tasks-list-members__pending {
  flex-basis: 100%;
  overflow-wrap: anywhere;
}

.tasks-list-members__message {
  margin: 0;
  color: var(--el-text-color-secondary, #666);
}

.tasks-list-members__error {
  flex-basis: 100%;
  margin: 0;
  color: var(--el-color-danger, #c45656);
}

.tasks-list-members__close {
  align-self: flex-end;
}

/* Up to 960px: where supported, the dynamic viewport unit keeps the dialog's bottom edge inside the
   visible viewport when browser toolbars take part of the screen (the 100vh value above is the
   fallback). Long words break; the member rows wrap, so their labels keep their width and only a
   part wider than the whole line, such as a long user id, breaks; the add-member input and select
   can narrow with the dialog. */
@media (max-width: 960px) {
  .tasks-list-members {
    max-height: calc(100dvh - 96px);
    overflow-wrap: break-word;
  }

  .tasks-list-members__row {
    overflow-wrap: anywhere;
  }

  .tasks-list-members__add input,
  .tasks-list-members__add select {
    max-width: 100%;
    min-width: 0;
  }
}

/* Narrow screens: the dialog keeps a small margin on every side and gives the content the width. */
@media (max-width: 720px) {
  .tasks-list-members__backdrop {
    padding: 16px 12px;
  }

  .tasks-list-members {
    max-height: calc(100vh - 32px);
    max-height: calc(100dvh - 32px);
    padding: 16px;
  }
}
</style>
