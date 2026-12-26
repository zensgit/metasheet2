<template>
  <form
    class="list-create-task"
    data-testid="list-create-form"
    @submit.prevent="submit"
    @keydown.enter="$event.repeat && $event.preventDefault()"
  >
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
    <button
      type="button"
      data-testid="list-create-assignees-toggle"
      :aria-expanded="expanded"
      :disabled="pending"
      @click="expanded = !expanded"
    >{{ t.createAssigneesLabel }}</button>
    <fieldset v-if="expanded" :disabled="pending || retryTaskId !== null" @change="createFailure = null">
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
        :disabled="currentUserStatus !== 'known' || pending || retryTaskId !== null"
        @click="openPicker"
      >{{ t.pickAssignee }}</button>
      <div v-if="currentUserStatus === 'pending'" role="status">{{ t.loading }}</div>
      <div v-else-if="currentUserStatus === 'unavailable'" role="status">{{ t.createPeopleUnavailable }}</div>
    </fieldset>
    <button
      type="submit"
      data-testid="list-create-submit"
      :disabled="pending || !title.trim() || overLimit"
      @click="$event.detail > 1 && $event.preventDefault()"
    >
      {{ retryTaskId === null ? t.listCreateAndAdd : t.listRetryAdd }}
    </button>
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
import { computed, nextTick, onBeforeUnmount, ref } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { codeMessage, TASKS_EN, TASKS_ZH } from '../../tasks/labels'
import { notifyTasksChanged } from '../../tasks/tasksBadgeBus'
import { createTaskAttempt } from '../../tasks/taskCreateAttempt'
import TaskPeoplePicker, { type TaskPeoplePicked } from '../../tasks/TaskPeoplePicker.vue'
import { peopleByName, personLabel } from '../../tasks/taskPersonLabels'
import { DISPATCH_ASSIGNEE_LIMIT } from '../../tasks/recordTaskDispatch'
import { addTaskToList, createTask, type CreateTaskResult } from '../../tasks/tasksApi'

const props = defineProps<{
  currentUserId: string | null
  currentUserStatus: 'pending' | 'known' | 'unavailable'
  identityHolds: () => boolean
  pending: boolean
  runWrite: (action: (listId: string, isCurrent: () => boolean) => Promise<string | null>) => Promise<void>
}>()
const emit = defineEmits<{
  'org-missing': []
  'add-failed': [kind: 'org_missing' | 'forbidden' | 'not_found']
  'reload-list': []
  'retry-cancelled': []
}>()
const { isZh } = useLocale()
const t = computed(() => isZh.value ? TASKS_ZH : TASKS_EN)
const titleField = ref<HTMLInputElement | null>(null)
const title = ref('')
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
    if (status < 400 || status === 408 || status >= 500) return t.value.createUnconfirmed
  }
  return t.value.createFailed
})

function canPick(): boolean {
  return props.identityHolds() && !props.pending && retryTaskId.value === null && props.currentUserStatus === 'known'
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
  title.value = ''
  retryTaskId.value = null
  retryHint.value = false
  createFailure.value = null
}

function reset(): void {
  ordinaryCreateAttempt.reset()
  clearForm()
}

function cancelRetry(): void {
  if (props.pending) return
  clearForm()
  emit('retry-cancelled')
  void nextTick(() => titleField.value?.focus())
}

async function submit(): Promise<void> {
  const trimmedTitle = title.value.trim()
  if (!trimmedTitle || props.pending || pickerOpen.value || overLimit.value) return
  await props.runWrite(async (listId, isCurrent) => {
    createFailure.value = null
    retryHint.value = false
    let taskId = retryTaskId.value
    if (taskId === null) {
      const others = [...people.value.keys()]
      const assignees = assignSelf.value
        ? others.length === 0 ? undefined : [props.currentUserId!, ...others]
        : others
      const input = { title: trimmedTitle, listId, ...(assignees === undefined ? {} : { assignees }) }
      const createKey = ordinaryCreateAttempt.keyFor(input)
      const created = await createTask({ ...input, createKey })
      ordinaryCreateAttempt.settle(createKey, created)
      if (created.kind === 'ok') notifyTasksChanged()
      if (!isCurrent()) return null
      if (created.kind !== 'ok') {
        if (created.kind === 'org_missing') emit('org-missing')
        else createFailure.value = created
        // The message asks for a check first; submitting again after it is a new task.
        if (created.kind === 'error' && created.status === 409) ordinaryCreateAttempt.release(createKey)
        return null
      }
      if (created.listed === true) {
        clearForm()
        return created.id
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
    return taskId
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

.list-create-task input,
.list-create-task fieldset,
.list-create-task button {
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}

.list-create-task p {
  flex-basis: 100%;
  overflow-wrap: anywhere;
  margin: 0;
  color: var(--el-color-danger);
}

@media (max-width: 640px) {
  .tasks-list-page--compact .list-create-task fieldset label {
    display: inline-flex;
    align-items: center;
    min-height: 32px;
  }
}
</style>
