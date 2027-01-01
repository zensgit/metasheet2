<template>
  <section ref="viewRef" class="tasks-view" :class="{ 'tasks-view--detail-compact': taskId && narrow }" aria-labelledby="tasks-view-title">
    <template v-if="contextState?.state === 'ready'">
      <!-- `/tasks/:id` loads this SAME component (tasks-routes.spec.ts gate 22). Backend PR #6062
           ships `GET /api/tasks/:id`; this renders its real states. Design lock §5.2 "引导流三触发"
           still applies to the WRITE actions available here (complete/reopen can 422 ORG_MISSING) —
           that reuses the SAME `orgMissingFromAction` flag / guidance block the list branch uses, so
           it is checked first, before the detail read's own states. -->
      <template v-if="taskId">
        <header class="tasks-view__header" :class="{ 'tasks-view__header--compact': narrow }">
          <h1 id="tasks-view-title" ref="detailHeadingRef" tabindex="-1">{{ t.detailTitle }}</h1>
          <router-link class="tasks-view__back-link" :to="backPath" data-testid="tasks-detail-back-link">
            &larr; {{ backPath === '/todo' ? t.backToTodos : backPath === '/tasks' ? t.backToList : t.backToTaskList }}
          </router-link>
        </header>

        <div data-testid="tasks-detail-membership-live" role="status">
          <p v-if="membershipNotice" data-testid="tasks-detail-membership-notice">
            {{ membershipNotice === 'replaced' ? t.assigneeReplaced : membershipNotice === 'done' ? t.membershipCompleted : t.membershipReopened }}
          </p>
        </div>
        <div
          v-if="descriptionLeave || commentEditChange"
          class="tasks-view__batch"
          data-testid="tasks-description-leave"
          role="group"
          aria-labelledby="tasks-description-prompt"
          @keydown.enter="ignoreHeldKey"
          @keydown.esc="continueDescription($event)"
        >
          <div v-if="editorState.phase === 'pending'" id="tasks-description-prompt" data-testid="tasks-description-saving" tabindex="-1" role="status">
            {{ t.editorSaving }}
          </div>
          <template v-else>
            <div id="tasks-description-prompt">
              <template v-if="commentEditChange">{{ t.commentEditLeavePrompt }}</template>
              <template v-else>
                <div v-if="editorUnsaved">{{ editorState.saveUnknown ? t.editorSaveUnknown : t.descriptionLeavePrompt }}</div>
                <div v-if="commentDirty">{{ t.commentLeavePrompt }}</div>
                <div v-if="addingBatch?.remaining">{{ fmt.batchRemaining(addingBatch.remaining) }}</div>
                <div v-if="addingBatch?.sending">{{ t.batchSending }}</div>
              </template>
            </div>
            <button
              type="button"
              data-testid="tasks-description-continue"
              aria-describedby="tasks-description-prompt"
              @click="continueDescription()"
            >{{ batchPending ? t.batchStay : t.descriptionContinue }}</button>
            <button
              type="button"
              data-testid="tasks-description-discard"
              @click="discardChanges"
            >{{ batchPending ? t.batchLeave : t.descriptionDiscard }}</button>
          </template>
        </div>
        <p v-else-if="editorState.saveUnknown && editorState.dirty" class="tasks-view__message" role="alert">{{ t.editorSaveUnknown }}</p>

        <div v-if="batchReport" id="tasks-detail-batch" class="tasks-view__batch" data-testid="tasks-detail-batch" role="alert" @keydown.enter="ignoreHeldKey">
          <strong>{{ batchReport.kind === 'assignee' ? t.addAssignee : t.addFollower }}</strong>
          <div v-if="batchReport.added" data-testid="tasks-detail-batch-added">{{ t.batchAdded }}{{ batchReport.added }}</div>
          <div data-testid="tasks-detail-batch-stopped">
            {{ batchReport.unknown ? t.batchUnknown : t.batchFailed }}{{ batchReport.stopped }}
            <span :data-testid="batchReport.kind === 'assignee' ? 'tasks-detail-membership-error' : 'tasks-detail-follower-error'">{{ batchReport.reason }}</span>
          </div>
          <div v-if="batchReport.untouched" data-testid="tasks-detail-batch-untouched">{{ t.batchUntouched }}{{ batchReport.untouched }}</div>
          <template v-if="canManageTaskMembers && !orgMissingFromAction && !childRefreshFailed">
            <button type="button" data-testid="tasks-detail-batch-retry" :disabled="detailActionPending" @click="resumeBatch('retry')">{{ t.batchRetry }}</button>
            <button v-if="batchReport.untouched" type="button" data-testid="tasks-detail-batch-skip" :disabled="detailActionPending" @click="resumeBatch('skip')">{{ t.batchSkip }}</button>
          </template>
        </div>
        <p v-if="orgMissingFromAction" class="tasks-view__message" data-testid="tasks-view-org-missing" role="status">
          {{ t.orgMissing }}
        </p>
        <template v-else>
          <p v-if="actionErrorMessage" class="tasks-view__message" data-testid="tasks-action-error" role="alert">
            {{ actionErrorMessage }}
          </p>

          <!-- Outside the detail block, which the read after a save replaces. -->
          <div role="status">
            <p v-if="savedReminderMissed" class="tasks-view__message" data-testid="tasks-edit-reminder-missed">{{ t.editReminderMissed }}</p>
          </div>

          <div
            v-if="detailResult.kind === 'ok'"
            v-show="!childRefreshFailed"
            :inert="descriptionLeave && 'write' in descriptionLeave ? true : undefined"
            class="tasks-view__detail"
            data-testid="tasks-detail"
          >
            <h2 class="tasks-view__detail-title" data-testid="tasks-detail-title">{{ detailResult.task.title }}</h2>
            <p class="tasks-view__detail-creator" data-testid="tasks-detail-creator">
              <span class="tasks-view__person-name" :title="personName(detailResult.task.createdBy)">{{ t.detailCreatorLabel }}{{ personName(detailResult.task.createdBy) }}</span>
              <span
                v-if="isDeactivatedPerson(detailResult.task.createdBy)"
                class="tasks-view__person-inactive"
                data-testid="tasks-detail-creator-inactive"
              >{{ t.memberInactiveMark }}</span>
            </p>
            <p class="tasks-view__detail-status" data-testid="tasks-detail-status">
              {{ detailResult.task.status === 'done' ? t.statusDone : t.statusOpen }}
            </p>
            <p class="tasks-view__detail-completion-mode" data-testid="tasks-detail-completion-mode">
              {{ detailResult.task.completionMode === 'all' ? t.modeAll : t.modeAny }}
            </p>
            <button
              type="button"
              class="tasks-view__create-from"
              data-testid="tasks-detail-create-from"
              :disabled="detailActionPending"
              @keydown.enter="ignoreHeldKey"
              @click="$event.detail < 2 && createFromTask()"
            >{{ t.createFromTask }}</button>
            <p class="tasks-view__detail-due" data-testid="tasks-detail-due">
              {{ formatDueDisplay(detailResult.task, t, viewerLocale) }}
            </p>
            <!-- M4 (design §7.2): the read-only rows of the PR-3a S4 fields. The four keys arrive as a
                 group, so `description` stands for all of them; an older body shows none. The rows
                 render whether or not the editor is open (`[fe-20]`). -->
            <template v-if="detailResult.task.description !== undefined">
              <p class="tasks-view__detail-start" data-testid="tasks-detail-start">
                {{ t.detailStartLabel }}{{ formatStartDisplay(detailResult.task, t) }}
              </p>
              <p class="tasks-view__detail-description" data-testid="tasks-detail-description">{{ t.detailDescriptionLabel }}<TaskText :text="detailResult.task.description || t.noDescription" /></p>
              <p class="tasks-view__detail-remind" data-testid="tasks-detail-remind">
                {{ t.detailRemindLabel }}{{ detailResult.task.remindAt ? formatViewerInstant(detailResult.task.remindAt, undefined, viewerLocale) : t.noReminder }}
              </p>
            </template>
            <!-- Package 2 (S-G2): the record this task was dispatched from, for a task that has one. The
                 link is built from the ids alone (tasks/taskSourceLink.ts) and resolved by the router;
                 nothing is read from the record here, and the record page decides whether the viewer
                 may open it. Without a usable link the row shows without one. A task dispatched before
                 the structured source keeps the line its description already holds. -->
            <p v-if="detailResult.task.source" class="tasks-view__detail-source" data-testid="tasks-detail-source">
              {{ t.detailSourceLabel }}<router-link
                v-if="detailSourceLink"
                :to="detailSourceLink"
                data-testid="tasks-detail-source-link"
              >{{ t.detailSourceRecord }}</router-link><span
                v-else
                data-testid="tasks-detail-source-plain"
              >{{ t.detailSourceRecord }}</span>
            </p>

            <h3 ref="assigneesHeadingRef" tabindex="-1">{{ t.createAssigneesLabel }}</h3>
            <ul class="tasks-view__detail-assignees" data-testid="tasks-detail-assignees">
              <li
                v-for="assignee in detailResult.task.assignees"
                :key="assignee.userId"
                :data-assignee-id="assignee.userId"
                tabindex="-1"
                class="tasks-view__detail-assignee"
                data-testid="tasks-detail-assignee"
              >
                <span class="tasks-view__person">
                  <span class="tasks-view__detail-assignee-id tasks-view__person-name" :title="personName(assignee.userId)">{{ personName(assignee.userId) }}</span>
                  <span
                    v-if="isDeactivatedPerson(assignee.userId)"
                    class="tasks-view__person-inactive"
                    data-testid="tasks-detail-person-inactive"
                  >{{ t.memberInactiveMark }}</span>
                  <span
                    v-if="cannotUseTasks(assignee.userId)"
                    class="tasks-view__person-no-access"
                    data-testid="tasks-detail-person-no-access"
                  >{{ t.peopleCannotUseTasks }}</span>
                </span>
                <span class="tasks-view__detail-assignee-status" data-testid="tasks-detail-assignee-status">
                  {{ assignee.completedAt ? fmt.completedAt(formatViewerInstant(assignee.completedAt, undefined, viewerLocale)) : t.assigneeNotDone }}
                </span>
                <button
                  v-if="canManageTaskMembers"
                  type="button"
                  data-testid="tasks-detail-assignee-remove"
                  :aria-label="fmt.assigneeRemoveNamed(personName(assignee.userId))"
                  :disabled="detailActionPending"
                  @click="requestMembershipChange({ kind: 'remove', userId: assignee.userId })"
                >{{ t.remove }}</button>
                <button
                  v-if="canManageTaskMembers && detailResult.task.status === 'open' && assignee.completedAt === null"
                  type="button"
                  data-testid="tasks-detail-assignee-replace"
                  :aria-label="fmt.assigneeReplaceNamed(personName(assignee.userId))"
                  :disabled="detailActionPending"
                  @keydown.enter="ignoreHeldKey"
                  @click="$event.detail < 2 && openPicker($event, 'assignee', assignee.userId)"
                >{{ t.replaceAssignee }}</button>
              </li>
            </ul>
            <div v-if="detailResult.task.canNudge || nudgeNotice" class="tasks-view__member-pick">
              <button
                v-if="detailResult.task.canNudge"
                type="button"
                data-testid="tasks-detail-nudge"
                :disabled="detailActionPending"
                @keydown.enter="ignoreHeldKey"
                @click="$event.detail < 2 && onNudge()"
              >{{ t.nudge }}</button>
              <span role="status" data-testid="tasks-detail-nudge-notice">{{ nudgeNotice }}</span>
            </div>

            <!-- Package 1b: people are picked by name; the user-id form stays as the secondary entry,
                 folded until it is asked for. -->
            <div v-if="canManageTaskMembers" class="tasks-view__member-pick">
              <button
                ref="pickAssigneeRef"
                type="button"
                data-testid="tasks-detail-pick-assignee"
                :aria-describedby="batchReport?.kind === 'assignee' ? 'tasks-detail-batch' : undefined"
                :disabled="detailActionPending"
                @click="openPicker($event, 'assignee')"
              >{{ t.pickAssignee }}</button>
              <button
                type="button"
                class="tasks-view__link-button"
                data-testid="tasks-detail-add-assignee-by-id-toggle"
                :aria-expanded="addAssigneeByIdOpen ? 'true' : 'false'"
                @click="addAssigneeByIdOpen = !addAssigneeByIdOpen"
              >{{ t.addByIdToggle }}</button>
            </div>
            <form v-if="canManageTaskMembers" v-show="addAssigneeByIdOpen" class="tasks-view__add-assignee" data-testid="tasks-detail-add-assignee-form" @submit.prevent="requestAssigneeById">
              <input
                v-model="newAssigneeId"
                type="text"
                data-testid="tasks-detail-add-assignee-input"
                :placeholder="t.addAssigneePlaceholder"
                :aria-label="t.addAssigneePlaceholder"
              />
              <button
                type="submit"
                data-testid="tasks-detail-add-assignee-submit"
                :disabled="detailActionPending || newAssigneeId.trim().length === 0"
              >{{ t.addAssignee }}</button>
            </form>

            <label v-if="canEditTask" class="tasks-view__completion-mode-switch">
              {{ t.switchModeLabel }}
              <select
                data-testid="tasks-detail-completion-mode-select"
                :value="detailResult.task.completionMode"
                :disabled="detailActionPending"
                @change="onCompletionModeChange"
              >
                <option value="all">{{ t.modeAll }}</option>
                <option value="any">{{ t.modeAny }}</option>
              </select>
            </label>
            <div
              v-if="membershipConfirm"
              class="tasks-view__member-pick"
              data-testid="tasks-detail-membership-confirm"
              @keydown.esc="cancelOnEscape($event, cancelMembershipConfirm)"
            >
              <span id="tasks-detail-membership-prompt" data-testid="tasks-detail-membership-prompt">{{ membershipPrompt }}</span>
              <button
                type="button"
                data-testid="tasks-detail-membership-confirm-yes"
                aria-describedby="tasks-detail-membership-prompt"
                :disabled="detailActionPending"
                @keydown.enter="ignoreHeldKey"
                @click="$event.detail < 2 && confirmMembershipChange()"
              >{{ t.peopleConfirm }}</button>
              <button type="button" data-testid="tasks-detail-membership-confirm-cancel" :disabled="detailActionPending" @click="cancelMembershipConfirm">{{ t.cancel }}</button>
            </div>
            <p v-if="membershipError" class="tasks-view__message" data-testid="tasks-detail-membership-error" role="alert">
              {{ codeMessage(membershipError, t) }}
            </p>

            <!-- In "all" mode a complete / reopen that would change nothing (the server answers 200
                 and keeps the task as it is) is turned off, with the reason next to it
                 (`tasks/tasksCompletion.ts`). Decided only once the viewer's id is known. A done
                 "all" mode task with another assignee also offers reopening every assignee's part
                 (scope `all`), to every viewer the detail's `canReopen` permits, as the server
                 does; the first button keeps reopening the viewer's own part (scope `self`). -->
            <template v-if="detailResult.task.status === 'open' && detailResult.task.canComplete">
              <CompleteConfirmation v-if="completeConfirm === detailResult.task" :task="detailResult.task" />
              <button
                v-else
                type="button"
                data-testid="tasks-detail-complete-button"
                :disabled="detailActionPending || detailCompleteNoop !== null"
                :aria-describedby="detailCompleteNoop !== null ? 'tasks-detail-complete-reason' : undefined"
                @click="$event.detail < 2 && requestCompletion(detailResult.task)"
              >{{ completesForEveryone(detailResult.task) ? t.completeWhole : t.complete }}</button>
              <p
                v-if="detailCompleteNoop !== null"
                id="tasks-detail-complete-reason"
                class="tasks-view__note"
                data-testid="tasks-detail-complete-reason"
              >{{ detailCompleteNoop === 'not_assignee' ? t.completeNoopNotAssignee : t.completeNoopOwnPartDone }}</p>
            </template>
            <template v-if="detailResult.task.status === 'done' && detailResult.task.canReopen">
              <CompleteConfirmation v-if="completeConfirm === detailResult.task" :task="detailResult.task" />
              <button
                v-else
                type="button"
                data-testid="tasks-detail-reopen-button"
                :disabled="detailActionPending || detailReopenSelfNoop"
                :aria-describedby="detailReopenSelfNoop ? 'tasks-detail-reopen-reason' : undefined"
                @click="$event.detail < 2 && requestCompletion(detailResult.task)"
              >{{ completesForEveryone(detailResult.task) ? t.reopenWhole : t.reopen }}</button>
              <!-- Reopening for everyone reopens other assignees' finished parts too, so it asks
                   first: an inline two-step confirmation (no window.confirm), as the delete and
                   the remove-from-list controls do. Cancelling it sends nothing. -->
              <span v-if="detailOffersReopenAll" ref="reopenAllRef">
                <button
                  v-if="!reopenAllConfirmVisible"
                  type="button"
                  data-testid="tasks-detail-reopen-all-button"
                  :disabled="detailActionPending"
                  @click="openReopenAllConfirm"
                >{{ t.reopenAll }}</button>
                <span v-else data-testid="tasks-detail-reopen-all-confirm" @keydown.esc="cancelOnEscape($event, cancelReopenAllConfirm)">
                  <span id="tasks-detail-reopen-all-prompt" data-testid="tasks-detail-reopen-all-prompt">{{ t.reopenAllConfirmPrompt }}</span>
                  <button
                    type="button"
                    data-testid="tasks-detail-reopen-all-confirm-yes"
                    aria-describedby="tasks-detail-reopen-all-prompt"
                    :disabled="detailActionPending"
                    @keydown.enter="ignoreHeldKey"
                    @click="onDetailReopen('all')"
                  >{{ t.reopenAllConfirm }}</button>
                  <button
                    type="button"
                    data-testid="tasks-detail-reopen-all-confirm-cancel"
                    :disabled="detailActionPending"
                    @click="cancelReopenAllConfirm"
                  >{{ t.cancel }}</button>
                </span>
              </span>
              <p
                v-if="detailReopenSelfNoop"
                id="tasks-detail-reopen-reason"
                class="tasks-view__note"
                data-testid="tasks-detail-reopen-reason"
              >{{ t.reopenSelfNoop }}</p>
            </template>

            <!-- M4 (design §2.4, §4.3): the editor and the lists section, both stateless — their state
                 is held below, because this whole block is re-created on every `loadDetail`. The
                 editor renders on `editorAvailable` (the S4 group and `version`, see the script);
                 the lists section needs `listIds` (PR-3a S7 adds it to the detail body). The lists
                 section's remove controls follow `canEdit`, its add picker the member-management
                 ability (`[fe-47]`: adding a task to a list takes a direct role on it, the same
                 predicate). -->
            <button v-if="narrow && editorAvailable && editorState.draft" v-bind="editorPanel.button">
              {{ editorUnsaved ? t.editorUnsaved : t.editorHeading }}
            </button>
            <TaskDetailEditor
              v-bind="editorPanel.panel"
              ref="detailEditor"
              v-if="editorAvailable && editorState.draft"
              :task="detailResult.task"
              :draft="editorState.draft"
              :phase="editorState.phase"
              :conflict-version="editorState.conflictVersion"
              :field-errors="editorState.fieldErrors"
              :server-updated="editorState.serverUpdated"
              :pending="detailActionPending"
              :reminder-reloaded="editorState.reminderReloaded"
              @update:draft="onEditorDraftUpdate"
              @submit="onPatchTask"
              @discard="onEditorDiscard"
            />
            <TaskDetailLists
              v-if="detailResult.task.listIds !== undefined"
              :list-ids="detailResult.task.listIds"
              :my-lists="myListsResult"
              :can-edit="canEditTask"
              :can-add="canManageTaskMembers"
              :pending="detailActionPending"
              :error="listsError"
              @add="onAddTaskToList"
              @remove="onRemoveTaskFromList"
              @keydown.esc="onListRemoveEscape"
            />

            <!-- M3 §3.1/§3.2: subtasks. `children`/`depth` are OPTIONAL-per-render even though
                 `TaskDetail` types them as required — a `getTask` result mocked directly (bypassing
                 `isTaskDetail`'s real validation) by an M2 spec predating this section would
                 otherwise throw on `.length`/`.children`. The real `getTask` parser still requires
                 both fields; this fallback only protects rendering against a caller that skips it. -->
            <section ref="subtasksRef" class="tasks-view__subtasks" data-testid="tasks-detail-subtasks-section">
              <h3 tabindex="-1">{{ t.subtasksHeading }}</h3>
              <TaskSubtaskProgress :progress="detailSubtaskProgress" show-empty />
              <p data-testid="tasks-detail-depth">{{ t.depthLabel }}{{ detailResult.task.depth ?? 0 }}</p>
              <p v-if="detailResult.task.parentId" data-testid="tasks-detail-parent">
                {{ t.parentLabel }}
                <TaskParentLink :parent-id="detailResult.task.parentId" :refresh="detailResult.task" :before-request="peopleIdentityHolds" />
              </p>
              <ul data-testid="tasks-detail-children">
                <li
                  v-for="child in detailResult.task.children ?? []"
                  :key="child.id"
                  class="tasks-view__child"
                  data-testid="tasks-detail-child"
                >
                  <!-- The second click of a double click (`detail` 2) must not undo the first one. A key press counts 0. -->
                  <input
                    ref="childToggles"
                    type="checkbox"
                    data-testid="tasks-detail-child-toggle"
                    :value="child.id"
                    :aria-label="childToggleNames.get(child.id)"
                    :checked="child.status === 'done'"
                    :disabled="detailActionPending"
                    @click.prevent="$event.detail < 2 && onChildToggle(child)"
                  />
                  <router-link :to="`/tasks/${encodeURIComponent(child.id)}`">{{ child.title }}</router-link>
                  <span>{{ child.status === 'done' ? t.statusDone : t.statusOpen }}</span>
                  <span v-if="childConfirm?.id === child.id" class="tasks-view__child-confirm">
                    <span id="tasks-detail-child-prompt">{{ childConfirm.status === 'done' ? t.childReopenPrompt : t.childCompletePrompt }}</span>
                    <button
                      type="button"
                      data-testid="tasks-detail-child-confirm"
                      :aria-label="`${childConfirm.status === 'done' ? t.childConfirmReopen : t.childConfirmComplete} ${childToggleNames.get(child.id)}`"
                      aria-describedby="tasks-detail-child-prompt"
                      :disabled="detailActionPending"
                      @keydown.enter="ignoreHeldKey"
                      @keydown.esc="cancelOnEscape($event, cancelChildConfirm)"
                      @click="onChildToggle(child, true)"
                    >{{ childConfirm.status === 'done' ? t.childConfirmReopen : t.childConfirmComplete }}</button>
                    <button
                      type="button"
                      data-testid="tasks-detail-child-cancel"
                      :disabled="detailActionPending"
                      @keydown.esc="cancelOnEscape($event, cancelChildConfirm)"
                      @click="cancelChildConfirm()"
                    >{{ t.cancel }}</button>
                  </span>
                  <p v-if="childMessage?.id === child.id" class="tasks-view__note" data-testid="tasks-detail-child-message" :role="childMessage.role">
                    {{ t[childMessage.key] }}
                  </p>
                </li>
              </ul>
              <p
                v-if="childMessage && !childToggleNames.has(childMessage.id)"
                data-testid="tasks-detail-child-message"
                :role="childMessage.role"
              >{{ t[childMessage.key] }}</p>
              <p
                v-if="(detailResult.task.children ?? []).length === 0"
                class="tasks-view__message"
                data-testid="tasks-detail-children-empty"
              >{{ t.noChildren }}</p>
              <!-- The parent is picked by title; the task-id form stays as the secondary entry, folded
                   until it is asked for. -->
              <div v-if="canEditTask" class="tasks-view__parent-pick">
                <button
                  type="button"
                  data-testid="tasks-detail-pick-parent"
                  :disabled="detailActionPending"
                  @click="openParentPicker"
                >{{ t.pickParent }}</button>
                <button
                  type="button"
                  class="tasks-view__link-button"
                  data-testid="tasks-detail-set-parent-by-id-toggle"
                  :aria-expanded="setParentByIdOpen ? 'true' : 'false'"
                  @click="setParentByIdOpen = !setParentByIdOpen"
                >{{ t.setParentByIdToggle }}</button>
              </div>
              <form v-if="canEditTask" v-show="setParentByIdOpen" class="tasks-view__set-parent" data-testid="tasks-detail-set-parent-form" @submit.prevent="onSetParent">
                <input
                  v-model="parentInput"
                  type="text"
                  data-testid="tasks-detail-set-parent-input"
                  :placeholder="t.setParentPlaceholder"
                  :aria-label="t.setParentPlaceholder"
                />
                <button
                  type="submit"
                  data-testid="tasks-detail-set-parent-submit"
                  :disabled="detailActionPending || parentInput.trim().length === 0"
                >{{ t.setParent }}</button>
              </form>
              <button
                v-if="canEditTask && detailResult.task.parentId"
                type="button"
                data-testid="tasks-detail-make-independent"
                :disabled="detailActionPending"
                @click="onMakeIndependent"
              >{{ t.makeIndependent }}</button>
              <p v-if="parentError" class="tasks-view__message" data-testid="tasks-detail-parent-error" role="alert">
                {{ codeMessage(parentError, t) }}
              </p>
              <TaskPicker
                v-if="canEditTask"
                :visible="parentPickerOpen"
                mode="parent"
                :task-id="taskId ?? ''"
                :before-request="peopleIdentityHolds"
                @identity-change="peopleIdentityHolds"
                @confirm="onParentPicked"
                @close="closeParentPicker"
              />
            </section>

            <!-- M3 §3.5: followers. §3.5's `GET /api/tasks/:id` never carries this list — see
                 `followersState`'s docblock in the script for why `null` (not `[]`) means "unknown". -->
            <section class="tasks-view__followers" data-testid="tasks-detail-followers-section">
              <h3 ref="followersHeadingRef" tabindex="-1">{{ t.followersHeading }}</h3>
              <ul v-if="followersState !== null" data-testid="tasks-detail-followers">
                <li v-for="followerId in followersState" :key="followerId" data-testid="tasks-detail-follower">
                  <div class="tasks-view__person">
                    <span class="tasks-view__person-name" :title="personName(followerId)">{{ personName(followerId) }}</span>
                    <span
                      v-if="isDeactivatedPerson(followerId)"
                      class="tasks-view__person-inactive"
                      data-testid="tasks-detail-person-inactive"
                    >{{ t.memberInactiveMark }}</span>
                    <span
                      v-if="cannotUseTasks(followerId)"
                      class="tasks-view__person-no-access"
                      data-testid="tasks-detail-person-no-access"
                    >{{ t.peopleCannotUseTasks }}</span>
                  </div>
                  <button
                    v-if="canManageTaskMembers"
                    type="button"
                    data-testid="tasks-detail-follower-remove"
                    :aria-label="fmt.followerRemoveNamed(personName(followerId))"
                    :disabled="detailActionPending"
                    @click="confirmDraftLoss(() => onRemoveFollower(followerId), followerId)"
                  >{{ t.remove }}</button>
                </li>
              </ul>
              <p v-else class="tasks-view__message" data-testid="tasks-detail-followers-unknown">
                {{ t.followersUnknown }}
              </p>
              <div v-if="canManageTaskMembers" class="tasks-view__member-pick">
                <button
                  ref="pickFollowerRef"
                  type="button"
                  data-testid="tasks-detail-pick-follower"
                  :aria-describedby="batchReport?.kind === 'follower' ? 'tasks-detail-batch' : undefined"
                  :disabled="detailActionPending"
                  @click="openPicker($event, 'follower')"
                >{{ t.pickFollower }}</button>
                <button
                  type="button"
                  class="tasks-view__link-button"
                  data-testid="tasks-detail-add-follower-by-id-toggle"
                  :aria-expanded="addFollowerByIdOpen ? 'true' : 'false'"
                  @click="addFollowerByIdOpen = !addFollowerByIdOpen"
                >{{ t.addByIdToggle }}</button>
              </div>
              <form v-if="canManageTaskMembers" v-show="addFollowerByIdOpen" class="tasks-view__add-follower" data-testid="tasks-detail-add-follower-form" @submit.prevent="onAddFollower">
                <input
                  v-model="newFollowerId"
                  type="text"
                  data-testid="tasks-detail-add-follower-input"
                  :placeholder="t.addFollowerPlaceholder"
                  :aria-label="t.addFollowerPlaceholder"
                />
                <button
                  type="submit"
                  data-testid="tasks-detail-add-follower-submit"
                  :disabled="detailActionPending || newFollowerId.trim().length === 0"
                >{{ t.addFollower }}</button>
              </form>
              <button
                v-if="canLeaveCurrentTask"
                type="button"
                data-testid="tasks-detail-leave"
                :disabled="detailActionPending"
                @click="confirmDraftLoss(onLeave)"
              >{{ t.leave }}</button>
              <p v-if="followerError" class="tasks-view__message" data-testid="tasks-detail-follower-error" role="alert">
                {{ codeMessage(followerError, t) }}
              </p>
            </section>

            <TaskPeoplePicker
              v-if="canManageTaskMembers"
              :visible="pickerMode !== null"
              :mode="replacementFrom !== null ? 'replacement' : pickerMode ?? 'assignee'"
              :member-ids="assignedUserIds"
              :before-request="peopleIdentityHolds"
              @identity-change="peopleIdentityHolds"
              @confirm="onPickerConfirm"
              @close="closePicker"
            />

            <!-- M3 §3.6: comments. Tombstones render as 已删除; edit/delete gated by
                 `canEditOwnComment` (own-comment only — see the script for the "id unavailable"
                 fallback). -->
            <section class="tasks-view__comments" data-testid="tasks-detail-comments">
              <h3>{{ t.commentsHeading }}</h3>
              <p v-if="commentsResult.kind === 'loading'" data-testid="tasks-detail-comments-loading">{{ t.loading }}</p>
              <p
                v-else-if="commentsResult.kind === 'error'"
                class="tasks-view__message"
                data-testid="tasks-detail-comments-error"
                role="alert"
              >{{ t.commentsLoadFailed }}</p>
              <p
                v-if="commentsResult.kind === 'ok' && commentsTruncated"
                class="tasks-view__message"
                data-testid="tasks-detail-comments-truncated"
              >{{ t.commentsTruncated }}</p>
              <ul v-if="commentsResult.kind === 'ok'" ref="commentsListRef" data-testid="tasks-detail-comments-list">
                <li v-for="comment in commentsResult.items" :key="comment.id" class="tasks-view__comment" :data-comment-id="comment.id" :tabindex="comment.deleted ? -1 : undefined" data-testid="tasks-detail-comment">
                  <template v-if="editingCommentId === comment.id && !comment.deleted">
                    <textarea
                      v-model="editingCommentBody"
                      @compositionstart="editCommentComposing = true"
                      @compositionend="editCommentComposing = false"
                      @change="editCommentComposing = false"
                      @vue:before-unmount="editCommentComposing = false"
                      data-testid="tasks-detail-comment-edit-input"
                      :aria-label="t.commentEditLabel"
                    ></textarea>
                    <button
                      type="button"
                      data-testid="tasks-detail-comment-edit-save"
                      :disabled="detailActionPending"
                      @click="onSaveEditComment(comment.id)"
                    >{{ t.save }}</button>
                    <button
                      type="button"
                      data-testid="tasks-detail-comment-edit-cancel"
                      :disabled="detailActionPending"
                      @click="requestCommentEdit(null)"
                    >{{ t.cancel }}</button>
                    <p v-if="editCommentError" data-testid="tasks-detail-comment-edit-error" role="alert">{{ editCommentError === 'unsaved' ? t.commentEditUnsaved : codeMessage(editCommentError, t) }}</p>
                  </template>
                  <template v-else>
                    <span class="tasks-view__comment-body" data-testid="tasks-detail-comment-body"><TaskText :text="comment.deleted ? t.commentDeleted : comment.body" /></span>
                    <!-- Scoped name, else the directory name, else the id; shared names get a · id suffix to distinguish people. Edit and delete go by the id. -->
                    <span class="tasks-view__person">
                      <span class="tasks-view__person-name" data-testid="tasks-detail-comment-author" :data-author-id="comment.authorId" :title="personName(comment.authorId)">{{ personName(comment.authorId) }}</span>
                      <span
                        v-if="isDeactivatedPerson(comment.authorId)"
                        class="tasks-view__person-inactive"
                        data-testid="tasks-detail-comment-author-inactive"
                      >{{ t.memberInactiveMark }}</span>
                    </span>
                    <time data-testid="tasks-detail-comment-time" :datetime="comment.createdAt">{{ formatViewerInstant(comment.createdAt, undefined, viewerLocale) }}</time>
                    <template v-if="canEditOwnComment(comment)">
                      <template v-if="confirmingCommentDeleteId === comment.id">
                        <span id="tasks-detail-comment-delete-prompt" data-testid="tasks-detail-comment-delete-prompt">{{ t.commentDeleteConfirmPrompt }}</span>
                        <button
                          type="button"
                          data-testid="tasks-detail-comment-delete-confirm-yes"
                          aria-describedby="tasks-detail-comment-delete-prompt"
                          :disabled="detailActionPending"
                          @keydown.enter="ignoreHeldKey"
                          @keydown.esc="cancelOnEscape($event, () => cancelCommentDeleteConfirm(comment.id))"
                          @click="onDeleteComment(comment.id)"
                        >{{ t.deleteConfirm }}</button>
                        <button
                          type="button"
                          data-testid="tasks-detail-comment-delete-confirm-cancel"
                          :disabled="detailActionPending"
                          @keydown.esc="cancelOnEscape($event, () => cancelCommentDeleteConfirm(comment.id))"
                          @click="cancelCommentDeleteConfirm(comment.id)"
                        >{{ t.cancel }}</button>
                      </template>
                      <template v-else>
                        <button
                          type="button"
                          data-testid="tasks-detail-comment-edit"
                          :aria-label="fmt.commentEditNamed(personName(comment.authorId))"
                          :disabled="detailActionPending"
                          @click="requestCommentEdit(comment)"
                        >{{ t.edit }}</button>
                        <button
                          type="button"
                          data-testid="tasks-detail-comment-delete"
                          :aria-label="fmt.commentDeleteNamed(personName(comment.authorId))"
                          :disabled="detailActionPending"
                          @click="openCommentDeleteConfirm(comment.id)"
                        >{{ t.delete }}</button>
                      </template>
                    </template>
                  </template>
                </li>
              </ul>
              <form v-if="canCommentTask" class="tasks-view__create-comment" data-testid="tasks-detail-comment-form" @submit.prevent="onCreateComment">
                <textarea
                  v-model="newCommentBody"
                  @compositionstart="newCommentComposing = true"
                  @compositionend="endCommentComposition"
                  @change="endCommentComposition"
                  @vue:before-unmount="endCommentComposition()"
                  data-testid="tasks-detail-comment-input"
                  :aria-label="t.commentNewLabel"
                ></textarea>
                <button type="submit" data-testid="tasks-detail-comment-submit" :disabled="detailActionPending || sendingSameComment">{{ t.postComment }}</button>
              </form>
              <div v-if="commentError" class="tasks-view__message" role="alert" data-testid="tasks-detail-comment-error">
                {{ codeMessage(commentError, t) }}
              </div>
              <div v-for="post in childRefreshFailed ? [] : commentOriginals" :key="post.body" class="tasks-view__message" role="alert" data-testid="tasks-detail-comment-attempt">
                <label v-if="post.state !== 'resend' || newCommentComposing || newCommentBody !== post.body">
                  {{ t.commentOriginal }}
                  <textarea readonly :value="post.body" data-testid="tasks-detail-comment-original"></textarea>
                </label>
                <div v-if="post.state === 'resend'" data-testid="tasks-detail-comment-error">{{ codeMessage('COMMENT_RESEND', t) }}</div>
                <div v-else-if="post.state === 'failed'" data-testid="tasks-detail-comment-error">{{ t.commentPostFailed }}</div>
                <template v-else-if="post.state !== 'refused'">
                  <div data-testid="tasks-detail-comment-error">{{ codeMessage('COMMENT_UNCONFIRMED', t) }}</div>
                  <strong v-if="post.state === 'missing'" data-testid="tasks-detail-comment-missing">{{ t.commentNotFound }}</strong>
                  <strong v-else data-testid="tasks-detail-comments-stale">{{ commentCheckMessage(post) }}</strong>
                </template>
              </div>
              <button
                v-if="needsCommentCheck"
                type="button"
                data-testid="tasks-detail-comments-reload"
                :disabled="detailActionPending"
                @click="onReloadComments"
              >{{ t.reloadComments }}</button>
            </section>

            <TaskActivity :key="activityKey" :task-id="detailResult.task.id" @click="focusRevision++" />

            <!-- M3 §3.7: delete, with an INLINE confirm step (no window.confirm — see the M3
                 frontend design doc). -->
            <section v-if="canDeleteTask" ref="deleteTaskRef" class="tasks-view__delete-task" data-testid="tasks-detail-delete-section">
              <button
                v-if="!deleteConfirmVisible"
                type="button"
                data-testid="tasks-detail-delete"
                :disabled="detailActionPending"
                @click="onDeleteClick"
              >{{ t.deleteTask }}</button>
              <div v-else data-testid="tasks-detail-delete-confirm" @keydown.esc="cancelOnEscape($event, onDeleteCancel)">
                <p>{{ t.deleteConfirmPrompt }}</p>
                <button
                  type="button"
                  data-testid="tasks-detail-delete-confirm-yes"
                  :disabled="detailActionPending"
                  @keydown.enter="ignoreHeldKey"
                  @click="confirmDraftLoss(onDeleteConfirm)"
                >{{ t.deleteConfirm }}</button>
                <button
                  type="button"
                  data-testid="tasks-detail-delete-confirm-cancel"
                  :disabled="detailActionPending"
                  @click="onDeleteCancel"
                >{{ t.cancel }}</button>
              </div>
              <p v-if="deleteError" class="tasks-view__message" data-testid="tasks-detail-delete-error" role="alert">
                {{ codeMessage(deleteError, t) }}
              </p>
            </section>
          </div>
          <p
            v-else-if="detailResult.kind === 'not_found'"
            class="tasks-view__message"
            data-testid="tasks-detail-not-found"
            role="status"
          >{{ t.detailNotFound }}</p>
          <p
            v-else-if="detailResult.kind === 'forbidden'"
            class="tasks-view__message"
            data-testid="tasks-detail-forbidden"
            role="status"
          >{{ t.detailForbidden }}</p>
          <p v-else-if="detailResult.kind === 'loading'" class="tasks-view__message" data-testid="tasks-detail-loading">
            {{ t.loading }}
          </p>
          <p
            v-if="detailResult.kind === 'error' || (detailResult.kind === 'ok' && childRefreshFailed)"
            class="tasks-view__message"
            data-testid="tasks-detail-error"
            role="alert"
          >{{ t.detailLoadFailed }}</p>
          <template v-if="unavailableDraft">
            <label>
              {{ t.editorTitleLabel }}
              <input readonly :value="unavailableDraft.title" data-testid="tasks-detail-draft-title" />
            </label>
            <label>
              {{ t.editorDescriptionLabel }}
              <textarea readonly :value="unavailableDraft.description" data-testid="tasks-detail-draft-description"></textarea>
            </label>
          </template>
          <div v-if="childRefreshFailed" class="tasks-view__message" data-testid="tasks-detail-child-refresh-error" role="alert">
            {{ t[childRefreshFailed] }}
            <button
              type="button"
              data-testid="tasks-detail-child-retry"
              :disabled="detailActionPending"
              @click="retryChildRefresh"
            >{{ t.childRetryRefresh }}</button>
          </div>
          <button
            v-else-if="detailResult.kind !== 'ok' && detailResult.kind !== 'loading' && (unavailableDraft || editCommentDirty || newCommentBody || commentPosts.size)"
            type="button"
            data-testid="tasks-detail-retry"
            :disabled="detailActionPending"
            @click="taskId && loadDetail(taskId)"
          >{{ t.retryDetail }}</button>
        </template>
        <label v-for="(edit, index) in failedCommentEdits" :key="index" class="tasks-view__message">
          {{ t.commentEditUnsaved }}
          <textarea readonly :value="edit.body" data-testid="tasks-detail-comment-edit-draft"></textarea>
        </label>
        <label v-if="newCommentBody && (orgMissingFromAction || !canCommentTask || childRefreshFailed)">
          {{ t.commentNewLabel }}
          <textarea readonly :value="newCommentBody" data-testid="tasks-detail-comment-draft"></textarea>
        </label>
        <label v-if="editCommentDirty && !commentEditorVisible">
          {{ t.commentEditLabel }}
          <textarea readonly :value="editingCommentBody" data-testid="tasks-detail-comment-edit-draft"></textarea>
        </label>
        <template v-if="orgMissingFromAction || detailResult.kind !== 'ok' || childRefreshFailed">
          <label v-for="post in commentOriginals" :key="post.body">
            {{ t.commentOriginal }}
            <textarea readonly :value="post.body" data-testid="tasks-detail-comment-original"></textarea>
          </label>
        </template>
      </template>

      <!-- Design lock §5.2 "引导流三触发": a list read or a write (create/complete/reopen) that
           reports org_missing hides the rest of the ready UI and shows the SAME guidance block the
           context-level 'org_missing' state below shows. `predicate_error` never sets this. -->
      <template v-else-if="orgMissingFromAction">
        <p class="tasks-view__message" data-testid="tasks-view-org-missing" role="status">
          {{ t.orgMissing }}
        </p>
      </template>

      <template v-else>
        <header class="tasks-view__header" :class="{ 'tasks-view__header--compact': narrow }">
          <h1 id="tasks-view-title">{{ t.listTitle }}</h1>
          <!-- M4 (design §2.2): the only entry to /tasks/settings. It renders in the ready list branch
               only, so it sits behind the same gate as the page it opens. -->
          <router-link class="tasks-view__settings-link" to="/tasks/settings" data-testid="tasks-settings-link">
            {{ t.settingsLink }}
          </router-link>
        </header>

        <!-- M4 (design §2.4, §4.1): the lists sidebar beside the task list. It lives in this ready list
             branch, so it sits behind the same gate as the page; a lists read that reports no org
             switches this page to the guidance block above. -->
        <div class="tasks-view__columns">
          <button v-if="narrow" v-bind="listsPanel.button">{{ t.sidebarHeading }}</button>
          <TaskListsSidebar
            v-bind="listsPanel.panel"
            class="tasks-view__sidebar"
            :compact="narrow"
            :capture-reader="captureListsReader"
            @org-missing="onListsOrgMissing"
            @create-error="listsPanel.reveal('tasks-lists-create-input')"
          />
          <div ref="listMainRef" class="tasks-view__main">
            <nav class="tasks-view__switcher" :aria-label="t.viewSwitcherLabel">
              <button
                v-for="viewOption in VIEWS"
                :key="viewOption.value"
                type="button"
                class="tasks-view__switch-button"
                :data-testid="`tasks-view-switch-${viewOption.value}`"
                :aria-pressed="currentView === viewOption.value"
                :disabled="currentView === viewOption.value"
                @click="switchView(viewOption.value)"
              >{{ t[viewOption.labelKey] }}</button>
            </nav>
            <!-- G2-core: the status switch, orthogonal to the view switcher above. Default 未完成;
                 the choice is remembered per browser (tasks/tasksStatusFilter.ts). The current
                 option stays enabled (only `aria-pressed` marks it), so keyboard focus stays on it
                 after activation and screen-reader focus mode can reach it; `switchStatus` makes
                 pressing it again a no-op. -->
            <nav ref="statusSwitcherRef" class="tasks-view__switcher" :aria-label="t.statusFilterLabel" data-testid="tasks-status-switcher">
              <button
                v-for="statusOption in STATUS_FILTERS"
                :key="statusOption.value"
                type="button"
                class="tasks-view__switch-button"
                :data-testid="`tasks-status-switch-${statusOption.value}`"
                :aria-pressed="currentStatus === statusOption.value"
                @click="switchStatus(statusOption.value)"
              >{{ t[statusOption.labelKey] }}</button>
            </nav>
            <button v-if="narrow" v-bind="filtersPanel.button">{{ filterCount ? `${t.filters} (${filterCount})` : t.filters }}</button>
            <div v-bind="filtersPanel.panel" class="tasks-view__panel">
              <div class="tasks-view__list-query">
                <span class="tasks-view__list-choice">
                  <label for="tasks-due-filter">{{ dueAvailable('done_week') ? t.dueFilterLabelWithCompletion : t.dueFilterLabel }}</label>
                  <select
                    id="tasks-due-filter"
                    v-model="dueChoice"
                    data-testid="tasks-due-filter"
                    :aria-describedby="dueFilterNote ? 'tasks-due-filter-note' : undefined"
                  >
                    <option v-for="option in dueOptions" :key="option.value" :value="option.value">{{ t[option.labelKey] }}</option>
                  </select>
                </span>
                <span class="tasks-view__list-choice">
                  <label for="tasks-sort">{{ t.sortLabel }}</label>
                  <select id="tasks-sort" v-model="sortChoice" data-testid="tasks-sort">
                    <option v-for="option in TASK_SORTS" :key="option.value" :value="option.value">{{ t[option.labelKey] }}</option>
                  </select>
                </span>
                <button
                  v-if="refreshOffered"
                  ref="listRefreshRef"
                  type="button"
                  data-testid="tasks-list-refresh"
                  :disabled="refreshingList || listResult.kind === 'loading'"
                  @keydown.enter="ignoreHeldKey"
                  @click="reloadListQuietly()"
                >{{ t.groupsRefresh }}</button>
              </div>
              <p v-if="dueFilterNote" id="tasks-due-filter-note" class="tasks-view__note" data-testid="tasks-due-filter-note">{{ dueFilterNote }}</p>
              <p v-if="currentSort === 'due_asc'" class="tasks-view__note" data-testid="tasks-sort-note">{{ t.sortDueNote }}</p>
              <div class="tasks-view__group-by">
                <label for="tasks-group-by">{{ t.groupByLabel }}</label>
                <select id="tasks-group-by" v-model="groupBy" data-testid="tasks-group-by">
                  <option value="default">{{ t.groupByDefault }}</option>
                  <option value="due">{{ t.groupByDue }}</option>
                </select>
              </div>
              <!-- Title search, on top of the view and the status above. The box stays on the page while
                   the rows below reload, so typing keeps its focus. -->
              <div class="tasks-view__search">
                <input
                  v-model="searchInput"
                  type="search"
                  class="tasks-view__search-input"
                  data-testid="tasks-search-input"
                  :maxlength="TASK_SEARCH_MAX_LENGTH"
                  :placeholder="t.searchPlaceholder"
                  :aria-label="t.searchLabel"
                />
              </div>
            </div>

            <form class="tasks-view__create" data-testid="tasks-create-form" :novalidate="optionsPanel.collapsed && createDueInvalid" @submit.prevent="onCreate">
              <div v-if="pendingPrefill" class="tasks-view__prefill" @keydown.enter="ignoreHeldKey">
                <button type="button" data-testid="tasks-create-replace" @click="$event.detail < 2 && resolvePrefill(true)">
                  {{ fmt.replaceCreateDraft(pendingPrefill.title) }}
                </button>
                <button type="button" data-testid="tasks-create-keep" @click="$event.detail < 2 && resolvePrefill(false)">
                  {{ t.keepCreateDraft }}
                </button>
              </div>
              <input
                ref="createTitleRef"
                v-model="newTitle"
                @keydown.enter="ignoreHeldKey"
                @compositionstart="titleComposing = true"
                @compositionend="titleComposing = false"
                @change="titleComposing = false"
                @vue:before-unmount="titleComposing = false"
                type="text"
                class="tasks-view__create-title"
                data-testid="tasks-create-title"
                :placeholder="t.createTitlePlaceholder"
              />
              <button v-if="narrow" v-bind="optionsPanel.button">{{ optionsPanel.collapsed && optionsSet ? t.createOptionsSet : t.createOptions }}</button>
              <div v-bind="optionsPanel.panel" class="tasks-view__panel">
                <span class="tasks-view__list-choice">
                  <label for="tasks-create-completion-mode">{{ t.createModeLabel }}</label>
                  <select id="tasks-create-completion-mode" v-model="newCompletionMode" data-testid="tasks-create-completion-mode">
                    <option value="all">{{ t.modeAll }}</option>
                    <option value="any">{{ t.modeAny }}</option>
                  </select>
                </span>
                <fieldset class="tasks-view__create-assignees" :disabled="creating">
                  <legend>{{ t.createAssigneesLabel }}</legend>
                  <label>
                    <input v-model="newCreatorAssigned" type="checkbox" data-testid="tasks-create-assign-self" />
                    {{ t.createAssignSelf }}
                  </label>
                  <ul v-if="newAssignees.size" class="tasks-view__create-people">
                    <li v-for="[id, name] in newAssignees" :key="id" data-testid="tasks-create-assignee" :data-person-id="id">
                      <span>{{ createAssigneeLabel(id, name) }}</span>
                      <button type="button" data-testid="tasks-create-assignee-remove" :aria-label="`${t.remove} ${createAssigneeLabel(id, name)}`" @click="newAssignees.delete(id)">{{ t.remove }}</button>
                    </li>
                  </ul>
                  <button
                    type="button"
                    data-testid="tasks-create-pick-assignees"
                    :disabled="currentUserStatus !== 'known'"
                    @click="openCreatePeoplePicker"
                  >{{ t.pickAssignee }}</button>
                  <p v-if="currentUserStatus === 'pending'" role="status">{{ t.loading }}</p>
                  <p v-else-if="currentUserStatus === 'unavailable'" role="status">{{ t.createPeopleUnavailable }}</p>
                </fieldset>
                <!-- The optional due date: with one, the create request carries the date (and the time
                     when set) with the browser's zone, the same zone the detail editor fills in, and
                     no reminder key, so the server sets the default reminder on create. -->
                <div class="tasks-view__create-due">
                  <label for="tasks-create-due-date">{{ t.createDueDateLabel }}</label>
                  <MsDatePicker
                    :key="`date-${createDueControlVersion}`"
                    id="tasks-create-due-date"
                    v-model="newDueDate"
                    quick
                    date-words
                    data-testid="tasks-create-due-date"
                    :aria-label="t.createDueDateLabel"
                    :aria-describedby="newDueDate !== '' ? 'tasks-create-due-note' : undefined"
                    @input.stop
                    @change.stop
                    @invalid="onCreateDueDateInvalid"
                  />
                </div>
                <div class="tasks-view__create-due">
                  <label for="tasks-create-due-time">{{ t.createDueTimeLabel }}</label>
                  <MsTimePicker
                    :key="`time-${createDueControlVersion}`"
                    id="tasks-create-due-time"
                    ref="createDueTimePicker"
                    v-model="newDueTime"
                    data-testid="tasks-create-due-time"
                    :aria-label="t.createDueTimeLabel"
                    :disabled="newDueDate === ''"
                    @input.stop
                    @change.stop
                    @invalid="onCreateDueTimeInvalid"
                  />
                </div>
              </div>
              <button
                type="submit"
                data-testid="tasks-create-submit"
                @click="$event.detail > 1 && $event.preventDefault()"
                :disabled="creating || newTitle.trim().length === 0 || (createDueInvalid && !optionsPanel.collapsed)"
              >{{ t.create }}</button>
            </form>
            <TaskPeoplePicker
              :visible="createPeoplePickerOpen"
              mode="assignee"
              :before-request="canPickCreatePeople"
              @identity-change="peopleIdentityHolds"
              @confirm="onCreatePeoplePicked"
              @close="createPeoplePickerOpen = false"
            />
            <p v-if="newDueDate !== ''" :hidden="optionsPanel.collapsed" id="tasks-create-due-note" class="tasks-view__note" data-testid="tasks-create-due-note">
              {{ t.createDueRemindNote }}
            </p>
            <p v-if="createDueError" class="tasks-view__message" data-testid="tasks-create-due-error" role="alert">
              {{ createDueError === 'ZONE_UNAVAILABLE' ? t.createDueZoneUnavailable : codeMessage(createDueError, t) }}
            </p>
            <p v-if="createErrorVisible" class="tasks-view__message" data-testid="tasks-create-error" role="alert">
              {{ createErrorMessage }}
            </p>
            <p v-if="createErrorVisible && createErrorStatus !== undefined && createErrorStatus >= 500" class="tasks-view__note" role="status">
              {{ t.createUnconfirmed }}
            </p>
            <!-- Explain why the new task is outside the current list without changing the viewer's
                 choices. Always offer its page. Offer 未完成 only when the submitted assignees make
                 the task belong to this view: 我委派的 includes it when another person was chosen,
                 while 关注中 leaves it out. Name only the view when no other filter excludes it.
                 Name the due filter only when the view and status include it, and the search only
                 when the due filter does too.
                 The next create, route change, and any switch other than the search clear the notice.
                 A search change drops only the search reason, retaining any remaining reason.
                 The role="status" region is always mounted and only its content comes and goes: a
                 polite live region that enters the page together with its text is not reliably
                 announced, while a change inside an existing one is. Empty, it takes no space. -->
            <div data-testid="tasks-create-hidden-live" role="status">
              <div
                v-if="createdHidden !== null"
                ref="createdNoticeRef"
                class="tasks-view__created-hidden"
                data-testid="tasks-create-hidden-notice"
              >
                <span data-testid="tasks-create-hidden-text">{{ createdHiddenText }}</span>
                <button
                  v-if="createdHidden.viewLists && createdHidden.byStatus"
                  type="button"
                  data-testid="tasks-create-hidden-show-open"
                  @click="onShowOpenFromNotice"
                >{{ t.createdHiddenShowOpen }}</button>
                <router-link
                  :to="`/tasks/${encodeURIComponent(createdHidden.id)}`"
                  data-testid="tasks-create-hidden-open-task"
                >{{ t.createdHiddenOpenTask }}</router-link>
              </div>
            </div>
            <div data-testid="tasks-create-reminder-live" role="status">
              <div v-if="missedReminderId !== null" class="tasks-view__created-hidden" data-testid="tasks-create-reminder-missed">
                <span>{{ t.createReminderMissed }}</span>
                <router-link :to="`/tasks/${encodeURIComponent(missedReminderId)}`">{{ t.createReminderSet }}</router-link>
              </div>
            </div>
            <!-- Complete/reopen results other than ok/org_missing (forbidden / not_found / error) used
                 to be silently dropped — the click just did nothing, with no way to tell "it worked" from
                 "it failed". This surfaces the failure WITHOUT clearing the list, so the row the action
                 failed on is still visible for a retry. -->
            <p v-if="actionErrorMessage" class="tasks-view__message" data-testid="tasks-action-error" role="alert">
              {{ actionErrorMessage }}
            </p>

            <!-- M4 (design §2.4, §4.6): the assigned view groups its rows into the viewer's personal
                 groups — mounted only for a non-empty ok list read in that view, flat rows while
                 the group reads are out or failed, the board's root keeping `tasks-list` ([fe-16]).
                 The row content below is the same markup as the plain list's rows further down
                 (tasks-groups.spec.ts pins the two equal); the row actions stay this view's
                 ([fe-33]). The detail page can explain why an "all" mode action would change nothing. -->
            <!-- Keep the loaded rows visible while another page is requested. -->
            <p
              v-if="listResult.kind === 'ok' && listResult.truncated && listResult.total !== null && listResult.items.length < listResult.total"
              class="tasks-view__message"
              data-testid="tasks-list-truncated"
            >{{ fmt.listTruncated(listResult.items.length, listResult.total) }}</p>
            <TaskPersonalGroups
              v-if="listResult.kind === 'ok' && groupsPersonally"
              :items="listResult.items"
              :rows-filtered="currentStatus !== 'all' || activeSearch !== '' || currentDue !== 'any'"
              :rows-searched="activeSearch !== ''"
              :rows-due-filtered="currentDue !== 'any'"
              :rows-truncated="listResult.truncated"
              :identity-holds="peopleIdentityHolds"
              :reload-items="reloadListQuietly"
              @org-missing="onListsOrgMissing"
              @forbidden="onPersonalBoardForbidden"
              @board-ready="focusAfterListRetry"
            >
              <template #row="{ item: task }">
                <router-link
                  class="tasks-view__item-title"
                  :to="`/tasks/${encodeURIComponent(task.id)}`"
                  :aria-describedby="rowStatusId(task)"
                  data-testid="tasks-list-item-link"
                >{{ task.title }}</router-link>
                <RowStatus :task="task" />
                <TaskSubtaskProgress :progress="task.subtask_progress" />
                <span
                  v-if="task.status === 'open' && task.completion_mode === 'all' && hasMultipleAssignees(task)"
                  data-testid="task-assignee-progress"
                  role="img"
                  :aria-label="fmt.assigneeProgressLabel(task.assignee_progress.done, task.assignee_progress.total)"
                >{{ fmt.assigneeProgress(task.assignee_progress.done, task.assignee_progress.total) }}</span>
                <TaskRowDue :row="task" :overdue="overdueIds.has(task.id)" prefix="tasks-list-item" />
                <template v-if="offersRowActions(task)">
                  <router-link
                    v-if="task.completion_mode === 'all'"
                    :to="`/tasks/${encodeURIComponent(task.id)}`"
                    data-testid="tasks-row-detail-action"
                  >{{ task.status === 'open' ? t.rowCompleteInDetail : t.rowReopenInDetail }}</router-link>
                  <CompleteConfirmation v-else-if="completeConfirm === task" :task="task" />
                  <button
                    v-else-if="task.status === 'open'"
                    type="button"
                    data-testid="tasks-complete-button"
                    :disabled="rowActionPending.has(task.id)"
                    :aria-label="completesForEveryone(task) ? `${t.completeWhole} ${task.title}` : fmt.rowCompleteNamed(task.title)"
                    @click="$event.detail < 2 && requestCompletion(task)"
                  >{{ completesForEveryone(task) ? t.completeWhole : t.complete }}</button>
                  <button
                    v-else
                    type="button"
                    data-testid="tasks-reopen-button"
                    :disabled="rowActionPending.has(task.id)"
                    :aria-label="completesForEveryone(task) ? `${t.reopenWhole} ${task.title}` : fmt.rowReopenNamed(task.title)"
                    @click="$event.detail < 2 && requestCompletion(task)"
                  >{{ completesForEveryone(task) ? t.reopenWhole : t.reopen }}</button>
                </template>
              </template>
            </TaskPersonalGroups>
            <ul v-else-if="listResult.kind === 'ok'" class="tasks-view__list" data-testid="tasks-list">
              <template v-for="{ heading, task } in listEntries" :key="heading ? heading.key : `task:${task.id}`">
                <li v-if="heading" class="tasks-view__group-heading" data-testid="tasks-list-group" :data-group="heading.key">
                  <h2 class="tasks-view__group-title">{{ t[dueGroupLabels[heading.key]] }}</h2>
                  <span data-testid="tasks-list-group-count">{{ fmt.groupsItemCount(heading.items.length) }}</span>
                </li>
                <li v-else-if="task" class="tasks-view__item" data-testid="tasks-list-item" :data-task-id="task.id" :aria-label="task.title">
                  <router-link
                    class="tasks-view__item-title"
                    :to="`/tasks/${encodeURIComponent(task.id)}`"
                    :aria-describedby="rowStatusId(task)"
                    data-testid="tasks-list-item-link"
                  >{{ task.title }}</router-link>
                  <RowStatus :task="task" />
                  <TaskSubtaskProgress :progress="task.subtask_progress" />
                  <span
                    v-if="task.status === 'open' && task.completion_mode === 'all' && hasMultipleAssignees(task)"
                    data-testid="task-assignee-progress"
                    role="img"
                    :aria-label="fmt.assigneeProgressLabel(task.assignee_progress.done, task.assignee_progress.total)"
                  >{{ fmt.assigneeProgress(task.assignee_progress.done, task.assignee_progress.total) }}</span>
                  <TaskRowDue :row="task" :overdue="overdueIds.has(task.id)" prefix="tasks-list-item" />
                  <template v-if="offersRowActions(task)">
                    <router-link
                      v-if="task.completion_mode === 'all'"
                      :to="`/tasks/${encodeURIComponent(task.id)}`"
                      data-testid="tasks-row-detail-action"
                    >{{ task.status === 'open' ? t.rowCompleteInDetail : t.rowReopenInDetail }}</router-link>
                    <CompleteConfirmation v-else-if="completeConfirm === task" :task="task" />
                    <button
                      v-else-if="task.status === 'open'"
                      type="button"
                      data-testid="tasks-complete-button"
                      :disabled="rowActionPending.has(task.id)"
                      :aria-label="completesForEveryone(task) ? `${t.completeWhole} ${task.title}` : fmt.rowCompleteNamed(task.title)"
                      @click="$event.detail < 2 && requestCompletion(task)"
                    >{{ completesForEveryone(task) ? t.completeWhole : t.complete }}</button>
                    <button
                      v-else
                      type="button"
                      data-testid="tasks-reopen-button"
                      :disabled="rowActionPending.has(task.id)"
                      :aria-label="completesForEveryone(task) ? `${t.reopenWhole} ${task.title}` : fmt.rowReopenNamed(task.title)"
                      @click="$event.detail < 2 && requestCompletion(task)"
                    >{{ completesForEveryone(task) ? t.reopenWhole : t.reopen }}</button>
                  </template>
                </li>
              </template>
            </ul>
            <p v-else-if="listResult.kind === 'error'" class="tasks-view__message" data-testid="tasks-list-error" role="alert">
              {{ t[listResult.labelKey] }}
            </p>
            <p v-else-if="listResult.kind === 'loading'" class="tasks-view__message" data-testid="tasks-list-loading">
              {{ t.loading }}
            </p>
            <div v-if="listResult.kind === 'ok' && listResult.truncated" class="tasks-view__pagination" :aria-busy="loadingMore">
              <button
                type="button"
                data-testid="tasks-list-load-more"
                :disabled="loadingMore || refreshingList"
                @keydown.enter="ignoreHeldKey"
                @click="loadMoreTasks"
              >{{ loadingMore ? t.loading : t.loadMore }}</button>
              <p v-if="loadMoreError" class="tasks-view__message" data-testid="tasks-list-load-more-error" role="alert">
                {{ t[loadMoreError] }}
              </p>
            </div>
            <!-- The empty line, including the search's no-match text, is said in an always-mounted
                 polite region, for the same reason as the created-task notice above. -->
            <div data-testid="tasks-list-empty-live" role="status">
              <div
                v-if="listResult.kind === 'ok' && !listResult.truncated && listResult.total !== null && listResult.items.length !== listResult.total"
                class="tasks-view__created-hidden"
              >
                <span data-testid="tasks-list-changed">{{ t.listChanged }}</span>
                <button
                  type="button"
                  data-testid="tasks-list-reload"
                  :disabled="refreshingList"
                  @keydown.enter="ignoreHeldKey"
                  @click="loadList()"
                >{{ t.listReloadFirstPage }}</button>
              </div>
              <p v-if="listResult.kind === 'empty'" class="tasks-view__message" data-testid="tasks-list-empty">
                {{ activeSearch !== '' ? t.listEmptySearch : currentDue !== 'any' ? t.listEmptyDue : currentStatus === 'open' ? t.listEmptyOpen : currentStatus === 'done' ? t.listEmptyDone : t.listEmpty }}
              </p>
            </div>
          </div>
        </div>
      </template>
    </template>

    <template v-else-if="contextState?.state === 'org_missing'">
      <p class="tasks-view__message" data-testid="tasks-view-org-missing" role="status">
        {{ t.orgMissing }}
      </p>
    </template>

    <template v-else-if="contextState?.state === 'unavailable'">
      <p class="tasks-view__message" data-testid="tasks-view-unavailable" role="status">
        {{ t.contextUnavailable }}
      </p>
    </template>

    <template v-else-if="contextState?.state === 'forbidden'">
      <p class="tasks-view__message" data-testid="tasks-view-forbidden" role="status">
        {{ t.contextForbidden }}
      </p>
    </template>

    <template v-else-if="contextState?.state === 'error'">
      <p class="tasks-view__message" data-testid="tasks-view-error" role="status">
        {{ t.contextError }}
      </p>
    </template>
  </section>
</template>

<script lang="ts">
import type { Router } from 'vue-router'

type CommentPost = { body: string; restore?: boolean } & (
  | { state: 'refused' | 'resend' }
  | { state: 'sending' | 'failed' | 'unchecked' | 'partial' | 'missing'; before: Set<string> | null; createKey: string; sentDuring: number }
)
interface CommentDrafts {
  taskId?: string
  posts: Map<string, CommentPost>
  matched: Set<string>
  edits: Set<{ commentId: string; body: string; pending: boolean }>
}

// Another page can unmount TasksView. Keep only unsettled work within this app session.
const commentSessions = new WeakMap<Router, { identity: string; tasks: Map<string, CommentDrafts> }>()
</script>

<script setup lang="ts">
import { computed, h, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import { onBeforeRouteLeave, RouterLink as TaskTextLink, useRoute, useRouter, type RouteLocationNormalized } from 'vue-router'
import { onAuthSessionSwitch } from '../../composables/authPrincipal'
import { useAuth } from '../../composables/useAuth'
import { useLocale } from '../../composables/useLocale'
import { TASKS_EN, TASKS_FMT_EN, TASKS_FMT_ZH, TASKS_ZH, codeMessage, type TasksText } from '../../tasks/labels'
import { loadTasksContext, type TasksContextResult } from '../../tasks/tasksContext'
import {
  addAssignee,
  addFollower,
  addTaskToList,
  checkCommentBody,
  completeTask,
  createComment,
  createTask,
  deleteComment,
  deleteTask,
  editComment,
  getTask,
  getTaskPeople,
  isAssigneeProgress,
  leaveTask,
  nudgeTask,
  listAllTaskLists,
  listComments,
  listTasks,
  patchTask,
  removeAssignee,
  removeFollower,
  removeTaskFromList,
  reopenTask,
  replaceAssignee,
  resolveViewerTimeZone,
  setCompletionMode,
  setParent,
  type AssigneeProgress,
  type Comment,
  type CompletionMode,
  type ListTasksResult,
  type ReopenScope,
  type TaskChild,
  type TaskDetail,
  type TaskDueFilter,
  type TaskListItem,
  type TaskPatch,
  type TaskPerson,
  type TaskStatus,
  type TaskStatusFilter,
  type TaskView,
  type WriteFailure,
} from '../../tasks/tasksApi'
import { isSameDispatchIdentity, readDispatchIdentity } from '../../tasks/recordTaskDispatchIdentity'
import { createTaskPeopleNames } from '../../tasks/taskPeopleNames'
import { createTaskAttempt } from '../../tasks/taskCreateAttempt'
import { keepTaskListOrigin, taskListOrigin } from '../../tasks/taskListReturn'
import { peopleByName, personLabel } from '../../tasks/taskPersonLabels'
import { notifyTasksChanged } from '../../tasks/tasksBadgeBus'
import { taskSourceRecordPath, taskTextParts } from '../../tasks/taskSourceLink'
import { formatDueDisplay, formatStartDisplay, formatViewerInstant } from '../../tasks/tasksDateDisplay'
import { useOverdueTaskRows } from '../../tasks/useOverdueTaskRows'
import TaskRowDue from './TaskRowDue.vue'
import { isInputMethodKey } from '../../tasks/focusTrap'
import { onListsChanged } from '../../tasks/tasksListsBus'
import {
  readTaskStatusFilter,
  statusFilterHidesNewTask,
  viewListsNewTask,
  writeTaskStatusFilter,
} from '../../tasks/tasksStatusFilter'
import { TASK_SEARCH_DEBOUNCE_MS, TASK_SEARCH_MAX_LENGTH, taskSearchTerm, titleHoldsTaskSearch } from '../../tasks/tasksSearch'
import {
  TASK_DUE_FILTERS,
  TASK_SORTS,
  dueFilterHidesNewTask,
  isCompletionInstant,
  isRelativeDueFilter,
  taskListQuery,
  viewerDayKey,
  type TaskSortChoice,
} from '../../tasks/tasksListQuery'
import {
  additionReopensTask, completeNoopReason, decideChildToggle, modeChangeCompletesTask, offersReopenAll,
  removalCompletesTask, reopenSelfIsNoop, type ChildToggleRefusal, type CompleteNoopReason,
} from '../../tasks/tasksCompletion'
import {
  buildCreateDue,
  buildTaskPatch,
  checkRemindAt,
  checkTaskDates,
  checkTaskDescription,
  checkTaskTitle,
  createEditorState,
  initDraft,
  normalizeUserText,
  rebaseDraftWithReminderStatus,
  usableViewerTimeZone,
  type CreateDueCode,
  type EditorErrorSlot,
  type EditorState,
  type TaskDraft,
} from '../../tasks/tasksDraft'
import TaskActivity from './TaskActivity.vue'
import TaskPeoplePicker, { type TaskPeoplePicked, type TaskPeoplePickerMode } from '../../tasks/TaskPeoplePicker.vue'
import TaskPicker, { type TaskPicked } from '../../tasks/TaskPicker.vue'
import TaskDetailEditor from './TaskDetailEditor.vue'
import TaskDetailLists, { type DetailListsError, type MyListsState } from './TaskDetailLists.vue'
import TaskListsSidebar from './TaskListsSidebar.vue'
import TaskParentLink from './TaskParentLink.vue'
import TaskPersonalGroups from './TaskPersonalGroups.vue'
import { useTaskGroupBoardRefresh } from '../../tasks/useTaskGroupBoardRefresh'
import { useTaskDueGroups, type TaskDueGroup } from '../../tasks/tasksDueGroups'
import TaskSubtaskProgress from './TaskSubtaskProgress.vue'
import MsDatePicker from '../../shared/date/MsDatePicker.vue'
import MsTimePicker from '../../shared/date/MsTimePicker.vue'
import { cameFromTodo } from '../../todo/todoReturn'
import { focusAfterSwap } from '../../tasks/tasksFocus'
import { useTaskPanels } from '../../tasks/useTaskPanels'
import { onTodoSessionChange, todoSessionGuard } from '../../todo/session'
import { randomUuid } from '../../utils/uuid'

const route = useRoute()
const router = useRouter()
const backPath = computed(() => {
  if (cameFromTodo(route?.fullPath)) return '/todo'
  const listId = taskListOrigin(route?.fullPath)
  return listId ? `/task-lists/${encodeURIComponent(listId)}` : '/tasks'
})

/** `/tasks/:id`'s param, normalized: vue-router can hand back a `string[]` for a repeated segment,
 *  which this route never declares, but reading defensively costs nothing. */
const taskId = computed<string | undefined>(() => {
  const raw = (route as { params?: Record<string, unknown> } | undefined)?.params?.id
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0]
  return undefined
})

const contextState = ref<TasksContextResult | null>(null)

// M4 FE-0 (design §9.1): every string this view renders comes from `tasks/labels.ts`, picked by
// `useLocale().isZh` through a `computed` — so a locale change after mount re-renders the copy.
// `viewerLocale` is the matching BCP-47 tag for the two `tasksDateDisplay.ts` formatters.
const { isZh } = useLocale()
const t = computed<TasksText>(() => (isZh.value ? TASKS_ZH : TASKS_EN))
const fmt = computed(() => (isZh.value ? TASKS_FMT_ZH : TASKS_FMT_EN))
const viewerLocale = computed(() => (isZh.value ? 'zh-CN' : 'en-US'))

const VIEWS: Array<{ value: TaskView; labelKey: keyof TasksText }> = [
  { value: 'assigned', labelKey: 'viewAssigned' },
  { value: 'following', labelKey: 'viewFollowing' },
  { value: 'created', labelKey: 'viewCreated' },
  { value: 'delegated', labelKey: 'viewDelegated' },
  { value: 'any_role', labelKey: 'viewAnyRole' },
]

const currentView = ref<TaskView>('assigned')

// G2-core: the status filter (lock §2 item 1: 未完成 by default, switchable to 已完成 / 全部),
// orthogonal to the view. Read once at setup from this browser's storage; every list read sends it.
const STATUS_FILTERS: Array<{ value: TaskStatusFilter; labelKey: keyof TasksText }> = [
  { value: 'open', labelKey: 'statusFilterOpen' },
  { value: 'done', labelKey: 'statusFilterDone' },
  { value: 'all', labelKey: 'statusFilterAll' },
]

const currentStatus = ref<TaskStatusFilter>(readTaskStatusFilter())

// The due filter and the order, kept like the view for as long as the page is open.
const currentDue = ref<TaskDueFilter>('any')
const currentSort = ref<TaskSortChoice>('default')
const listQuery = computed(() => taskListQuery(currentDue.value, currentSort.value))
const dueChoice = computed({ get: () => currentDue.value, set: switchDue })
const sortChoice = computed({ get: () => currentSort.value, set: switchSort })

function dueAvailable(due: TaskDueFilter): boolean {
  if (due === 'overdue') return currentStatus.value !== 'done'
  if (due === 'done_week') return currentStatus.value !== 'open'
  return true
}

const dueOptions = computed(() => TASK_DUE_FILTERS.filter(({ value }) => dueAvailable(value)))
const dueFilterNote = computed(() => {
  if (currentDue.value === 'done_week') return t.value.dueFilterDoneWeekNote
  if (currentDue.value === 'overdue') return t.value.dueFilterOverdueNote
  return ''
})

// Title search. `searchInput` is the box; `activeSearch` is its normalized text, the term the server
// searches for, which the list reads under behind a debounce (see `watch(searchInput, ...)`). Kept across view and status switches and across
// a visit to a task's page, like the view and status; not remembered per browser.
const searchInput = ref('')
const activeSearch = ref('')
let searchTimer: ReturnType<typeof setTimeout> | null = null

function clearSearchTimer(): void {
  if (searchTimer === null) return
  clearTimeout(searchTimer)
  searchTimer = null
}

type UnsupportedListLabel = 'searchUnsupported' | 'listQueryUnsupported' | 'doneWeekUnsupported'
type ListRenderState =
  | { kind: 'loading' }
  // More task pages remain; personal sorting stays off until they have loaded.
  | { kind: 'ok'; items: TaskListItem[]; truncated: boolean; total: number | null; nextOffset: number; nextCursor?: string | null }
  | { kind: 'empty' }
  | { kind: 'error'; labelKey: 'listLoadFailed' | 'searchInvalid' | UnsupportedListLabel }

const listResult = ref<ListRenderState>({ kind: 'loading' })
const overdueIds = useOverdueTaskRows(() => listResult.value.kind === 'ok' ? listResult.value.items : [])
const groupBy = ref<'default' | 'due'>('default')
const filterCount = computed(() => [
  currentDue.value !== 'any', currentSort.value !== 'default', groupBy.value !== 'default', activeSearch.value !== '',
].filter(Boolean).length)
// An order chosen by the viewer runs through the whole list, so the personal groups make way for it.
const groupsPersonally = computed(() =>
  currentView.value === 'assigned' && groupBy.value === 'default' && currentSort.value === 'default')
// The personal groups come with their own refresh button.
const emptyPersonalList = computed(() => groupsPersonally.value && listResult.value.kind === 'empty')
const refreshOffered = computed(() => emptyPersonalList.value
  || (listQuery.value !== undefined && (!groupsPersonally.value || listResult.value.kind === 'error')))
watch(groupBy, (value) => {
  if (value === 'due') switchSort('default')
})
const dueGroups = useTaskDueGroups(
  () => (groupBy.value === 'due' && listResult.value.kind === 'ok' ? listResult.value.items : []),
  () => overdueIds.value,
)

// A row that changes group is moved within the list, and a browser drops focus from a moved
// element. This runs before the page is updated.
watch(dueGroups, async () => {
  const focused = document.activeElement
  if (!(focused instanceof HTMLElement) || !focused.closest('[data-testid="tasks-list-item"]')) return
  await nextTick()
  if (focused.isConnected && document.activeElement === document.body) focused.focus()
})

const dueGroupLabels: Record<TaskDueGroup['key'], keyof TasksText> = {
  overdue: 'rowOverdue',
  today: 'dueGroupToday',
  tomorrow: 'dueGroupTomorrow',
  week: 'dueGroupWeek',
  later: 'dueGroupLater',
  earlier: 'dueGroupEarlier',
  none: 'noDueDate',
}

function hasMultipleAssignees(task: TaskListItem): task is TaskListItem & { assignee_progress: AssigneeProgress } {
  const progress = task.assignee_progress
  return progress !== undefined && isAssigneeProgress(progress) && progress.total > 1
}

function waitingForOthers(task: TaskListItem): boolean {
  return task.status === 'open' && task.viewerCompleted === true
}

/** A follower cannot complete or reopen. Someone who can through a list still does it on the detail page. */
function offersRowActions(task: TaskListItem): boolean {
  const viewer = completionViewerId.value
  return !waitingForOthers(task) && !(task.viewerAssigned === false && viewer !== null && task.created_by !== viewer)
}

function rowStatusId(task: TaskListItem): string | undefined {
  if (task.status === 'done') return `tasks-done-${encodeURIComponent(task.id)}`
  return waitingForOthers(task) ? `tasks-waiting-${encodeURIComponent(task.id)}` : undefined
}

function RowStatus({ task }: { task: TaskListItem }) {
  const attrs = { id: rowStatusId(task), class: 'tasks-view__item-status' }
  if (task.status === 'done' && isCompletionInstant(task.completed_at)) {
    return h('time', { ...attrs, datetime: task.completed_at, 'data-testid': 'tasks-list-item-completed-at' },
      fmt.value.completedAt(formatViewerInstant(task.completed_at, undefined, viewerLocale.value)))
  }
  const status = waitingForOthers(task) ? t.value.statusWaitingForOthers
    : task.status === 'done' ? t.value.statusDone : t.value.statusOpen
  return h('span', attrs, status)
}

type ListEntry = { heading: TaskDueGroup; task?: never } | { heading?: never; task: TaskListItem }

const listEntries = computed<ListEntry[]>(() => {
  if (listResult.value.kind !== 'ok') return []
  if (groupBy.value === 'default') return listResult.value.items.map((task) => ({ task }))
  return dueGroups.value.flatMap((heading) => [{ heading }, ...heading.items.map((task) => ({ task }))])
})

const loadingMore = ref(false)
// Bound the requests triggered by a single action, even after a long browsing session.
const MAX_RELOAD_PAGES = 10
let loadedPages = 1
const loadMoreError = ref<'listLoadMoreFailed' | UnsupportedListLabel | null>(null)
const refreshingList = ref(false)

type DetailRenderState =
  | { kind: 'loading' }
  | { kind: 'ok'; task: TaskDetail }
  | { kind: 'not_found' }
  | { kind: 'forbidden' }
  | { kind: 'error' }

const detailResult = ref<DetailRenderState>({ kind: 'loading' })
const activityKey = ref(0)
const detailSubtaskProgress = computed(() => {
  if (detailResult.value.kind !== 'ok') return undefined
  const children = detailResult.value.task.children ?? []
  return { done: children.filter((child) => child.status === 'done').length, total: children.length }
})
// Package 2 (S-G2): the app path of the source record, or `null` (no source, or no link can be built).
const detailSourceLink = computed<string | null>(() => {
  const state = detailResult.value
  return state.kind === 'ok' && state.task.source ? taskSourceRecordPath(state.task.source) : null
})

function TaskText({ text }: { text: string | null }) {
  return taskTextParts(text ?? '', window.location.origin, router.options?.history.base ?? '')
    .map(part => part.to ? h(TaskTextLink, { to: part.to }, () => part.text) : part.text)
}

const orgMissingFromAction = ref(false)

const createTitleRef = ref<HTMLInputElement | null>(null)
const pendingPrefill = shallowRef<Pick<TaskDetail, 'title' | 'completionMode'> | null>(null)
let openingCreatePage: number | undefined
let untouchedPrefill = false
const newTitle = ref('')
const titleComposing = ref(false)
const newCompletionMode = ref<CompletionMode>('all')
// A successful create leaves its mode selected on the empty form.
let emptyCreateMode = newCompletionMode.value
const newCreatorAssigned = ref(true)
const newAssignees = ref(new Map<string, string>())
const newAssigneesByName = computed(() => peopleByName(newAssignees.value))

function createAssigneeLabel(id: string, name: string): string {
  return personLabel(id, name, newAssigneesByName.value)
}

const createPeoplePickerOpen = ref(false)
// The create form's due date and time, as their controls report them (`''` when empty). Clearing
// the date clears the time too: the time control is off without a date.
const newDueDate = ref('')
const newDueTime = ref('')
const createDueDateInvalid = ref(false)
const createDueTimeInvalid = ref(false)
const createDueInvalid = computed(() => createDueDateInvalid.value || createDueTimeInvalid.value)
const optionsSet = computed(() => newCompletionMode.value !== 'all' || !newCreatorAssigned.value
  || newAssignees.value.size > 0 || newDueDate.value !== '' || newDueTime.value !== '' || createDueInvalid.value)
const createDueControlVersion = ref(0)
const createDueTimePicker = ref<InstanceType<typeof MsTimePicker> | null>(null)
watch(newDueDate, (date) => {
  if (date !== '') return
  newDueTime.value = ''
  createDueTimeInvalid.value = false
  void nextTick(() => {
    if (newDueDate.value === '') createDueTimePicker.value?.reset()
  })
})
// The pre-check result of the due fields (`buildCreateDue`); nothing is sent while it is set.
// Any edit of the date or the time drops it, so it never outlives the values it was about.
const createDueError = ref<CreateDueCode | null>(null)
watch([newDueDate, newDueTime], () => {
  createDueError.value = null
})
function onCreateDueDateInvalid(invalid: boolean): void {
  createDueDateInvalid.value = invalid
  createDueError.value = null
}
function onCreateDueTimeInvalid(invalid: boolean): void {
  createDueTimeInvalid.value = invalid
  createDueError.value = null
}
function resetCreateDueControls(): void {
  createDueDateInvalid.value = false
  createDueTimeInvalid.value = false
  createDueError.value = null
  createDueControlVersion.value += 1
}
const creating = ref(false)
const ordinaryCreateAttempt = createTaskAttempt()
let createSubmission = 0
const createErrorVisible = ref(false)
const createErrorInvalidTitle = ref(false)
// Creation errors follow the current locale, including errors about the chosen people.
const createErrorCode = ref<string | null>(null)
const createErrorStatus = ref<number>()
const createErrorMessage = computed(() => {
  if (createErrorInvalidTitle.value) return t.value.createInvalidTitle
  if (createErrorCode.value) return codeMessage(createErrorCode.value, t.value)
  const status = createErrorStatus.value
  if (status === 409) return t.value.createKeyConflict
  if (status !== undefined && (status < 400 || status === 408)) return t.value.createUnconfirmed
  return t.value.createFailed
})
// The task the last create made when its view or a filter leaves it out of the list, shown
// as an inline notice; `null` otherwise. `viewLists` is
// whether the view it was made under lists it at all (`viewListsNewTask`), fixed at create time:
// only then does switching the status filter reach it.
// `byStatus`: the status filter leaves it out. `byDue`: the due filter does. `bySearch`: the new
// title does not hold the active search text. Each reason is fixed at create time; a search change
// drops only `bySearch`.
const createdHidden = ref<{ id: string; viewLists: boolean; byStatus: boolean; byDue: boolean; bySearch: boolean } | null>(null)
/** The task just created with a reminder time already past; cleared by the next create or a route change. */
const missedReminderId = ref<string | null>(null)
/** The last save on this detail page set a reminder that was already past. */
const savedReminderMissed = ref(false)
const nudgeNotice = ref('')
const createdHiddenText = computed(() => {
  const hidden = createdHidden.value
  if (!hidden) return ''
  if (!hidden.viewLists) {
    return hidden.byStatus || hidden.byDue || hidden.bySearch ? t.value.createdHiddenByViewAndFilter : t.value.createdHiddenByView
  }
  if (hidden.byStatus) return t.value.createdHiddenByFilter
  if (hidden.byDue && currentDue.value === 'done_week') return t.value.createdHiddenByDoneWeek
  return hidden.byDue ? t.value.createdHiddenByDue : t.value.createdHiddenBySearch
})
const listMainRef = ref<HTMLElement | null>(null)
const listRefreshRef = ref<HTMLButtonElement | null>(null)
let boardRefreshFocus: number | undefined
const createdNoticeRef = ref<HTMLElement | null>(null)
const statusSwitcherRef = ref<HTMLElement | null>(null)
let noticeFocus: { id: string; page: number; showOpen: boolean } | undefined

const viewRef = ref<HTMLElement | null>(null)
const { narrow, useDisclosure } = useTaskPanels(viewRef, () => {
  // Widening disables submit again if a folded date or time is invalid.
  if (createDueInvalid.value && document.activeElement?.getAttribute('data-testid') === 'tasks-create-submit') {
    revealInvalidDue()
  }
})
const editorPanel = useDisclosure('tasks-detail-editor')
const listsPanel = useDisclosure('tasks-lists')
const filtersPanel = useDisclosure('tasks-filters')
const optionsPanel = useDisclosure('tasks-create-options', () => createPeoplePickerOpen.value)

function revealInvalidDue(): void {
  optionsPanel.reveal(createDueDateInvalid.value ? 'tasks-create-due-date' : 'tasks-create-due-time')
}

function focusCurrentStatus(): void {
  statusSwitcherRef.value?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus()
}

function focusAfterListRetry(refresh: HTMLButtonElement | null): void {
  if (boardRefreshFocus !== listGeneration || document.activeElement !== document.body) return
  boardRefreshFocus = undefined
  if (refresh && !refresh.closest('[hidden]')) refresh.focus()
  else focusCurrentStatus()
}

// The notice can disappear before the read starts showing rows, or when a later read finds the task.
watch([createdHidden, listResult], async ([notice, list], [previous]) => {
  if (notice && list.kind === 'ok' && list.items.some((item) => item.id === notice.id)) {
    createdHidden.value = null
    return
  }
  if (previous && !notice && createdNoticeRef.value?.contains(document.activeElement)) {
    const showOpen = document.activeElement instanceof HTMLButtonElement && currentStatus.value === 'open'
    noticeFocus = { id: previous.id, page: listPageToken, showOpen }
  }
  if (!noticeFocus || list.kind === 'loading') return
  const pending = noticeFocus
  await nextTick()
  if (noticeFocus !== pending) return
  noticeFocus = undefined
  if (pending.page !== listPageToken || document.activeElement !== document.body) return
  const row = taskRows().find((row) => row.dataset.taskId === pending.id)
  if (row) focusRow(row)
  else if (pending.showOpen) focusCurrentStatus()
})

// ---------------------------------------------------------------------------------------------
// M3 (backend contract §3.1, §3.3-§3.7): subtasks, membership, followers, comments, delete.
// ---------------------------------------------------------------------------------------------

// The per-section inline error refs below (`parentError`, `membershipError`, `followerError`,
// `commentError`, `editCommentError`, `deleteError`) hold the contract error CODE the failed call
// reported, not a rendered message: the template maps each through `codeMessage(code, t)`
// (`tasks/labels.ts`) at render time, so the message follows the locale like every other string
// here. A code the table does not list renders the table's generic `actionFailed` copy.

// Subtasks / parent.
const parentInput = ref('')
const parentError = ref<string | null>(null)
// The parent picked by title, and the task-id form folded until it is asked for.
const parentPickerOpen = ref(false)
const setParentByIdOpen = ref(false)

// Membership writes can change our abilities, which only the full detail read returns.
const newAssigneeId = ref('')
const membershipError = ref<string | null>(null)

// Followers. §3.5: `GET /api/tasks/:id` never carries the follower list — the ONLY way the
// frontend learns it is a successful add/remove/leave response. `null` means "never learned it
// yet" (distinct from `[]`, a genuinely empty list) — see the M3 frontend design doc for how the
// follower section and the Leave button read this.
const followersState = ref<string[] | null>(null)

// Leave: the server's `canLeave` decides when the detail body carries it; otherwise fall back to
// "the viewer appears in the follower list we have learned".
const canLeaveCurrentTask = computed(() => {
  const state = detailResult.value
  if (state.kind === 'ok' && state.task.canLeave !== undefined) return state.task.canLeave
  return followersState.value !== null && currentUserId.value !== null && followersState.value.includes(currentUserId.value)
})
const newFollowerId = ref('')
const followerError = ref<string | null>(null)
// Package 1b: the people picker, the folded user-id forms, and the names on the task
// (`GET /api/tasks/:id/people`). The names are kept only from an `ok` answer; anything else leaves
// the ids as they are.
const pickerMode = ref<TaskPeoplePickerMode | null>(null)
const replacementFrom = ref<string | null>(null)
const pickAssigneeRef = ref<HTMLButtonElement | null>(null)
const pickFollowerRef = ref<HTMLButtonElement | null>(null)
const assigneesHeadingRef = ref<HTMLElement | null>(null)
const followersHeadingRef = ref<HTMLElement | null>(null)
const detailHeadingRef = ref<HTMLElement | null>(null)
let pickerFocusToken: number | null = null
const addAssigneeByIdOpen = ref(false)
const addFollowerByIdOpen = ref(false)
const taskPeople = shallowRef<Map<string, TaskPerson> | null>(null)
let taskPeopleGeneration = 0
/** The scoped-people read for the task on screen has finished, including a failed read. */
const taskPeopleReady = ref(false)
// The page and its in-flight requests belong to one user and organization. A refresh of the
// same principal's token keeps the page. An observed switch away and back still invalidates it.
let peopleIdentity = readDispatchIdentity()
let peopleIdentitySwitches = 0
let disposed = false
/** Comment authors may be looked up only for the task and account this visit loaded them under. */
let authorScope: { taskId: string; switches: number } | undefined

function peopleIdentityHolds(): boolean {
  if (disposed) return false
  const current = readDispatchIdentity()
  if (current === peopleIdentity) return true
  peopleIdentity = current
  peopleIdentitySwitches += 1
  commentSession.tasks.clear()
  commentSession.identity = current
  loadedPages = 1
  memberPeople.identityHolds()
  contextState.value = null
  resetPageState()
  listResult.value = { kind: 'loading' }
  detailResult.value = { kind: 'loading' }
  orgMissingFromAction.value = false
  searchInput.value = ''
  activeSearch.value = ''
  resetCreatePeople()
  ordinaryCreateAttempt.reset()
  creating.value = false
  rowActionPending.value = new Set()
  clearCreateForm()
  newCompletionMode.value = 'all'
  emptyCreateMode = 'all'
  currentUserId.value = null
  currentUserStatus.value = 'pending'
  currentUserFetchStarted = false
  void loadPageForReader()
  return false
}

function captureListsReader(): (() => boolean) | null {
  if (!peopleIdentityHolds()) return null
  const switches = peopleIdentitySwitches
  return () => peopleIdentityHolds() && switches === peopleIdentitySwitches
}

// Row-level abilities from the detail body (contract §3.2). `false` hides the controls the server
// would answer with its uniform 404; an absent flag (an older body) leaves them visible, and the
// server's own check stays the only gate. Hiding is a courtesy, never the enforcement.
function detailAbility(flag: 'canEdit' | 'canDelete' | 'canComment'): boolean {
  const state = detailResult.value
  return state.kind === 'ok' && state.task[flag] !== false
}
const canEditTask = computed(() => detailAbility('canEdit'))
const memberPeople = createTaskPeopleNames({ onSwitch: peopleIdentityHolds })
const canViewTaskAccess = computed(() => detailResult.value.kind === 'ok' && detailResult.value.task.canEdit === true)
let memberTaskId: string | undefined
let memberCanEdit = false

watch([taskId, detailResult, followersState], ([id, state, followers]) => {
  if (id !== memberTaskId) {
    memberPeople.clear()
    memberTaskId = id
    memberCanEdit = false
  }
  // After a failed read the page shows no member of this task, so its names and any queued lookup are dropped.
  if (state.kind === 'forbidden' || state.kind === 'not_found' || state.kind === 'error') {
    memberPeople.clear()
    memberCanEdit = false
    return
  }
  // A refresh's loading state does not change the last known edit permission.
  if (!id || state.kind !== 'ok' || state.task.id !== id) return
  const canEdit = state.task.canEdit === true
  if (canEdit !== memberCanEdit) {
    memberPeople.clear()
    memberCanEdit = canEdit
  }
  if (!canEdit) return
  void memberPeople.request([
    ...state.task.assignees.map((person) => person.userId),
    ...(followers ?? []),
  ])
})

function cannotUseTasks(userId: string): boolean {
  return canViewTaskAccess.value && memberPeople.taskAccess.value.get(userId) === false
}

const canDeleteTask = computed(() => detailAbility('canDelete'))
const canCommentTask = computed(() => detailAbility('canComment'))
// [fe-45] ruled 2026-10-07: adding or removing an assignee or a follower takes a
// direct role on the task (creator or assignee). The detail's `canManageMembers` says whether the
// viewer has one, so the four member controls follow it rather than `canEdit`, which a viewer who
// edits the task only through a list also has; completion mode, the parent and the editor stay on
// `canEdit`, and Leave on `canLeave`.
// [fe-46] a body without the key (main's M3 backend, where `edit` comes only from being the task's
// creator or an assignee) falls back to `canEdit`, the ability that backend checks for the four
// writes; the M3 behaviour stays as it is, the absent-flag rule of `detailAbility` included.
const canManageTaskMembers = computed(() => {
  const state = detailResult.value
  if (state.kind === 'ok' && state.task.canManageMembers !== undefined) return state.task.canManageMembers
  return canEditTask.value
})

// Comments. Own its own render state and its own out-of-order-resolution generation — a stale
// `listComments` response must not paint over a NEWER task's comments (or the current task's
// freshly-empty state after a fast re-entry), the same discipline `detailGeneration` applies to
// `getTask`. A comments load failure never blanks `detailResult` — the task itself still rendered
// fine — so it gets its own dedicated error testid instead of reusing `tasks-action-error`.
type CommentsRenderState =
  | { kind: 'loading' }
  | { kind: 'ok'; items: Comment[] }
  | { kind: 'error' }
const commentsResult = ref<CommentsRenderState>({ kind: 'loading' })
const commentsListRef = ref<HTMLElement | null>(null)
// `true` when the last load stopped at the client's page bound with more comments on the server —
// the list is then the OLDEST part of the thread and the template says so.
const commentsTruncated = ref(false)
let commentsGeneration = 0
const newCommentBody = ref('')
const newCommentComposing = ref(false)
let postedDuringComposition: string | null = null
const commentError = ref<string | null>(null)
const savedSession = commentSessions.get(router)
const commentSession = savedSession?.identity === peopleIdentity ? savedSession
  : { identity: peopleIdentity, tasks: new Map<string, CommentDrafts>() }
commentSessions.set(router, commentSession)

function emptyCommentDrafts(): CommentDrafts {
  return reactive<CommentDrafts>({ posts: new Map(), matched: new Set(), edits: new Set() })
}

const commentDrafts = shallowRef(emptyCommentDrafts())
const commentPosts = computed(() => commentDrafts.value.posts)
const commentOriginals = computed(() => Array.from(commentPosts.value.values()).filter(post => post.state !== 'sending'))
const sendingSameComment = computed(() => commentPosts.value.get(normalizeUserText(newCommentBody.value) ?? '')?.state === 'sending')
const failedCommentEdits = computed(() => Array.from(commentDrafts.value.edits).filter(edit => !edit.pending))

function keepCommentDrafts(): void {
  const drafts = commentDrafts.value
  if (drafts.taskId && (drafts.posts.size || drafts.edits.size)) commentSession.tasks.set(drafts.taskId, drafts)
}

function releaseSettledDrafts(id: string, drafts: CommentDrafts): void {
  if (!drafts.posts.size && !drafts.edits.size && commentSession.tasks.get(id) === drafts) commentSession.tasks.delete(id)
}

function restoreCommentDrafts(id: string): void {
  const drafts = commentSession.tasks.get(id)
  if (!drafts) {
    commentDrafts.value.taskId = id
    return
  }
  commentSession.tasks.delete(id)
  for (const post of drafts.posts.values()) {
    post.restore = true
    // The next read starts after these sends, even in a fresh component instance.
    if ('sentDuring' in post) post.sentDuring = -1
  }
  commentDrafts.value = drafts
}

watch(commentOriginals, (posts) => {
  const id = commentDrafts.value.taskId
  if (!id || !posts.some(post => post.restore) || !peopleIdentityHolds()) return
  // The read on return may already confirm a send whose response just failed.
  if (commentsResult.value.kind === 'ok') reconcileCommentPosts(id, 'restore')
  const returning = commentOriginals.value.filter(post => post.restore)
  if (!returning.length) return
  for (const post of returning) post.restore = false
  if (!newCommentBody.value && !newCommentComposing.value) newCommentBody.value = returning[returning.length - 1].body
})
const needsCommentCheck = computed(() => commentOriginals.value.some((post) => post.state === 'unchecked' || post.state === 'partial'))
// A reread can remove the row while its draft still belongs to this visit.
const editingComment = shallowRef<Comment | null>(null)
const editingCommentId = computed(() => editingComment.value?.id ?? null)
const commentEditorVisible = computed(() => !orgMissingFromAction.value && detailResult.value.kind === 'ok'
  && !childRefreshFailed.value && commentsResult.value.kind === 'ok'
  && commentsResult.value.items.some(item => item.id === editingCommentId.value && !item.deleted))
const confirmingCommentDeleteId = ref<string | null>(null)
const editingCommentBody = ref('')
const editCommentComposing = ref(false)
const editCommentError = ref<string | null>(null)
const commentEditChange = shallowRef<{ nextId: string | null } | null>(null)
const postingCommentBody = ref<string | null>(null)
const savingEditBody = ref<string | null>(null)
const editCommentDirty = computed(() => editingComment.value !== null
  && editingCommentBody.value !== (editingComment.value.body ?? '')
  && editingCommentBody.value !== savingEditBody.value)
const commentDirty = computed(() => {
  if (editCommentDirty.value) return true
  const body = newCommentBody.value
  const text = normalizeUserText(body)
  if (!text || body === postingCommentBody.value) return false
  // A retry can confirm a post that has since been edited or deleted.
  const post = commentPosts.value.get(text)
  return !post || post.state === 'refused' || post.body !== body
})

watch(editCommentDirty, (dirty) => {
  if (!dirty) commentEditChange.value = null
})

// Read the viewer from the app session once per identity for the creator checkbox, comment controls and Leave.
// An unavailable identity keeps the existing comment fallback, but cannot identify a follower
// or combine Me with other assignees in the create form.
const currentUserId = ref<string | null>(null)
const currentUserStatus = ref<'pending' | 'known' | 'unavailable'>('pending')
let currentUserFetchStarted = false

async function ensureCurrentUser(): Promise<void> {
  if (disposed || currentUserFetchStarted) return
  currentUserFetchStarted = true
  const switches = peopleIdentitySwitches
  let id: string | null = null
  try {
    id = await useAuth().getCurrentUserId(false, { revalidate: true })
  } catch {
    id = null
  }
  if (!peopleIdentityHolds() || switches !== peopleIdentitySwitches) return
  currentUserId.value = id
  currentUserStatus.value = id ? 'known' : 'unavailable'
}

// The viewer's id for the complete / reopen no-op rules: only once it is known; until then (and
// when it cannot be resolved) the buttons stay as the detail's `canComplete` / `canReopen` say.
const completionViewerId = computed(() => (currentUserStatus.value === 'known' ? currentUserId.value : null))
const detailCompleteNoop = computed<CompleteNoopReason | null>(() => {
  const state = detailResult.value
  return state.kind === 'ok' ? completeNoopReason(state.task, completionViewerId.value) : null
})
const detailReopenSelfNoop = computed(() => {
  const state = detailResult.value
  return state.kind === 'ok' && reopenSelfIsNoop(state.task, completionViewerId.value)
})
const detailOffersReopenAll = computed(() => {
  const state = detailResult.value
  return state.kind === 'ok' && offersReopenAll(state.task, completionViewerId.value)
})

// The open "reopen for everyone" confirmation. Held here, not in the detail block (re-created on
// every `loadDetail`); closed when the offer goes away, so a later offer starts from the button.
const reopenAllConfirmVisible = ref(false)
// What an open confirmation was asked about. Adding a person does not change the task's version.
let confirmedTask = ''
function taskFingerprint(): string {
  const state = detailResult.value
  return state.kind === 'ok' ? JSON.stringify([state.task.id, state.task.version, state.task.status, state.task.assignees]) : ''
}

/** A read that shows a different task than the one asked about takes the question back. */
function closeStaleConfirms(): void {
  if (taskFingerprint() === confirmedTask) return
  reopenAllConfirmVisible.value = false
  if (deleteConfirmVisible.value && deleteTaskRef.value?.contains(document.activeElement)) deleteError.value = null
  deleteConfirmVisible.value = false
}

const reopenAllRef = ref<HTMLElement | null>(null)
watch(detailOffersReopenAll, (offered) => {
  if (!offered) reopenAllConfirmVisible.value = false
})

function openReopenAllConfirm(): void {
  confirmedTask = taskFingerprint()
  reopenAllConfirmVisible.value = true
  void focusAfterSwap(() => reopenAllRef.value, 'tasks-detail-reopen-all-confirm-yes')
}

function cancelReopenAllConfirm(): void {
  reopenAllConfirmVisible.value = false
  void focusAfterSwap(() => reopenAllRef.value, 'tasks-detail-reopen-all-button')
}

function canEditOwnComment(comment: Comment): boolean {
  if (comment.deleted) return false
  if (!canCommentTask.value) return false
  if (currentUserStatus.value === 'pending') return false
  if (currentUserStatus.value === 'unavailable') return true
  return comment.authorId === currentUserId.value
}

// Delete task.
const deleteTaskRef = ref<HTMLElement | null>(null)
const deleteConfirmVisible = ref(false)
const deleteError = ref<string | null>(null)

/** Set by `onComplete`/`onReopen` for any result other than 'ok'/'org_missing' (those two are
 *  handled separately — 'ok' refreshes the list, 'org_missing' switches to the guidance block).
 *  'not_found' and 'error' share one generic message: neither is actionable differently by the
 *  viewer, unlike 'forbidden', which names the real cause. */
const actionErrorKind = ref<'forbidden' | 'not_found' | 'error' | 'invalid_version' | 'changed' | 'reopen_changed' | null>(null)

const actionErrorMessage = computed(() => {
  if (actionErrorKind.value === 'forbidden') return t.value.actionForbidden
  // M4 (design §4.3): a PATCH answered 422 `INVALID_VERSION` — not something the viewer can fix
  // on the form, so it takes the page banner, with its own copy.
  if (actionErrorKind.value === 'invalid_version') return t.value.codeInvalidVersion
  if (actionErrorKind.value === 'changed') return t.value.completeChanged
  if (actionErrorKind.value === 'reopen_changed') return t.value.reopenChanged
  if (actionErrorKind.value) return t.value.actionFailed
  return null
})

// Guards against a slow response for a superseded view (or a superseded reload) painting over a
// newer one's result — the same shape as this codebase's other transition-safe reads.
let listGeneration = 0
// Identifies "the list page" a row action (complete/reopen) — or the create form — started from,
// mirroring the detail page's own `taskId.value !== id` guard (see `onDetailComplete`/
// `onDetailReopen` below). Bumped whenever the viewer leaves the list for a reason an in-flight
// action can't see coming: navigating to `/tasks/:id` (the `watch(taskId, ...)` handler below) or
// switching to a different list view (`switchView`). A captured token that no longer matches after
// an await means the response belongs to a page the viewer isn't looking at anymore.
let listPageToken = 0

/** The viewer's day of the first page on screen, taken when it was asked for; the server keeps later
 *  pages to that day. A read whose answer is not shown leaves it alone, so the next check tries again. */
let listDay = ''

/** Empty when the due filter does not depend on the day. */
function viewerDay(): string {
  return isRelativeDueFilter(currentDue.value) ? viewerDayKey(resolveViewerTimeZone()) : ''
}

function viewerDayChanged(): boolean {
  return listDay !== viewerDay()
}

/** Every page uses the current view, status, title search, due filter and order. */
function readList(page?: { offset: number } | { cursor: string }): ReturnType<typeof listTasks> {
  if (completeConfirm.value) swapCompletion(completeConfirm.value, false, 'refresh')
  const q = activeSearch.value
  if (listQuery.value) return listTasks(currentView.value, page, currentStatus.value, q, listQuery.value)
  return q === ''
    ? listTasks(currentView.value, page, currentStatus.value)
    : listTasks(currentView.value, page, currentStatus.value, q)
}

function unsupportedListLabel(): UnsupportedListLabel {
  if (currentDue.value === 'done_week') return 'doneWeekUnsupported'
  return activeSearch.value && !listQuery.value ? 'searchUnsupported' : 'listQueryUnsupported'
}

/** Refused search text (only text the box cannot rule out itself, such as a paste that normalizes to
 *  more than the limit) and an unsupported due filter or order are for the viewer to change, unlike a
 *  failed read. */
function failedListState(result: { kind: string; code?: string }): ListRenderState {
  if (result.kind === 'unsupported') return { kind: 'error', labelKey: unsupportedListLabel() }
  return { kind: 'error', labelKey: result.code === 'INVALID_QUERY' ? 'searchInvalid' : 'listLoadFailed' }
}

useTaskGroupBoardRefresh({
  enabled: () => emptyPersonalList.value && !taskId.value && !orgMissingFromAction.value && contextState.value?.state === 'ready',
  identityHolds: peopleIdentityHolds,
  interactionGeneration: () => listPageToken,
  canRefresh: () => !refreshingList.value,
  reload: (options) => reloadListQuietly(options?.isCurrent),
})

// An open page must not go on showing yesterday's rows as today's.
watch(() => emptyPersonalList.value ? 'any' : currentDue.value, (due, _previous, onCleanup) => {
  if (!isRelativeDueFilter(due)) return
  const check = () => {
    if (document.visibilityState !== 'visible' || taskId.value || orgMissingFromAction.value) return
    if (listResult.value.kind === 'loading' || refreshingList.value || loadedPages > MAX_RELOAD_PAGES) return
    if (contextState.value?.state === 'ready' && viewerDayChanged()) void reloadListQuietly()
  }
  const timer = setInterval(check, 60_000)
  document.addEventListener('visibilitychange', check)
  onCleanup(() => {
    clearInterval(timer)
    document.removeEventListener('visibilitychange', check)
  })
})

type LoadedList = Extract<ListRenderState, { kind: 'ok' }>

function mergeListPage(result: Extract<ListTasksResult, { kind: 'ok' }>, previous?: LoadedList): LoadedList {
  const itemsById = new Map(previous?.items.map((item) => [item.id, item]))
  for (const item of result.items) {
    // In a chosen order the newer page knows where the row belongs now.
    if (currentSort.value !== 'default') itemsById.delete(item.id)
    itemsById.set(item.id, item)
  }
  const items = [...itemsById.values()]
  const total = result.total ?? previous?.total ?? null
  return {
    kind: 'ok',
    items,
    total,
    truncated: result.nextCursor !== undefined ? result.nextCursor !== null : total !== null && items.length < total,
    nextOffset: (previous?.nextOffset ?? 0) + result.items.length,
    nextCursor: result.nextCursor,
  }
}

function reloadListQuietly(isCurrent?: () => boolean): Promise<void> {
  return loadList(loadedPages, { isCurrent })
}

async function loadList(pages = 1, quiet?: { isCurrent?: () => boolean }): Promise<void> {
  const automatic = quiet?.isCurrent
  // Older servers only offer offsets. Keep their expanded rows until an explicit refresh.
  const expandedOffsets = loadedPages > 1 && listResult.value.kind === 'ok' && listResult.value.nextCursor === undefined
  if (automatic && (loadingMore.value || expandedOffsets || refreshingList.value || loadedPages > MAX_RELOAD_PAGES)) return
  if (!peopleIdentityHolds() || automatic?.() === false) return
  const mine = ++listGeneration
  const current = () => mine === listGeneration && peopleIdentityHolds() && automatic?.() !== false
  if (!automatic) {
    if (quiet && (listRefreshRef.value === document.activeElement
      || listMainRef.value?.querySelector('[data-testid="tasks-groups-refresh"]') === document.activeElement)) {
      boardRefreshFocus = mine
    }
    loadedPages = pages
    loadingMore.value = false
    loadMoreError.value = null
    refreshingList.value = !!quiet
    if (!quiet) listResult.value = { kind: 'loading' }
  }
  const day = viewerDay()
  const result = await readList()
  if (!current() || (automatic && result.kind === 'error')) return
  if (quiet && emptyPersonalList.value && (result.kind === 'error' || result.kind === 'predicate_error')) {
    refreshingList.value = false
    return
  }

  // Publish the pages together so a quiet refresh never removes a focused row between reads.
  let rows = result.kind === 'ok' && result.items.length ? mergeListPage(result) : null
  let count = 1
  let error: typeof loadMoreError.value = null
  while (rows && typeof rows.nextCursor === 'string' && count < Math.min(pages, MAX_RELOAD_PAGES)) {
    const more = await readList({ cursor: rows.nextCursor }).catch((): ListTasksResult => ({ kind: 'error' }))
    if (!current()) return
    if (more.kind === 'org_missing' || (listQuery.value && more.kind === 'forbidden')) {
      refreshingList.value = false
      if (more.kind === 'org_missing') orgMissingFromAction.value = true
      else {
        listResult.value = failedListState(more)
        restoreBoardRefreshFocus(mine)
      }
      return
    }
    if (more.kind !== 'ok' || more.nextCursor === undefined || (!more.items.length && more.nextCursor !== null)) {
      error = more.kind === 'unsupported' ? unsupportedListLabel() : 'listLoadMoreFailed'
      break
    }
    rows = mergeListPage(more, rows)
    count += 1
  }
  refreshingList.value = false
  loadedPages = count
  loadMoreError.value = error
  // After a failed quiet read the day stays open, so the day check reads again.
  if (!quiet || result.kind !== 'error') listDay = day
  if (rows) {
    // The board brings its own refresh button.
    if (automatic && emptyPersonalList.value && listRefreshRef.value === document.activeElement) boardRefreshFocus = mine
    listResult.value = rows
    return
  }
  if (result.kind === 'org_missing') {
    orgMissingFromAction.value = true
    return
  }
  listResult.value = result.kind === 'ok' ? { kind: 'empty' } : failedListState(result)
  restoreBoardRefreshFocus(mine)
}

// An empty or failed read unmounts the board before it can restore focus.
function restoreBoardRefreshFocus(mine: number): void {
  if (boardRefreshFocus !== mine) return
  void nextTick(() => {
    if (mine === listGeneration) focusAfterListRetry(listQuery.value ? listRefreshRef.value : null)
  })
}

async function loadMoreTasks(): Promise<void> {
  const state = listResult.value
  if (state.kind !== 'ok' || !state.truncated || loadingMore.value || refreshingList.value || taskId.value || orgMissingFromAction.value) return
  if (viewerDayChanged()) {
    await reloadListQuietly()
    return
  }
  const mine = ++listGeneration
  loadingMore.value = true
  loadMoreError.value = null
  try {
    if (!peopleIdentityHolds()) return
    const result = await readList(typeof state.nextCursor === 'string' ? { cursor: state.nextCursor } : { offset: state.nextOffset })
    if (mine !== listGeneration || !peopleIdentityHolds()) return
    if (result.kind === 'org_missing') {
      orgMissingFromAction.value = true
      return
    }
    // A server that was rolled back, or whose day is already the next one, refuses the cursor. The
    // first page is read without one, so this cannot repeat.
    if (listQuery.value && result.kind === 'error' && result.code === 'INVALID_CURSOR') {
      await loadList()
      return
    }
    if (listQuery.value && result.kind === 'forbidden') {
      listResult.value = failedListState(result)
      return
    }
    if (result.kind !== 'ok') {
      loadMoreError.value = result.kind === 'unsupported' ? unsupportedListLabel() : 'listLoadMoreFailed'
      return
    }
    if (typeof state.nextCursor === 'string' && result.nextCursor === undefined) {
      await loadList()
      return
    }
    const rows = mergeListPage(result, state)
    if (result.items.length === 0 && rows.truncated) {
      await loadList()
      return
    }
    loadedPages += 1
    listResult.value = rows
  } catch {
    if (mine !== listGeneration || !peopleIdentityHolds()) return
    loadMoreError.value = 'listLoadMoreFailed'
  } finally {
    if (mine === listGeneration) loadingMore.value = false
  }
}

// Same out-of-order-resolution discipline as `listGeneration` above, for the detail read: a
// superseded `getTask` response (an OLDER id's request resolving AFTER a NEWER id's already did)
// must never overwrite the currently-displayed task.
let detailGeneration = 0
// True while `loadDetail` stores the answer of a subtask action's reload.
let childReload = false

async function loadDetail(id: string, childAction?: { token: number; assertSession: () => void }, keepVisible = false): Promise<boolean> {
  if (!peopleIdentityHolds()) return false
  const mine = ++detailGeneration
  if (replacementFrom.value !== null) closePicker()
  if (membershipConfirm.value?.kind === 'replace') membershipConfirm.value = null
  childConfirm.value = null
  // The message describes the rows of the last subtask action, not those of a later read.
  if (!childAction) childMessage.value = null
  // A secondary action can refresh this same task while the editor still has invalid text, and a
  // subtask action while the viewer types elsewhere on the page. Keep it mounted for that read.
  // Loading would withdraw the reopen offer before we know whether the task changed.
  const keep = keepVisible || childAction !== undefined || detailEditor.value?.entryInvalid
  if ((!keep && !reopenAllConfirmVisible.value) || detailResult.value.kind !== 'ok' || detailResult.value.task.id !== id) {
    detailResult.value = { kind: 'loading' }
  }
  const result = await (childAction ? getTask(id, childAction.assertSession) : getTask(id))
  if (mine !== detailGeneration || !peopleIdentityHolds()) return false
  if (childAction) {
    if (!detailActionHolds(childAction.token)) return false
    // Hide unfinished text until the retry, but still drop it on lost access.
    if (result.kind === 'error' && detailResult.value.kind === 'ok') {
      reopenAllConfirmVisible.value = false
      return false
    }
  }
  // Not every recorded change raises the version, so a page kept only for the reopen prompt always
  // starts its activity afresh.
  if (!keep) activityKey.value++
  childReload = childAction !== undefined
  detailResult.value = result.kind === 'ok' ? { kind: 'ok', task: result.task } : { kind: result.kind }
  childReload = false
  if (result.kind === 'ok') closeStaleConfirms()
  if (result.kind === 'ok' && result.task.followers !== undefined) followersState.value = result.task.followers
  if (result.kind === 'ok') void loadTaskPeople(id)
  return result.kind === 'ok'
}

/** Package 1b: the names on the task. Read after every detail read; only an `ok` answer for the
 *  task still on screen is kept. A failure, a thrown call or any other answer writes no names,
 *  but the read still finishes so authors missing here can be looked up. */
async function loadTaskPeople(id: string): Promise<void> {
  if (!peopleIdentityHolds()) return
  taskPeopleGeneration += 1
  const mine = taskPeopleGeneration
  taskPeopleReady.value = false
  let result: Awaited<ReturnType<typeof getTaskPeople>> | undefined
  try {
    result = await getTaskPeople(id)
  } catch {
    result = undefined
  }
  if (mine !== taskPeopleGeneration || taskId.value !== id) return
  // An answer that lands under another identity than the one it was asked under is dropped.
  if (!peopleIdentityHolds()) return
  if (result && result.kind === 'ok') taskPeople.value = result.people
  taskPeopleReady.value = true
}

function personBaseName(userId: string): string {
  return taskPeople.value?.get(userId)?.name || memberPeople.nameOf(userId)
}

// One person may appear in several roles. Only distinct people with the same name need an id.
// An edited comment contributes no author because its author label is hidden, but another visible comment by that author still counts.
const personNameCounts = computed(() => {
  const counts = new Map<string, number>()
  const detail = detailResult.value
  if (detail.kind !== 'ok') return counts
  const userIds = new Set([
    detail.task.createdBy,
    ...detail.task.assignees.map((assignee) => assignee.userId),
    ...(followersState.value ?? []),
  ])
  if (commentsResult.value.kind === 'ok') {
    for (const comment of commentsResult.value.items) {
      if (comment.id !== editingCommentId.value) userIds.add(comment.authorId)
    }
  }
  for (const userId of userIds) {
    const name = personBaseName(userId)
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return counts
})

function personName(userId: string): string {
  const name = personBaseName(userId)
  if (!name) return userId
  return (personNameCounts.value.get(name) ?? 0) > 1 ? `${name} · ${userId}` : name
}

function isDeactivatedPerson(userId: string): boolean {
  return taskPeople.value?.get(userId)?.status === 'inactive'
}

/** M3: a SECOND read the detail page needs — `GET /api/tasks/:id` (`loadDetail` above) does not
 *  carry comments. Own generation counter, same out-of-order-resolution discipline as
 *  `detailGeneration`/`listGeneration`: every call bumps it itself (no separate bump needed
 *  anywhere else), so a fresh call — whether from a real navigation or a fast re-entry to the
 *  SAME id — always wins over anything still in flight from before it. */
async function loadComments(id: string): Promise<void> {
  if (!peopleIdentityHolds()) return
  const mine = ++commentsGeneration
  const switches = peopleIdentitySwitches
  // Checking a post must keep any open comment editor mounted.
  if (commentsResult.value.kind !== 'ok') {
    commentsResult.value = { kind: 'loading' }
    commentsTruncated.value = false
    authorScope = undefined
  }
  const result = await listComments(id, { isSuperseded: () => mine !== commentsGeneration || !peopleIdentityHolds() })
    .catch(() => ({ kind: 'error' as const }))
  if (mine !== commentsGeneration || !peopleIdentityHolds()) return
  if (result.kind !== 'ok') {
    if (result.kind !== 'error' || commentsResult.value.kind !== 'ok') commentsResult.value = { kind: 'error' }
    return reconcileCommentPosts(id, 'failed')
  }
  commentsTruncated.value = result.items.length !== result.total
  // A capped read can omit newer rows that were appended locally.
  if (commentsTruncated.value && commentsResult.value.kind === 'ok') {
    const ids = new Set(result.items.map((item) => item.id))
    if (commentsResult.value.items.some((item) => !ids.has(item.id))) return reconcileCommentPosts(id, 'partial')
  }
  commentsResult.value = { kind: 'ok', items: result.items }
  authorScope = { taskId: id, switches }
  reconcileCommentPosts(id, commentsTruncated.value ? 'partial' : 'read')
}

watch([taskId, commentsResult, taskPeople, taskPeopleReady], ([id, comments, people, ready]) => {
  if (!ready || comments.kind !== 'ok' || !peopleIdentityHolds()) return
  if (!authorScope || authorScope.taskId !== id || authorScope.switches !== peopleIdentitySwitches) return
  const missing = comments.items.map((comment) => comment.authorId).filter((authorId) => !people?.has(authorId))
  void memberPeople.request(missing)
})

/** Entry point for landing on `/tasks/:id` — used by the `taskId` watch and `onMounted`, NOT by
 *  the M3 action handlers below (those call `loadDetail` directly when they need a refresh; a
 *  membership/parent mutation does not change the comment thread, and re-fetching the viewer's
 *  own id on every action would be pointless — `ensureCurrentUser` is itself idempotent). */
async function enterDetail(id: string): Promise<void> {
  restoreCommentDrafts(id)
  // M4: the "my lists" read runs on its own (own generation), outside the two reads this entry
  // waits for — it names the lists of the lists section and nothing else waits on it.
  void ensureCurrentUser()
  void loadMyLists()
  await Promise.all([loadDetail(id), loadComments(id)])
}

function switchView(view: TaskView): void {
  if (view === currentView.value) return
  listPageToken += 1
  createdHidden.value = null
  missedReminderId.value = null
  currentView.value = view
  void loadList()
}

/** G2-core: same page-moved-on discipline as `switchView` — a row action or create started under
 *  the previous status must not act on this one's rows. */
function switchStatus(status: TaskStatusFilter): void {
  if (status === currentStatus.value) return
  listPageToken += 1
  createdHidden.value = null
  missedReminderId.value = null
  currentStatus.value = status
  if (!dueAvailable(currentDue.value)) currentDue.value = 'any'
  writeTaskStatusFilter(status)
  void loadList()
}

/** Same page-moved-on discipline as `switchStatus`, here and in `switchSort`. The create attempt goes on:
 *  a viewer looking for a task whose create got no answer changes these, then submits the same draft. */
function switchDue(due: TaskDueFilter): void {
  if (due === currentDue.value) return
  listPageToken += 1
  createdHidden.value = null
  currentDue.value = due
  void loadList()
}

/** The order and the grouping by due date exclude each other: the later choice wins. */
function switchSort(sort: TaskSortChoice): void {
  if (sort === currentSort.value) return
  listPageToken += 1
  createdHidden.value = null
  currentSort.value = sort
  if (sort !== 'default') groupBy.value = 'default'
  void loadList()
}

/** Same page-moved-on discipline as `switchStatus`. The page reads from the first row (it sends no
 *  offset), so a new query always starts there. */
function applySearch(q: string): void {
  if (q === activeSearch.value) return
  listPageToken += 1
  const hidden = createdHidden.value
  createdHidden.value = hidden !== null && (hidden.byStatus || hidden.byDue || !hidden.viewLists) ? { ...hidden, bySearch: false } : null
  activeSearch.value = q
  void loadList()
}

// `v-model` on the box does not update during an IME composition, so unfinished pinyin is not
// searched. Clearing the box, or leaving nothing in it but blanks and zero-width marks, restores the
// list at once; text that normalizes to the active query reads nothing.
watch(searchInput, (raw) => {
  clearSearchTimer()
  const q = taskSearchTerm(raw)
  if (q === '') {
    applySearch('')
    return
  }
  if (q === activeSearch.value) return
  searchTimer = setTimeout(() => {
    searchTimer = null
    applySearch(q)
  }, TASK_SEARCH_DEBOUNCE_MS)
})

function onShowOpenFromNotice(): void {
  switchStatus('open')
  if (document.activeElement === document.body) void focusAfterSwap(() => statusSwitcherRef.value, 'tasks-status-switch-open')
}

function resetCreatePeople(): void {
  newCreatorAssigned.value = true
  newAssignees.value = new Map()
  createPeoplePickerOpen.value = false
}

function canPickCreatePeople(): boolean {
  return peopleIdentityHolds() && !taskId.value && contextState.value?.state === 'ready'
    && !creating.value && currentUserStatus.value === 'known'
}

function openCreatePeoplePicker(event: MouseEvent): void {
  if (!canPickCreatePeople()) return
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus()
  createPeoplePickerOpen.value = true
}

function onCreatePeoplePicked(picked: TaskPeoplePicked): void {
  if (!canPickCreatePeople()) return
  const next = new Map(newAssignees.value)
  for (const id of picked.ids) {
    if (id === currentUserId.value) newCreatorAssigned.value = true
    else next.set(id, picked.names[id] || '')
  }
  newAssignees.value = next
  createPeoplePickerOpen.value = false
}

// Once edited or submitted, the form is an ordinary draft that survives a trip to detail.
watch([newTitle, newCompletionMode, newCreatorAssigned, () => newAssignees.value.size, newDueDate, newDueTime], () => {
  untouchedPrefill = false
}, { flush: 'sync' })

async function createFromTask(): Promise<void> {
  const page = listPageToken
  if (openingCreatePage === page || !currentActionTask() || detailResult.value.kind !== 'ok') return
  const { title, completionMode } = detailResult.value.task
  const reader = peopleIdentitySwitches
  openingCreatePage = page
  try {
    // Only this navigation may offer the saved values, after the editor's leave guard agrees.
    const failure = await router.push('/tasks')
    if (failure || !peopleIdentityHolds() || reader !== peopleIdentitySwitches
      || route.fullPath !== '/tasks' || !createTitleRef.value) return
    // The box shows one line, so a stored line break would be sent without being seen.
    pendingPrefill.value = { title: title.replace(/\s*[\r\n]+\s*/g, ' '), completionMode }
    if (newTitle.value || newCompletionMode.value !== emptyCreateMode || !newCreatorAssigned.value
      || newAssignees.value.size || newDueDate.value || newDueTime.value) {
      await focusAfterSwap(() => listMainRef.value, 'tasks-create-replace')
    } else {
      await resolvePrefill(true)
    }
  } finally {
    if (openingCreatePage === page) openingCreatePage = undefined
  }
}

async function resolvePrefill(replace: boolean): Promise<void> {
  const prefill = pendingPrefill.value
  if (!prefill || !peopleIdentityHolds()) return
  pendingPrefill.value = null
  if (replace) {
    // A late success for an identical submission must not clear this new draft.
    createSubmission += 1
    clearCreateForm()
    resetCreatePeople()
    newTitle.value = prefill.title
    newCompletionMode.value = prefill.completionMode
    untouchedPrefill = true
  }
  await nextTick()
  createTitleRef.value?.focus()
  if (replace) createTitleRef.value?.select()
}

/** Clear the draft while keeping the completion mode. */
function clearCreateForm(): void {
  createErrorVisible.value = false
  createErrorInvalidTitle.value = false
  createErrorCode.value = null
  newTitle.value = ''
  newDueDate.value = ''
  newDueTime.value = ''
  resetCreateDueControls()
}

async function onCreate(): Promise<void> {
  const title = newTitle.value.trim()
  if (!title || creating.value) return
  // Hidden invalid inputs cannot receive native form validation focus.
  if (createDueInvalid.value) {
    revealInvalidDue()
    return
  }
  untouchedPrefill = false
  pendingPrefill.value = null
  createdHidden.value = null
  missedReminderId.value = null
  createErrorVisible.value = false
  createErrorInvalidTitle.value = false
  createErrorCode.value = null
  createErrorStatus.value = undefined
  createDueError.value = null
  if (!peopleIdentityHolds()) {
    createErrorVisible.value = true
    return
  }
  const dueDate = newDueDate.value
  const dueTime = newDueTime.value
  const completionMode = newCompletionMode.value
  const creatorAssigned = newCreatorAssigned.value
  // The zone is read only when a date is set: no date, no zone key and no zone read.
  const due = buildCreateDue(dueDate, dueTime, dueDate === '' ? '' : usableViewerTimeZone())
  if (!due.ok) {
    createDueError.value = due.code
    optionsPanel.reveal('tasks-create-due-date')
    return
  }
  creating.value = true
  const submission = ++createSubmission
  const submittingIdentity = peopleIdentity
  const page = listPageToken
  const reader = peopleIdentitySwitches
  const otherAssignees = [...newAssignees.value.keys()]
  const viewLists = viewListsNewTask(currentView.value, creatorAssigned, otherAssignees.length > 0)
  const assignees = creatorAssigned
    ? otherAssignees.length === 0 ? undefined : [currentUserId.value!, ...otherAssignees]
    : otherAssignees
  try {
    const input = {
      title,
      completionMode,
      ...(assignees === undefined ? {} : { assignees }),
      ...due.keys,
    }
    const createKey = ordinaryCreateAttempt.keyFor(input)
    const result = await createTask({ ...input, createKey })
    ordinaryCreateAttempt.settle(createKey, result)
    // Same page-moved-on guard as `onComplete`/`onReopen` below — a late org_missing here would
    // otherwise flip `orgMissingFromAction`, which the detail-page template checks FIRST (before
    // its own states). A late success still notifies the badge bus because the task was created.
    const sameReader = peopleIdentityHolds() && reader === peopleIdentitySwitches
    const samePage = sameReader && page === listPageToken
    if (result.kind === 'ok') {
      // An account switch already emptied the form, so whatever it holds now is the new reader's.
      // A newer submission owns the draft even if it fails.
      // People controls are locked during a request. Cover same-reader edits if that lock is lifted.
      const peopleMatch = newCreatorAssigned.value === creatorAssigned
        && newAssignees.value.size === otherAssignees.length
        && otherAssignees.every((id) => newAssignees.value.has(id))
      if (sameReader && !titleComposing.value && submission === createSubmission
        && newTitle.value.trim() === title
        && newDueDate.value === dueDate
        && newDueTime.value === dueTime
        && !createDueInvalid.value
        && newCompletionMode.value === completionMode
        && peopleMatch) {
        emptyCreateMode = completionMode
        clearCreateForm()
        resetCreatePeople()
      }
      notifyTasksChanged()
      if (!disposed && !sameReader && !taskId.value && contextState.value?.state === 'ready'
        && isSameDispatchIdentity(submittingIdentity, peopleIdentity)) {
        await reloadListQuietly()
      }
    }
    if (!samePage) return
    if (result.kind === 'ok') {
      if (result.reminderMissed) missedReminderId.value = result.id
      // Use what was submitted, even when the new row is outside the loaded page.
      const bySearch = activeSearch.value !== '' && !titleHoldsTaskSearch(title, activeSearch.value)
      const byStatus = statusFilterHidesNewTask(currentStatus.value)
      const byDue = dueFilterHidesNewTask(currentDue.value, due.keys, new Date())
      if (bySearch || byStatus || byDue || !viewLists) {
        createdHidden.value = { id: result.id, viewLists, byStatus, byDue, bySearch }
      }
      await loadList()
    } else if (result.kind === 'org_missing') {
      orgMissingFromAction.value = true
    } else {
      createErrorInvalidTitle.value = result.kind === 'invalid_title'
      if (result.kind === 'validation') {
        createErrorCode.value = result.code
        if (['INVALID_DATE', 'INVALID_TIME_ZONE', 'TIME_ZONE_REQUIRED', 'INVALID_REMIND_AT'].includes(result.code)) {
          optionsPanel.reveal('tasks-create-due-date')
        } else if (['INVALID_ASSIGNEES', 'INACTIVE_ORG_MEMBER', 'ASSIGNEE_TASK_ACCESS_REQUIRED', 'LIMIT'].includes(result.code)) {
          optionsPanel.reveal(currentUserStatus.value === 'known' ? 'tasks-create-pick-assignees' : 'tasks-create-assign-self')
        } else if (result.code === 'INVALID_MODE') {
          optionsPanel.reveal('tasks-create-completion-mode')
        }
      }
      if (result.kind === 'error') createErrorStatus.value = result.status ?? 0
      createErrorVisible.value = true
      // Only a visible warning tells the user that the next submit creates a new task.
      if (result.kind === 'error' && result.status === 409 && !orgMissingFromAction.value) ordinaryCreateAttempt.release(createKey)
    }
  } finally {
    if (reader === peopleIdentitySwitches) creating.value = false
  }
}

/** Shared result-classification for `completeTask`/`reopenTask` outcomes, used by BOTH the list
 *  row actions and the detail-page actions below. Returns `'ok'` when the caller should reload its
 *  own data source; any other outcome has already fully updated the shared `orgMissingFromAction` /
 *  `actionErrorKind` state and the caller does nothing further. */
function applyActionOutcome(kind: 'ok' | 'org_missing' | 'forbidden' | 'not_found' | 'error'): 'ok' | 'other' {
  if (kind === 'org_missing') {
    orgMissingFromAction.value = true
    return 'other'
  }
  if (kind === 'ok') {
    // P3(iii): a later action succeeding must clear a stale guidance flag left by an EARLIER
    // action (or an earlier list/detail read) — nothing else ever flips this back to false, so
    // without this the view would stay stuck on the org-guidance block for the rest of the mounted
    // instance even after the org context recovers. Reset BEFORE the reload, not after: the reload
    // can legitimately set this flag itself (its own org_missing branch), and resetting after it
    // would clobber that fresh `true` back to `false`.
    orgMissingFromAction.value = false
    notifyTasksChanged()
    return 'ok'
  }
  // 'forbidden' | 'not_found' | 'error' — surfaced via `actionErrorMessage`; the caller leaves its
  // own data exactly as it is (no reload), so whatever the action failed on stays visible.
  actionErrorKind.value = kind
  return 'other'
}

// The complete and reopen buttons take turns in one place, so their handlers skip the second click of
// a double click (`detail` 2): it would undo the first one. A key press counts 0.
const rowActionPending = ref<ReadonlySet<string>>(new Set())

/** An account switch empties the set, so an answer to the earlier reader must not release a row
 *  the present reader has just acted on. */
function releaseRow(id: string, reader: number): void {
  if (reader !== peopleIdentitySwitches) return
  const pending = new Set(rowActionPending.value)
  pending.delete(id)
  rowActionPending.value = pending
}

// A reload removes even the row the viewer moved to while the write was pending.
let focusedRowId: string | undefined
let restoredRowId: string | undefined
// Either write can finish last, so both reloads need the last action's displayed order.
let rowFocusOrder: string[] = []
function rowIdAt(target: EventTarget | null): string | undefined {
  return target instanceof Element && listMainRef.value?.contains(target)
    ? target.closest<HTMLElement>('[data-task-id]')?.dataset.taskId
    : undefined
}

let focusRevision = 0
function rememberFocus(event: FocusEvent): void {
  focusRevision += 1
  boardRefreshFocus = undefined
  noticeFocus = undefined
  if (!rowActionPending.value.size) return
  // The board can focus the restored row again when it replaces the flat list.
  if (restoredRowId && event.target instanceof HTMLElement && event.target.dataset.taskId === restoredRowId) return
  restoredRowId = undefined
  focusedRowId = rowIdAt(event.target)
}
document.addEventListener('focusin', rememberFocus)
onBeforeUnmount(() => document.removeEventListener('focusin', rememberFocus))

function taskRows(): HTMLElement[] {
  return Array.from(listMainRef.value?.querySelectorAll<HTMLElement>('[data-task-id]') ?? [])
}

function focusRow(row: HTMLElement | undefined): void {
  if (!row) return
  // A held Enter would activate the replacement button.
  row.tabIndex = -1
  restoredRowId = row.dataset.taskId
  row.focus()
}

function holdRowFocus(id: string): () => Promise<void> {
  restoredRowId = undefined
  focusedRowId = rowIdAt(document.activeElement)
  const page = listPageToken
  const ids = taskRows().map((element) => element.dataset.taskId!)
  const at = ids.indexOf(id)
  rowFocusOrder = [...ids.slice(at), ...ids.slice(0, at).reverse()]
  return async () => {
    await nextTick()
    if (page !== listPageToken || !focusedRowId || document.activeElement !== document.body) return
    const rows = taskRows()
    const byId = new Map(rows.map((row) => [row.dataset.taskId, row]))
    if (focusedRowId !== rowFocusOrder[0]) {
      focusRow(byId.get(focusedRowId))
      return
    }
    const target = byId.get(rowFocusOrder.find((wanted) => byId.has(wanted)))
    const first = rows[0]
    if (target) {
      focusRow(target)
    } else if (first) {
      // The first flat row may move when the board arrives.
      if (groupsPersonally.value) {
        first.dataset.focusFirst = ''
        first.addEventListener('blur', () => { delete first.dataset.focusFirst }, { once: true })
      }
      focusRow(first)
    } else if (listResult.value.kind === 'empty' || listResult.value.kind === 'error') {
      focusCurrentStatus()
    }
  }
}

async function onComplete(id: string, wholeTaskConfirmed: boolean): Promise<void> {
  if (rowActionPending.value.has(id)) return
  if (!peopleIdentityHolds()) return
  actionErrorKind.value = null
  const page = listPageToken
  const reader = peopleIdentitySwitches
  const restoreFocus = holdRowFocus(id)
  let unconfirmed = false
  rowActionPending.value = new Set(rowActionPending.value).add(id)
  try {
    const result = await completeTask(id, { wholeTaskConfirmed })
    // Guard against the viewer having moved on WHILE the request was in flight — navigated to a
    // task's detail page, or switched to a different list view — mirroring the detail page's own
    // `taskId.value !== id` guard below. A late forbidden/error/org_missing must not paint its
    // banner/guidance over wherever the viewer is looking now, and a late 'ok' has no list left to
    // reload here (wherever they moved to already loaded its own data) — but it really did happen
    // server-side, so the shared badge bus still needs to hear about it.
    if (!peopleIdentityHolds() || page !== listPageToken) {
      if (result.kind === 'ok') notifyTasksChanged()
      return
    }
    if ('unconfirmed' in result) {
      unconfirmed = true
      await loadList(loadedPages)
    } else if (applyActionOutcome(result.kind) === 'ok') await loadList(loadedPages)
  } finally {
    releaseRow(id, reader)
    await restoreFocus()
  }
  if (unconfirmed) await askAboutRow(id, 'open', page)
}

async function onReopen(id: string, wholeTaskConfirmed: boolean): Promise<void> {
  if (rowActionPending.value.has(id)) return
  if (!peopleIdentityHolds()) return
  actionErrorKind.value = null
  const page = listPageToken
  const reader = peopleIdentitySwitches
  const restoreFocus = holdRowFocus(id)
  let unconfirmed = false
  rowActionPending.value = new Set(rowActionPending.value).add(id)
  try {
    const result = await reopenTask(id, 'self', undefined, wholeTaskConfirmed)
    if (!peopleIdentityHolds() || page !== listPageToken) {
      if (result.kind === 'ok') notifyTasksChanged()
      return
    }
    if ('unconfirmed' in result) {
      unconfirmed = true
      await loadList(loadedPages)
    } else if (applyActionOutcome(result.kind) === 'ok') await loadList(loadedPages)
  } finally {
    releaseRow(id, reader)
    await restoreFocus()
  }
  if (unconfirmed) await askAboutRow(id, 'done', page)
}

// True while a detail complete/reopen request is in flight — disables both detail action buttons
// so a second click can't fire a second overlapping request. A per-request token (rather than a
// bare boolean flip in `finally`) so a STALE request's `finally` can never clear a NEWER request's
// pending flag out from under it.
const detailActionPending = ref(false)
let detailActionToken = 0

// Disabling the confirmation can drop focus before the read tells us whether to close it.
watch(detailActionPending, (pending) => {
  if (!pending) return
  const active = document.activeElement
  const button = reopenAllConfirmVisible.value && reopenAllRef.value?.contains(active) ? 'reopen-all-button'
    : deleteConfirmVisible.value && deleteTaskRef.value?.contains(active) ? 'delete' : null
  if (!button) return
  const revision = focusRevision
  const token = detailActionToken
  watch(detailActionPending, () => {
    if (token !== detailActionToken || revision !== focusRevision || document.activeElement !== document.body) return
    viewRef.value?.querySelector<HTMLElement>(`[data-testid="tasks-detail-${button}"]`)?.focus()
  }, { once: true, flush: 'post' })
})

function currentActionTask(): string | undefined {
  if (!peopleIdentityHolds() || detailResult.value.kind !== 'ok' || childRefreshFailed.value) return undefined
  // Back changes the address before the navigation guard has an answer.
  if (router.options.history.location !== route.fullPath || detailResult.value.task.id !== taskId.value) return undefined
  return taskId.value
}

function detailActionHolds(token: number): boolean {
  return token === detailActionToken && peopleIdentityHolds()
}

type CompletionTarget = TaskListItem | TaskDetail
const completeConfirm = shallowRef<CompletionTarget | null>(null)
/** Tasks the server said would change the part of someone else, whatever the page can tell. */
const wholeTasks = new WeakSet<CompletionTarget>()

/** In `any` mode a complete or reopen changes every assignee's part. */
function completesForEveryone(task: CompletionTarget): boolean {
  if ('completion_mode' in task) {
    return task.completion_mode === 'any'
      && (wholeTasks.has(task) || hasMultipleAssignees(task) || (task.viewerAssigned === false && task.assignee_progress?.total === 1))
  }
  const viewer = completionViewerId.value
  return task.completionMode === 'any'
    && (wholeTasks.has(task) || task.assignees.length > 1 || (viewer !== null && task.assignees.some((row) => row.userId !== viewer)))
}

/** The write was refused because it would change other people's parts: ask now, on the row just read. */
async function askAboutRow(id: string, status: TaskListItem['status'], page: number): Promise<void> {
  // The reload closes an open question first.
  await nextTick()
  if (page !== listPageToken || !peopleIdentityHolds() || listResult.value.kind === 'error') return
  const row = listResult.value.kind === 'ok' ? listResult.value.items.find((item) => item.id === id) : undefined
  if (!row || !askWholeTask(row, status)) actionErrorKind.value = status === 'open' ? 'changed' : 'reopen_changed'
}

async function askAboutDetail(id: string, status: TaskDetail['status'], token: number, loaded: boolean): Promise<void> {
  await nextTick()
  if (token !== detailActionToken || currentActionTask() !== id || detailResult.value.kind !== 'ok') return
  if (!loaded || !askWholeTask(detailResult.value.task, status)) actionErrorKind.value = status === 'open' ? 'changed' : 'reopen_changed'
}

function askWholeTask(task: CompletionTarget, status: TaskDetail['status']): boolean {
  if (task.status !== status) return false
  wholeTasks.add(task)
  if (!canConfirmCompletion(task)) return false
  swapCompletion(task, true, 'refresh')
  return true
}

function canConfirmCompletion(task: CompletionTarget): boolean {
  if (orgMissingFromAction.value || !completesForEveryone(task)) return false
  if ('completion_mode' in task) {
    return !taskId.value && listResult.value.kind === 'ok' && listResult.value.items.includes(task)
      && offersRowActions(task) && !rowActionPending.value.has(task.id)
  }
  return taskId.value === task.id && detailResult.value.kind === 'ok' && detailResult.value.task === task
    && (task.status === 'open' ? task.canComplete : task.canReopen) && !detailActionPending.value
}

watch([listResult, detailResult, groupBy, searchInput], () => { completeConfirm.value = null })
watch(() => completeConfirm.value && canConfirmCompletion(completeConfirm.value), (available) => {
  if (!available) completeConfirm.value = null
})

function completionPrefix(task: CompletionTarget): string {
  return `${'completion_mode' in task ? 'tasks' : 'tasks-detail'}-${task.status === 'open' ? 'complete' : 'reopen'}`
}

function swapCompletion(task: CompletionTarget, opening: boolean, source: 'user' | 'refresh' = 'user'): void {
  const row = 'completion_mode' in task ? { attr: 'data-task-id', value: task.id } : undefined
  const prefix = completionPrefix(task)
  completeConfirm.value = opening ? task : null
  // A question nobody asked for must not take the focus from where the viewer has gone.
  const active = document.activeElement
  if (opening && source === 'refresh' && active !== document.body
    && !(row ? rowIdAt(active) === task.id : active?.getAttribute('data-testid') === `${prefix}-button`)) return
  if (!opening && (source === 'refresh' || document.activeElement !== document.body)
    && !document.activeElement?.closest('.tasks-view__complete-confirm')) return
  const revision = focusRevision
  void focusAfterSwap(
    () => revision === focusRevision ? viewRef.value : null,
    // A second Enter meant for the button must not answer yes to a question the page opened itself.
    `${prefix}-${!opening ? 'button' : source === 'refresh' ? 'confirm-cancel' : 'confirm-yes'}`,
    row,
  )
}

function requestCompletion(task: CompletionTarget, confirmed = false): void {
  if (confirmed) {
    if (completeConfirm.value !== task || !canConfirmCompletion(task)) return
    completeConfirm.value = null
  } else if (completesForEveryone(task)) {
    if (canConfirmCompletion(task) && peopleIdentityHolds()) swapCompletion(task, true)
    return
  }
  if ('completion_mode' in task) void (task.status === 'open' ? onComplete : onReopen)(task.id, confirmed)
  else if (task.status === 'open') void onDetailComplete(confirmed)
  else void onDetailReopen('self', confirmed)
}

function CompleteConfirmation({ task }: { task: CompletionTarget }) {
  const prefix = completionPrefix(task)
  const prompt = `${prefix}-prompt`
  const reopens = task.status === 'done'
  const confirm = reopens ? t.value.childConfirmReopen : t.value.childConfirmComplete
  const cancel = () => {
    if (completeConfirm.value === task) swapCompletion(task, false)
  }
  return h('span', {
    class: 'tasks-view__complete-confirm',
    'data-testid': `${prefix}-confirm`,
    onKeydown: (event: KeyboardEvent) => {
      if (event.key === 'Escape') cancelOnEscape(event, cancel)
    },
  }, [
    h('span', { id: prompt, 'data-testid': prompt }, reopens ? t.value.childReopenPrompt : t.value.childCompletePrompt),
    h('button', {
      type: 'button',
      'data-testid': `${prefix}-confirm-yes`,
      'aria-describedby': prompt,
      'aria-label': `${confirm} ${task.title}`,
      onKeydown: (event: KeyboardEvent) => { if (event.key === 'Enter') ignoreHeldKey(event) },
      onClick: (event: MouseEvent) => { if (event.detail < 2) requestCompletion(task, true) },
    }, confirm),
    h('button', {
      type: 'button',
      'data-testid': `${prefix}-confirm-cancel`,
      onKeydown: (event: KeyboardEvent) => { if (event.key === 'Enter') ignoreHeldKey(event) },
      onClick: cancel,
    }, t.value.cancel),
  ])
}

const subtasksRef = ref<HTMLElement | null>(null)
const childToggles = ref<HTMLInputElement[]>([])
const childConfirm = shallowRef<TaskChild | null>(null)
interface ChildMessage { id: string; key: keyof TasksText; role: 'status' | 'alert' }
const childMessage = shallowRef<ChildMessage | null>(null)
const childRefreshFailed = ref<keyof TasksText | null>(null)
const childRefusals: Record<ChildToggleRefusal, keyof TasksText> = {
  changed: 'childChanged',
  not_allowed: 'childNotAllowed',
  not_assignee: 'completeNoopNotAssignee',
  own_part_done: 'completeNoopOwnPartDone',
  reopen_noop: 'reopenSelfNoop',
}
const childToggleNames = computed(() => {
  const children = detailResult.value.kind === 'ok' ? detailResult.value.task.children ?? [] : []
  const counts = new Map<string, number>()
  for (const child of children) counts.set(child.title, (counts.get(child.title) ?? 0) + 1)
  return new Map(children.map((child, index) => [
    child.id,
    fmt.value.childToggleNamed(child.title, child.status === 'done', counts.get(child.title) === 1 ? undefined : index + 1),
  ]))
})

function focusChild(id: string): void {
  const toggle = childToggles.value.find((input) => input.value === id)
  const target = toggle ?? subtasksRef.value?.querySelector('h3')
  target?.focus()
}

function cancelOnEscape(event: KeyboardEvent, cancel: () => void): void {
  if (detailActionPending.value || isInputMethodKey(event)) return
  event.preventDefault()
  event.stopPropagation()
  cancel()
}

function onListRemoveEscape(event: KeyboardEvent): void {
  if (!(event.target instanceof Element)) return
  // TaskDetailLists owns the confirmation and restores focus to the matching row.
  const prompt = event.target.closest('[data-testid="tasks-detail-lists-remove-confirm"]')
  const cancel = prompt?.querySelector<HTMLButtonElement>('[data-testid="tasks-detail-lists-remove-confirm-cancel"]')
  if (cancel) cancelOnEscape(event, () => cancel.click())
}

function cancelChildConfirm(): void {
  if (!childConfirm.value) return
  const { id } = childConfirm.value
  childConfirm.value = null
  focusChild(id)
}

// Whether the viewer has gone to another control since the action started. That control may be gone
// by the end, and focus on the body then does not mean that it was lost here. The control that
// started the action is disabled or removed meanwhile, so any focus is a move.
let childFocusMoved = false
const onFocusIn = () => { childFocusMoved = true }
document.addEventListener('focusin', onFocusIn)
onBeforeUnmount(() => document.removeEventListener('focusin', onFocusIn))

function finishChildAction(token: number, id: string, message = childMessage.value, confirmation?: TaskChild): void {
  if (token !== detailActionToken) return
  detailActionPending.value = false
  childMessage.value = settledChildMessage(message)
  if (confirmation) childConfirm.value = confirmation
  // The checkbox may be disabled until this render, or replaced by the parent read.
  void nextTick(() => {
    if (!detailActionHolds(token) || childRefreshFailed.value || childFocusMoved) return
    // Someone typing elsewhere must not have the next space land on a control here.
    const active = document.activeElement
    if (active !== document.body && active !== childToggles.value.find((input) => input.value === id)) return
    if (childConfirm.value?.id === id) {
      subtasksRef.value?.querySelector<HTMLElement>('[data-testid="tasks-detail-child-confirm"]')?.focus()
    } else {
      focusChild(id)
    }
  })
}

// The row read after the action has the last word: a reopen answers ok even when it had nothing to
// reopen, and the read may come much later, after a retry.
function settledChildMessage(message: ChildMessage | null): ChildMessage | null {
  if (message?.role !== 'status' || childRefreshFailed.value || detailResult.value.kind !== 'ok') return message
  const row = detailResult.value.task.children?.find((child) => child.id === message.id)
  let { key } = message
  if (!row) key = 'childUnavailable'
  else if (row.status === 'done') key = key === 'childReopened' ? 'childStillDone' : 'childCompleted'
  // An open any-mode task has no completed part.
  else if (key === 'childCompleted' || (key === 'childWaiting' && row.completionMode === 'any')) key = 'childStillOpen'
  return { ...message, key }
}

function parentGone(): boolean {
  return detailResult.value.kind === 'forbidden' || detailResult.value.kind === 'not_found'
}

async function onChildToggle(child: TaskChild, confirmed = false): Promise<void> {
  const parentId = currentActionTask()
  if (!parentId || detailActionPending.value) return
  // Confirm the original row, even if the second read sees a different action.
  const shown = confirmed ? childConfirm.value : { ...child }
  if (!shown || shown.id !== child.id) return
  const { id } = shown
  const token = ++detailActionToken
  const assertSession = todoSessionGuard()
  // Shown only once the parent has been read again.
  let message: ChildMessage | null = null
  let confirmation: TaskChild | undefined
  childFocusMoved = false
  detailActionPending.value = true
  actionErrorKind.value = null
  childConfirm.value = null
  childMessage.value = null
  try {
    const read = await getTask(id, assertSession)
    if (!detailActionHolds(token)) return
    const decision = read.kind === 'ok' ? decideChildToggle(shown, parentId, read.task, completionViewerId.value) : null
    if (!decision) {
      const key = read.kind === 'not_found' ? 'childUnavailable' : read.kind === 'forbidden' ? 'childReadForbidden' : 'childReadFailed'
      message = { id, key, role: 'alert' }
      if (read.kind !== 'not_found') return
    } else if (decision.kind === 'refuse') {
      message = { id, key: childRefusals[decision.reason], role: 'alert' }
      if (decision.reason !== 'changed') return
    } else if (decision.affectsOthers && !confirmed) {
      confirmation = shown
      return
    } else {
      const result = shown.status === 'done'
        ? await reopenTask(id, 'self', assertSession, confirmed)
        : await completeTask(id, { pending: decision.pending, wholeTaskConfirmed: confirmed, assertSession })
      if (!detailActionHolds(token)) {
        if (result.kind === 'ok') notifyTasksChanged()
        return
      }
      if (result.kind === 'ok') {
        applyActionOutcome(result.kind)
        const key = !('done' in result) ? 'childReopened' : result.done ? 'childCompleted'
          : decision.pending ? 'childWaiting' : 'childStillOpen'
        message = { id, key, role: 'status' }
      } else if (result.kind === 'error') {
        message = { id, key: result.status === 409 ? 'childChanged' : 'childUnknown', role: 'alert' }
      } else {
        applyActionOutcome(result.kind)
        if (result.kind !== 'not_found') return
        message = { id, key: 'childUnavailable', role: 'alert' }
      }
    }
    const loaded = await loadDetail(parentId, { token, assertSession })
    if (!detailActionHolds(token)) return
    // Lost access has its own page state, and reading again cannot help.
    if (!loaded && !parentGone()) {
      const { role, key } = message
      childRefreshFailed.value = role === 'status' ? 'childAcceptedRefreshFailed'
        : key === 'childUnknown' ? 'childUnknownRefreshFailed' : key
    }
  } finally {
    finishChildAction(token, id, message, confirmation)
  }
}

async function retryChildRefresh(): Promise<void> {
  const id = taskId.value
  if (!id || !childRefreshFailed.value || !childMessage.value || detailActionPending.value || !peopleIdentityHolds()) return
  const childId = childMessage.value.id
  const token = ++detailActionToken
  childFocusMoved = false
  detailActionPending.value = true
  try {
    const loaded = await loadDetail(id, { token, assertSession: todoSessionGuard() })
    if (!detailActionHolds(token)) return
    if (loaded || parentGone()) childRefreshFailed.value = null
  } finally {
    finishChildAction(token, childId)
  }
}

async function onDetailComplete(wholeTaskConfirmed: boolean): Promise<void> {
  const id = currentActionTask()
  if (!id || detailActionPending.value || detailCompleteNoop.value !== null) return
  actionErrorKind.value = null
  const token = ++detailActionToken
  let loaded: boolean | undefined
  detailActionPending.value = true
  try {
    // Completing my part must not end the whole task because someone changed the mode meanwhile.
    // The server's check needs an open part of the caller's own, so anyone else sends no condition.
    const task = detailResult.value.kind === 'ok' ? detailResult.value.task : null
    const viewer = completionViewerId.value
    const pending = task?.status === 'open' && task.version !== undefined && viewer !== null
      && task.assignees.some((row) => row.userId === viewer && row.completedAt === null)
      ? { version: task.version, completionMode: task.completionMode }
      : undefined
    const result = await completeTask(id, pending
      ? { pending, wholeTaskConfirmed, assertSession: todoSessionGuard() }
      : { wholeTaskConfirmed })
    // Guard against a navigation (to a different id, OR back to the list) that happened WHILE the
    // request was in flight. Checked BEFORE `applyActionOutcome` — not just before the reload:
    // a late 403/error/org_missing result must not paint its banner/guidance over whatever the
    // viewer is looking at now, and reloading a no-longer-current id would bump `detailGeneration`
    // and briefly paint the OLD task's data over it too. The watch below already issued its own
    // `loadDetail`/`loadList` for wherever the viewer navigated to, so this action has nothing
    // left to do there — except a late 'ok' really did happen server-side, so the shared badge
    // still needs to hear about it.
    if (!detailActionHolds(token)) {
      if (result.kind === 'ok') notifyTasksChanged()
      return
    }
    if ('unconfirmed' in result) {
      loaded = await loadDetail(id, { token, assertSession: todoSessionGuard() })
      return
    }
    if (pending && result.kind === 'error' && result.status === 409) {
      actionErrorKind.value = 'changed'
      // A failed read keeps the page, with any unsaved text on it; trying again checks and reads again.
      await loadDetail(id, { token, assertSession: todoSessionGuard() })
      return
    }
    if (applyActionOutcome(result.kind) === 'ok') await loadDetail(id)
  } finally {
    if (token === detailActionToken) detailActionPending.value = false
    if (loaded !== undefined) void askAboutDetail(id, 'open', token, loaded)
  }
}

/** `'self'` reopens the viewer's own part (in any mode the server reopens the whole task either
 *  way); `'all'` every assignee's part of a done "all" mode task, offered by `detailOffersReopenAll`
 *  and sent only from its open confirmation. */
async function onDetailReopen(scope: ReopenScope, wholeTaskConfirmed = scope === 'all'): Promise<void> {
  const id = currentActionTask()
  if (!id || detailActionPending.value) return
  if (scope === 'self' ? detailReopenSelfNoop.value : !detailOffersReopenAll.value || !reopenAllConfirmVisible.value) return
  actionErrorKind.value = null
  const token = ++detailActionToken
  let loaded: boolean | undefined
  detailActionPending.value = true
  try {
    const result = await reopenTask(id, scope, undefined, wholeTaskConfirmed)
    if (!detailActionHolds(token)) {
      if (result.kind === 'ok') notifyTasksChanged()
      return
    }
    if ('unconfirmed' in result) {
      loaded = await loadDetail(id, { token, assertSession: todoSessionGuard() })
      return
    }
    if (applyActionOutcome(result.kind) === 'ok') {
      if (scope === 'all') reopenAllConfirmVisible.value = false
      await loadDetail(id)
    }
  } finally {
    if (token === detailActionToken) detailActionPending.value = false
    if (loaded !== undefined) void askAboutDetail(id, 'done', token, loaded)
  }
}

// ---------------------------------------------------------------------------------------------
// M3 detail actions. All share `detailActionPending`/`detailActionToken` with
// `onDetailComplete`/`onDetailReopen` above — ONE shared in-flight flag disables every detail
// button (not just the one clicked) while ANY detail action is pending, deliberately: only one
// button click can start an action at a time anyway (the buttons are all `:disabled` on the same
// flag), so per-section tokens would only multiply the guard surface for no extra coverage. See
// the M3 frontend design doc for this choice written out in full.
//
// UNLIKE `onDetailComplete`/`onDetailReopen` (which compare `taskId.value !== id`), every handler
// below compares the captured `token` against `detailActionToken` instead. The two are NOT
// equivalent: `taskId.value !== id` only catches "the viewer is looking at a different id now" —
// it misses "the viewer left this exact id and came back to it" (detail t1 -> list -> detail t1
// again), which bumps `detailActionToken` twice (once per navigation edge, in the `watch` below)
// while `taskId.value` ends up right back at `t1`. The token strictly increases on every such
// edge, so it catches that round trip too.
// ---------------------------------------------------------------------------------------------

/** Shared failure classification for every M3 detail action. `not_found` / `forbidden` / `error`
 *  reuse the SAME `actionErrorKind` banner `onDetailComplete`/`onDetailReopen` already use;
 *  `org_missing` reuses the SAME org-guidance flag. `validation` and `conflict` are per-call —
 *  each call site below passes its OWN setter so the message renders next to the control that
 *  caused it rather than in the generic banner; a call site that has no validation/conflict codes
 *  of its own simply omits that argument, and this falls back to the generic banner rather than
 *  silently dropping the failure. */
function applyDetailFailure(
  failure: WriteFailure,
  onValidation?: (code: string) => void,
  onConflict?: (code: string) => void,
): void {
  if (failure.kind === 'org_missing') {
    orgMissingFromAction.value = true
    return
  }
  if (failure.kind === 'validation') {
    if (onValidation) onValidation(failure.code)
    else actionErrorKind.value = 'error'
    return
  }
  if (failure.kind === 'conflict') {
    if (onConflict) onConflict(failure.code)
    else actionErrorKind.value = 'error'
    return
  }
  actionErrorKind.value = failure.kind
}

async function onSetParent(): Promise<void> {
  const raw = parentInput.value.trim()
  if (!raw) return
  await setParentTo(raw, { clearInput: true })
}

/** Sets the parent to `parentId`: from the task-id form (which is emptied on success) or from the
 *  parent picker (which leaves the form as it is). */
async function setParentTo(parentId: string, options: { clearInput: boolean }): Promise<void> {
  const id = currentActionTask()
  if (!id || detailActionPending.value) return
  parentError.value = null
  actionErrorKind.value = null
  const token = ++detailActionToken
  detailActionPending.value = true
  try {
    const result = await setParent(id, parentId)
    if (!detailActionHolds(token)) {
      if (result.kind === 'ok') notifyTasksChanged()
      return
    }
    if (result.kind === 'ok') {
      orgMissingFromAction.value = false
      if (options.clearInput) parentInput.value = ''
      notifyTasksChanged()
      await loadDetail(id)
      return
    }
    applyDetailFailure(result, (code) => { parentError.value = code })
  } finally {
    if (token === detailActionToken) detailActionPending.value = false
  }
}

/** The parent pick button: focused first (a click does not focus a button in macOS Safari), so the
 *  picker hands focus back to it on close. */
function openParentPicker(event: MouseEvent): void {
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus()
  parentPickerOpen.value = true
}

function closeParentPicker(): void {
  parentPickerOpen.value = false
  peopleIdentityHolds()
}

function onParentPicked(picked: TaskPicked): void {
  parentPickerOpen.value = false
  void setParentTo(picked.id, { clearInput: false })
}

async function onMakeIndependent(): Promise<void> {
  const id = currentActionTask()
  if (!id || detailActionPending.value) return
  parentError.value = null
  actionErrorKind.value = null
  const token = ++detailActionToken
  detailActionPending.value = true
  try {
    const result = await setParent(id, null)
    if (!detailActionHolds(token)) {
      if (result.kind === 'ok') notifyTasksChanged()
      return
    }
    if (result.kind === 'ok') {
      orgMissingFromAction.value = false
      notifyTasksChanged()
      await loadDetail(id)
      return
    }
    applyDetailFailure(result, (code) => { parentError.value = code })
  } finally {
    if (token === detailActionToken) detailActionPending.value = false
  }
}


type MembershipChange =
  | { kind: 'mode'; mode: CompletionMode }
  | { kind: 'remove'; userId: string }
  | { kind: 'replace'; userId: string; nextId: string; name: string; label?: TaskPeoplePicked['label'] }
  | { kind: 'add'; userId: string; fromInput: boolean }
  | { kind: 'pick'; picked: TaskPeoplePicked; retry?: 'retry' | 'skip' }

const membershipConfirm = shallowRef<MembershipChange | null>(null)
const membershipNotice = ref<TaskStatus | 'replaced' | null>(null)
watch(detailActionPending, (pending) => {
  if (pending) membershipNotice.value = null
})

function mayBeViewer(userId: string): boolean {
  return currentUserStatus.value !== 'known' || currentUserId.value === userId
}

const membershipPrompt = computed(() => {
  const change = membershipConfirm.value
  if (!change) return ''
  if (change.kind === 'mode') return `${t.value.switchModeLabel}${t.value.modeAny} — ${t.value.membershipCompletes}`
  if (change.kind === 'remove') return `${fmt.value.assigneeRemoveNamed(personName(change.userId))} — ${t.value.membershipCompletes}`
  if (change.kind === 'replace') {
    const from = personName(change.userId)
    const to = change.name
    const ambiguous = from === to || change.label?.hasNamesake
      || [...assignedUserIds.value].some(id => personBaseName(id) === to)
    const prompt = fmt.value.assigneeReplacePrompt(
      from === to ? `${from} · ${change.userId}` : from,
      ambiguous ? `${to} · ${change.label?.detail || change.nextId}` : to,
    )
    return mayBeViewer(change.userId) ? `${prompt} ${t.value.replaceSelfWarning}` : prompt
  }
  const names = change.kind === 'add' ? change.userId : pickedNames(change.picked).join(nameSeparator.value)
  return `${t.value.addAssignee} ${names} — ${t.value.membershipReopens}`
})

function needsMembershipConfirm(change: MembershipChange): boolean {
  const detail = detailResult.value
  if (detail.kind !== 'ok' || detail.task.id !== taskId.value) return false
  const { task } = detail
  if (change.kind === 'mode') return canEditTask.value && modeChangeCompletesTask(task, change.mode)
  if (!canManageTaskMembers.value) return false
  if (change.kind === 'remove') return removalCompletesTask(task, change.userId)
  if (change.kind === 'replace') return task.status === 'open'
    && task.assignees.some(row => row.userId === change.userId && row.completedAt === null)
    && !task.assignees.some(row => row.userId === change.nextId)
  if (change.kind === 'add' && newAssigneeId.value.trim() !== change.userId) return false
  return additionReopensTask(task, change.kind === 'add' ? [change.userId] : change.picked.ids)
}

watch([detailResult, newAssigneeId, addAssigneeByIdOpen], ([detail, , open], [, , wasOpen]) => {
  const change = membershipConfirm.value
  if (!change) return
  if ((change.kind === 'add' && wasOpen && !open) || (detail.kind !== 'loading' && !needsMembershipConfirm(change))) {
    membershipConfirm.value = null
  }
})

function requestAssigneeById(event: Event): void {
  const fromInput = event.currentTarget instanceof HTMLFormElement && event.currentTarget.querySelector('input') === document.activeElement
  requestMembershipChange({ kind: 'add', userId: newAssigneeId.value.trim(), fromInput })
}

function requestMembershipChange(change: MembershipChange): void {
  const id = currentActionTask()
  if (!id || detailActionPending.value || detailResult.value.kind !== 'ok' || detailResult.value.task.id !== id) return
  membershipConfirm.value = null
  membershipNotice.value = null
  if (change.kind === 'add' || (change.kind === 'pick' && !change.retry)) stoppedBatch.value = null
  if (!needsMembershipConfirm(change)) {
    if (change.kind === 'replace') return
    sendMembershipChange(change, detailResult.value.task.status)
    return
  }
  membershipConfirm.value = change
  void focusAfterSwap(() => viewRef.value, 'tasks-detail-membership-confirm-yes')
}

function cancelMembershipConfirm(): void {
  const change = membershipConfirm.value
  if (!change) return
  membershipConfirm.value = null
  const control = change.kind === 'mode' ? 'completion-mode-select'
    : change.kind === 'remove' ? 'assignee-remove'
    : change.kind === 'replace' ? 'assignee-replace'
    : change.kind === 'add' ? (change.fromInput ? 'add-assignee-input' : 'add-assignee-submit')
    : change.retry ? `batch-${change.retry}` : 'pick-assignee'
  const row = change.kind === 'remove' || change.kind === 'replace' ? { attr: 'data-assignee-id', value: change.userId } : undefined
  void focusAfterSwap(() => viewRef.value, `tasks-detail-${control}`, row)
}

function confirmMembershipChange(): void {
  const change = membershipConfirm.value
  if (!change || !currentActionTask() || detailActionPending.value) return
  membershipConfirm.value = null
  if (needsMembershipConfirm(change)) sendMembershipChange(change)
}

// Only changes sent without a prompt need a before-and-after comparison.
function sendMembershipChange(change: MembershipChange, before?: TaskStatus): void {
  switch (change.kind) {
    case 'mode': void onSetCompletionMode(change.mode, before); break
    case 'remove': confirmDraftLoss(() => onRemoveAssignee(change.userId, before), change.userId); break
    case 'replace': confirmDraftLoss(() => onReplaceAssignee(change.userId, change.nextId), change.userId); break
    case 'add': void onAddAssignee(before); break
    case 'pick': void addPickedMembers('assignee', change.picked, !!change.retry, before); break
  }
}

async function refreshAfterMembershipChange(id: string, token: number, before?: TaskStatus): Promise<void> {
  const loaded = await loadDetail(id)
  if (!loaded || !before || !detailActionHolds(token)) return
  const detail = detailResult.value
  if (detail.kind === 'ok' && detail.task.id === id && detail.task.status !== before) {
    membershipNotice.value = detail.task.status
  }
}

async function onAddAssignee(before?: TaskStatus): Promise<void> {
  const id = currentActionTask()
  const userId = newAssigneeId.value.trim()
  if (!id || !userId || detailActionPending.value) return
  membershipError.value = null
  actionErrorKind.value = null
  const token = ++detailActionToken
  detailActionPending.value = true
  try {
    const result = await addAssignee(id, userId)
    if (!detailActionHolds(token)) {
      if (result.kind === 'ok') notifyTasksChanged()
      return
    }
    if (result.kind === 'ok') {
      orgMissingFromAction.value = false
      newAssigneeId.value = ''
      notifyTasksChanged()
      await refreshAfterMembershipChange(id, token, before)
      return
    }
    applyDetailFailure(result, (code) => { membershipError.value = code })
  } finally {
    if (token === detailActionToken) detailActionPending.value = false
  }
}

function cancelPickerFocus(): void {
  pickerFocusToken = null
  document.removeEventListener('focusin', cancelPickerFocus, true)
  window.removeEventListener('blur', cancelPickerFocus)
}

function holdPickerFocus(token: number, retry = false): void {
  // A refresh can remove the control the user moved to and leave focus on the body again.
  const active = document.activeElement
  if (retry || active === document.body || active?.closest('.task-people-picker, [data-testid="tasks-detail-membership-confirm"]')) {
    pickerFocusToken = token
    document.addEventListener('focusin', cancelPickerFocus, true)
    window.addEventListener('blur', cancelPickerFocus)
  }
}

async function restorePickerFocus(kind: TaskPeoplePickerMode, token: number, replacementId?: string): Promise<void> {
  // The refresh can replace the button, and Vue still needs to remove its disabled attribute.
  await nextTick()
  if (pickerFocusToken !== token) return
  cancelPickerFocus()
  if (!detailActionHolds(token) || document.activeElement !== document.body) return
  const button = kind === 'assignee' ? pickAssigneeRef.value : pickFollowerRef.value
  const heading = kind === 'assignee' ? assigneesHeadingRef.value : followersHeadingRef.value
  const row = replacementId ? Array.from(viewRef.value?.querySelectorAll<HTMLElement>('[data-assignee-id]') ?? [])
    .find(element => element.getAttribute('data-assignee-id') === replacementId) : undefined
  const target = row ?? button ?? heading ?? detailHeadingRef.value
  target?.focus()
}

interface StoppedBatch {
  kind: TaskPeoplePickerMode
  picked: TaskPeoplePicked
  existing: Set<string>
  index: number
  failure: WriteFailure
}
const stoppedBatch = shallowRef<StoppedBatch | null>(null)
interface AddingBatch {
  remaining: number
  sending: boolean
  resume?: () => void
}
const addingBatch = shallowRef<AddingBatch | null>(null)
const batchPending = computed(() => !!(addingBatch.value?.remaining || addingBatch.value?.sending))
const nameSeparator = computed(() => isZh.value ? '、' : ', ')

function pickedNames(picked: TaskPeoplePicked): string[] {
  const names = new Map(Object.entries(picked.names))
  const byName = peopleByName(names)
  return picked.ids.map((id) => personLabel(id, names.get(id) ?? '', byName))
}

function membershipOutcomeUnknown(failure: WriteFailure): boolean {
  // A lost response, an unreadable success or a server error can follow a committed write.
  return failure.kind === 'error' && (
    !failure.status || (failure.status >= 200 && failure.status < 300) || failure.status >= 500
  )
}

const batchReport = computed(() => {
  const batch = stoppedBatch.value
  if (!batch) return null
  const { kind, picked, index, failure } = batch
  const names = pickedNames(picked)
  const unknown = membershipOutcomeUnknown(failure)
  const reason = unknown ? t.value.batchUnknownReason
    : 'code' in failure ? codeMessage(failure.code, t.value)
    : failure.kind === 'forbidden' ? t.value.actionForbidden
    : failure.kind === 'not_found' ? t.value.detailNotFound
    : failure.kind === 'org_missing' ? t.value.orgMissing : t.value.actionFailed
  return {
    kind, unknown, reason,
    added: names.slice(0, index).filter((_, i) => !batch.existing.has(picked.ids[i])).join(nameSeparator.value),
    stopped: names[index],
    untouched: names.slice(index + 1).join(nameSeparator.value),
  }
})

function resumeBatch(action: 'retry' | 'skip'): void {
  const batch = stoppedBatch.value
  if (!batch || !currentActionTask() || detailActionPending.value || !canManageTaskMembers.value) return
  const ids = batch.picked.ids.slice(batch.index + (action === 'skip' ? 1 : 0))
  const picked = { ids, names: batch.picked.names }
  if (batch.kind === 'assignee') requestMembershipChange({ kind: 'pick', picked, retry: action })
  else void addPickedMembers('follower', picked, true)
}

/** Package 1b: the picker's people, added one at a time through the same write as the user-id form,
 *  in the order they were ticked. The first failure stops the rest.
 *  The batch belongs to the identity the picker's rows were read under (see `peopleIdentityHolds`):
 *  one seen to differ right before a write (the first included) or when an answer lands, or a switch
 *  away and back in between, ends it there: the rest is not sent and that answer is not applied. */
async function addPickedMembers(kind: TaskPeoplePickerMode, picked: TaskPeoplePicked, retry = false, before?: TaskStatus): Promise<void> {
  const id = currentActionTask()
  const userIds = picked.ids
  if (!id || userIds.length === 0 || detailActionPending.value) return
  const existing = new Set(kind === 'follower' ? followersState.value
    : detailResult.value.kind === 'ok' ? detailResult.value.task.assignees.map(row => row.userId) : [])
  stoppedBatch.value = null
  const switchesAtStart = peopleIdentitySwitches
  const batchIdentityHolds = () => peopleIdentityHolds() && peopleIdentitySwitches === switchesAtStart
  const setError = (code: string | null) => {
    if (kind === 'assignee') membershipError.value = code
    else followerError.value = code
  }
  setError(null)
  actionErrorKind.value = null
  const token = ++detailActionToken
  detailActionPending.value = true
  holdPickerFocus(token, retry)
  const remaining = userIds.filter(userId => !existing.has(userId)).length
  const batch = userIds.length > 1 || retry ? reactive<AddingBatch>({ remaining, sending: false }) : null
  addingBatch.value = batch
  let added = 0
  let failed = false
  try {
    for (const userId of userIds) {
      // A response can arrive while the leave prompt is open. Wait before sending the next add.
      // Once nobody new is left the rest are members already, so the batch can finish.
      while (batch?.remaining && addingBatch.value === batch && descriptionLeave.value) {
        await new Promise<void>((resolve) => { batch.resume = resolve })
      }
      if (!batchIdentityHolds() || token !== detailActionToken || addingBatch.value !== batch) {
        if (added) notifyTasksChanged()
        return
      }
      if (batch && !existing.has(userId)) {
        batch.sending = true
        batch.remaining -= 1
      }
      const result = kind === 'assignee' ? await addAssignee(id, userId) : await addFollower(id, userId)
      // After the last one the end of the batch answers the leave prompt; clearing this first would cancel it.
      if (batch && (batch.remaining || result.kind !== 'ok')) batch.sending = false
      if (!detailActionHolds(token) || addingBatch.value !== batch) {
        if (added || result.kind === 'ok') notifyTasksChanged()
        return
      }
      // A write that went through is still announced (the counts are read again under whoever is
      // signed in now); nothing from the answer reaches the page and the detail is not read again.
      if (!batchIdentityHolds()) {
        if (added || result.kind === 'ok') notifyTasksChanged()
        return
      }
      if (result.kind !== 'ok') {
        if (userIds.length > 1 || retry) {
          stoppedBatch.value = { kind, picked, existing, index: added, failure: result }
          if (result.kind === 'org_missing') orgMissingFromAction.value = true
        } else {
          applyDetailFailure(result, setError)
        }
        failed = true
        break
      }
      added += 1
      if (kind === 'follower' && 'followers' in result.task) followersState.value = result.task.followers
    }
    // Everyone was added while the leave prompt was open, so nothing is left to ask about.
    // Someone back in a text field stays: an unfinished input method entry is not in the draft yet.
    if (batch && !failed && descriptionLeave.value && 'resolve' in descriptionLeave.value
      && !editorUnsaved.value && !commentDirty.value
      && !document.activeElement?.matches('input, textarea')) settleDescriptionLeave(true)
    addingBatch.value = null
    if (!added) return
    if (!failed) orgMissingFromAction.value = false
    notifyTasksChanged()
    await refreshAfterMembershipChange(id, token, before)
  } finally {
    if (addingBatch.value === batch) addingBatch.value = null
    if (token === detailActionToken) detailActionPending.value = false
    await restorePickerFocus(kind, token)
  }
}

function clearPickedBatch(): void {
  stoppedBatch.value = null
  if (membershipConfirm.value?.kind === 'pick') membershipConfirm.value = null
}

/** A pick button: focused first (a click does not focus a button in macOS Safari), so the picker hands
 *  focus back to it on close. */
function openPicker(event: MouseEvent, mode: TaskPeoplePickerMode, from: string | null = null): void {
  if (from !== null && (!currentActionTask() || detailActionPending.value)) return
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus()
  membershipNotice.value = null
  clearPickedBatch()
  if (from !== null || membershipConfirm.value?.kind === 'replace') membershipConfirm.value = null
  if (from !== null) membershipError.value = null
  replacementFrom.value = from
  pickerMode.value = mode
}

function closePicker(): void {
  pickerMode.value = null
  replacementFrom.value = null
}

const assignedUserIds = computed(() => new Set(detailResult.value.kind === 'ok' ? detailResult.value.task.assignees.map((row) => row.userId) : []))

function onPickerConfirm(picked: TaskPeoplePicked): void {
  const kind = pickerMode.value
  const userId = replacementFrom.value
  closePicker()
  if (userId !== null) {
    if (picked.ids.length !== 1) return
    const [nextId] = picked.ids
    requestMembershipChange({ kind: 'replace', userId, nextId, name: pickedNames(picked)[0], label: picked.label })
  } else if (kind === 'assignee') requestMembershipChange({ kind: 'pick', picked })
  else if (kind) void addPickedMembers(kind, picked)
}

async function onReplaceAssignee(userId: string, nextId: string): Promise<void> {
  const id = currentActionTask()
  if (!id || detailActionPending.value || detailResult.value.kind !== 'ok') return
  membershipError.value = null
  actionErrorKind.value = null
  const token = ++detailActionToken
  detailActionPending.value = true
  holdPickerFocus(token)
  try {
    const result = await replaceAssignee(id, userId, nextId)
    if (result.kind === 'ok') notifyTasksChanged()
    if (!detailActionHolds(token)) return
    if (result.kind === 'ok') {
      // Show the committed rows while the full read checks our remaining access and abilities.
      detailResult.value.task.assignees = result.task.assignees
      membershipNotice.value = 'replaced'
      await loadDetail(id, undefined, true)
    } else if (result.kind === 'not_found') {
      if (await loadDetail(id) && detailActionHolds(token)) membershipError.value = 'REPLACEMENT_UNSUPPORTED'
    } else if (result.kind === 'conflict' || membershipOutcomeUnknown(result)) {
      membershipError.value = result.kind === 'conflict' ? result.code : 'REPLACEMENT_UNKNOWN'
      await loadDetail(id)
    } else {
      applyDetailFailure(result, (code) => { membershipError.value = code })
    }
  } finally {
    if (token === detailActionToken) detailActionPending.value = false
    await restorePickerFocus('assignee', token, nextId)
  }
}

async function onRemoveAssignee(userId: string, before?: TaskStatus): Promise<void> {
  const id = currentActionTask()
  if (!id || detailActionPending.value) return
  membershipError.value = null
  actionErrorKind.value = null
  const token = ++detailActionToken
  detailActionPending.value = true
  try {
    const result = await removeAssignee(id, userId)
    if (!detailActionHolds(token)) {
      if (result.kind === 'ok') notifyTasksChanged()
      return
    }
    if (result.kind === 'ok') {
      orgMissingFromAction.value = false
      notifyTasksChanged()
      await refreshAfterMembershipChange(id, token, before)
      return
    }
    applyDetailFailure(result, (code) => { membershipError.value = code })
  } finally {
    if (token === detailActionToken) detailActionPending.value = false
  }
}

function onCompletionModeChange(event: Event): void {
  const select = event.target as HTMLSelectElement
  const mode = select.value
  if (mode !== 'all' && mode !== 'any') return
  requestMembershipChange({ kind: 'mode', mode })
  if (membershipConfirm.value?.kind === 'mode' && detailResult.value.kind === 'ok') {
    select.value = detailResult.value.task.completionMode
  }
}

async function onSetCompletionMode(mode: CompletionMode, before?: TaskStatus): Promise<void> {
  const id = currentActionTask()
  if (!id || detailActionPending.value) return
  if (detailResult.value.kind === 'ok' && detailResult.value.task.completionMode === mode) return
  membershipError.value = null
  actionErrorKind.value = null
  const token = ++detailActionToken
  detailActionPending.value = true
  try {
    const result = await setCompletionMode(id, mode)
    if (!detailActionHolds(token)) {
      if (result.kind === 'ok') notifyTasksChanged()
      return
    }
    if (result.kind === 'ok') {
      orgMissingFromAction.value = false
      notifyTasksChanged()
      await refreshAfterMembershipChange(id, token, before)
      return
    }
    applyDetailFailure(result, (code) => { membershipError.value = code })
  } finally {
    if (token === detailActionToken) detailActionPending.value = false
  }
}

// Leaving can end the viewer's access. Only the detail read tells us whether it did.
async function refreshAfterFollowerWrite(id: string, depart?: () => Promise<void>): Promise<void> {
  const token = detailActionToken
  await loadDetail(id)
  if (depart && detailActionHolds(token) && taskId.value === id && detailResult.value.kind === 'not_found') {
    await depart()
  }
}

async function onAddFollower(): Promise<void> {
  const id = currentActionTask()
  const userId = newFollowerId.value.trim()
  if (!id || !userId || detailActionPending.value) return
  clearPickedBatch()
  followerError.value = null
  actionErrorKind.value = null
  const token = ++detailActionToken
  detailActionPending.value = true
  try {
    const result = await addFollower(id, userId)
    if (!detailActionHolds(token)) {
      if (result.kind === 'ok') notifyTasksChanged()
      return
    }
    if (result.kind === 'ok') {
      orgMissingFromAction.value = false
      newFollowerId.value = ''
      followersState.value = result.task.followers
      notifyTasksChanged()
      await refreshAfterFollowerWrite(id)
      return
    }
    applyDetailFailure(result, (code) => { followerError.value = code })
  } finally {
    if (token === detailActionToken) detailActionPending.value = false
  }
}

async function onRemoveFollower(userId: string): Promise<void> {
  const id = currentActionTask()
  if (!id || detailActionPending.value) return
  followerError.value = null
  actionErrorKind.value = null
  const token = ++detailActionToken
  detailActionPending.value = true
  try {
    const result = await removeFollower(id, userId)
    if (!detailActionHolds(token)) {
      if (result.kind === 'ok') notifyTasksChanged()
      return
    }
    if (result.kind === 'ok') {
      orgMissingFromAction.value = false
      followersState.value = result.task.followers
      notifyTasksChanged()
      await refreshAfterFollowerWrite(id)
      return
    }
    applyDetailFailure(result, (code) => { followerError.value = code })
  } finally {
    if (token === detailActionToken) detailActionPending.value = false
  }
}

async function onNudge(): Promise<void> {
  const id = currentActionTask()
  if (!id || detailActionPending.value) return
  nudgeNotice.value = ''
  actionErrorKind.value = null
  const token = ++detailActionToken
  detailActionPending.value = true
  try {
    const result = await nudgeTask(id)
    if (!detailActionHolds(token)) return
    if (result.kind === 'ok') {
      nudgeNotice.value = fmt.value.nudged(result.notified)
      return
    }
    const onCode = (code: string): void => { nudgeNotice.value = codeMessage(code, t.value) }
    applyDetailFailure(result, onCode, onCode)
    // Someone finished meanwhile: show who.
    if (result.kind === 'conflict' && (result.code === 'TASK_NOT_OPEN' || result.code === 'NUDGE_NOBODY')) await loadDetail(id)
  } finally {
    if (token === detailActionToken) detailActionPending.value = false
  }
}

async function onLeave(): Promise<void> {
  const id = currentActionTask()
  if (!id || detailActionPending.value) return
  const depart = prepareDeparture()
  followerError.value = null
  actionErrorKind.value = null
  const token = ++detailActionToken
  detailActionPending.value = true
  try {
    const result = await leaveTask(id)
    if (!detailActionHolds(token)) {
      if (result.kind === 'ok') notifyTasksChanged()
      return
    }
    if (result.kind === 'ok') {
      orgMissingFromAction.value = false
      followersState.value = result.task.followers
      notifyTasksChanged()
      await refreshAfterFollowerWrite(id, depart)
      return
    }
    applyDetailFailure(result, (code) => { followerError.value = code })
  } finally {
    if (token === detailActionToken) detailActionPending.value = false
  }
}

function commentCheckMessage(post: CommentPost): string {
  if (post.state === 'partial') return t.value.commentsReadIncomplete
  if (post.state === 'unchecked' && (!post.before || !currentUserId.value)) return t.value.commentCannotVerify
  return t.value.commentsNotUpdated
}

function endCommentComposition(event?: Event): void {
  newCommentComposing.value = false
  // Vue commits the input on compositionend or change. Unmount has no committed text.
  if (event && newCommentBody.value === postedDuringComposition) newCommentBody.value = ''
  postedDuringComposition = null
}

function finishCommentPost(text: string, body: string, comment: Comment): void {
  commentPosts.value.delete(text)
  commentDrafts.value.matched.add(comment.id)
  orgMissingFromAction.value = false
  if (normalizeUserText(comment.body ?? '') !== text) {
    // A replay returns the current body, which may have been edited since the first send.
    commentPosts.value.set(text, { state: 'resend', body })
  } else if (newCommentBody.value === body) {
    if (newCommentComposing.value) postedDuringComposition = body
    else newCommentBody.value = ''
  }
  notifyTasksChanged()
}

function reconcileCommentPosts(id: string, source: 'read' | 'partial' | 'failed' | 'viewer' | 'restore'): void {
  const authorId = currentUserId.value
  for (const [text, post] of commentPosts.value) {
    if (!('before' in post) || post.state === 'sending' || post.state === 'failed') continue
    if (source === 'partial' || source === 'failed') {
      if (post.state !== 'missing') post.state = source === 'partial' ? 'partial' : 'unchecked'
      continue
    }
    if (commentsResult.value.kind !== 'ok' || commentsTruncated.value) continue
    const { before, body } = post
    if (!before || !authorId) {
      post.state = 'unchecked'
      continue
    }
    const match = commentsResult.value.items.find((item) => !before.has(item.id) && !commentDrafts.value.matched.has(item.id) && item.taskId === id
      && !item.deleted && item.authorId === authorId && normalizeUserText(item.body ?? '') === text)
    if (match) finishCommentPost(text, body, match)
    // Only a read that began after the latest send can say the comment is not there.
    else if (source === 'read' && commentsGeneration > post.sentDuring) post.state = 'missing'
  }
}

// The thread can be on screen before the viewer is known. Match it then, before a row can be edited.
watch(currentUserId, (viewer) => {
  if (viewer && taskId.value) reconcileCommentPosts(taskId.value, 'viewer')
})

async function onReloadComments(): Promise<void> {
  const id = currentActionTask()
  if (!id || !needsCommentCheck.value || detailActionPending.value) return
  clearCommentDeleteFailure()
  const token = ++detailActionToken
  detailActionPending.value = true
  try {
    await loadComments(id)
  } finally {
    if (token === detailActionToken) detailActionPending.value = false
  }
}

async function onCreateComment(): Promise<void> {
  const id = currentActionTask()
  if (!id || detailActionPending.value || sendingSameComment.value) return
  clearCommentDeleteFailure()
  const body = newCommentBody.value
  const check = checkCommentBody(body)
  if (check !== 'ok') {
    commentError.value = check
    return
  }
  commentError.value = null
  actionErrorKind.value = null
  // Null only for a blank text, which the check above refuses.
  const text = normalizeUserText(body) ?? body
  const original = commentPosts.value.get(text)
  const retry = original && 'createKey' in original ? original : undefined
  // A later read may already include the first send. Keep the original baseline on retries.
  const before = retry ? retry.before : commentsResult.value.kind === 'ok' && !commentsTruncated.value
    ? new Set(commentsResult.value.items.map((comment) => comment.id)) : null
  const createKey = retry?.createKey ?? randomUuid()
  const drafts = commentDrafts.value
  const post = reactive<CommentPost>({ body, before, state: 'sending', createKey, sentDuring: commentsGeneration })
  drafts.posts.set(text, post)
  const token = ++detailActionToken
  detailActionPending.value = true
  postingCommentBody.value = body
  try {
    const result = await createComment(id, body, createKey).catch(() => ({ kind: 'error' as const, status: 0 }))
    // A malformed success response is reported as an error with a 2xx status.
    const uncertain = result.kind === 'error' && (
      !result.status || (result.status >= 200 && result.status < 300) || result.status >= 500
    )
    const conflict = result.kind === 'conflict' && result.code === 'CREATE_KEY_CONFLICT'
    if (!detailActionHolds(token)) {
      // Settle only the captured attempt. A different visit owns the visible thread and input.
      if (drafts.posts.get(text) === post) {
        if (result.kind === 'ok') {
          drafts.posts.delete(text)
          drafts.matched.add(result.comment.id)
          releaseSettledDrafts(id, drafts)
        } else if (conflict) {
          drafts.posts.set(text, { state: 'resend', body, restore: true })
        } else {
          post.state = uncertain || retry ? 'unchecked' : 'failed'
        }
      }
      if (result.kind === 'ok') notifyTasksChanged()
      return
    }
    if (result.kind === 'ok') {
      // A background read started before this receipt can omit the new comment.
      commentsGeneration += 1
      if (commentsResult.value.kind === 'ok') {
        // A list read that was still out can already hold it, and a retry can return an older comment.
        const { items } = commentsResult.value
        commentsResult.value = {
          kind: 'ok',
          items: items.some((comment) => comment.id === result.comment.id)
            ? items.map((comment) => (comment.id === result.comment.id ? result.comment : comment))
            : [...items, result.comment],
        }
      }
      finishCommentPost(text, body, result.comment)
      if (commentsResult.value.kind !== 'ok') void loadComments(id)
      return
    }
    if (uncertain) {
      post.state = 'unchecked'
      await loadComments(id)
      return
    }
    if (conflict) {
      commentPosts.value.set(text, { state: 'resend', body })
      void loadComments(id)
      return
    }
    if (retry) post.state = 'unchecked'
    else if (newCommentComposing.value || newCommentBody.value !== body) {
      commentPosts.value.set(text, { state: 'refused', body })
    } else commentPosts.value.delete(text)
    applyDetailFailure(result, (code) => { commentError.value = code })
  } finally {
    if (token === detailActionToken) {
      postingCommentBody.value = null
      detailActionPending.value = false
    }
  }
}

function requestCommentEdit(comment: Comment | null): void {
  if (!peopleIdentityHolds() || descriptionLeave.value) return
  if (editCommentDirty.value) {
    commentEditChange.value = { nextId: comment?.id ?? null }
    void focusAfterSwap(() => viewRef.value, 'tasks-description-continue')
    return
  }
  setCommentEditor(comment)
}

function setCommentEditor(comment: Comment | null): void {
  if (comment) {
    clearCommentDeleteFailure()
    confirmingCommentDeleteId.value = null
  }
  commentEditChange.value = null
  editingComment.value = comment
  editingCommentBody.value = comment?.body ?? ''
  editCommentError.value = null
}

// A returned edit can only reopen on an editable row. Otherwise its text stays available to copy.
watch([failedCommentEdits, commentsResult, canCommentTask, currentUserStatus], ([edits, comments]) => {
  if (!edits.length || comments.kind !== 'ok' || editingComment.value || !peopleIdentityHolds()) return
  for (const edit of edits) {
    const row = comments.items.find(item => item.id === edit.commentId)
    if (!row || !canEditOwnComment(row)) continue
    commentDrafts.value.edits.delete(edit)
    if (row.body === edit.body) continue
    setCommentEditor(row)
    editingCommentBody.value = edit.body
    editCommentError.value = 'unsaved'
    break
  }
})

async function onSaveEditComment(commentId: string): Promise<void> {
  const id = currentActionTask()
  if (!id || detailActionPending.value) return
  const body = editingCommentBody.value
  const check = checkCommentBody(body)
  if (check !== 'ok') {
    editCommentError.value = check
    return
  }
  editCommentError.value = null
  actionErrorKind.value = null
  const token = ++detailActionToken
  detailActionPending.value = true
  savingEditBody.value = body
  const drafts = commentDrafts.value
  const edit = reactive({ commentId, body, pending: true })
  drafts.edits.add(edit)
  try {
    const result = await editComment(id, commentId, body).catch(() => ({ kind: 'error' as const, status: 0 }))
    const current = detailActionHolds(token)
    if (result.kind === 'ok' || (current && editingCommentBody.value === body && !editCommentComposing.value)) {
      drafts.edits.delete(edit)
      releaseSettledDrafts(id, drafts)
    } else edit.pending = false
    if (!current) {
      if (result.kind === 'ok') notifyTasksChanged()
      return
    }
    if (result.kind === 'ok') {
      orgMissingFromAction.value = false
      // Text changed while the request was out stays open for another save.
      if (!editCommentComposing.value && editingCommentId.value === commentId && editingCommentBody.value === body) {
        setCommentEditor(null)
      } else if (editingCommentId.value === commentId) {
        editingComment.value = result.comment
      }
      if (commentsResult.value.kind === 'ok') {
        commentsResult.value = {
          kind: 'ok',
          items: commentsResult.value.items.map((c) => (c.id === result.comment.id ? result.comment : c)),
        }
      }
      notifyTasksChanged()
      return
    }
    applyDetailFailure(result, (code) => { editCommentError.value = code })
  } finally {
    if (token === detailActionToken) {
      savingEditBody.value = null
      detailActionPending.value = false
    }
  }
}

async function onDeleteComment(commentId: string): Promise<void> {
  const id = currentActionTask()
  if (!id || detailActionPending.value) return
  commentError.value = null
  actionErrorKind.value = null
  const token = ++detailActionToken
  detailActionPending.value = true
  let settled = false
  try {
    const result = await deleteComment(id, commentId)
    if (!detailActionHolds(token)) {
      if (result.kind === 'ok') notifyTasksChanged()
      return
    }
    if (result.kind === 'ok') {
      orgMissingFromAction.value = false
      confirmingCommentDeleteId.value = null
      if (commentsResult.value.kind === 'ok') {
        commentsResult.value = {
          kind: 'ok',
          items: commentsResult.value.items.map((c) => (c.id === result.comment.id ? result.comment : c)),
        }
      }
      notifyTasksChanged()
      settled = true
      return
    }
    applyDetailFailure(result, (code) => { commentError.value = code })
    failedCommentDelete = token
    settled = true
  } finally {
    if (token === detailActionToken) detailActionPending.value = false
    if (settled) void restoreCommentDeleteFocus(commentId)
  }
}

/** A disabled or removed button drops focus to the page body. Put it back on Confirm after a
 *  refusal, or on the row that now says the comment is deleted, unless the viewer moved it. */
async function restoreCommentDeleteFocus(commentId: string): Promise<void> {
  await nextTick()
  if (document.activeElement !== null && document.activeElement !== document.body) return
  const rows = commentsListRef.value?.querySelectorAll<HTMLElement>('[data-comment-id]') ?? []
  const row = Array.from(rows).find((element) => element.dataset.commentId === commentId)
  const confirm = row?.querySelector<HTMLElement>('[data-testid="tasks-detail-comment-delete-confirm-yes"]')
  ;(confirm ?? row)?.focus()
}

// Focus can move to a different button before the user releases Enter.
function ignoreHeldKey(event: KeyboardEvent): void {
  if (event.repeat) event.preventDefault()
}

// A confirmation must not come back by itself when a lost permission returns. Only an answer that
// says so counts: while the task is read again its permissions are unknown, not lost.
watch(detailResult, (state) => {
  if (state.kind === 'ok' && state.task.canComment === false) confirmingCommentDeleteId.value = null
})

/** The action whose answer refused a comment delete. The message it left is cleared only while no
 *  later action, and no refused post, has replaced it. */
let failedCommentDelete = -1

function clearCommentDeleteFailure(): void {
  if (failedCommentDelete !== detailActionToken) return
  failedCommentDelete = -1
  commentError.value = null
  actionErrorKind.value = null
}

function openCommentDeleteConfirm(commentId: string): void {
  clearCommentDeleteFailure()
  confirmingCommentDeleteId.value = commentId
  void focusAfterSwap(() => commentsListRef.value, 'tasks-detail-comment-delete-confirm-yes', { attr: 'data-comment-id', value: commentId })
}

function cancelCommentDeleteConfirm(commentId: string): void {
  clearCommentDeleteFailure()
  confirmingCommentDeleteId.value = null
  void focusAfterSwap(() => commentsListRef.value, 'tasks-detail-comment-delete', { attr: 'data-comment-id', value: commentId })
}

function onDeleteClick(): void {
  confirmedTask = taskFingerprint()
  deleteConfirmVisible.value = true
  deleteError.value = null
  void focusAfterSwap(() => deleteTaskRef.value, 'tasks-detail-delete-confirm-yes')
}

function onDeleteCancel(): void {
  deleteConfirmVisible.value = false
  deleteError.value = null
  void focusAfterSwap(() => deleteTaskRef.value, 'tasks-detail-delete')
}

// Notify before navigating because a route change invalidates the action token.
async function onDeleteConfirm(): Promise<void> {
  const id = currentActionTask()
  if (!id || detailActionPending.value) return
  const depart = prepareDeparture()
  deleteError.value = null
  actionErrorKind.value = null
  const token = ++detailActionToken
  detailActionPending.value = true
  try {
    const result = await deleteTask(id)
    if (!detailActionHolds(token)) {
      if (result.kind === 'ok') notifyTasksChanged()
      return
    }
    if (result.kind === 'ok') {
      orgMissingFromAction.value = false
      deleteConfirmVisible.value = false
      detailGeneration += 1
      detailResult.value = { kind: 'not_found' }
      notifyTasksChanged()
      await depart()
      return
    }
    applyDetailFailure(result, undefined, (code) => { deleteError.value = code })
  } finally {
    if (token === detailActionToken) detailActionPending.value = false
  }
}

// ---------------------------------------------------------------------------------------------
// M4 FE-4 (design §4.3, §7.2, §7.3): the editor (`PATCH /api/tasks/:id`) and the lists section.
//
// Both child components are stateless (`[fe-15]`): the detail block is re-created on every
// `loadDetail` (it first sets `loading`), so the draft, the editor's phase and errors, and the
// "my lists" read live here. Every write below runs on the shared `detailActionToken` /
// `detailActionPending` — one action at a time across the whole detail page, M3's included — and
// a result that lands after a route edge only does its side effects.
// ---------------------------------------------------------------------------------------------

/** The editor state: `EditorState` plus the canonical values the draft was taken from (`base`,
 *  what `rebaseDraftWithReminderStatus` and `dirty` compare against) and a `form` slot for a code that names no
 *  field. */
interface DetailEditorState extends EditorState {
  fieldErrors: Partial<Record<EditorErrorSlot, string>>
  base: TaskDraft | null
  saveUnknown: boolean
  /** A reload replaced an explicit keep of the previous reminder. Cleared on discard, a new task, save, a clean draft, or a fresh reminder choice. */
  reminderReloaded: boolean
}

function createDetailEditorState(): DetailEditorState {
  return { ...createEditorState(), base: null, reminderReloaded: false, saveUnknown: false }
}

const detailEditor = ref<InstanceType<typeof TaskDetailEditor> | null>(null)
const editorState = ref<DetailEditorState>(createDetailEditorState())
const unavailableDraft = computed(() => {
  const state = editorState.value
  return state.dirty && detailResult.value.kind !== 'ok' ? state.draft : null
})
type DraftPrompt = { origin: HTMLElement | null } & ({ resolve: (leave: boolean) => void } | { write: () => void })
const descriptionLeave = shallowRef<DraftPrompt | null>(null)
// Unfinished dates live in the picker until it can emit a valid value.
const editorUnsaved = computed(() => editorState.value.dirty || !!detailEditor.value?.entryInvalid)
const hasUnsavedChanges = computed(() => editorUnsaved.value || commentDirty.value || batchPending.value)
let historyDelta = 0

function confirmDraftLoss(write: () => void, userId?: string): void {
  if (!currentActionTask() || detailActionPending.value || descriptionLeave.value) return
  if (!hasUnsavedChanges.value || (userId !== undefined && !mayBeViewer(userId))) return write()
  commentEditChange.value = null
  const origin = document.activeElement
  descriptionLeave.value = { write, origin: origin instanceof HTMLElement ? origin : null }
}

// A fresh read can change what the user would need to confirm, even for the same task.
watch(descriptionLeave, (prompt, _previous, onCleanup) => {
  if (!prompt || !('write' in prompt)) return
  const cancel = () => { descriptionLeave.value = null }
  const stopSession = onTodoSessionChange(cancel)
  const stopChanges = watch(
    [detailResult, detailActionPending, followersState, currentUserStatus, editorState, newCommentBody, editingCommentBody],
    cancel, { deep: true, flush: 'sync' },
  )
  onCleanup(() => {
    stopSession()
    stopChanges()
  })
}, { flush: 'sync' })

function prepareDeparture(): () => Promise<void> {
  const draft = editorState.value.draft
  const comment = newCommentBody.value
  const edit = editingCommentBody.value
  const unfinished = detailEditor.value?.entryInvalid
  return async () => {
    // The comment fields stay editable while the write is in flight.
    if (editorState.value.draft === draft) editorState.value = createDetailEditorState()
    if (newCommentBody.value === comment) newCommentBody.value = ''
    if (editingCommentBody.value === edit) setCommentEditor(null)
    commentPosts.value.clear()
    if (unfinished) detailEditor.value?.resetEntries()
    await nextTick()
    if (hasUnsavedChanges.value || newCommentBody.value) return
    await router.push(backPath.value)
  }
}

function discardChanges(): void {
  if (!peopleIdentityHolds()) return
  const pending = descriptionLeave.value
  if (pending) {
    // Resolve the prompt first. Clearing the last invalid field cancels a pending navigation.
    settleDescriptionLeave(true)
    if ('resolve' in pending) addingBatch.value = null
    // A write may fail. Until it succeeds the edits stay, and so does the half-typed date that blocks saving them.
    if ('write' in pending) pending.write()
    else if (detailEditor.value?.entryInvalid) detailEditor.value.resetEntries()
    return
  }
  const change = commentEditChange.value
  if (!change) return
  const previousId = editingCommentId.value
  const next = commentsResult.value.kind === 'ok'
    ? commentsResult.value.items.find((comment) => comment.id === change.nextId) : undefined
  setCommentEditor(next && canEditOwnComment(next) ? next : null)
  if (editingCommentId.value) void focusAfterSwap(() => commentsListRef.value, 'tasks-detail-comment-edit-input')
  else if (previousId) void focusAfterSwap(() => commentsListRef.value, 'tasks-detail-comment-edit', { attr: 'data-comment-id', value: previousId })
}

function settleDescriptionLeave(leave: boolean): void {
  const pending = descriptionLeave.value
  if (!pending) return
  descriptionLeave.value = null
  addingBatch.value?.resume?.()
  // Superseding a navigation must never approve a write.
  if ('write' in pending) return
  finishNavigation(leave, pending.resolve)
}

function finishNavigation(leave: boolean, resolve: (leave: boolean) => void): void {
  const history = router.options.history
  if (!leave && historyDelta && history.location !== route.fullPath) {
    // Restore the whole move at once. The return navigation supersedes the guard,
    // so Vue Router must not also undo the last Back on its own.
    const stop = history.listen(() => {
      stop()
      resolve(true)
    })
    router.go(-historyDelta)
    return
  }
  resolve(leave)
}

async function continueDescription(event?: KeyboardEvent): Promise<void> {
  if (event && isInputMethodKey(event)) return
  event?.preventDefault()
  event?.stopPropagation()
  if (!peopleIdentityHolds()) return
  if (commentEditChange.value) {
    commentEditChange.value = null
    void focusAfterSwap(() => commentsListRef.value, 'tasks-detail-comment-edit-input')
    return
  }
  const pending = descriptionLeave.value
  if (!pending) return
  const { origin } = pending
  if ('resolve' in pending) keepTaskListOrigin(route.fullPath)
  settleDescriptionLeave(false)
  if ('write' in pending) await nextTick()
  if (origin?.isConnected && origin !== document.body) origin.focus()
  else detailHeadingRef.value?.focus()
}

function warnBeforeUnload(event: BeforeUnloadEvent): void {
  // A 401 clears the session immediately before redirecting the browser.
  if (readDispatchIdentity() !== peopleIdentity) return
  event.preventDefault()
  event.returnValue = true
}

watch(hasUnsavedChanges, (changed, _previous, onCleanup) => {
  if (!changed) {
    if (descriptionLeave.value && 'resolve' in descriptionLeave.value) keepTaskListOrigin(route.fullPath)
    settleDescriptionLeave(false)
    return
  }
  historyDelta = 0
  window.addEventListener('beforeunload', warnBeforeUnload)
  onCleanup(() => window.removeEventListener('beforeunload', warnBeforeUnload))
}, { flush: 'sync' })

const batchLeaves = new WeakMap<RouteLocationNormalized, number>()
let historyReader: number | undefined
if (route?.matched?.length) {
  // Back between task ids skips the leave guard. A second Back can supersede the first.
  const history = router.options.history
  onBeforeUnmount(history.listen((_to, from, { delta }) => {
    historyDelta = from === route.fullPath ? delta : historyDelta + delta
    historyReader = batchPending.value ? peopleIdentitySwitches : undefined
  }))
  const rememberBatch = (to: RouteLocationNormalized) => {
    if (batchPending.value && !batchLeaves.has(to)) batchLeaves.set(to, peopleIdentitySwitches)
  }
  onBeforeRouteLeave(rememberBatch)
  // Switching task ids reuses the route and skips the leave guard.
  watch(batchPending, (pending, _previous, onCleanup) => {
    if (pending) onCleanup(router.beforeEach(rememberBatch))
  }, { flush: 'sync' })
  // The last add can clear hasUnsavedChanges while an earlier guard is waiting.
  onBeforeUnmount(router.beforeResolve(checkTaskLeave))
}

// Run after the app's session check, including when the same view opens another task.
function checkTaskLeave(to: RouteLocationNormalized, from: RouteLocationNormalized) {
  const origin = descriptionLeave.value?.origin ?? document.activeElement
  // Let the router cancel the old guard without moving the address back.
  settleDescriptionLeave(true)
  if (to.path === '/login' || to.path === '/force-password-change' || to.meta.requiresGuest) return
  if (to.matched[to.matched.length - 1] === from.matched[from.matched.length - 1] && to.params.id === from.params.id) return
  const reader = batchLeaves.get(to) ?? (router.options.history.location === to.fullPath ? historyReader : undefined)
  if (reader !== undefined && (!peopleIdentityHolds() || reader !== peopleIdentitySwitches || stoppedBatch.value)) {
    keepTaskListOrigin(route.fullPath)
    return new Promise<boolean>(resolve => finishNavigation(false, resolve))
  }
  if (!hasUnsavedChanges.value || !peopleIdentityHolds()) return
  commentEditChange.value = null
  return new Promise<boolean>((resolve) => {
    descriptionLeave.value = { resolve, origin: origin instanceof HTMLElement ? origin : null }
  })
}

const leavePromptSelector = '[data-testid="tasks-description-leave"]'
watch(() => descriptionLeave.value && editorState.value.phase === 'pending', (saving, wasSaving) => {
  if (saving === null || (wasSaving && !document.activeElement?.closest(leavePromptSelector))) return
  void focusAfterSwap(
    () => wasSaving && document.activeElement !== document.body ? null : viewRef.value,
    saving ? 'tasks-description-saving' : 'tasks-description-continue',
  )
})

// The editor needs a backend with `PATCH /api/tasks/:id`. That route and the detail's four S4 keys
// come from the same PR-3a slice, so the S4 group (read through `description`, as the read-only
// rows read it) says the route is there; main's M3 backend sends `version` too, but neither the S4
// keys nor the route. `version` is what the request sends back as `expectedVersion`.
const editorAvailable = computed(() => {
  const state = detailResult.value
  return canEditTask.value && state.kind === 'ok' && state.task.description !== undefined && state.task.version !== undefined
})

// Synchronous, so the update lands in the same step as the assignment `loadDetail` makes — before
// any code after an `await loadDetail(...)` runs — and the editor's own handlers below see the
// state this produced.
// - a clean draft (or none yet) takes the reloaded values;
// - a dirty draft is carried across (`rebaseDraftWithReminderStatus`, `[fe-19]`); after the editor's own 409 reload
//   the phase becomes `conflict`, after any other reload the viewer is told the server changed;
// - `pending` / `reloading` are the editor's own phases; the PATCH-ok path resets the state to a
//   clean one before it reloads, so that reload just re-initializes the draft.
watch(
  detailResult,
  (next) => {
    if (next.kind !== 'ok') return
    const state = editorState.value
    const fresh = initDraft(next.task)
    if (state.draft === null || state.base === null || !state.dirty) {
      editorState.value = {
        ...state,
        draft: fresh,
        base: fresh,
        dirty: false,
        serverUpdated: false,
        phase: state.phase === 'reloading' ? 'conflict' : state.phase,
        reminderReloaded: false,
      }
      return
    }
    const { draft, reminderSuperseded } = rebaseDraftWithReminderStatus(state.base, state.draft, fresh)
    const dirty = buildTaskPatch(next.task, draft) !== null
    // The note stays across later reloads until the draft is clean or the viewer chooses again.
    const reminderReloaded = dirty && (reminderSuperseded || state.reminderReloaded)
    if (state.phase === 'reloading') {
      editorState.value = { ...state, draft, base: fresh, dirty, phase: 'conflict', serverUpdated: false, reminderReloaded }
      return
    }
    // A subtask action does not write this task, so its reload is news only if something here changed.
    const unchanged = childReload && JSON.stringify(state.base) === JSON.stringify(fresh)
    editorState.value = { ...state, draft, base: fresh, dirty, serverUpdated: unchanged ? state.serverUpdated : dirty, reminderReloaded }
  },
  { flush: 'sync' },
)

function onEditorDraftUpdate(next: TaskDraft): void {
  const state = editorState.value
  if (state.base === null) return
  const dirty = buildTaskPatch(state.base, next) !== null
  editorState.value = {
    ...state,
    draft: next,
    dirty,
    fieldErrors: {},
    reminderReloaded: state.reminderReloaded && dirty && !next.remindTouched,
  }
}

/** "Discard my changes": the draft goes back to the task's current values. */
function onEditorDiscard(): void {
  const state = detailResult.value
  if (state.kind !== 'ok' || detailActionPending.value || !peopleIdentityHolds()) return
  const fresh = initDraft(state.task)
  editorState.value = { ...createDetailEditorState(), draft: fresh, base: fresh }
}

const DATE_PATCH_KEYS = ['dueDate', 'dueTime', 'startDate', 'startTime', 'timeZone'] as const
const DATE_ONLY_PATCH_KEYS = ['dueDate', 'dueTime', 'startDate', 'startTime'] as const

// RULED(2026-10-07): [R16] — the badge counts by due date and zone, so a PATCH touching
// either is the only one that notifies it.
const BADGE_PATCH_KEYS = ['dueDate', 'dueTime', 'timeZone'] as const

/** The pre-checks, in the server's order — title, description, dates, reminder — each on the
 *  keys the patch carries (the date rules read the whole draft: it is the intended end state).
 *  The first code found and the field it renders next to; `null` when all pass. */
function precheckTaskPatch(patch: TaskPatch, draft: TaskDraft): { slot: EditorErrorSlot; code: string } | null {
  if (patch.title !== undefined) {
    const code = checkTaskTitle(patch.title)
    if (code !== 'ok') return { slot: 'title', code }
  }
  if (patch.description !== undefined) {
    const code = checkTaskDescription(patch.description)
    if (code !== 'ok') return { slot: 'description', code }
  }
  if (DATE_PATCH_KEYS.some((key) => key in patch)) {
    const check = checkTaskDates(draft)
    if (!check.ok) return { slot: check.field, code: check.code }
  }
  if ('remindAt' in patch) {
    const code = checkRemindAt(patch.remindAt ?? null)
    if (code !== 'ok') return { slot: 'remindAt', code }
  }
  return null
}

/** Where a 422 code of `PATCH /api/tasks/:id` renders. `INVALID_DATE` names no field: it goes
 *  next to the first date / time key the request carried (the due date when it carried none — a
 *  zone change re-computes the due instant). A code outside the contract goes next to the submit
 *  button. */
function editorSlotForCode(code: string, patch: TaskPatch): EditorErrorSlot {
  switch (code) {
    case 'INVALID_TITLE':
      return 'title'
    case 'INVALID_DESCRIPTION':
      return 'description'
    case 'INVALID_TIME_ZONE':
    case 'TIME_ZONE_REQUIRED':
      return 'timeZone'
    case 'INVALID_REMIND_AT':
      return 'remindAt'
    case 'INVALID_DATE':
      return DATE_ONLY_PATCH_KEYS.find((key) => key in patch) ?? 'dueDate'
    default:
      return 'form'
  }
}

function setEditorError(slot: EditorErrorSlot, code: string): void {
  editorState.value = { ...editorState.value, fieldErrors: { [slot]: code } }
}

async function revealEditorFailure(revision: number): Promise<void> {
  editorPanel.expanded = true
  // Loading the last activity page can remove the user's button and leave focus on the body.
  const focused = document.activeElement
  const canFocus = focused === document.body
    ? revision === focusRevision
    : focused?.closest(`#tasks-detail-editor, [aria-controls="tasks-detail-editor"], ${leavePromptSelector}`)
  if (!canFocus) return
  const state = editorState.value
  const beforeRender = focusRevision
  await nextTick()
  if (state !== editorState.value || editorPanel.collapsed || beforeRender !== focusRevision) return
  detailEditor.value?.focusError()
}

// RULED(2026-10-07): [R03] — the edit is one `PATCH /api/tasks/:id` under `expectedVersion`;
// a 409 reloads the task, keeps the draft and asks the viewer to review it.
/**
 * Submit (design §4.3, §7.3). The request carries `expectedVersion` = the `version` of the detail
 * on screen — after a 409 that is the RELOADED detail's, never the 409 body's `currentVersion`
 * (that one only goes into the message). Outcomes:
 *   - ok: the editor resets, the task reloads, and the badge hears about it when the patch
 *     touched the due date, its time or the zone;
 *   - 409 `VERSION_CONFLICT`: phase `reloading`, reload, then `conflict` with the draft carried
 *     over (the `detailResult` watch above);
 *   - 422 `INVALID_VERSION`: the page banner; any other 422 / 409 code: next to its field, the
 *     draft kept; anything else: the shared detail failure handling.
 */
async function onPatchTask(patch: TaskPatch): Promise<void> {
  const id = currentActionTask()
  if (!id || detailActionPending.value) return
  const detail = detailResult.value
  const state = editorState.value
  if (!editorAvailable.value || detail.kind !== 'ok' || detail.task.version === undefined || state.draft === null) return
  const revision = focusRevision
  const failed = precheckTaskPatch(patch, state.draft)
  if (failed) {
    setEditorError(failed.slot, failed.code)
    void revealEditorFailure(revision)
    return
  }
  const touchesBadge = BADGE_PATCH_KEYS.some((key) => key in patch)
  savedReminderMissed.value = false
  editorState.value = { ...state, phase: 'pending', saveUnknown: false, conflictVersion: null, fieldErrors: {}, serverUpdated: false }
  actionErrorKind.value = null
  const token = ++detailActionToken
  detailActionPending.value = true
  try {
    const result = await patchTask(id, { expectedVersion: detail.task.version, ...patch })
    if (!detailActionHolds(token)) {
      if (result.kind === 'ok' && touchesBadge) notifyTasksChanged()
      return
    }
    if (result.kind === 'ok') {
      orgMissingFromAction.value = false
      if (!commentDirty.value) settleDescriptionLeave(true)
      editorState.value = createDetailEditorState()
      savedReminderMissed.value = result.reminderMissed === true
      // The save may report a new version before the next read sees it.
      if (result.version !== detail.task.version) confirmedTask = ''
      if (touchesBadge) notifyTasksChanged()
      await loadDetail(id)
      return
    }
    if (result.kind === 'conflict' && result.code === 'VERSION_CONFLICT') {
      editorState.value = { ...editorState.value, phase: 'reloading', conflictVersion: result.currentVersion ?? null }
      // Keep the comment field mounted if the viewer has moved on during the save.
      await loadDetail(id, undefined, true)
      // A reload that landed moved the phase on already (the `detailResult` watch). A failed one
      // leaves the detail's own error state on screen, and the phase still ends here. A route edge
      // during the reload reset the editor to `idle`, which this leaves alone.
      if (!detailActionHolds(token)) return
      if (editorState.value.phase === 'reloading') editorState.value = { ...editorState.value, phase: 'conflict' }
      void revealEditorFailure(revision)
      return
    }
    const saveUnknown = result.kind === 'error' && (!result.status || (result.status >= 200 && result.status < 300) || result.status >= 500)
    editorState.value = { ...editorState.value, phase: 'idle', saveUnknown }
    const onCode = (code: string): void => {
      if (code === 'INVALID_VERSION') actionErrorKind.value = 'invalid_version'
      else setEditorError(editorSlotForCode(code, patch), code)
    }
    applyDetailFailure(result, onCode, onCode)
    void revealEditorFailure(revision)
  } finally {
    if (token === detailActionToken) detailActionPending.value = false
  }
}

// The "my lists" read: every page of the viewer's lists, archived included, so the lists section
// can name the lists holding the task and offer the ones it can be added to. Own generation.
const myListsResult = ref<MyListsState>({ kind: 'loading' })
let myListsGeneration = 0
const listsError = ref<DetailListsError | null>(null)

async function loadMyLists(): Promise<void> {
  if (!peopleIdentityHolds()) return
  const mine = ++myListsGeneration
  myListsResult.value = { kind: 'loading' }
  const result = await listAllTaskLists({ includeArchived: true }, { isSuperseded: () => mine !== myListsGeneration || !peopleIdentityHolds() })
  if (mine !== myListsGeneration || !peopleIdentityHolds()) return
  // Any failure (the degraded `org_missing` body included) only leaves the names unknown: the
  // section still lists the ids; it never takes over the detail page.
  myListsResult.value = result.kind === 'ok'
    ? { kind: 'ok', items: result.items, complete: result.items.length >= result.total }
    : { kind: 'unavailable' }
}

// M4 FE-5 (design §4.3): a list write elsewhere (the lists bus) re-reads "my lists" — on the detail
// page only, the one place they are shown; entering a detail page reads them anyway (`[fe-23]`:
// only while the context is ready). Subscribed in setup, before anything awaits, so an early
// unmount can never leave a listener behind.
const unsubscribeLists = onListsChanged(() => {
  if (contextState.value?.state === 'ready' && taskId.value) void loadMyLists()
})

// The names' identity (see `peopleIdentityHolds`): checked on a session switch in this tab and on a
// storage change from another tab, which this tab is not otherwise told about.
const stopPeopleSessionSwitch = onAuthSessionSwitch(() => { peopleIdentityHolds() })
const onPeopleStorage = () => { peopleIdentityHolds() }
if (typeof window !== 'undefined') window.addEventListener('storage', onPeopleStorage)

onBeforeUnmount(() => {
  disposed = true
  keepCommentDrafts()
  settleDescriptionLeave(false)
  cancelPickerFocus()
  ordinaryCreateAttempt.reset()
  listGeneration += 1
  memberPeople.dispose()
  unsubscribeLists()
  stopPeopleSessionSwitch()
  if (typeof window !== 'undefined') window.removeEventListener('storage', onPeopleStorage)
  clearSearchTimer()
})

/** The lists sidebar's read or create, or a grouping-board write, reported no org selected: the
 *  list page shows the same guidance block as its own list read does. */
function onListsOrgMissing(): void {
  orgMissingFromAction.value = true
}

function onPersonalBoardForbidden(): void {
  listGeneration += 1
  refreshingList.value = false
  loadingMore.value = false
  listResult.value = failedListState({ kind: 'forbidden' })
}

// RULED(2026-10-07): [own-25] (PR-3a, R12 (a1)) — adding needs a direct role on the task; the 404
// folds that with "no such list" and "not in this org", and the inline copy reads it that way
// (`[fe-02]`).
/** Add the task to one of my lists (design §4.3). ok reloads the detail (its `listIds`); the
 *  badge does not count lists, so nothing is notified, late or not. */
async function onAddTaskToList(listId: string): Promise<void> {
  const id = currentActionTask()
  if (!id || detailActionPending.value) return
  listsError.value = null
  actionErrorKind.value = null
  const token = ++detailActionToken
  detailActionPending.value = true
  try {
    const result = await addTaskToList(listId, id)
    if (!detailActionHolds(token)) return
    if (result.kind === 'ok') {
      orgMissingFromAction.value = false
      await loadDetail(id)
      return
    }
    if (result.kind === 'not_found') {
      listsError.value = { kind: 'add_not_found' }
      return
    }
    const onCode = (code: string): void => {
      listsError.value = { kind: 'code', code }
    }
    applyDetailFailure(result, onCode, onCode)
  } finally {
    if (token === detailActionToken) detailActionPending.value = false
  }
}

/** Remove the task from a list (design §4.3), after the section's inline confirmation. ok
 *  reloads the detail; a 404 takes the page banner. */
async function onRemoveTaskFromList(listId: string): Promise<void> {
  const id = currentActionTask()
  if (!id || detailActionPending.value) return
  listsError.value = null
  actionErrorKind.value = null
  const token = ++detailActionToken
  detailActionPending.value = true
  try {
    const result = await removeTaskFromList(listId, id)
    if (!detailActionHolds(token)) return
    if (result.kind === 'ok') {
      orgMissingFromAction.value = false
      await loadDetail(id)
      return
    }
    const onCode = (code: string): void => {
      listsError.value = { kind: 'code', code }
    }
    applyDetailFailure(result, onCode, onCode)
  } finally {
    if (token === detailActionToken) detailActionPending.value = false
  }
}

// Vue Router reuses this component instance across `/tasks` <-> `/tasks/:id` navigations (both
// resolve to the same file), so `onMounted` alone would miss a same-instance transition. This
// fires on every edge: list -> detail and detail -> detail load the new id's detail; detail -> list
// reloads the list. Also clears any action-error state left over from whatever the viewer was
// looking at before — it belongs to that stale id, not the one now showing.
function resetPageState(): void {
  editorPanel.expanded = false
  listsPanel.expanded = false
  filtersPanel.expanded = false
  optionsPanel.expanded = false
  completeConfirm.value = null
  settleDescriptionLeave(false)
  pendingPrefill.value = null
  if (untouchedPrefill) {
    newTitle.value = ''
    newCompletionMode.value = emptyCreateMode
  }
  cancelPickerFocus()
  createPeoplePickerOpen.value = false
  // A half-typed date is gone with its field; the one it was replacing must not come back unasked.
  if (createDueDateInvalid.value) newDueDate.value = ''
  if (createDueInvalid.value) newDueTime.value = ''
  resetCreateDueControls()
  actionErrorKind.value = null
  // A navigation away invalidates whatever detail action was in flight for the PREVIOUS id — bump
  // the token so that request's own `finally` (see `onDetailComplete`/`onDetailReopen`) can no
  // longer be the one that clears `detailActionPending`, and unblock the buttons on wherever the
  // viewer just navigated to (there is no still-in-flight request FOR that page yet).
  detailActionToken += 1
  detailActionPending.value = false
  addingBatch.value = null
  childConfirm.value = null
  childMessage.value = null
  childRefreshFailed.value = null
  // Same idea for the LIST page's own row actions / create form (see `listPageToken` above) — any
  // route change away from (or between) `/tasks/:id` routes also means "the list" is no longer
  // what's showing, so a list action still in flight from before this navigation must be treated
  // as stale too.
  listPageToken += 1
  createdHidden.value = null
  missedReminderId.value = null
  savedReminderMissed.value = false
  nudgeNotice.value = ''
  // Text still waiting on the debounce is taken as typed: no read now (the viewer left the list), and
  // the list this route edge or the way back loads reads under what the box shows.
  clearSearchTimer()
  const search = taskSearchTerm(searchInput.value)
  if (search !== activeSearch.value) loadedPages = 1
  activeSearch.value = search
  // A list READ still in flight from before this navigation is stale too: bump the generation so
  // its late result (including a late org_missing) cannot paint over the page now showing.
  listGeneration += 1
  detailGeneration += 1
  commentsGeneration += 1
  // M3: every section's per-task local state belongs to whichever id was showing before this
  // navigation — reset it here, the same reasoning as `actionErrorKind` above. `followersState`
  // resets to `null` ("never learned it yet") rather than `[]`: the new id's follower list is
  // genuinely unknown until an add/remove/leave response on THAT task confirms it, distinct from
  // a task that really has zero followers. `commentsResult` resets to `loading` for the same
  // reason `detailResult` does — `loadComments` (via `enterDetail` below) also does this itself
  // at its own start, so this is a defensive reset for the "navigated away from a detail page
  // entirely" edge (list route, where nothing calls `loadComments` again) that `enterDetail`
  // alone would not reach.
  parentInput.value = ''
  parentError.value = null
  newAssigneeId.value = ''
  membershipConfirm.value = null
  membershipNotice.value = null
  stoppedBatch.value = null
  membershipError.value = null
  followersState.value = null
  newFollowerId.value = ''
  followerError.value = null
  closePicker()
  addAssigneeByIdOpen.value = false
  addFollowerByIdOpen.value = false
  parentPickerOpen.value = false
  setParentByIdOpen.value = false
  taskPeople.value = null
  taskPeopleGeneration += 1
  taskPeopleReady.value = false
  authorScope = undefined
  newCommentBody.value = ''
  postingCommentBody.value = null
  savingEditBody.value = null
  commentDrafts.value = emptyCommentDrafts()
  commentError.value = null
  setCommentEditor(null)
  confirmingCommentDeleteId.value = null
  commentsResult.value = { kind: 'loading' }
  commentsTruncated.value = false
  deleteConfirmVisible.value = false
  deleteError.value = null
  reopenAllConfirmVisible.value = false
  // M4: the editor's draft, phase and errors, the "my lists" read and the lists section's inline
  // error belong to the task that was showing (design §7.3: a route edge returns to idle).
  editorState.value = createDetailEditorState()
  myListsGeneration += 1
  myListsResult.value = { kind: 'loading' }
  listsError.value = null
}

watch(taskId, (id) => {
  if (contextState.value?.state !== 'ready' || !peopleIdentityHolds()) return
  keepCommentDrafts()
  resetPageState()
  if (id) {
    void enterDetail(id)
  } else {
    void loadList(loadedPages)
  }
})

async function loadPageForReader(): Promise<void> {
  const reader = peopleIdentitySwitches
  const context = await loadTasksContext()
  if (reader !== peopleIdentitySwitches || !peopleIdentityHolds()) return
  contextState.value = context
  if (context.state !== 'ready') return
  void ensureCurrentUser()
  if (taskId.value) {
    await enterDetail(taskId.value)
  } else {
    await loadList()
  }
}

onMounted(loadPageForReader)
</script>

<style scoped>
.tasks-view__child,
.tasks-view__child-confirm,
.tasks-view__complete-confirm {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  overflow-wrap: anywhere;
}

.tasks-view__member-pick,
.tasks-view__parent-pick {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin: 8px 0;
}

.tasks-view__link-button {
  border: none;
  background: none;
  padding: 0;
  color: var(--ms-color-primary, #409eff);
  cursor: pointer;
}

.tasks-view__detail-creator,
.tasks-view__person {
  display: inline-flex;
  align-items: center;
  height: 1.5em;
  white-space: nowrap;
}

.tasks-view__person {
  width: min(16rem, 100%);
  min-width: 0;
  align-self: center;
  vertical-align: middle;
}

.tasks-view__person-name {
  line-height: 1.5;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tasks-view__person-inactive {
  margin-left: 4px;
  font-size: 12px;
  color: #909399;
}

.tasks-view__person-no-access {
  margin-left: 4px;
  font-size: 12px;
  color: #b26b00;
}

.tasks-view {
  padding: 24px;
}

.tasks-view__header h1 {
  margin: 0 0 8px;
}

.tasks-view__message {
  color: var(--el-text-color-secondary, #666);
}

.tasks-view__batch {
  margin-block: 12px;
  padding: 8px 12px;
  border-inline-start: 3px solid var(--el-color-warning, #e6a23c);
  overflow-wrap: anywhere;
}

.tasks-view__batch button {
  margin: 8px 8px 0 0;
}

#tasks-detail-membership-prompt {
  flex-basis: 100%;
  min-height: 2lh;
  overflow-wrap: anywhere;
}

.tasks-view__note {
  margin: 4px 0;
  font-size: 0.9em;
  color: var(--el-text-color-secondary, #666);
}

/* A confirmation, not a helper line: normal text size and colour, unlike .tasks-view__note. */
.tasks-view__created-hidden {
  margin: 4px 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.tasks-view__create-due {
  display: inline-flex;
  align-items: flex-start;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
}

.tasks-view__create-due :deep(.ms-date),
.tasks-view__create-due :deep(.ms-time-picker) {
  max-width: 100%;
}

.tasks-view__create-due :deep(.ms-date__error),
.tasks-view__create-due :deep(.ms-time-picker__error) {
  max-width: 14rem;
  overflow-wrap: anywhere;
}

.tasks-view__detail {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.tasks-view__detail-assignees {
  list-style: none;
  margin: 0;
  padding: 0;
}

.tasks-view__detail-assignee {
  display: flex;
  gap: 12px;
  padding: 4px 0;
}

.tasks-view__detail-description {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.tasks-view__comment {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 8px;
  padding: 4px 0;
}

.tasks-view__comment-body {
  flex: 1 0 100%;
  min-width: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.tasks-view__columns {
  display: grid;
  grid-template-columns: minmax(200px, 240px) minmax(0, 1fr);
  gap: 24px;
  align-items: start;
}

.tasks-view__panel:not([hidden]) {
  display: contents;
}

@media (max-width: 720px) {
  .tasks-view__columns {
    grid-template-columns: minmax(0, 1fr);
  }
}

.tasks-view__switcher {
  display: flex;
  gap: 8px;
  margin: 12px 0;
}

.tasks-view__search {
  margin: 12px 0;
}

.tasks-view__search-input {
  box-sizing: border-box;
  width: 100%;
  max-width: 320px;
}

.tasks-view__create {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 16px;
}

.tasks-view__create-from {
  align-self: flex-start;
}

.tasks-view__prefill {
  display: flex;
  flex-wrap: wrap;
  flex-basis: 100%;
  min-width: 0;
  gap: 8px;
}

.tasks-view__prefill button {
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
}

.tasks-view__create-assignees {
  flex-basis: 100%;
  min-width: 0;
  margin: 0;
  border: 1px solid var(--el-border-color-lighter, #eee);
}

.tasks-view__create-people {
  list-style: none;
  padding: 0;
}

.tasks-view__create-people li {
  display: flex;
  align-items: center;
  gap: 8px;
  overflow-wrap: anywhere;
}

.tasks-view__list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.tasks-view__item {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 0;
  border-bottom: 1px solid var(--el-border-color-lighter, #eee);
}

.tasks-view__list-query {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 16px;
  margin: 12px 0 0;
}

.tasks-view__list-choice {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
}

.tasks-view__list-choice select {
  min-width: 0;
  max-width: 100%;
}

.tasks-view__group-by,
.tasks-view__group-heading {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 0;
}

.tasks-view__group-title {
  font-size: 1em;
  margin: 0;
}

/* Up to 960px. Above that width none of these rules apply.
   - Long words in block text (titles, descriptions, comment bodies) break instead of widening the
     page; `break-word` leaves min-content sizes alone, so labels in flex rows keep their words.
   - The view switcher, the status switcher and the create form wrap, and the create controls,
     the detail's completion-mode select and its comment textareas are capped at their container.
   - The home's main column (beside the lists sidebar above 720px) is too narrow for a long title
     plus status, due date and action on one line, so the task rows wrap: the title starts at 10em
     and grows up to its own width, and whatever does not fit after it moves to the next line, so
     the status, due date and action keep their own widths instead of being squeezed. The same rule
     keeps the title on the drag handle's line in the assigned view's group boards. Titles and
     assignee ids may break anywhere. */
@media (max-width: 960px) {
  .tasks-view {
    overflow-wrap: break-word;
  }

  .tasks-view__detail-assignee-id {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .tasks-view__switcher,
  .tasks-view__create {
    flex-wrap: wrap;
  }

  .tasks-view__create select,
  .tasks-view__create input,
  .tasks-view__completion-mode-switch select,
  .tasks-view__detail textarea {
    max-width: 100%;
  }

  .tasks-view__item {
    flex-wrap: wrap;
  }

  .tasks-view__item-status {
    min-width: 0;
    max-width: 100%;
    overflow-wrap: anywhere;
  }

  .tasks-view__item-title {
    flex: 1 1 10em;
    min-width: 0;
    max-width: max-content;
    overflow-wrap: anywhere;
  }
}

/* Narrow screens (the one-column rule is the existing one above): tighter page padding, assignee
   rows that wrap their status and remove button under the user id, and the create title on a row
   of its own so the completion mode, date, time and create button wrap beneath it instead of
   squeezing it. */
@media (max-width: 720px) {
  .tasks-view {
    padding: 16px;
  }

  .tasks-view__create {
    align-items: center;
  }

  .tasks-view__list-choice,
  .tasks-view__detail-assignee {
    flex-wrap: wrap;
  }

  .tasks-view__create-title {
    flex: 1 1 100%;
    min-width: 0;
  }
}

@media (max-width: 640px) {
  .tasks-view__header--compact {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 4px;
  }

  .tasks-view__header--compact h1 {
    margin: 0;
    font-size: 1.4rem;
  }

  .tasks-view__columns,
  .tasks-view__switcher {
    gap: 4px;
  }

  .tasks-view__columns :deep(:is(button, select, input, a)),
  .tasks-view__settings-link {
    min-height: 32px;
    max-width: 100%;
    box-sizing: border-box;
  }

  .tasks-view__columns :deep(a),
  .tasks-view__settings-link,
  .tasks-view__create-assignees label {
    display: inline-flex;
    align-items: center;
  }

  :global(.tasks-view__toggle) {
    justify-self: start;
    padding: 0 8px;
  }

  :global(.tasks-view__toggle::after) {
    content: '';
    display: inline-block;
    width: 6px;
    height: 6px;
    margin: 0 2px 3px 8px;
    border: solid currentColor;
    border-width: 0 1px 1px 0;
    transform: rotate(45deg);
  }

  :global(.tasks-view__toggle[aria-expanded='true']::after) {
    transform: rotate(225deg) translate(-2px, -2px);
  }

  .tasks-view__switcher {
    margin: 4px 0;
  }

  .tasks-view__create {
    margin: 6px 0;
    gap: 6px;
  }

  .tasks-view__create-title {
    flex: 1 1 6rem;
  }

  .tasks-view__create-due,
  .tasks-view__group-by {
    flex-wrap: wrap;
  }

  .tasks-view__item,
  .tasks-view__main :deep(.tasks-group-board__row) {
    gap: 4px 8px;
    padding: 4px 0;
  }

  .tasks-view--detail-compact {
    overflow-wrap: anywhere;
  }

  .tasks-view--detail-compact :deep(:is(button, select, input, textarea, a)) {
    min-height: 32px;
    max-width: 100%;
    box-sizing: border-box;
  }

  .tasks-view--detail-compact :deep(a) {
    display: inline-flex;
    align-items: center;
  }

  .tasks-view--detail-compact .tasks-view__child input {
    min-width: 32px;
  }

  .tasks-view--detail-compact .tasks-view__detail {
    gap: 4px;
    reading-flow: flex-visual;
  }

  .tasks-view--detail-compact .tasks-view__member-pick {
    margin: 0;
  }

  .tasks-view--detail-compact .tasks-view__detail-assignee {
    align-items: center;
    gap: 4px 8px;
  }

  .tasks-view--detail-compact :is(.tasks-detail-lists, .tasks-view__subtasks, .tasks-view__followers, .task-activity, .tasks-view__delete-task) {
    order: 1;
  }

  .tasks-view--detail-compact .tasks-view__comments {
    display: flex;
    flex-direction: column;
    reading-flow: flex-visual;
    gap: 4px;
  }

  .tasks-view--detail-compact .tasks-view__comments > ul {
    order: 1;
    padding: 0;
  }

  .tasks-view--detail-compact .tasks-view__create-comment {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  .tasks-view--detail-compact .tasks-view__create-comment textarea {
    flex: 1 1 10rem;
    min-width: 0;
  }
}
</style>
