<template>
  <form
    class="list-create-task"
    data-testid="list-create-form"
    @submit.prevent="submit"
    @keydown.enter="$event.repeat && $event.preventDefault()"
  >
    <template v-if="stage === 'single'">
      <label for="list-create-title">{{ t.createTitlePlaceholder }}</label>
      <input
        id="list-create-title"
        ref="titleField"
        v-model="title"
        data-testid="list-create-title"
        type="text"
        :readonly="retryTaskId !== null"
        :disabled="pending"
        :aria-describedby="overLimit || retryTaskId !== null || createFailure ? 'list-create-message' : undefined"
        @input="createFailure = null"
      />
    </template>
    <button
      v-if="retryTaskId === null"
      type="button"
      data-testid="list-paste-toggle"
      :disabled="pending"
      @click="$event.detail < 2 && changeMode(stage === 'single' ? 'paste' : 'single')"
    >{{ stage === 'single' ? t.listPaste : stage === 'results' ? t.listPasteFinish : t.listPasteBack }}</button>
    <template v-if="stage === 'paste'">
      <label for="list-paste-input">{{ t.listPasteTitles }}</label>
      <textarea
        id="list-paste-input"
        ref="pasteField"
        v-model="pasteText"
        data-testid="list-paste-input"
        rows="5"
        autocomplete="off"
        :disabled="pending"
        :aria-describedby="pasteError ? 'list-paste-error' : undefined"
        @input="pasteError = null"
      ></textarea>
      <p v-if="pasteError" id="list-paste-error" data-testid="list-paste-error" role="alert">{{ t[pasteError] }}</p>
    </template>
    <button
      type="button"
      data-testid="list-create-assignees-toggle"
      :aria-expanded="expanded"
      :disabled="pending"
      @click="expanded = !expanded"
    >{{ t.createAssigneesLabel }}</button>
    <fieldset v-if="expanded" :disabled="pending || optionsLocked" @change="createFailure = null">
      <legend>{{ t.createAssigneesLabel }}</legend>
      <label>
        <input v-model="assignSelf" type="checkbox" data-testid="list-create-assign-self" />
        {{ t.createAssignSelf }}
      </label>
      <ul v-if="people.size">
        <li v-for="[id, name] in people" :key="id" data-testid="list-create-assignee" :data-person-id="id">
          <span>{{ personLabel(id, name, byName) }}</span>
          <button
            type="button"
            data-testid="list-create-assignee-remove"
            :aria-label="`${t.remove} ${personLabel(id, name, byName)}`"
            @click="people.delete(id); createFailure = null"
          >{{ t.remove }}</button>
        </li>
      </ul>
      <button
        type="button"
        data-testid="list-create-pick-assignees"
        :disabled="currentUserStatus !== 'known' || pending || optionsLocked"
        @click="openPicker"
      >{{ t.pickAssignee }}</button>
      <div v-if="currentUserStatus === 'pending'" role="status">{{ t.loading }}</div>
      <div v-else-if="currentUserStatus === 'unavailable'" role="status">{{ t.createPeopleUnavailable }}</div>
    </fieldset>
    <button
      type="button"
      data-testid="list-create-options-toggle"
      :aria-expanded="dueExpanded"
      :disabled="pending"
      @click="dueExpanded = !dueExpanded"
    >{{ !dueExpanded && (dueDate || dueTime || dueInvalid) ? t.createOptionsSet : t.createOptions }}</button>
    <!-- Only invalid text lives in the pickers themselves and needs to survive folding. -->
    <div v-if="dueExpanded || dueInvalid" v-show="dueExpanded" class="list-create-task__due">
      <label for="list-create-due-date">{{ t.createDueDateLabel }}</label>
      <MsDatePicker
        id="list-create-due-date"
        v-model="dueDate"
        quick
        data-testid="list-create-due-date"
        :aria-label="t.createDueDateLabel"
        :aria-describedby="dueDate ? 'list-create-due-note' : undefined"
        :disabled="dueDisabled"
        @input.stop
        @change.stop
        @invalid="dateInvalid = $event"
      />
      <label for="list-create-due-time">{{ t.createDueTimeLabel }}</label>
      <MsTimePicker
        id="list-create-due-time"
        ref="timePicker"
        v-model="dueTime"
        data-testid="list-create-due-time"
        :aria-label="t.createDueTimeLabel"
        :disabled="dueDisabled"
        @input.stop
        @change.stop
        @invalid="timeInvalid = $event"
      />
      <span v-if="dueDate" id="list-create-due-note" data-testid="list-create-due-note">{{ t.createDueRemindNote }}</span>
    </div>
    <p v-if="dueError" data-testid="list-create-due-error" role="alert">
      {{ dueError === 'ZONE_UNAVAILABLE' ? t.createDueZoneUnavailable : codeMessage(dueError, t) }}
    </p>
    <button
      v-if="stage === 'single'"
      type="submit"
      data-testid="list-create-submit"
      :disabled="pending || !title.trim() || overLimit || (dueExpanded && dueInvalid)"
      @click="$event.detail > 1 && $event.preventDefault()"
    >
      {{ retryTaskId === null ? t.listCreateAndAdd : t.listRetryAdd }}
    </button>
    <button
      v-else-if="stage === 'paste'"
      type="button"
      data-testid="list-paste-preview"
      :disabled="pending || overLimit"
      @click="$event.detail < 2 && previewPaste()"
    >{{ t.listPastePreview }}</button>
    <template v-else>
      <ol ref="previewList" class="list-create-task__preview" tabindex="-1" :aria-label="t.listPaste" aria-live="polite">
        <li v-for="row in pasteRows" :key="row.input.createKey" data-testid="list-paste-row">
          <span data-testid="list-paste-title">{{ row.input.title }}</span>
          <strong data-testid="list-paste-status">{{ t[row.status] }}</strong>
          <span v-if="row.taskId && (row.status === 'listPasteFailed' || row.status === 'listPasteUnknown')">{{ t.listPasteRetryAdd }}</span>
          <span v-if="row.reminderMissed">{{ t.createReminderMissed }}</span>
        </li>
      </ol>
      <template v-if="stage === 'preview'">
        <button type="button" data-testid="list-paste-edit" :disabled="pending" @click="changeMode('paste')">{{ t.edit }}</button>
        <button
          type="button"
          data-testid="list-paste-confirm"
          :disabled="pending || invalidPreview"
          @click="$event.detail < 2 && createBatch()"
        >{{ t.listPasteConfirm }}</button>
      </template>
      <button
        v-else-if="pasteRows.some(row => row.status !== 'listPasteSuccess')"
        type="button"
        data-testid="list-paste-retry"
        :disabled="pending"
        @click="$event.detail < 2 && createBatch()"
      >{{ t.listPasteRetry }}</button>
    </template>
    <button
      v-if="retryTaskId !== null"
      type="button"
      data-testid="list-create-cancel"
      :disabled="pending"
      @click="cancelRetry"
    >{{ t.cancel }}</button>
    <p v-if="overLimit || retryTaskId !== null || createFailure" id="list-create-message" data-testid="list-create-message" role="alert">
      <template v-if="overLimit">{{ t.codeLimit }}</template>
      <template v-else-if="retryTaskId !== null">
        {{ t.listCreatedAddFailed }}
        <router-link data-testid="list-create-task-link" :to="`/tasks/${encodeURIComponent(retryTaskId)}`">{{
          title.trim()
        }}</router-link>
      </template>
      <template v-else>{{ createFailureText }}</template>
    </p>
    <button
      v-if="listUnavailable"
      type="button"
      data-testid="list-create-reload"
      aria-describedby="list-create-message"
      :disabled="pending"
      @click="$event.detail < 2 && emit('reload-list')"
    >{{ t.listReload }}</button>
    <p v-if="retryHint" data-testid="list-create-retry-reason">{{ t.actionFailed }}</p>
  </form>
  <TaskPeoplePicker
    v-if="pickerOpen"
    :visible="pickerOpen"
    mode="assignee"
    :before-request="canPick"
    @identity-change="identityHolds"
    @confirm="pickPeople"
    @close="pickerOpen = false"
  />
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import MsDatePicker from '../../shared/date/MsDatePicker.vue'
import MsTimePicker from '../../shared/date/MsTimePicker.vue'
import { codeMessage, TASKS_EN, TASKS_ZH } from '../../tasks/labels'
import { buildCreateDue, checkTaskDates, checkTaskTitle, normalizeUserText, usableViewerTimeZone, type CreateDueCode } from '../../tasks/tasksDraft'
import { notifyTasksChanged } from '../../tasks/tasksBadgeBus'
import { createTaskAttempt } from '../../tasks/taskCreateAttempt'
import TaskPeoplePicker, { type TaskPeoplePicked } from '../../tasks/TaskPeoplePicker.vue'
import { peopleByName, personLabel } from '../../tasks/taskPersonLabels'
import { DISPATCH_ASSIGNEE_LIMIT } from '../../tasks/recordTaskDispatch'
import { addTaskToList, createTask, type CreateTaskInput, type CreateTaskResult } from '../../tasks/tasksApi'
import { randomUuid } from '../../utils/uuid'

const props = defineProps<{
  currentUserId: string | null
  currentUserStatus: 'pending' | 'known' | 'unavailable'
  identityHolds: () => boolean
  pending: boolean
  runWrite: (action: (listId: string, isCurrent: () => boolean) => Promise<string[] | null>) => Promise<void>
}>()
const emit = defineEmits<{
  'org-missing': []
  'add-failed': [kind: 'org_missing' | 'forbidden' | 'not_found']
  'reload-list': []
  'retry-cancelled': []
  'reminder-missed': [taskId: string | null]
}>()
const { isZh } = useLocale()
const t = computed(() => isZh.value ? TASKS_ZH : TASKS_EN)
const titleField = ref<HTMLInputElement | null>(null)
const title = ref('')
type PasteRow = {
  input: CreateTaskInput
  status: 'listPasteWaiting' | 'listPasteSending' | 'listPasteSuccess' | 'listPasteFailed' | 'listPasteUnknown'
    | 'createInvalidTitle' | 'listPasteTooLong'
  taskId?: string
  reminderMissed?: boolean
}
const stage = ref<'single' | 'paste' | 'preview' | 'results'>('single')
const pasteField = ref<HTMLTextAreaElement | null>(null)
const previewList = ref<HTMLOListElement | null>(null)
const pasteText = ref('')
const pasteRows = ref<PasteRow[]>([])
const pasteError = ref<'listPasteLimit' | 'createInvalidTitle' | null>(null)
const invalidPreview = computed(() => pasteRows.value.some(row =>
  row.status === 'createInvalidTitle' || row.status === 'listPasteTooLong',
))
const expanded = ref(false)
const pickerOpen = ref(false)
const assignSelf = ref(true)
const people = ref(new Map<string, string>())
const byName = computed(() => peopleByName(people.value))
const overLimit = computed(() => people.value.size + Number(assignSelf.value) > DISPATCH_ASSIGNEE_LIMIT)
const retryTaskId = ref<string | null>(null)
const retryHint = ref(false)
const ordinaryCreateAttempt = createTaskAttempt()
const createFailure = ref<Exclude<CreateTaskResult, { kind: 'ok' }> | null>(null)
const dueExpanded = ref(false)
const optionsLocked = computed(() => retryTaskId.value !== null || pasteRows.value.length > 0)
const dueDisabled = computed(() => !dueExpanded.value || props.pending || optionsLocked.value)
const dueDate = ref('')
const dueTime = ref('')
const timePicker = ref<InstanceType<typeof MsTimePicker> | null>(null)
const dateInvalid = ref(false)
const timeInvalid = ref(false)
const dueInvalid = computed(() => dateInvalid.value || timeInvalid.value)
const dueError = ref<CreateDueCode | null>(null)
watch(dueDate, (date) => {
  if (date !== '') return
  dueTime.value = ''
  timeInvalid.value = false
  void nextTick(() => {
    if (dueDate.value === '') timePicker.value?.reset()
  })
})
watch([dueDate, dueTime, dateInvalid, timeInvalid], () => {
  dueError.value = null
  createFailure.value = null
})
const listUnavailable = computed(() => {
  const failure = createFailure.value
  return failure?.kind === 'not_found' || (failure?.kind === 'validation' && failure.code === 'INVALID_LIST')
})
const createFailureText = computed(() => {
  const failure = createFailure.value
  if (listUnavailable.value) return t.value.listCreateUnavailable
  if (failure?.kind === 'invalid_title') return t.value.createInvalidTitle
  if (failure?.kind === 'validation') return codeMessage(failure.code, t.value)
  if (failure?.kind === 'error') {
    const status = failure.status ?? 0
    if (status === 409) return t.value.createKeyConflict
    // No usable answer: the task may be there, and the kept key makes sending it again safe.
    if (unconfirmed(status)) return t.value.createUnconfirmed
  }
  return t.value.createFailed
})

function unconfirmed(status = 0): boolean {
  return status < 400 || status === 408 || status >= 500
}

function canPick(): boolean {
  return props.identityHolds() && !props.pending && !optionsLocked.value && props.currentUserStatus === 'known'
}

function openPicker(event: MouseEvent): void {
  if (!canPick()) return
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus()
  pickerOpen.value = true
}

function pickPeople(picked: TaskPeoplePicked): void {
  if (!canPick()) return
  for (const id of picked.ids) {
    if (id === props.currentUserId) assignSelf.value = true
    else people.value.set(id, picked.names[id] || '')
  }
  createFailure.value = null
  pickerOpen.value = false
}

/** Another draft may still be unconfirmed, so its create key outlives this one. */
function clearForm(): void {
  expanded.value = false
  pickerOpen.value = false
  assignSelf.value = true
  people.value.clear()
  dueExpanded.value = false
  dueDate.value = ''
  dueTime.value = ''
  dateInvalid.value = false
  timeInvalid.value = false
  dueError.value = null
  title.value = ''
  retryTaskId.value = null
  retryHint.value = false
  createFailure.value = null
}

function reset(): void {
  ordinaryCreateAttempt.reset()
  stage.value = 'single'
  pasteRows.value = []
  pasteText.value = ''
  pasteError.value = null
  clearForm()
}

function cancelRetry(): void {
  if (props.pending) return
  clearForm()
  emit('retry-cancelled')
  void nextTick(() => titleField.value?.focus())
}

function createOptions() {
  const date = dueDate.value
  const time = dueTime.value
  // buildCreateDue assumes the time control is disabled until a date is set.
  if (!date && time) {
    const check = checkTaskDates({ dueDate: date, dueTime: time, startDate: null, startTime: null, timeZone: '' })
    if (!check.ok) {
      dueError.value = check.code
      dueExpanded.value = true
      return null
    }
  }
  const due = buildCreateDue(date, time, date === '' ? '' : usableViewerTimeZone())
  if (!due.ok) {
    dueError.value = due.code
    dueExpanded.value = true
    return null
  }
  dueError.value = null
  const others = [...people.value.keys()]
  const assignees = assignSelf.value
    ? others.length === 0 ? undefined : [props.currentUserId!, ...others]
    : others
  return { ...(assignees === undefined ? {} : { assignees }), ...due.keys }
}

function changeMode(mode: 'single' | 'paste'): void {
  if (props.pending || !props.identityHolds()) return
  stage.value = mode
  if (mode === 'single') pasteText.value = ''
  pasteRows.value = []
  pasteError.value = null
  createFailure.value = null
  void nextTick(() => (pasteField.value ?? titleField.value)?.focus())
}

function previewPaste(): void {
  if (props.pending || pickerOpen.value || overLimit.value || !props.identityHolds()) return
  if (dueInvalid.value) {
    dueExpanded.value = true
    return
  }
  const options = createOptions()
  if (!options) return
  const rows: PasteRow[] = []
  for (const line of pasteText.value.split(/\r\n?|\n/)) {
    const title = line.split('\t').map(normalizeUserText).find(Boolean)
    if (!title) continue
    if (rows.length === 50) {
      pasteError.value = 'listPasteLimit'
      return
    }
    rows.push({
      input: { title, ...options, createKey: randomUuid() },
      status: checkTaskTitle(title) !== 'ok' ? 'createInvalidTitle'
        : Array.from(title).length > 200 ? 'listPasteTooLong' : 'listPasteWaiting',
    })
  }
  if (!rows.length) {
    pasteError.value = 'createInvalidTitle'
    return
  }
  pasteRows.value = rows
  stage.value = 'preview'
  void nextTick(() => previewList.value?.focus())
}

async function createBatch(): Promise<void> {
  if (props.pending || invalidPreview.value) return
  await props.runWrite(async (listId, isCurrent) => {
    stage.value = 'results'
    emit('reminder-missed', null)
    const added: string[] = []
    let createdAny = false
    for (const row of pasteRows.value) {
      if (row.status === 'listPasteSuccess') continue
      if (!isCurrent()) return null
      row.status = 'listPasteSending'
      if (!row.taskId) {
        const result = await createTask({ ...row.input, listId })
        if (!isCurrent()) return null
        if (result.kind === 'org_missing') {
          emit('org-missing')
          return null
        }
        if (result.kind !== 'ok') {
          row.status = result.kind === 'error' && (unconfirmed(result.status) || result.status === 409)
            ? 'listPasteUnknown' : 'listPasteFailed'
          continue
        }
        createdAny = true
        row.taskId = result.id
        row.reminderMissed = result.reminderMissed
        if (result.listed) {
          row.status = 'listPasteSuccess'
          added.push(result.id)
          continue
        }
      }
      // Older servers require a separate add. Retry that step without creating again.
      const result = await addTaskToList(listId, row.taskId)
      if (!isCurrent()) return null
      if (result.kind === 'org_missing') {
        emit('org-missing')
        return null
      }
      if (result.kind === 'ok') {
        row.status = 'listPasteSuccess'
        added.push(row.taskId)
      } else {
        row.status = result.kind === 'error' && unconfirmed(result.status) ? 'listPasteUnknown' : 'listPasteFailed'
      }
    }
    if (createdAny) notifyTasksChanged()
    return added
  })
  if (document.activeElement === document.body) previewList.value?.focus()
}

async function submit(): Promise<void> {
  if (stage.value !== 'single') return
  const trimmedTitle = title.value.trim()
  if (!trimmedTitle || props.pending || pickerOpen.value || overLimit.value) return
  if (dueInvalid.value) {
    dueExpanded.value = true
    return
  }
  await props.runWrite(async (listId, isCurrent) => {
    createFailure.value = null
    retryHint.value = false
    let taskId = retryTaskId.value
    if (taskId === null) {
      const options = createOptions()
      if (!options) return null
      emit('reminder-missed', null)
      const input = { title: trimmedTitle, listId, ...options }
      const createKey = ordinaryCreateAttempt.keyFor(input)
      const created = await createTask({ ...input, createKey })
      ordinaryCreateAttempt.settle(createKey, created)
      if (created.kind === 'ok') notifyTasksChanged()
      if (!isCurrent()) return null
      if (created.kind !== 'ok') {
        if (created.kind === 'org_missing') emit('org-missing')
        else createFailure.value = created
        if (created.kind === 'validation' && ['INVALID_DATE', 'INVALID_TIME_ZONE', 'TIME_ZONE_REQUIRED', 'INVALID_REMIND_AT'].includes(created.code)) {
          dueExpanded.value = true
        }
        // The message asks for a check first; submitting again after it is a new task.
        if (created.kind === 'error' && created.status === 409) ordinaryCreateAttempt.release(createKey)
        return null
      }
      if (created.reminderMissed) emit('reminder-missed', created.id)
      if (created.listed === true) {
        clearForm()
        return [created.id]
      }
      // Older servers ignore listId and leave the task out of the list.
      taskId = created.id
    }
    const added = await addTaskToList(listId, taskId)
    if (!isCurrent()) return null
    if (added.kind !== 'ok') {
      retryTaskId.value = taskId
      if (added.kind === 'org_missing' || added.kind === 'forbidden' || added.kind === 'not_found') {
        emit('add-failed', added.kind)
      } else {
        retryHint.value = true
      }
      return null
    }
    clearForm()
    return [taskId]
  })
}

onBeforeUnmount(() => { ordinaryCreateAttempt.reset() })

defineExpose({ reset })
</script>

<style scoped>
.list-create-task {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-block: 12px;
}

.list-create-task fieldset {
  flex-basis: 100%;
  margin: 0;
  overflow-wrap: anywhere;
}

.list-create-task fieldset label {
  margin-inline-end: 8px;
}

.list-create-task__due {
  display: flex;
  flex: 0 1 100%;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 4px 8px;
  min-width: 0;
  overflow-wrap: anywhere;
}

.list-create-task__due :deep(.ms-time-picker) {
  max-width: 100%;
}

.list-create-task__due :deep(.ms-date__error),
.list-create-task__due :deep(.ms-time-picker__error) {
  max-width: 14rem;
}

.list-create-task input,
.list-create-task textarea,
.list-create-task__preview,
.list-create-task fieldset,
.list-create-task button {
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}

.list-create-task textarea,
.list-create-task__preview {
  flex-basis: 100%;
  overflow-wrap: anywhere;
}

.list-create-task textarea {
  resize: vertical;
}

.list-create-task__preview {
  margin: 0;
  padding-inline-start: 2em;
}

.list-create-task__preview strong {
  margin-inline-start: 8px;
}

.list-create-task p {
  flex-basis: 100%;
  overflow-wrap: anywhere;
  margin: 0;
  color: var(--el-color-danger);
}

@media (max-width: 640px) {
  .list-create-task__due {
    flex-direction: column;
  }

  .tasks-list-page--compact .list-create-task fieldset label {
    display: inline-flex;
    align-items: center;
    min-height: 32px;
  }
}
</style>
