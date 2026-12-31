<template>
  <section
    ref="root"
    class="tasks-detail-editor"
    data-testid="tasks-detail-editor"
    :data-phase="phase"
    aria-labelledby="tasks-detail-editor-heading"
  >
    <h3 id="tasks-detail-editor-heading" tabindex="-1" data-testid="tasks-detail-editor-heading">{{ t.editorHeading }}</h3>
    <p v-if="conflictMessage" class="tasks-detail-editor__notice" data-testid="tasks-detail-editor-conflict" role="alert">
      {{ conflictMessage }}
    </p>
    <p v-else-if="serverUpdated" class="tasks-detail-editor__notice" data-testid="tasks-detail-editor-server-updated" role="status">
      {{ t.editorServerUpdated }}
    </p>

    <form
      class="tasks-detail-editor__form"
      data-testid="tasks-detail-editor-form"
      novalidate
      :aria-busy="pending ? 'true' : 'false'"
      @submit.prevent="onSubmit"
    >
      <div class="tasks-detail-editor__field">
        <label for="tasks-detail-editor-title">{{ t.editorTitleLabel }}</label>
        <input
          id="tasks-detail-editor-title"
          type="text"
          autocomplete="off"
          aria-required="true"
          data-testid="tasks-detail-editor-title"
          :value="draft.title"
          :disabled="pending"
          :aria-invalid="fieldErrors.title ? 'true' : undefined"
          :aria-describedby="fieldErrors.title ? 'tasks-detail-editor-title-error' : undefined"
          @input="onText('title', $event)"
        />
        <p
          v-if="fieldErrors.title"
          id="tasks-detail-editor-title-error"
          class="tasks-detail-editor__error"
          data-testid="tasks-detail-editor-title-error"
          role="alert"
        >{{ codeMessage(fieldErrors.title, t) }}</p>
      </div>

      <div class="tasks-detail-editor__field">
        <label for="tasks-detail-editor-description">{{ t.editorDescriptionLabel }}</label>
        <!-- No `maxlength`: it counts UTF-16 units, the limit counts code points (the counter and
             the pre-check below). -->
        <textarea
          id="tasks-detail-editor-description"
          data-testid="tasks-detail-editor-description"
          :value="draft.description"
          :disabled="pending"
          :aria-invalid="fieldErrors.description ? 'true' : undefined"
          :aria-describedby="describedBy('tasks-detail-editor-description-count', fieldErrors.description ? 'tasks-detail-editor-description-error' : null)"
          @input="onText('description', $event)"
        ></textarea>
        <p id="tasks-detail-editor-description-count" class="tasks-detail-editor__note" data-testid="tasks-detail-editor-description-count">
          {{ fmt.descriptionCount(descriptionLength, TASK_DESCRIPTION_MAX_CODEPOINTS) }}
        </p>
        <p
          v-if="fieldErrors.description"
          id="tasks-detail-editor-description-error"
          class="tasks-detail-editor__error"
          data-testid="tasks-detail-editor-description-error"
          role="alert"
        >{{ codeMessage(fieldErrors.description, t) }}</p>
      </div>

      <div v-for="pair in DATE_PAIRS" :key="pair.date" class="tasks-detail-editor__field">
        <label :for="`tasks-detail-editor-${pair.testid}-date`">{{ t[pair.dateLabel] }}</label>
        <MsDatePicker
          :key="`${pair.date}-${pickerEpoch}`"
          :id="`tasks-detail-editor-${pair.testid}-date`"
          :data-testid="`tasks-detail-editor-${pair.testid}-date`"
          :model-value="modelOf(pair.date)"
          :disabled="pending"
          quick
          date-words
          :today="taskToday"
          :aria-invalid="fieldErrors[pair.date] ? 'true' : undefined"
          :aria-describedby="fieldErrors[pair.date] ? `tasks-detail-editor-${pair.testid}-date-error` : undefined"
          @update:model-value="onDateValue(pair.date, $event)"
          @reconfirm="onDateReconfirm(pair.date, $event)"
          @invalid="onEntryInvalid(pair.date, $event)"
        />
        <label :for="`tasks-detail-editor-${pair.testid}-time`">{{ t[pair.timeLabel] }}</label>
        <MsTimePicker
          :key="`${pair.time}-${pickerEpoch}-${timeNonce[pair.time]}`"
          :id="`tasks-detail-editor-${pair.testid}-time`"
          :data-testid="`tasks-detail-editor-${pair.testid}-time`"
          :model-value="modelOf(pair.time)"
          :aria-label="t[pair.timeLabel]"
          :disabled="pending"
          :aria-invalid="fieldErrors[pair.time] ? 'true' : undefined"
          :aria-describedby="fieldErrors[pair.time] ? `tasks-detail-editor-${pair.testid}-time-error` : undefined"
          @update:model-value="onTimeValue(pair.time, $event)"
          @reconfirm="onTimeReconfirm(pair.time, $event)"
          @invalid="onEntryInvalid(pair.time, $event)"
        />
        <p
          v-if="fieldErrors[pair.date]"
          :id="`tasks-detail-editor-${pair.testid}-date-error`"
          class="tasks-detail-editor__error"
          :data-testid="`tasks-detail-editor-${pair.testid}-date-error`"
          role="alert"
        >{{ codeMessage(fieldErrors[pair.date] ?? '', t) }}</p>
        <p
          v-if="fieldErrors[pair.time]"
          :id="`tasks-detail-editor-${pair.testid}-time-error`"
          class="tasks-detail-editor__error"
          :data-testid="`tasks-detail-editor-${pair.testid}-time-error`"
          role="alert"
        >{{ codeMessage(fieldErrors[pair.time] ?? '', t) }}</p>
      </div>

      <div class="tasks-detail-editor__field">
        <label for="tasks-detail-editor-time-zone">{{ t.editorTimeZoneLabel }}</label>
        <input
          id="tasks-detail-editor-time-zone"
          type="text"
          autocomplete="off"
          list="tasks-detail-editor-time-zone-options"
          data-testid="tasks-detail-editor-time-zone"
          :value="draft.timeZone"
          :placeholder="t.editorTimeZonePlaceholder"
          :disabled="pending"
          :aria-invalid="fieldErrors.timeZone ? 'true' : undefined"
          :aria-describedby="fieldErrors.timeZone ? 'tasks-detail-editor-time-zone-error' : undefined"
          @input="onTimeZoneInput"
        />
        <button
          type="button"
          data-testid="tasks-detail-editor-use-browser-zone"
          :disabled="pending || browserZone === ''"
          @click="onUseBrowserZone"
        >{{ t.editorUseBrowserTimeZone }}</button>
        <datalist id="tasks-detail-editor-time-zone-options" data-testid="tasks-detail-editor-time-zone-options">
          <option v-for="option in timeZoneOptions" :key="option.value" :value="option.value" :label="option.label" />
        </datalist>
        <p
          v-if="fieldErrors.timeZone"
          id="tasks-detail-editor-time-zone-error"
          class="tasks-detail-editor__error"
          data-testid="tasks-detail-editor-time-zone-error"
          role="alert"
        >{{ codeMessage(fieldErrors.timeZone, t) }}</p>
      </div>

      <fieldset class="tasks-detail-editor__field" data-testid="tasks-detail-editor-reminder">
        <legend>{{ t.editorReminderLegend }}</legend>
        <label class="tasks-detail-editor__choice">
          <input
            type="radio"
            name="tasks-detail-editor-reminder"
            value="none"
            data-testid="tasks-detail-editor-remind-none"
            :checked="!showReminderEditor"
            :disabled="pending"
            @change="onReminderMode('none')"
          />
          {{ t.editorReminderNone }}
        </label>
        <label class="tasks-detail-editor__choice">
          <input
            type="radio"
            name="tasks-detail-editor-reminder"
            value="at"
            data-testid="tasks-detail-editor-remind-at"
            :checked="showReminderEditor"
            :disabled="pending"
            @change="onReminderMode('at')"
          />
          {{ t.editorReminderAt }}
        </label>
        <template v-if="showReminderEditor">
          <label for="tasks-detail-editor-remind-at-input">
            {{ t.editorReminderTimeLabel }}
            <span v-if="browserZone && draft.timeZone && draft.timeZone !== browserZone">({{ browserZone }})</span>
          </label>
          <TaskReminderInput
            :key="`${pickerEpoch}-${reminderEpoch}`"
            :remind-at="modelOf('remindAt')"
            :disabled="pending"
            :aria-invalid="Boolean(fieldErrors.remindAt)"
            :described-by="fieldErrors.remindAt ? 'tasks-detail-editor-remind-at-error' : undefined"
            @update:remind-at="onReminderAt"
            @invalid="onEntryInvalid('remindAt', $event)"
          />
        </template>
        <p v-if="showDefaultReminderHint" id="tasks-detail-editor-remind-hint" class="tasks-detail-editor__note" data-testid="tasks-detail-editor-remind-hint" role="status">
          {{ t.editorReminderFollowsDefault }}
        </p>
        <button
          v-if="deadlineChanged"
          type="button"
          data-testid="tasks-detail-editor-keep-reminder"
          :disabled="pending"
          :aria-pressed="reminderKept"
          :aria-describedby="keepReminderDescribedBy"
          @click="onKeepOriginalReminder"
        >{{ t.editorKeepOriginalReminder }}</button>
        <p
          v-if="showReminderReloaded"
          id="tasks-detail-editor-reminder-reloaded"
          class="tasks-detail-editor__note"
          data-testid="tasks-detail-editor-reminder-reloaded"
          role="status"
        >{{ t.editorReminderReloaded }}</p>
        <p
          v-if="reminderKept"
          id="tasks-detail-editor-keep-reminder-status"
          class="tasks-detail-editor__note"
          data-testid="tasks-detail-editor-keep-reminder-status"
          role="status"
        >{{ originalRemindAt === null ? t.editorReminderKeptNone : t.editorReminderKept }}</p>
        <p
          v-if="fieldErrors.remindAt"
          id="tasks-detail-editor-remind-at-error"
          class="tasks-detail-editor__error"
          data-testid="tasks-detail-editor-remind-at-error"
          role="alert"
        >{{ codeMessage(fieldErrors.remindAt, t) }}</p>
      </fieldset>

      <div class="tasks-detail-editor__actions">
        <button type="submit" data-testid="tasks-detail-editor-submit" :disabled="pending || patch === null || entryInvalid">{{ t.save }}</button>
        <button
          v-if="patch !== null || phase === 'conflict' || entryInvalid"
          type="button"
          data-testid="tasks-detail-editor-discard"
          :disabled="pending"
          @click="onDiscard"
        >{{ t.editorDiscard }}</button>
        <p v-if="fieldErrors.form" class="tasks-detail-editor__error" data-testid="tasks-detail-editor-error" role="alert">
          {{ codeMessage(fieldErrors.form, t) }}
        </p>
      </div>
    </form>
  </section>
</template>

<script lang="ts">
import { buildTimezoneOptions, type TimezoneOption } from '../../utils/timezones'

// Module scope, shared by every editor instance: the zone candidates are built once per browser
// zone (the editor is re-created on every reload of the task).
let zoneOptionsCache: { zone: string; options: TimezoneOption[] } | null = null

/** The zone input's candidates, the given browser zone first; none when they cannot be built. */
function zoneOptionsFor(browserZone: string): TimezoneOption[] {
  if (zoneOptionsCache !== null && zoneOptionsCache.zone === browserZone) return zoneOptionsCache.options
  let options: TimezoneOption[] = []
  try {
    options = buildTimezoneOptions(browserZone ? [browserZone] : [])
  } catch {
    options = []
  }
  zoneOptionsCache = { zone: browserZone, options }
  return options
}
</script>

<script setup lang="ts">
/**
 * The `/tasks/:id` editor (design §4.3, §7.2, §7.3; backend `PATCH /api/tasks/:id`, PR-3a S4).
 *
 * Stateless (`[fe-15]`): the draft, the pre-check and server error codes, the phase and the
 * version a 409 reported all live in TasksView's editor state and arrive as props. Every edit
 * emits a new draft (`update:draft`); submitting emits the changed keys (`submit`) and the parent
 * runs the pre-checks and the request on its shared detail-action token; `discard` asks the
 * parent to reset the draft to the task's current values. Nothing here sends a request.
 *
 * Control rules:
 *   - start and due use the shared date picker (quick dates on) and time picker. Their inputs keep
 *     the original ids. A committed time is `'HH:MM'` or `null`; `''` from a cleared control is
 *     `null`. Saved reminder seconds stay on the instant until the clock itself changes;
 *   - clearing a date clears its time in the same draft update (the server rejects a time without
 *     its date). A second update in the same turn merges onto that draft, not the stale prop;
 *   - the first date on a task without a zone takes the browser's zone ([own-07] below);
 *   - an invalid or unfinished date/time draft stays in the picker, disables submit, and does not
 *     emit the previous value. While that field is invalid its control keeps the model from the
 *     moment it became invalid, so a same-task reload can refresh the draft without replacing the
 *     text. Correcting it, Escape, choosing no reminder, or discard shows the draft again.
 *     Discard remounts the pickers. Pending only disables them;
 *   - touching the reminder (either choice, or the date/time) marks it touched; only a touched
 *     reminder enters the request. The server decides whether an untouched reminder follows a
 *     changed deadline. `null` is no reminder, `''` is an incomplete custom time, and an ISO
 *     string is a committed local instant;
 *   - after that deadline change, "keep original reminder" marks the saved reminder touched and
 *     puts the server instant back, including null and any seconds. A later manual edit still wins.
 *     Putting the deadline back leaves an unchanged reminder out of the patch;
 *   - if a reload replaces the reminder the viewer chose to keep, the editor shows the
 *     new value and asks the viewer to choose again;
 *   - the reminder is entered in the browser's local time and kept as `Date#toISOString()`;
 *     choosing "at a set time" without a time leaves `''`, which the pre-check reports;
 *   - the submit button is disabled while an action is pending, nothing differs, or a picker draft
 *     is invalid. The form submit handler refuses those same cases;
 *   - when an inline error appears, focus moves to the control it belongs to;
 *   - "discard my changes" takes its own button away (the draft is clean after it), so focus
 *     moves to the editor's heading (`[fe-50]`).
 */
import { computed, ref } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { calendarDay } from '../../tasks/useOverdueTaskRows'
import MsDatePicker from '../../shared/date/MsDatePicker.vue'
import MsTimePicker from '../../shared/date/MsTimePicker.vue'
import TaskReminderInput from './TaskReminderInput.vue'
import { TASKS_EN, TASKS_FMT_EN, TASKS_FMT_ZH, TASKS_ZH, codeMessage, type TasksText } from '../../tasks/labels'
import type { TaskDetail, TaskPatch } from '../../tasks/tasksApi'
import { focusAfterSwap } from '../../tasks/tasksFocus'
import {
  TASK_DESCRIPTION_MAX_CODEPOINTS,
  buildTaskPatch,
  usableViewerTimeZone,
  type EditorErrorSlot,
  type EditorPhase,
  type TaskDraft,
} from '../../tasks/tasksDraft'

const props = defineProps<{
  task: TaskDetail
  draft: TaskDraft
  phase: EditorPhase
  conflictVersion: number | null
  fieldErrors: Partial<Record<EditorErrorSlot, string>>
  serverUpdated: boolean
  pending: boolean
  /** A reload replaced an explicit keep with the server reminder. The parent clears it. */
  reminderReloaded: boolean
}>()

const emit = defineEmits<{
  (event: 'update:draft', draft: TaskDraft): void
  (event: 'submit', patch: TaskPatch): void
  (event: 'discard'): void
}>()

const { isZh } = useLocale()
const t = computed<TasksText>(() => (isZh.value ? TASKS_ZH : TASKS_EN))
const fmt = computed(() => (isZh.value ? TASKS_FMT_ZH : TASKS_FMT_EN))

const root = ref<HTMLElement | null>(null)
const pickerEpoch = ref(0)
const taskToday = () => calendarDay(Date.now(), props.draft.timeZone.trim()) ?? undefined
const reminderEpoch = ref(0)
const timeNonce = ref<Record<'dueTime' | 'startTime', number>>({ dueTime: 0, startTime: 0 })

type DateField = 'dueDate' | 'startDate'
type TimeField = 'dueTime' | 'startTime'
type EntryField = DateField | TimeField | 'remindAt'

/** Model held while a field is invalid. A present key, including `''`, is the invalid field. Display only. */
const pinnedModels = ref<Partial<Record<EntryField, string>>>({})
const entryInvalid = computed(() => Object.keys(pinnedModels.value).length > 0)

defineExpose({ entryInvalid, resetEntries, focusError })

const DATE_PAIRS: ReadonlyArray<{
  date: DateField
  time: TimeField
  testid: 'due' | 'start'
  dateLabel: keyof TasksText
  timeLabel: keyof TasksText
}> = [
  { date: 'dueDate', time: 'dueTime', testid: 'due', dateLabel: 'editorDueDateLabel', timeLabel: 'editorDueTimeLabel' },
  { date: 'startDate', time: 'startTime', testid: 'start', dateLabel: 'editorStartDateLabel', timeLabel: 'editorStartTimeLabel' },
]

/** The control each inline error moves focus to, in the order the form shows them. */
const FOCUS_TARGETS: ReadonlyArray<[EditorErrorSlot, string]> = [
  ['title', 'tasks-detail-editor-title'],
  ['description', 'tasks-detail-editor-description'],
  ['dueDate', 'tasks-detail-editor-due-date'],
  ['dueTime', 'tasks-detail-editor-due-time'],
  ['startDate', 'tasks-detail-editor-start-date'],
  ['startTime', 'tasks-detail-editor-start-time'],
  ['timeZone', 'tasks-detail-editor-time-zone'],
  ['remindAt', 'tasks-detail-editor-remind-at-input'],
]

/** The changed keys, or `null` when the draft equals the task's values. */
const patch = computed(() => buildTaskPatch(props.task, props.draft))

const descriptionLength = computed(() => Array.from(props.draft.description).length)

const conflictMessage = computed<string | null>(() => {
  if (props.phase !== 'conflict') return null
  return props.conflictVersion !== null ? fmt.value.versionConflict(props.conflictVersion) : t.value.versionConflictUnknown
})

/** Due date, due time, or a zone change on a dated task: an untouched reminder may be recalculated. */
const deadlineChanged = computed(() => {
  const changes = patch.value
  if (changes === null) return false
  return 'dueDate' in changes || 'dueTime' in changes
    || (props.draft.dueDate !== null && changes.timeZone !== undefined && changes.timeZone !== props.task.timeZone)
})

const showDefaultReminderHint = computed(() => deadlineChanged.value && !props.draft.remindTouched)

/** The reminder last saved on the server, `null` when the task has none. Seconds stay intact. */
const originalRemindAt = computed(() => props.task.remindAt ?? null)
const showReminderEditor = computed(() => 'remindAt' in pinnedModels.value || props.draft.remindAt !== null)

/** Explicit keep of that saved value, including no reminder, while the deadline change remains. */
const reminderKept = computed(() =>
  deadlineChanged.value
  && props.draft.remindTouched
  && props.draft.remindAt === originalRemindAt.value,
)

/** The server reminder replaced an explicit keep, and the deadline edit is still open. */
const showReminderReloaded = computed(() => props.reminderReloaded && deadlineChanged.value && !reminderKept.value)

const keepReminderDescribedBy = computed(() => describedBy(
  showDefaultReminderHint.value ? 'tasks-detail-editor-remind-hint' : null,
  showReminderReloaded.value ? 'tasks-detail-editor-reminder-reloaded' : null,
  reminderKept.value ? 'tasks-detail-editor-keep-reminder-status' : null,
))

/** The browser's zone when it is a usable IANA name, `''` otherwise (shared with the create form). */
const browserZone = usableViewerTimeZone()

const timeZoneOptions: TimezoneOption[] = zoneOptionsFor(browserZone)

function describedBy(...ids: Array<string | null>): string | undefined {
  const present = ids.filter((id): id is string => id !== null)
  return present.length > 0 ? present.join(' ') : undefined
}

let pendingDraft: TaskDraft | null = null
let pendingReset = false

/** One turn can emit date and time together. Later emits in that turn spread the merged draft. */
function update(changes: Partial<TaskDraft>): void {
  const next = { ...(pendingDraft ?? props.draft), ...changes }
  pendingDraft = next
  emit('update:draft', next)
  if (!pendingReset) {
    pendingReset = true
    queueMicrotask(() => {
      pendingDraft = null
      pendingReset = false
    })
  }
}

function currentDraft(): TaskDraft {
  return pendingDraft ?? props.draft
}

function modelOf(field: EntryField): string {
  return pinnedModels.value[field] ?? props.draft[field] ?? ''
}

function onEntryInvalid(field: EntryField, invalid: boolean): void {
  if ((field in pinnedModels.value) === invalid) return
  const nextPinned = { ...pinnedModels.value }
  if (invalid) nextPinned[field] = currentDraft()[field] ?? ''
  else delete nextPinned[field]
  pinnedModels.value = nextPinned
}

function onText(field: 'title' | 'description', event: Event): void {
  update({ [field]: (event.target as HTMLInputElement | HTMLTextAreaElement).value })
}

const CLOCK_WITH_SECONDS_RE = /^\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/

/** A time control's value in the draft's minutes form; `''` is `null`. */
function clockMinutes(value: string): string | null {
  if (value === '') return null
  return CLOCK_WITH_SECONDS_RE.test(value) ? value.slice(0, 5) : value
}

// ASSUMPTION(task-m4-fe): [own-07] (PR-3a) — a date needs a zone, so the first date on a task
// without one takes the browser's zone; clearing a date sends its time as null too.
function onDateValue(field: DateField, value: string): void {
  const date = value === '' ? null : value
  const timeField: TimeField = field === 'dueDate' ? 'dueTime' : 'startTime'
  const changes: Partial<TaskDraft> = { [field]: date }
  if (date === null) {
    changes[timeField] = null
    timeNonce.value = { ...timeNonce.value, [timeField]: timeNonce.value[timeField] + 1 }
    // The remounted time field starts valid and does not emit invalid(false).
    onEntryInvalid(timeField, false)
  } else if (currentDraft().timeZone.trim() === '' && browserZone !== '') {
    changes.timeZone = browserZone
  }
  update(changes)
}

function onDateReconfirm(field: DateField, value: string): void {
  if ((currentDraft()[field] ?? '') !== value) onDateValue(field, value)
}

function onTimeValue(field: TimeField, value: string): void {
  update({ [field]: value === '' ? null : clockMinutes(value) })
}

function onTimeReconfirm(field: TimeField, value: string): void {
  if ((currentDraft()[field] ?? '') !== value) onTimeValue(field, value)
}

function onTimeZoneInput(event: Event): void {
  update({ timeZone: (event.target as HTMLInputElement).value })
}

function onUseBrowserZone(): void {
  if (browserZone !== '') update({ timeZone: browserZone })
}

function onKeepOriginalReminder(): void {
  // Drop the incomplete reminder and remount only that control. A fresh valid picker
  // does not emit invalid(false), and the date fields keep their own drafts.
  onEntryInvalid('remindAt', false)
  reminderEpoch.value += 1
  update({ remindAt: originalRemindAt.value, remindTouched: true })
}

function onReminderMode(mode: 'none' | 'at'): void {
  if (mode === 'none') {
    onEntryInvalid('remindAt', false)
    update({ remindAt: null, remindTouched: true })
    return
  }
  if (currentDraft().remindAt === null) update({ remindAt: '', remindTouched: true })
}

function onReminderAt(value: string): void {
  const draft = currentDraft()
  if (value === draft.remindAt && (!deadlineChanged.value || draft.remindTouched)) return
  update({ remindAt: value, remindTouched: true })
}

function resetEntries(): void {
  pinnedModels.value = {}
  pickerEpoch.value += 1
}

function onDiscard(): void {
  resetEntries()
  emit('discard')
  void focusAfterSwap(() => root.value, 'tasks-detail-editor-heading')
}

// The parent's handler is where one-action-at-a-time is enforced (and the submit button is
// disabled while an action is pending). An invalid picker draft must not submit the last good value.
function onSubmit(): void {
  if (props.pending || entryInvalid.value) return
  const changes = patch.value
  if (changes === null) return
  emit('submit', changes)
}

function focusError(): void {
  const target = FOCUS_TARGETS.find(([slot]) => props.fieldErrors[slot])
  root.value?.querySelector<HTMLElement>(`[data-testid="${target?.[1] ?? 'tasks-detail-editor-heading'}"]`)?.focus()
}
</script>

<style scoped>
.tasks-detail-editor__form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.tasks-detail-editor__field {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  border: 0;
  margin: 0;
  padding: 0;
}

.tasks-detail-editor__field textarea {
  flex-basis: 100%;
  min-height: 72px;
}

.tasks-detail-editor__choice {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.tasks-detail-editor__note,
.tasks-detail-editor__error {
  flex-basis: 100%;
  margin: 0;
}

.tasks-detail-editor__note,
.tasks-detail-editor__notice {
  color: var(--el-text-color-secondary, #666);
}

.tasks-detail-editor__error {
  color: var(--el-color-danger, #c45656);
}

.tasks-detail-editor__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
}

/* Up to 960px: a fieldset's minimum width defaults to its min-content width; let it and its inputs
   narrow with the page. */
@media (max-width: 960px) {
  fieldset.tasks-detail-editor__field {
    min-width: 0;
  }

  .tasks-detail-editor__field input,
  .tasks-detail-editor__field :deep(input) {
    max-width: 100%;
    min-width: 0;
  }
}
</style>
