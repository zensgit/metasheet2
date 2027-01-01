<template>
  <section ref="pageRef" class="tasks-list-page" :class="{ 'tasks-list-page--compact': narrow }" aria-labelledby="tasks-list-detail-title">
    <header class="tasks-list-page__header">
      <h1 id="tasks-list-detail-title" ref="titleRef" tabindex="-1" data-testid="tasks-list-detail-title">{{ headerTitle }}</h1>
      <router-link class="tasks-list-page__back-link" to="/tasks" data-testid="tasks-list-detail-back-link">
        &larr; {{ t.backToList }}
      </router-link>
    </header>

    <p v-if="contextState === null" class="tasks-list-page__message" data-testid="tasks-list-detail-loading">{{ t.loading }}</p>

    <template v-else-if="contextState.state === 'ready'">
      <!-- A write or a collection read that reports org_missing: the same guidance block as the
           context-level org_missing state below, in place of the page. -->
      <p v-if="orgMissing" class="tasks-list-page__message" data-testid="tasks-view-org-missing" role="status">
        {{ t.orgMissing }}
      </p>
      <p v-else-if="listResult.kind === 'loading'" class="tasks-list-page__message" data-testid="tasks-list-detail-loading">
        {{ t.loading }}
      </p>
      <p v-else-if="listResult.kind === 'not_found'" class="tasks-list-page__message" data-testid="tasks-list-detail-not-found" role="status">
        {{ t.listNotFound }}
      </p>
      <p v-else-if="listResult.kind === 'forbidden'" class="tasks-list-page__message" data-testid="tasks-list-detail-forbidden" role="status">
        {{ t.listForbidden }}
      </p>
      <p v-else-if="listResult.kind === 'error'" class="tasks-list-page__message" data-testid="tasks-list-detail-error" role="alert">
        {{ t.listPageLoadFailed }}
      </p>

      <div
        v-else
        class="tasks-list-page__body"
        data-testid="tasks-list-detail"
        :aria-busy="pending ? 'true' : 'false'"
        @focusin="pending && noteHostInteraction()"
      >
        <p v-if="bannerMessage" class="tasks-list-page__message" data-testid="tasks-list-detail-banner" role="alert">{{ bannerMessage }}</p>

        <div class="tasks-list-page__meta">
          <span data-testid="tasks-list-detail-role" :data-role="listResult.list.myRole">
            {{ t.listMyRoleLabel }}{{ roleLabel(listResult.list.myRole) }}
          </span>
          <span v-if="listResult.list.archivedAt !== null" data-testid="tasks-list-detail-archived">{{ t.listArchivedMark }}</span>
        </div>

        <div class="tasks-list-page__actions">
          <template v-if="canManage">
            <button
              v-if="!renameOpen"
              type="button"
              data-testid="tasks-list-detail-rename"
              :disabled="pending"
              @click="openRename"
            >{{ t.listRename }}</button>
            <form v-else class="tasks-list-page__rename" data-testid="tasks-list-detail-rename-form" @submit.prevent="onRename">
              <label for="tasks-list-detail-rename-input">{{ t.listRenameLabel }}</label>
              <input
                id="tasks-list-detail-rename-input"
                v-model="renameDraft"
                type="text"
                autocomplete="off"
                data-testid="tasks-list-detail-rename-input"
                :disabled="pending"
                :aria-invalid="renameError ? 'true' : undefined"
                :aria-describedby="renameError ? 'tasks-list-detail-rename-error' : undefined"
                @input="onRenameInput"
              />
              <button type="submit" data-testid="tasks-list-detail-rename-submit" :disabled="pending || renameDraft.trim().length === 0">
                {{ t.save }}
              </button>
              <button type="button" data-testid="tasks-list-detail-rename-cancel" :disabled="pending" @click="cancelRename">
                {{ t.cancel }}
              </button>
              <p
                v-if="renameError"
                id="tasks-list-detail-rename-error"
                class="tasks-list-page__error"
                data-testid="tasks-list-detail-rename-error"
                role="alert"
              >{{ codeMessage(renameError, t) }}</p>
            </form>
          </template>
          <template v-if="canArchive">
            <button
              v-if="listResult.list.archivedAt === null"
              type="button"
              data-testid="tasks-list-detail-archive"
              :disabled="pending"
              @click="onArchive(true)"
            >{{ t.listArchive }}</button>
            <button
              v-else
              type="button"
              data-testid="tasks-list-detail-unarchive"
              :disabled="pending"
              @click="onArchive(false)"
            >{{ t.listUnarchive }}</button>
          </template>
          <button
            ref="membersButton"
            type="button"
            data-testid="tasks-list-detail-members"
            aria-haspopup="dialog"
            @click="onOpenMembers"
          >{{ t.listMembers }}</button>
        </div>

        <section class="tasks-list-page__items" data-testid="tasks-list-detail-items-section" aria-labelledby="tasks-list-detail-items-heading">
          <h2 id="tasks-list-detail-items-heading">{{ t.listItemsHeading }}</h2>
          <p v-if="itemsResult.kind === 'loading'" class="tasks-list-page__message" data-testid="tasks-list-detail-items-loading">
            {{ t.loading }}
          </p>
          <template v-else-if="itemsResult.kind === 'unavailable'">
            <p class="tasks-list-page__message" data-testid="tasks-list-detail-items-unavailable" role="status">{{ t.listItemsUnavailable }}</p>
            <button type="button" data-testid="tasks-list-detail-items-retry" :disabled="pending" @click="retryItems">{{ t.listItemsRetry }}</button>
          </template>
          <template v-else>
            <div class="tasks-list-page__summary">
              <button
                v-for="entry in summary"
                :key="entry.key"
                type="button"
                :data-testid="'tasks-list-summary-' + entry.key"
                :aria-pressed="overdueOnly ? entry.key === 'overdue' : statusFilter === entry.key"
                :aria-describedby="itemsResult.truncated ? 'tasks-list-summary-scope' : undefined"
                @keydown.enter="$event.repeat && $event.preventDefault()"
                @click="$event.detail < 2 && filterSummary(entry.key)"
              >{{ entry.label }} {{ entry.count }}</button>
              <small v-if="itemsResult.truncated" id="tasks-list-summary-scope" data-testid="tasks-list-summary-scope">
                {{ t.listSummaryLoadedOnly }}
              </small>
            </div>
            <button v-if="narrow" v-bind="filtersPanel.button">{{ filterCount ? `${t.filters} (${filterCount})` : t.filters }}</button>
            <div v-bind="filtersPanel.panel" class="tasks-list-page__filters">
              <div>
                <label for="tasks-list-detail-search">{{ t.searchLabel }}</label>
                <input
                  id="tasks-list-detail-search"
                  ref="searchField"
                  v-model="searchInput"
                  type="search"
                  autocomplete="off"
                  data-testid="tasks-list-detail-search"
                  :maxlength="TASK_SEARCH_MAX_LENGTH"
                  :placeholder="t.searchPlaceholder"
                  :aria-describedby="itemsResult.truncated ? 'tasks-list-detail-filter-scope' : undefined"
                />
              </div>
              <div>
                <label for="tasks-list-detail-status">{{ t.statusFilterLabel }}</label>
                <select
                  id="tasks-list-detail-status"
                  v-model="statusFilter"
                  data-testid="tasks-list-detail-status"
                  @change="statusFilter === 'done' && (overdueOnly = false)"
                  :aria-describedby="itemsResult.truncated ? 'tasks-list-detail-filter-scope' : undefined"
                >
                  <option value="open">{{ t.statusFilterOpen }}</option>
                  <option value="done">{{ t.statusFilterDone }}</option>
                  <option value="all">{{ t.statusFilterAll }}</option>
                </select>
              </div>
              <label>
                <input
                  v-model="overdueOnly"
                  type="checkbox"
                  data-testid="tasks-list-detail-overdue"
                  :aria-describedby="itemsResult.truncated ? 'tasks-list-detail-filter-scope' : undefined"
                  @change="overdueOnly && statusFilter === 'done' && (statusFilter = 'all')"
                />
                {{ t.settingsBadgeScopeOverdue }}
              </label>
              <div v-if="hasAssignees">
                <label for="tasks-list-detail-assignee">{{ t.createAssigneesLabel }}</label>
                <select
                  id="tasks-list-detail-assignee"
                  v-model="assigneeFilter"
                  data-testid="tasks-list-detail-assignee"
                  :aria-describedby="itemsResult.truncated ? 'tasks-list-detail-filter-scope' : undefined"
                >
                  <option :value="null">{{ t.listAllAssignees }}</option>
                  <option v-for="[id, name] in assigneeNames" :key="id" :value="id">{{ personLabel(id, name, assigneesByName) }}</option>
                  <option value="">{{ t.listUnassigned }}</option>
                </select>
              </div>
              <div>
                <span>
                  <label for="tasks-list-detail-sort">{{ t.listSortLabel }}</label>
                  <small id="tasks-list-detail-sort-note" class="tasks-list-page__message">{{ t.listSortNote }}</small>
                </span>
                <select
                  id="tasks-list-detail-sort"
                  v-model="sortOrder"
                  data-testid="tasks-list-detail-sort"
                  :disabled="pending"
                  :aria-describedby="itemsResult.truncated && byDue
                    ? 'tasks-list-detail-sort-note tasks-list-detail-filter-scope'
                    : 'tasks-list-detail-sort-note'"
                  @change="actorNames.identityHolds()"
                >
                  <option value="list">{{ t.listSortDefault }}</option>
                  <option value="due">{{ t.listSortDue }}</option>
                </select>
              </div>
              <button
                v-if="filtering"
                type="button"
                data-testid="tasks-list-detail-clear-filters"
                @keydown.enter="$event.repeat && $event.preventDefault()"
                @click="$event.detail < 2 && clearFilters()"
              >{{ t.listClearFilters }}</button>
            </div>
            <p
              v-if="itemsResult.truncated"
              id="tasks-list-detail-filter-scope"
              class="tasks-list-page__message"
              data-testid="tasks-list-detail-filter-scope"
            >{{ byDue ? t.listFilterSortLoadedOnly : t.listFilterLoadedOnly }}</p>
            <p v-if="hiddenCount" class="tasks-list-page__message" data-testid="tasks-groups-hidden-by-filter" role="status">
              {{ fmt.listItemsHiddenByFilter(hiddenCount) }}
            </p>
            <p v-if="hiddenReopenId" class="tasks-list-page__message" data-testid="tasks-list-detail-reopened-hidden" role="status">
              {{ t.listReopenedHidden }}
            </p>
            <p v-if="itemsResult.items.length === 0" class="tasks-list-page__message" data-testid="tasks-list-detail-items-empty">
              {{ t.listItemsEmpty }}
            </p>
            <p v-else-if="visibleItems.length === 0" class="tasks-list-page__message" data-testid="tasks-list-detail-items-filtered-empty" role="status">
              {{ t.listItemsFilteredEmpty }}
            </p>
            <!-- The board only offers refresh on flat rows when a group read failed. -->
            <button
              v-if="byDue"
              type="button"
              data-testid="tasks-groups-refresh"
              :disabled="pending"
              @keydown.enter="$event.repeat && $event.preventDefault()"
              @click="refreshDueOrder"
            >{{ t.groupsRefresh }}</button>
            <TaskGroupBoard
              v-model:pending="pending"
              scope="list"
              :narrow="narrow"
              :list-id="listId"
              :items="displayedItems"
              :rows-filtered="rowsFiltered"
              :drag-disabled="filtering"
              :groups="!byDue && groupsResult.kind === 'ok' ? groupsResult.groups : null"
              :placements="!byDue && placementsResult.kind === 'ok' ? placementsResult.placements : null"
              :unavailable="!byDue && (groupsResult.kind === 'unavailable' || placementsResult.kind === 'unavailable')"
              :truncated="boardTruncated"
              :can-manage="canManage"
              :identity-holds="actorNames.identityHolds"
              :host-interaction-generation="hostInteractionGeneration"
              :reload="reloadBoard"
              flat-testid="tasks-list-detail-items"
              row-testid="tasks-list-detail-item"
              @org-missing="orgMissing = true"
              @refresh-unmount="focusAfterBoardRefresh"
            >
              <template #row="{ item, collapsed }">
                <router-link
                  :to="`/tasks/${encodeURIComponent(item.id)}`"
                  data-testid="tasks-list-detail-item-link"
                  @click.capture="rememberOrigin($event, item.id)"
                >{{ item.title }}</router-link>
                <span data-testid="tasks-list-detail-item-status">{{ item.status === 'done' ? t.statusDone : t.statusOpen }}</span>
                <span v-if="item.assignees" class="tasks-list-page__assignees" data-testid="tasks-list-detail-item-assignees">
                  {{ assigneeText(item.assignees) }}
                </span>
                <TaskSubtaskProgress v-if="!collapsed" :progress="item.subtask_progress" />
                <TaskRowDue :row="item" :overdue="overdueIds.has(item.id)" prefix="tasks-list-detail-item" />
                <template v-if="canManage && !collapsed">
                  <button
                    v-if="confirmingRemoveId !== item.id"
                    type="button"
                    data-testid="tasks-list-detail-item-remove"
                    :aria-label="fmt.listRemoveTaskNamed(item.title)"
                    :disabled="pending"
                    @click="openRemoveConfirm(item.id)"
                  >{{ t.listRemoveTask }}</button>
                  <span v-else data-testid="tasks-list-detail-item-remove-confirm">
                    <span id="tasks-list-detail-item-remove-prompt" data-testid="tasks-list-detail-item-remove-prompt">{{
                      t.listRemoveTaskConfirmPrompt
                    }}</span>
                    <button
                      type="button"
                      data-testid="tasks-list-detail-item-remove-confirm-yes"
                      aria-describedby="tasks-list-detail-item-remove-prompt"
                      :disabled="pending"
                      @click="onRemoveTask(item.id)"
                    >{{ t.listsRemoveConfirm }}</button>
                    <button
                      type="button"
                      data-testid="tasks-list-detail-item-remove-confirm-cancel"
                      :disabled="pending"
                      @click="cancelRemoveConfirm(item.id)"
                    >{{ t.cancel }}</button>
                  </span>
                </template>
              </template>
            </TaskGroupBoard>
          </template>
          <p
            v-if="itemsResult.kind === 'ok' && itemsResult.truncated"
            class="tasks-list-page__message"
            data-testid="tasks-list-detail-items-truncated"
            role="status"
          >{{ t.listItemsTruncated }}</p>

          <!-- Hidden, not removed, while the items cannot be read: it holds the draft and its create key. -->
          <div v-if="canManage && !orgMissing && itemsReadFor === listId" v-show="canCreateInList">
            <TaskListCreateForm
              :key="listId"
              ref="createForm"
              :current-user-id="currentUserId"
              :current-user-status="currentUserStatus"
              :identity-holds="actorNames.identityHolds"
              :pending="pending || retryingItems"
              :run-write="runListTaskCreation"
              @reminder-missed="missedReminderId = $event"
              @add-failed="showCreateRetryBanner"
              @reload-list="retryItems"
              @retry-cancelled="clearCreateRetryBanner"
              @org-missing="orgMissing = true"
            />
          </div>
          <p v-if="missedReminderId" class="tasks-list-page__message" data-testid="list-create-reminder-missed" role="status">
            {{ t.createReminderMissed }}
            <router-link :to="`/tasks/${encodeURIComponent(missedReminderId)}`" @click.capture="rememberOrigin($event, missedReminderId)">{{ t.createReminderSet }}</router-link>
          </p>
          <p v-if="hiddenCreatedId" class="tasks-list-page__message" data-testid="tasks-list-detail-created-hidden" role="status">
            {{ t.listCreatedHidden }}
          </p>

          <!-- A task is picked by title; the task-id form stays as the secondary entry, folded until it
               is asked for. The add error sits below both, so a failed pick shows too. -->
          <div v-if="canManage && itemsResult.kind === 'ok'" class="tasks-list-page__pick-task">
            <button
              type="button"
              data-testid="tasks-list-detail-pick-task"
              :disabled="pending"
              @click="openTaskPicker"
            >{{ t.listPickTask }}</button>
            <button
              type="button"
              class="tasks-list-page__link-button"
              data-testid="tasks-list-detail-add-task-by-id-toggle"
              :aria-expanded="addTaskByIdOpen ? 'true' : 'false'"
              @click="addTaskByIdOpen = !addTaskByIdOpen; noteHostInteraction()"
            >{{ t.listAddTaskByIdToggle }}</button>
          </div>
          <form
            v-if="canManage && itemsResult.kind === 'ok'"
            v-show="addTaskByIdOpen"
            class="tasks-list-page__add-task"
            data-testid="tasks-list-detail-add-task-form"
            @submit.prevent="onAddTask"
          >
            <label for="tasks-list-detail-add-task-input">{{ t.listAddTaskLabel }}</label>
            <input
              id="tasks-list-detail-add-task-input"
              v-model="addTaskId"
              type="text"
              autocomplete="off"
              data-testid="tasks-list-detail-add-task-input"
              :placeholder="t.listAddTaskPlaceholder"
              :disabled="pending"
              :aria-invalid="addTaskError ? 'true' : undefined"
              :aria-describedby="addTaskError ? 'tasks-list-detail-add-task-error' : undefined"
              @input="addTaskError = null; noteHostInteraction()"
            />
            <button type="submit" data-testid="tasks-list-detail-add-task-submit" :disabled="pending || addTaskId.trim().length === 0">
              {{ t.listAddTask }}
            </button>
          </form>
          <p
            v-if="canManage && itemsResult.kind === 'ok' && addTaskErrorMessage"
            id="tasks-list-detail-add-task-error"
            class="tasks-list-page__error"
            data-testid="tasks-list-detail-add-task-error"
            role="alert"
          >{{ addTaskErrorMessage }}</p>
          <TaskPicker
            v-if="canManage && itemsResult.kind === 'ok'"
            :visible="taskPickerOpen"
            mode="list-item"
            :before-request="actorNames.identityHolds"
            @identity-change="actorNames.identityHolds"
            :exclude-ids="pickerExcludeIds"
            @confirm="onTaskPicked"
            @close="taskPickerOpen = false"
          />
        </section>

        <section class="tasks-list-page__events" data-testid="tasks-list-detail-events-section" @click="pending && noteHostInteraction()">
          <button
            type="button"
            data-testid="tasks-list-detail-events-toggle"
            aria-controls="tasks-list-detail-events-panel"
            :aria-expanded="eventsOpen ? 'true' : 'false'"
            @click="toggleEvents"
          >{{ t.listEventsToggle }}</button>
          <div v-if="eventsOpen" id="tasks-list-detail-events-panel" data-testid="tasks-list-detail-events">
            <h2>{{ t.listEventsHeading }}</h2>
            <p v-if="eventsResult.kind === 'loading'" class="tasks-list-page__message" data-testid="tasks-list-detail-events-loading">
              {{ t.loading }}
            </p>
            <p
              v-else-if="eventsResult.kind === 'error'"
              class="tasks-list-page__message"
              data-testid="tasks-list-detail-events-error"
              role="alert"
            >{{ t.listEventsLoadFailed }}</p>
            <p v-else-if="eventsResult.items.length === 0" class="tasks-list-page__message" data-testid="tasks-list-detail-events-empty">
              {{ t.listEventsEmpty }}
            </p>
            <ol v-else class="tasks-list-page__event-list" data-testid="tasks-list-detail-events-list">
              <li
                v-for="event in eventsResult.items"
                :key="event.id"
                class="tasks-list-page__event"
                data-testid="tasks-list-detail-event"
                :data-event-type="event.eventType"
              >
                <span data-testid="tasks-list-detail-event-actor">{{ actorLabel(event) }}</span>
                <span data-testid="tasks-list-detail-event-type">{{ listEventLabel(event.eventType, t) }}</span>
                <time data-testid="tasks-list-detail-event-time" :datetime="event.occurredAt">
                  {{ formatViewerInstant(event.occurredAt, undefined, viewerLocale) }}
                </time>
              </li>
            </ol>
            <button
              v-if="eventsHasMore"
              type="button"
              data-testid="tasks-list-detail-events-more"
              :disabled="eventsLoadingMore"
              @click="onLoadMoreEvents"
            >{{ t.loadMore }}</button>
            <p v-if="eventsMoreFailed" class="tasks-list-page__error" data-testid="tasks-list-detail-events-more-error" role="alert">
              {{ t.listEventsLoadFailed }}
            </p>
          </div>
        </section>

        <TaskListMembersDialog
          @identity-change="actorNames.identityHolds"
          v-if="membersOpen"
          v-model:pending="pending"
          :list-id="listId"
          :list="listResult.list"
          :current-user-id="currentUserId"
          :current-user-status="currentUserStatus"
          :reload-list="reloadListQuietly"
          @close="closeMembers"
          @left="onLeftList"
          @org-missing="orgMissing = true"
        />
      </div>
    </template>

    <!-- The four other context states render the same blocks (copy and data-testid) as TasksView. -->
    <p v-else-if="contextState.state === 'org_missing'" class="tasks-list-page__message" data-testid="tasks-view-org-missing" role="status">
      {{ t.orgMissing }}
    </p>
    <p v-else-if="contextState.state === 'unavailable'" class="tasks-list-page__message" data-testid="tasks-view-unavailable" role="status">
      {{ t.contextUnavailable }}
    </p>
    <p v-else-if="contextState.state === 'forbidden'" class="tasks-list-page__message" data-testid="tasks-view-forbidden" role="status">
      {{ t.contextForbidden }}
    </p>
    <p v-else class="tasks-list-page__message" data-testid="tasks-view-error" role="status">
      {{ t.contextError }}
    </p>
  </section>
</template>

<script setup lang="ts">
/**
 * `/task-lists/:id` — one task list (M4 frontend design §2.1, §2.4, §4.2, §5.1, §6; backend
 * `GET` / `PATCH /api/task-lists/:id`, `…/archive`, `…/unarchive`, `…/events` (PR-3a S5),
 * `…/items` (PR-3a S7) and `…/groups`, `…/group-items` (PR-3a S8)).
 *
 * Reads: `GET /api/tasks/context` first (the same five states as TasksView), then the list, its
 * items, its groups and its placements in parallel, each under its own generation; the activity on
 * demand, when its panel opens. The page state — loading / the list / not_found / forbidden /
 * error — comes from the list read ALONE: an items read that fails (a 404 included) leaves the
 * header and its controls in place and says the items are unavailable. The items render through
 * the grouping board: flat until the groups and the placements are in, flat with a notice when
 * either read failed, grouped after unless sorted by due date. A 404 on a board write and a refresh re-read
 * the list quietly as well as the items, the groups and the placements.
 *
 * Abilities. The list body carries `myRole`, `createdBy` and `ownerId` and no ability flags, so
 * the controls follow the design's inference (§5.1); the server still decides every write, and a
 * 404 / 422 it answers renders as usual:
 *   - rename, add a task, remove a task: `myRole` is `edit` or `owner`;
 *   - the grouping board's writes — create, rename and delete a group, move a task (the drag
 *     handle, the step buttons, "add to the order" and the move-to-group picker): `myRole` is
 *     `edit` or `owner` (`canManage`, handed to the board); a `read` member sees the order and the
 *     refresh only;
 *   - archive / unarchive: `myRole` is `edit` or `owner`, or the viewer is the list's creator — the
 *     creator half only once the viewer's own id is known (hidden while it is pending or could not
 *     be resolved);
 *   - the members dialog: every member may open it; the controls inside follow the dialog's own
 *     inference (role, the viewer's own row, the creator and owner rows).
 *
 * Writes are pessimistic: an ok re-reads what it changed (the list after rename / archive /
 * unarchive, the items and the placements after add / remove) while the page stays as it is. One
 * write at a time across the page, the members dialog and the grouping board: while one is pending
 * every write control is disabled and a second submit sends nothing. A write
 * answered after the page moved on (another list, or the page left) touches nothing here; a list
 * write that succeeded still tells the lists bus, because the server state changed either way.
 * Remove uses an inline two-step confirmation (no `window.confirm`).
 *
 * Focus after a swap that is not a write (`[fe-50]`): opening the remove confirmation focuses its
 * confirm button, which the prompt describes; opening rename focuses the name input; cancelling
 * either focuses the button that comes back.
 *
 * Members (design §5): every member may open the members dialog (reading the roster needs only
 * `view`). The dialog shares this page's `pending` through `v-model:pending`, so a member write and
 * a page write never run together. It asks the page for a quiet re-read of the list after a
 * transfer and after a 404, holding `pending` until that read lands; when the viewer leaves the
 * list it reports back and the page goes to `/tasks`. Closing it puts focus back on its button.
 *
 * Route edge (`/task-lists/a` -> `/task-lists/b` reuses this instance): every draft, inline error,
 * confirmation, the banner, the activity panel and the members dialog reset, every generation and
 * the write token advance, and the reads run again.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import TaskGroupBoard from './TaskGroupBoard.vue'
import { useTaskPanels } from '../../tasks/useTaskPanels'
import TaskSubtaskProgress from './TaskSubtaskProgress.vue'
import TaskListCreateForm from './TaskListCreateForm.vue'
import TaskListMembersDialog from './TaskListMembersDialog.vue'
import TaskPicker, { type TaskPicked } from '../../tasks/TaskPicker.vue'
import { useAuth } from '../../composables/useAuth'
import { useLocale } from '../../composables/useLocale'
import {
  TASKS_EN,
  TASKS_FMT_EN,
  TASKS_FMT_ZH,
  TASKS_ZH,
  codeMessage,
  listEventLabel,
  type TasksText,
} from '../../tasks/labels'
import { loadTasksContext, type TasksContextResult } from '../../tasks/tasksContext'
import {
  addTaskToList,
  archiveTaskList,
  getTaskList,
  listTaskListEvents,
  listTaskListGroupItems,
  listTaskListGroups,
  listTaskListItems,
  removeTaskFromList,
  renameTaskList,
  unarchiveTaskList,
  type TaskGroup,
  type TaskList,
  type TaskListEvent,
  type CollectionResult,
  type TaskListItem,
  type TaskListRole,
  type TaskPlacement,
  type TaskStatusFilter,
  type WriteFailure,
} from '../../tasks/tasksApi'
import { formatViewerInstant } from '../../tasks/tasksDateDisplay'
import { sortTasksByDue } from '../../tasks/tasksDueOrder'
import { useOverdueTaskRows } from '../../tasks/useOverdueTaskRows'
import TaskRowDue from './TaskRowDue.vue'
import { notifyListsChanged } from '../../tasks/tasksListsBus'
import { checkListName, normalizeUserText } from '../../tasks/tasksDraft'
import { TASK_SEARCH_MAX_LENGTH, taskSearchTerm, titleHoldsTaskSearch } from '../../tasks/tasksSearch'
import { focusAfterSwap } from '../../tasks/tasksFocus'
import { readTaskListBoardSnapshot } from '../../tasks/taskGroupBoardSnapshot'
import { rememberTaskListOrigin, takeTaskListState } from '../../tasks/taskListReturn'
import { createTaskPeopleNames } from '../../tasks/taskPeopleNames'
import { peopleByName, personLabel } from '../../tasks/taskPersonLabels'

const route = useRoute()
const router = useRouter()

/** `/task-lists/:id`'s param. */
const listId = computed<string>(() => {
  const raw = (route as { params?: Record<string, unknown> } | undefined)?.params?.id
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0]
  return ''
})

function rememberOrigin(event: MouseEvent, taskId: string): void {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  // The search text belongs to the account that typed it.
  if (!actorNames.identityHolds()) return
  const href = `/tasks/${encodeURIComponent(taskId)}`
  rememberTaskListOrigin(href, listId.value, sortOrder.value, searchInput.value, statusFilter.value, overdueOnly.value, assigneeFilter.value)
}

const { isZh } = useLocale()
const t = computed<TasksText>(() => (isZh.value ? TASKS_ZH : TASKS_EN))
const fmt = computed(() => (isZh.value ? TASKS_FMT_ZH : TASKS_FMT_EN))
const viewerLocale = computed(() => (isZh.value ? 'zh-CN' : 'en-US'))

type ListState =
  | { kind: 'loading' }
  | { kind: 'ok'; list: TaskList }
  | { kind: 'not_found' }
  | { kind: 'forbidden' }
  | { kind: 'error' }

type ItemsState =
  | { kind: 'loading' }
  | { kind: 'ok'; items: TaskListItem[]; truncated: boolean }
  | { kind: 'unavailable' }

type EventsState = { kind: 'loading' } | { kind: 'ok'; items: TaskListEvent[] } | { kind: 'error' }

type GroupsState = { kind: 'loading' } | { kind: 'ok'; groups: TaskGroup[]; truncated: boolean } | { kind: 'unavailable' }

type PlacementsState =
  | { kind: 'loading' }
  | { kind: 'ok'; placements: TaskPlacement[]; truncated: boolean }
  | { kind: 'unavailable' }

type Banner = (
  | { kind: 'org_missing' }
  | { kind: 'forbidden' }
  | { kind: 'not_found' }
  | { kind: 'error' }
  | { kind: 'code'; code: string }
) & { source?: 'create' }

type AddTaskError = { kind: 'not_found' } | { kind: 'code'; code: string }

const contextState = ref<TasksContextResult | null>(null)
const listResult = ref<ListState>({ kind: 'loading' })
const itemsResult = ref<ItemsState>({ kind: 'loading' })
const overdueIds = useOverdueTaskRows(() => itemsResult.value.kind === 'ok' ? itemsResult.value.items : [])
const groupsResult = ref<GroupsState>({ kind: 'loading' })
const placementsResult = ref<PlacementsState>({ kind: 'loading' })
const orgMissing = ref(false)

const pending = ref(false)
const banner = ref<Banner | null>(null)

const renameOpen = ref(false)
const renameDraft = ref('')
let renameTyped = false
const renameError = ref<string | null>(null)

const addTaskId = ref('')
const addTaskError = ref<AddTaskError | null>(null)
// A task picked by title, and the task-id form folded until it is asked for.
const taskPickerOpen = ref(false)
const addTaskByIdOpen = ref(false)
// The tasks already in the list, left out of the picker; none while the items were read only in part.
const pickerExcludeIds = computed<string[]>(() => {
  const state = itemsResult.value
  return state.kind === 'ok' && !state.truncated ? state.items.map((row) => row.id) : []
})
const confirmingRemoveId = ref<string | null>(null)

const eventsOpen = ref(false)
const eventsResult = ref<EventsState>({ kind: 'loading' })
const eventsNextOffset = ref(0)
const eventsTotal = ref(0)
const eventsLastPageEmpty = ref(false)
const eventsLoadingMore = ref(false)
const eventsMoreFailed = ref(false)
/** The list whose items have been read at least once. */
const itemsReadFor = ref<string | null>(null)
const createForm = ref<InstanceType<typeof TaskListCreateForm> | null>(null)
const missedReminderId = ref<string | null>(null)
// List actor names from the paged activity, keyed by event id. A row that omits actorName stays on
// the directory lookup below. Dropped on a route edge and when another account or org is seen.
const scopedActorNames = shallowRef<ReadonlyMap<string, string | null>>(new Map())

function clearScopedActorNames(): void {
  scopedActorNames.value = new Map()
}

const actorNames = createTaskPeopleNames({ onSwitch: reloadForAccount })

function actorBaseName(event: TaskListEvent): string {
  if (event.actorName !== undefined) return scopedActorNames.value.get(event.id) ?? ''
  return actorNames.nameOf(event.actorId)
}

const actorsByName = computed(() => {
  const state = eventsResult.value
  return peopleByName(state.kind === 'ok' ? state.items.map((event) => [event.actorId, actorBaseName(event)] as const) : [])
})

function actorLabel(event: TaskListEvent): string {
  return personLabel(event.actorId, actorBaseName(event), actorsByName.value)
}

/** Directory lookup for events that omit actorName. List names are kept only when this read's
 *  account is still the current one, so a switch during the read cannot leave them on screen. */
function acceptActorNames(items: readonly TaskListEvent[], switches: number, mode: 'replace' | 'merge'): void {
  if (!actorNames.identityHolds() || actorNames.identitySwitches() !== switches) return
  const next = mode === 'replace' ? new Map<string, string | null>() : new Map(scopedActorNames.value)
  const legacyIds: string[] = []
  for (const event of items) {
    if (event.actorName === undefined) legacyIds.push(event.actorId)
    else next.set(event.id, event.actorName?.trim() || null)
  }
  scopedActorNames.value = next
  if (legacyIds.length) void actorNames.request(legacyIds)
}

const membersOpen = ref(false)
const membersButton = ref<HTMLButtonElement | null>(null)
const pageRef = ref<HTMLElement | null>(null)
const { narrow, useDisclosure } = useTaskPanels(pageRef)
const filtersPanel = useDisclosure('tasks-list-detail-filters')
const titleRef = ref<HTMLElement | null>(null)

// Late-result guards: each read compares its generation, each write the token; a route edge and
// leaving the page advance all of them.
let listGeneration = 0
let itemsGeneration = 0
let groupsGeneration = 0
let placementsGeneration = 0
let eventsGeneration = 0
let writeToken = 0
let hostInteractions = 0

function hostInteractionGeneration(): number {
  return hostInteractions
}

function noteHostInteraction(): void {
  hostInteractions += 1
}

const searchField = ref<HTMLInputElement | null>(null)
const searchInput = ref('')
const searchTerm = computed(() => taskSearchTerm(searchInput.value))
const statusFilter = ref<TaskStatusFilter>('all')
const overdueOnly = ref(false)
// Null includes all rows. Only an explicit empty array means unassigned.
const assigneeFilter = ref<string | null>(null)
const sortOrder = ref<'list' | 'due'>('list')
const byDue = computed(() => sortOrder.value === 'due')
const activeFilters = computed(() => [
  searchTerm.value !== '', statusFilter.value !== 'all', overdueOnly.value, assigneeFilter.value !== null,
].filter(Boolean).length)
const filtering = computed(() => activeFilters.value > 0)
const filterCount = computed(() => activeFilters.value + Number(byDue.value))
const hiddenCreatedId = ref<string | null>(null)
const hiddenReopenId = ref<string | null>(null)

function matchesFilters(item: TaskListItem): boolean {
  const person = assigneeFilter.value
  if (person === '' && item.assignees?.length !== 0) return false
  if (person && !item.assignees?.some(entry => entry.userId === person)) return false
  return (statusFilter.value === 'all' || item.status === statusFilter.value)
    && (!overdueOnly.value || overdueIds.value.has(item.id))
    && (!searchTerm.value || titleHoldsTaskSearch(item.title, searchTerm.value))
}

const loadedItems = computed(() => itemsResult.value.kind === 'ok' ? itemsResult.value.items : [])
const hasAssignees = computed(() => loadedItems.value.some(item => item.assignees !== undefined))
const assigneeNames = computed(() => {
  const names = new Map<string, string>()
  for (const item of loadedItems.value) {
    for (const person of item.assignees ?? []) {
      names.set(person.userId, person.name?.trim() || names.get(person.userId) || '')
    }
  }
  return names
})
const assigneesByName = computed(() => peopleByName(assigneeNames.value))

function assigneeText(people: NonNullable<TaskListItem['assignees']>): string {
  if (!people.length) return t.value.listUnassigned
  const names = [...people].sort((a, b) => Number(a.completedAt !== null) - Number(b.completedAt !== null))
    .slice(0, 3).map(person => {
      const label = personLabel(person.userId, person.name?.trim() ?? '', assigneesByName.value)
      return person.completedAt === null ? label : `${label} ${t.value.statusDone}`
    })
  return fmt.value.listAssignees(names, people.length)
}

watch(loadedItems, () => {
  const person = assigneeFilter.value
  if (itemsResult.value.kind !== 'ok' || person === null) return
  if (!hasAssignees.value || (person && !assigneeNames.value.has(person))) assigneeFilter.value = null
})

const summary = computed(() => {
  const done = loadedItems.value.filter(item => item.status === 'done').length
  return [
    { key: 'done', label: t.value.statusFilterDone, count: done },
    { key: 'open', label: t.value.statusFilterOpen, count: loadedItems.value.length - done },
    { key: 'overdue', label: t.value.listSummaryOverdue, count: overdueIds.value.size },
  ] as const
})

function filterSummary(key: 'open' | 'done' | 'overdue'): void {
  statusFilter.value = key === 'overdue' ? 'all' : key
  overdueOnly.value = key === 'overdue'
}

const visibleItems = computed(() => filtering.value ? loadedItems.value.filter(matchesFilters) : loadedItems.value)
const displayedItems = computed(() => byDue.value ? sortTasksByDue(visibleItems.value) : visibleItems.value)
const hiddenCount = computed(() => loadedItems.value.length - visibleItems.value.length)
const rowsFiltered = computed(() => {
  if (!hiddenCount.value || placementsResult.value.kind !== 'ok') return false
  // A placement missing even from the unfiltered read must still block moves.
  const loaded = new Set(loadedItems.value.map(item => item.id))
  return placementsResult.value.placements.every(placement => loaded.has(placement.taskId))
})

function resetFilters(): void {
  searchInput.value = ''
  statusFilter.value = 'all'
  overdueOnly.value = false
  assigneeFilter.value = null
}

function clearFilters(): void {
  resetFilters()
  searchField.value?.focus()
}

watch([searchTerm, statusFilter, overdueOnly, assigneeFilter], () => {
  if (!actorNames.identityHolds()) return
  hiddenCreatedId.value = null
  hiddenReopenId.value = null
})

watch(visibleItems, async (rows) => {
  if (!filtering.value) return
  if (hiddenCreatedId.value && rows.some(item => item.id === hiddenCreatedId.value)) hiddenCreatedId.value = null
  if (hiddenReopenId.value && rows.some(item => item.id === hiddenReopenId.value)) hiddenReopenId.value = null
  const isHidden = (id: string) => !rows.some(item => item.id === id) && loadedItems.value.some(item => item.id === id)
  if (confirmingRemoveId.value && isHidden(confirmingRemoveId.value)) confirmingRemoveId.value = null
  const row = document.activeElement?.closest<HTMLElement>('[data-task-id]')
  if (!row?.dataset.taskId || !pageRef.value?.contains(row) || !isHidden(row.dataset.taskId)) return
  await nextTick()
  if (document.activeElement !== document.body) return
  if (filtersPanel.collapsed) filtersPanel.reveal('tasks-list-detail-search')
  else searchField.value?.focus()
})

// The viewer's own id, resolved once per account, for the creator half of the archive rule.
const currentUserId = ref<string | null>(null)
const currentUserStatus = ref<'pending' | 'known' | 'unavailable'>('pending')
let currentUserFetchStarted = false

async function ensureCurrentUser(): Promise<void> {
  if (currentUserFetchStarted) return
  currentUserFetchStarted = true
  const identity = actorNames.identitySwitches()
  let id: string | null = null
  try {
    id = await useAuth().getCurrentUserId(false, { revalidate: true })
  } catch {
    id = null
  }
  if (left || !actorNames.identityHolds() || identity !== actorNames.identitySwitches()) return
  currentUserId.value = id
  currentUserStatus.value = id ? 'known' : 'unavailable'
}

const headerTitle = computed(() => (listResult.value.kind === 'ok' ? listResult.value.list.name : t.value.listPageTitle))

// RULED(2026-10-07): [R12] — the role rules of the list (design §5.1): `edit` acts like the
// owner except for a transfer, `read` only views; the creator may archive and unarchive.
const canManage = computed(() => {
  const state = listResult.value
  return state.kind === 'ok' && (state.list.myRole === 'edit' || state.list.myRole === 'owner')
})

watch(canManage, (manage) => {
  if (!manage) {
    confirmingRemoveId.value = null
    taskPickerOpen.value = false
    clearCreateRetryBanner()
  }
})

const canCreateInList = computed(() => canManage.value && itemsResult.value.kind === 'ok' && !orgMissing.value)

// [fe-26] the creator half of archive / unarchive waits for the viewer's own id: hidden while the
// id is pending, and when it could not be resolved.
const canArchive = computed(() => {
  const state = listResult.value
  if (state.kind !== 'ok') return false
  if (canManage.value) return true
  return currentUserStatus.value === 'known' && currentUserId.value === state.list.createdBy
})

function roleLabel(role: TaskListRole): string {
  if (role === 'owner') return t.value.listRoleOwner
  if (role === 'edit') return t.value.listRoleEdit
  return t.value.listRoleRead
}

function showCreateRetryBanner(kind: 'org_missing' | 'forbidden' | 'not_found'): void {
  banner.value = { kind, source: 'create' }
}

/** Clears the page banner only when this create-in-list retry set it. */
function clearCreateRetryBanner(): void {
  if (banner.value?.source === 'create') banner.value = null
}

const bannerMessage = computed<string | null>(() => {
  const current = banner.value
  if (!current) return null
  switch (current.kind) {
    case 'org_missing':
      return t.value.orgMissing
    case 'forbidden':
      return t.value.listWriteForbidden
    case 'not_found':
      return t.value.listWriteNotFound
    case 'code':
      return codeMessage(current.code, t.value)
    default:
      return t.value.actionFailed
  }
})

const addTaskErrorMessage = computed<string | null>(() => {
  const error = addTaskError.value
  if (!error) return null
  if (error.kind === 'not_found') return t.value.listAddTaskNotFound
  // ASSUMPTION(task-m4-fe): [D14] — `LIMIT` here is the per-task list quota.
  if (error.code === 'LIMIT') return t.value.codeLimitTaskLists
  return codeMessage(error.code, t.value)
})

/** The board offers no move while items have a remaining cursor or any offset read is short of its total. */
const boardTruncated = computed(
  () =>
    (itemsResult.value.kind === 'ok' && itemsResult.value.truncated) ||
    (groupsResult.value.kind === 'ok' && groupsResult.value.truncated) ||
    (placementsResult.value.kind === 'ok' && placementsResult.value.truncated),
)

const eventsHasMore = computed(
  () => eventsResult.value.kind === 'ok' && eventsNextOffset.value < eventsTotal.value && !eventsLastPageEmpty.value,
)

// ---- reads -----------------------------------------------------------------------------------

/** The list itself. `quiet` (after a write) keeps the page as it is until the answer lands. */
/** `keepOnError` leaves the page alone when the read gives no answer. True when an answer was applied. */
async function loadList(options: { quiet?: boolean; keepOnError?: boolean } = {}): Promise<boolean> {
  listGeneration += 1
  const mine = listGeneration
  if (!options.quiet) listResult.value = { kind: 'loading' }
  const result = await getTaskList(listId.value)
  if (mine !== listGeneration || !actorNames.identityHolds()) return false
  if (options.keepOnError && result.kind === 'error') return false
  listResult.value = result.kind === 'ok' ? { kind: 'ok', list: result.list } : { kind: result.kind }
  if (result.kind === 'ok' && result.list.myRole === 'read') clearCreateRetryBanner()
  if (!options.quiet && result.kind === 'ok' && eventsOpen.value) void loadEventsFirstPage()
  return true
}

// RULED(2026-10-07): [R04] — the rows link to the task's own page; nothing assumes a list
// member sees the task in any list view.
/** The list's items (every page; past the page bound the read is cut short). A manual-read failure
 *  says the items are unavailable; an automatic transient failure keeps the last good items. */
// [fe-21] a manual items read that fails (a 404 included) only swaps the items section for
// "unavailable" (the header, rename and archive stay); the add-a-task form needs an ok items read.
function acceptItems(page: Extract<CollectionResult<TaskListItem>, { kind: 'ok' }>, lossesOnly = false): void {
  const truncated = page.nextCursor !== undefined ? page.nextCursor !== null : page.items.length < page.total
  if (!truncated && confirmingRemoveId.value !== null && !page.items.some((item) => item.id === confirmingRemoveId.value)) {
    confirmingRemoveId.value = null
  }
  if (lossesOnly) {
    if (itemsResult.value.kind !== 'ok') return
    const fresh = new Map(page.items.map(item => [item.id, item]))
    const retained = itemsResult.value.items.filter(item => truncated || fresh.has(item.id)).map(item => {
      if (!item.assignees || fresh.get(item.id)?.assignees) return item
      const { assignees: _withdrawn, ...row } = item
      return row
    })
    itemsResult.value = { kind: 'ok', items: retained, truncated: truncated ? itemsResult.value.truncated : retained.length < page.items.length }
    return
  }
  if (filtering.value) {
    // The list learns about a reopen when it next reads the same task.
    const done = new Set(loadedItems.value.filter(item => item.status === 'done').map(item => item.id))
    hiddenReopenId.value = page.items.find(item => item.status === 'open'
      && (done.has(item.id) || item.id === hiddenReopenId.value) && !matchesFilters(item))?.id ?? null
  }
  itemsResult.value = { kind: 'ok', items: page.items, truncated }
  itemsReadFor.value = listId.value
}

async function loadItems(options: { quiet?: boolean } = {}): Promise<void> {
  itemsGeneration += 1
  const mine = itemsGeneration
  if (!options.quiet) itemsResult.value = { kind: 'loading' }
  const isSuperseded = () => mine !== itemsGeneration || !actorNames.identityHolds()
  const result = await listTaskListItems(listId.value, { isSuperseded })
  if (isSuperseded()) return
  if (result.kind === 'ok') {
    acceptItems(result)
    return
  }
  if (result.kind === 'org_missing') {
    orgMissing.value = true
    return
  }
  itemsResult.value = { kind: 'unavailable' }
}

// RULED(2026-10-07): [R11] — every list has exactly one default group; a task without a
// placement sits in it, after the placed ones.
/** The list's groups (one page: the group cap fits in it). A manual-read failure leaves the items flat. */
async function loadGroups(options: { quiet?: boolean } = {}): Promise<void> {
  groupsGeneration += 1
  const mine = groupsGeneration
  if (!options.quiet) groupsResult.value = { kind: 'loading' }
  const result = await listTaskListGroups(listId.value)
  if (mine !== groupsGeneration || !actorNames.identityHolds()) return
  if (result.kind === 'ok') {
    groupsResult.value = { kind: 'ok', groups: result.items, truncated: result.items.length < result.total }
    return
  }
  if (result.kind === 'org_missing') {
    orgMissing.value = true
    return
  }
  groupsResult.value = { kind: 'unavailable' }
}

/** The list's placements (every page; past the page bound the read is cut short). */
async function loadPlacements(options: { quiet?: boolean } = {}): Promise<void> {
  placementsGeneration += 1
  const mine = placementsGeneration
  if (!options.quiet) placementsResult.value = { kind: 'loading' }
  const isSuperseded = () => mine !== placementsGeneration || !actorNames.identityHolds()
  const result = await listTaskListGroupItems(listId.value, { isSuperseded })
  if (isSuperseded()) return
  if (result.kind === 'ok') {
    placementsResult.value = { kind: 'ok', placements: result.items, truncated: result.items.length < result.total }
    return
  }
  if (result.kind === 'org_missing') {
    orgMissing.value = true
    return
  }
  placementsResult.value = { kind: 'unavailable' }
}

async function reloadBoardAutomatically(isCurrent: () => boolean): Promise<void> {
  const snapshot = await readTaskListBoardSnapshot(listId.value, isCurrent)
  if (!isCurrent()) return
  const results = [snapshot.list, snapshot.items, snapshot.groups, snapshot.placements]
  const deny = (kind: 'forbidden' | 'not_found') => {
    // An older read still in flight must not bring the list back.
    listGeneration += 1
    listResult.value = { kind }
  }
  if (results.some((result) => result.kind === 'org_missing')) {
    orgMissing.value = true
    return
  }
  if (results.some(result => result.kind === 'forbidden' || (result.kind === 'error' && result.status === 401))) {
    deny('forbidden')
    return
  }
  if (results.some(result => result.kind === 'not_found')) {
    deny('not_found')
    return
  }
  if (snapshot.list.kind !== 'ok' || snapshot.items.kind !== 'ok' || snapshot.groups.kind !== 'ok' || snapshot.placements.kind !== 'ok') {
    // A sibling read failed. Apply confirmed losses without granting new access
    // or replacing a working board with a partially loaded one.
    if (snapshot.list.kind === 'ok' && snapshot.list.list.myRole === 'read') {
      listResult.value = { kind: 'ok', list: snapshot.list.list }
    }
    if (snapshot.items.kind === 'ok') acceptItems(snapshot.items, true)
    return
  }

  listResult.value = { kind: 'ok', list: snapshot.list.list }
  acceptItems(snapshot.items)
  // Only a complete snapshot can replace both initial board reads still in flight.
  groupsGeneration += 1
  placementsGeneration += 1
  groupsResult.value = {
    kind: 'ok',
    groups: snapshot.groups.items,
    truncated: snapshot.groups.items.length < snapshot.groups.total,
  }
  placementsResult.value = {
    kind: 'ok',
    placements: snapshot.placements.items,
    truncated: snapshot.placements.items.length < snapshot.placements.total,
  }
}

async function focusAfterBoardRefresh(): Promise<void> {
  await nextTick()
  // Switching accounts or lists also unmounts the board while the new list loads.
  const listFailed = listResult.value.kind !== 'ok' && listResult.value.kind !== 'loading'
  if ((listFailed || itemsResult.value.kind === 'unavailable') && document.activeElement === document.body) {
    titleRef.value?.focus()
  }
}

/** The board's quiet re-read: the groups and the placements; with `items` (a 404, the refresh
 *  button) also the items and the list itself. Automatic responses commit as one snapshot, so any
 *  denial retires the whole stale page and transient failures retain the last good state. */
async function reloadBoard(options: { items?: boolean; isCurrent?: () => boolean } = {}): Promise<void> {
  if (options.isCurrent !== undefined) {
    await reloadBoardAutomatically(options.isCurrent)
    return
  }
  await Promise.all([
    options.items ? reloadListQuietly() : undefined,
    options.items ? loadItems({ quiet: true }) : undefined,
    loadGroups({ quiet: true }),
    loadPlacements({ quiet: true }),
  ])
}

async function refreshDueOrder(event: MouseEvent): Promise<void> {
  if (pending.value || !actorNames.identityHolds()) return
  const button = event.currentTarget as HTMLButtonElement
  // A row the user moved to can disappear along with the refresh button.
  let restoreFocus = button === document.activeElement
  const cancelRestore = () => { restoreFocus = false }
  if (restoreFocus) document.addEventListener('focusin', cancelRestore, true)
  const token = ++writeToken
  pending.value = true
  try {
    await reloadBoard({ items: true })
  } finally {
    document.removeEventListener('focusin', cancelRestore, true)
    if (token === writeToken) pending.value = false
  }
  await nextTick()
  if (token === writeToken && restoreFocus && document.activeElement === document.body) {
    if (button.isConnected) button.focus()
    else titleRef.value?.focus()
  }
}

function enterList(): void {
  void loadList()
  void loadItems()
  void loadGroups()
  void loadPlacements()
}

// RULED(2026-10-07): [R19] — the list's activity: read when the panel opens, a page at a time.
async function loadEventsFirstPage(): Promise<void> {
  eventsGeneration += 1
  const mine = eventsGeneration
  if (!actorNames.identityHolds()) return
  const switches = actorNames.identitySwitches()
  eventsResult.value = { kind: 'loading' }
  eventsLoadingMore.value = false
  eventsMoreFailed.value = false
  const result = await listTaskListEvents(listId.value, { offset: 0 })
  if (mine !== eventsGeneration || !actorNames.identityHolds()) return
  if (result.kind === 'ok') {
    eventsNextOffset.value = result.items.length
    eventsTotal.value = result.total
    eventsLastPageEmpty.value = result.items.length === 0
    eventsResult.value = { kind: 'ok', items: result.items }
    acceptActorNames(result.items, switches, 'replace')
    return
  }
  if (result.kind === 'org_missing') {
    orgMissing.value = true
    return
  }
  eventsResult.value = { kind: 'error' }
}

async function onLoadMoreEvents(): Promise<void> {
  if (eventsResult.value.kind !== 'ok' || eventsLoadingMore.value) return
  const mine = eventsGeneration
  if (!actorNames.identityHolds()) return
  const switches = actorNames.identitySwitches()
  eventsLoadingMore.value = true
  eventsMoreFailed.value = false
  const result = await listTaskListEvents(listId.value, { offset: eventsNextOffset.value })
  if (mine !== eventsGeneration || !actorNames.identityHolds()) return
  eventsLoadingMore.value = false
  const state = eventsResult.value
  if (result.kind === 'ok') {
    eventsNextOffset.value += result.items.length
    eventsTotal.value = result.total
    eventsLastPageEmpty.value = result.items.length === 0
    if (state.kind === 'ok') {
      const seen = new Set(state.items.map((event) => event.id))
      const added = result.items.filter((event) => !seen.has(event.id))
      eventsResult.value = { kind: 'ok', items: [...state.items, ...added] }
      acceptActorNames(added, switches, 'merge')
    }
    return
  }
  if (result.kind === 'org_missing') {
    orgMissing.value = true
    return
  }
  eventsMoreFailed.value = true
}

// [fe-25] the activity panel reads its first page again each time it opens, and closes on a list
// change; a row shows the actor, the event word and the time, never the payload. actorName on the
// row is the list name; a row without it still uses the directory lookup.
function toggleEvents(): void {
  eventsOpen.value = !eventsOpen.value
  if (eventsOpen.value) {
    void loadEventsFirstPage()
  } else {
    eventsGeneration += 1
  }
}

// ---- writes ----------------------------------------------------------------------------------

/** A failed write: org_missing switches to the guidance block, a 422 / 409 code goes where the
 *  caller says, 403 / 404 / anything else take the page banner. */
// [fe-24] a write's ok re-reads quietly — the content stays and the write controls stay disabled
// until the read lands; its 404 / 403 / failure only takes the banner and re-reads nothing.
function applyWriteFailure(result: WriteFailure, onCode: (code: string) => void): void {
  switch (result.kind) {
    case 'org_missing':
      orgMissing.value = true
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
      return
    default:
      banner.value = { kind: 'error' }
  }
}

function openRename(): void {
  const state = listResult.value
  if (state.kind !== 'ok' || pending.value) return
  renameDraft.value = state.list.name
  renameTyped = false
  renameError.value = null
  noteHostInteraction()
  renameOpen.value = true
  void focusAfterSwap(() => pageRef.value, 'tasks-list-detail-rename-input')
}

function onRenameInput(): void {
  renameTyped = true
  renameError.value = null
  noteHostInteraction()
}

function closeRename(): void {
  renameOpen.value = false
  renameDraft.value = ''
  renameError.value = null
}

/** The rename form's cancel button: the rename button comes back and takes focus. */
function cancelRename(): void {
  closeRename()
  void focusAfterSwap(() => pageRef.value, 'tasks-list-detail-rename')
}

// [fe-50] the remove confirmation swaps out the row's remove button, and cancel swaps it back.
function openRemoveConfirm(taskId: string): void {
  noteHostInteraction()
  confirmingRemoveId.value = taskId
  void focusAfterSwap(() => pageRef.value, 'tasks-list-detail-item-remove-confirm-yes', { attr: 'data-task-id', value: taskId })
}

function cancelRemoveConfirm(taskId: string): void {
  noteHostInteraction()
  confirmingRemoveId.value = null
  void focusAfterSwap(() => pageRef.value, 'tasks-list-detail-item-remove', { attr: 'data-task-id', value: taskId })
}

// ASSUMPTION(task-m4-fe): [D14] — the name rule (1–100 code points after normalization) is the
// server's; the pre-check only saves a round trip. The same name is still sent: the server answers
// it with a no-op 200.
// [fe-23] rename, archive and unarchive tell the lists bus on ok, a late ok included (the server
// state changed either way); adding or removing a task tells no bus.
async function onRename(): Promise<void> {
  const id = listId.value
  if (!actorNames.identityHolds() || pending.value || listResult.value.kind !== 'ok') return
  // Nothing was typed. Sending the old name could undo a rename someone else made meanwhile.
  if (!renameTyped) {
    cancelRename()
    return
  }
  renameError.value = null
  banner.value = null
  const check = checkListName(renameDraft.value)
  if (check !== 'ok') {
    renameError.value = check
    return
  }
  const name = normalizeUserText(renameDraft.value) ?? ''
  const token = ++writeToken
  pending.value = true
  try {
    const result = await renameTaskList(id, name)
    if (result.kind === 'ok') notifyListsChanged()
    if (token !== writeToken || !actorNames.identityHolds()) return
    if (result.kind === 'ok') {
      closeRename()
      await loadList({ quiet: true })
      return
    }
    applyWriteFailure(result, (code) => {
      renameError.value = code
    })
  } finally {
    if (token === writeToken) pending.value = false
  }
}

async function onArchive(archive: boolean): Promise<void> {
  const id = listId.value
  if (!actorNames.identityHolds() || pending.value || listResult.value.kind !== 'ok') return
  banner.value = null
  const token = ++writeToken
  pending.value = true
  try {
    const result = archive ? await archiveTaskList(id) : await unarchiveTaskList(id)
    if (result.kind === 'ok') notifyListsChanged()
    if (token !== writeToken || !actorNames.identityHolds()) return
    if (result.kind === 'ok') {
      await loadList({ quiet: true })
      return
    }
    applyWriteFailure(result, (code) => {
      banner.value = { kind: 'code', code }
    })
  } finally {
    if (token === writeToken) pending.value = false
  }
}

// RULED(2026-10-07): [own-25] (PR-3a, R12 (a1)) — adding needs a direct role on the task; the 404
// folds that with a missing task and an unavailable list, and the inline copy reads it that way.
async function onAddTask(): Promise<void> {
  const taskId = addTaskId.value.trim()
  if (taskId.length === 0) return
  await addTaskById(taskId, { clearInput: true })
}

/** Adds `taskId` to the list: from the task-id form (which is emptied on success) or from the task
 *  picker (which leaves the form as it is). */
async function addTaskById(taskId: string, options: { clearInput: boolean }): Promise<void> {
  const id = listId.value
  if (!actorNames.identityHolds() || pending.value) return
  addTaskError.value = null
  banner.value = null
  const token = ++writeToken
  pending.value = true
  try {
    const result = await addTaskToList(id, taskId)
    if (token !== writeToken || !actorNames.identityHolds()) return
    if (result.kind === 'ok') {
      if (options.clearInput) addTaskId.value = ''
      await refreshListItems()
      return
    }
    if (result.kind === 'not_found') {
      addTaskError.value = { kind: 'not_found' }
      return
    }
    applyWriteFailure(result, (code) => {
      addTaskError.value = { kind: 'code', code }
    })
  } finally {
    if (token === writeToken) pending.value = false
  }
}

/** The pick button: focused first (a click does not focus a button in macOS Safari), so the picker
 *  hands focus back to it on close. */
function openTaskPicker(event: MouseEvent): void {
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus()
  noteHostInteraction()
  taskPickerOpen.value = true
}

function onTaskPicked(picked: TaskPicked): void {
  taskPickerOpen.value = false
  void addTaskById(picked.id, { clearInput: false })
}

// A create sent while the list is read again would be answered after its form had been given up.
const retryingList = ref<string | null>(null)
const retryingItems = computed(() => retryingList.value === listId.value)

async function retryItems(): Promise<void> {
  if (pending.value || retryingItems.value || !actorNames.identityHolds()) return
  const id = listId.value
  retryingList.value = id
  try {
    await rereadItems()
  } finally {
    if (retryingList.value === id) retryingList.value = null
  }
}

async function rereadItems(): Promise<void> {
  titleRef.value?.focus()
  const id = listId.value
  // The role first: a member who can only read now must not get the kept form back.
  if (!await loadList({ quiet: true, keepOnError: true })) return
  if (id !== listId.value || listResult.value.kind !== 'ok' || !actorNames.identityHolds()) return
  await Promise.all([loadItems(), loadPlacements({ quiet: true })])
}

async function refreshListItems(): Promise<void> {
  await Promise.all([loadItems({ quiet: true }), loadPlacements({ quiet: true })])
}

async function runListTaskCreation(
  action: (id: string, isCurrent: () => boolean) => Promise<string[] | null>,
): Promise<void> {
  if (pending.value || retryingItems.value || !canCreateInList.value || !actorNames.identityHolds()) return
  const id = listId.value
  hiddenCreatedId.value = null
  banner.value = null
  addTaskError.value = null
  const identity = actorNames.identitySwitches()
  const token = ++writeToken
  const isCurrent = () => token === writeToken && id === listId.value && canCreateInList.value
    && actorNames.identityHolds() && identity === actorNames.identitySwitches()
  pending.value = true
  try {
    const taskIds = await action(id, isCurrent)
    if (!taskIds || !isCurrent()) return
    await refreshListItems()
    if (!isCurrent()) return
    const hidden = loadedItems.value.find(item => taskIds.includes(item.id) && !matchesFilters(item))
    if (hidden) hiddenCreatedId.value = hidden.id
  } finally {
    if (token === writeToken) pending.value = false
  }
}

async function onRemoveTask(taskId: string): Promise<void> {
  const id = listId.value
  if (!actorNames.identityHolds() || pending.value) return
  const interaction = hostInteractionGeneration()
  let group: Element | null = null
  banner.value = null
  const token = ++writeToken
  pending.value = true
  try {
    const result = await removeTaskFromList(id, taskId)
    if (token !== writeToken || !actorNames.identityHolds()) return
    // The flat list may have been replaced by groups while the request was in flight.
    group = pageRef.value?.querySelector('[data-testid="tasks-list-detail-item-remove-confirm"]')?.closest('.tasks-group') ?? null
    confirmingRemoveId.value = null
    if (result.kind === 'ok') {
      await refreshListItems()
    } else {
      applyWriteFailure(result, (code) => {
        banner.value = { kind: 'code', code }
      })
    }
  } finally {
    if (token === writeToken) pending.value = false
  }
  await nextTick()
  if (token !== writeToken || interaction !== hostInteractionGeneration() || document.activeElement !== document.body) return
  const row = Array.from(pageRef.value?.querySelectorAll<HTMLElement>('[data-task-id]') ?? []).find(
    element => element.dataset.taskId === taskId,
  )
  const organize = group?.isConnected
    ? group.querySelector<HTMLElement>('[data-testid="tasks-group-organize"]:enabled')
    : pageRef.value?.querySelector<HTMLElement>('[aria-controls="tasks-group-flat"]:enabled')
  const target = row?.querySelector<HTMLElement>('[data-testid="tasks-list-detail-item-remove"]:enabled') ?? organize ?? titleRef.value
  target?.focus()
}

// ---- the members dialog ----------------------------------------------------------------------

/** The dialog closed: focus goes back to the button that opened it. */
function closeMembers(): void {
  membersOpen.value = false
  void nextTick(() => membersButton.value?.focus())
}

/** The first click that discovers a different reader refreshes the page instead of opening the old list. */
function onOpenMembers(): void {
  if (!actorNames.identityHolds()) return
  noteHostInteraction()
  membersOpen.value = true
}

/** The viewer left the list (the dialog has told the lists bus): the list is no longer theirs to
 *  read, so the page goes to `/tasks`. */
function onLeftList(): void {
  membersOpen.value = false
  void router.push('/tasks')
}

/** The dialog's re-read of the list after a transfer or a 404: quiet, the page keeps its content. */
async function reloadListQuietly(): Promise<void> {
  await loadList({ quiet: true })
}

// ---- lifecycle -------------------------------------------------------------------------------

/** Everything that belongs to the list that was showing. */
function resetPage(): void {
  missedReminderId.value = null
  hostInteractions += 1
  filtersPanel.expanded = false
  resetFilters()
  sortOrder.value = 'list'
  listGeneration += 1
  itemsGeneration += 1
  groupsGeneration += 1
  placementsGeneration += 1
  eventsGeneration += 1
  writeToken += 1
  eventsOpen.value = false
  membersOpen.value = false
  taskPickerOpen.value = false
  pending.value = false
  banner.value = null
  closeRename()
  addTaskId.value = ''
  addTaskByIdOpen.value = false
  addTaskError.value = null
  confirmingRemoveId.value = null
  eventsResult.value = { kind: 'loading' }
  eventsMoreFailed.value = false
  eventsLoadingMore.value = false
  actorNames.clear()
  clearScopedActorNames()
}

watch(listId, () => {
  if (contextState.value?.state !== 'ready') return
  resetPage()
  enterList()
})

let left = false

function reloadForAccount(): void {
  if (left) return
  createForm.value?.reset()
  itemsReadFor.value = null
  resetPage()
  contextState.value = null
  orgMissing.value = false
  listResult.value = { kind: 'loading' }
  itemsResult.value = { kind: 'loading' }
  groupsResult.value = { kind: 'loading' }
  placementsResult.value = { kind: 'loading' }
  currentUserId.value = null
  currentUserStatus.value = 'pending'
  currentUserFetchStarted = false
  void loadPageContext()
}

async function loadPageContext(): Promise<void> {
  const identity = actorNames.identitySwitches()
  const context = await loadTasksContext()
  if (left || !actorNames.identityHolds() || identity !== actorNames.identitySwitches()) return
  contextState.value = context
  if (context.state !== 'ready') return
  const returnState = takeTaskListState(listId.value)
  searchInput.value = returnState.search
  statusFilter.value = returnState.status
  overdueOnly.value = returnState.overdueOnly
  assigneeFilter.value = returnState.assignee
  sortOrder.value = returnState.sort
  void ensureCurrentUser()
  enterList()
}

onMounted(loadPageContext)

onBeforeUnmount(() => {
  left = true
  listGeneration += 1
  itemsGeneration += 1
  groupsGeneration += 1
  placementsGeneration += 1
  eventsGeneration += 1
  writeToken += 1
  actorNames.dispose()
})
</script>

<style scoped>
.tasks-list-page {
  padding: 24px;
  max-width: 880px;
}

.tasks-list-page__header h1 {
  margin: 0 0 8px;
}

.tasks-list-page__body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.tasks-list-page__meta,
.tasks-list-page__summary,
.tasks-list-page__actions,
.tasks-list-page__rename,
.tasks-list-page__add-task,
.tasks-list-page__pick-task {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.tasks-list-page__link-button {
  border: none;
  background: none;
  padding: 0;
  color: var(--ms-color-primary, #409eff);
  cursor: pointer;
}

.tasks-list-page__summary {
  margin-bottom: 8px;
}

.tasks-list-page__summary button[aria-pressed="true"] {
  font-weight: bold;
  text-decoration: underline;
}

.tasks-list-page__filters {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 8px;
}

.tasks-list-page__filters > div {
  display: grid;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
}

.tasks-list-page__assignees {
  overflow-wrap: anywhere;
}

.tasks-list-page__filters small {
  margin-inline-start: 6px;
}

.tasks-list-page__filters input,
.tasks-list-page__filters select {
  box-sizing: border-box;
  min-width: 0;
  max-width: 100%;
}

.tasks-list-page__event-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.tasks-list-page__event {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  padding: 6px 0;
  border-bottom: 1px solid var(--el-border-color-lighter, #eee);
}

.tasks-list-page__message {
  color: var(--el-text-color-secondary, #666);
}

.tasks-list-page__error {
  flex-basis: 100%;
  margin: 0;
  color: var(--el-color-danger, #c45656);
}

/* Up to 960px: long words in block text (list names) break instead of widening the page
   (`break-word` leaves min-content sizes alone, so labels in flex rows keep their words); the
   rename and add-task inputs can narrow with the page; task titles in board rows, and event rows
   (which wrap, so only a part wider than the whole line, such as a long actor id, breaks) may
   break anywhere. */
@media (max-width: 960px) {
  .tasks-list-page {
    overflow-wrap: break-word;
  }

  .tasks-list-page__rename input,
  .tasks-list-page__add-task input {
    max-width: 100%;
    min-width: 0;
  }

  .tasks-list-page__items a,
  .tasks-list-page__event {
    overflow-wrap: anywhere;
  }
}

/* Narrow screens: the same breakpoint and page padding as the task centre home. The task title in
   a board row starts at 10em and grows up to its own width, so it stays on the drag handle's line
   and the status, due date and actions move to the next line instead. */
@media (max-width: 720px) {
  .tasks-list-page {
    padding: 16px;
  }

  .tasks-list-page__items a {
    flex: 1 1 10em;
    min-width: 0;
    max-width: max-content;
  }
}

@media (max-width: 640px) {
  .tasks-list-page--compact {
    overflow-wrap: anywhere;
  }

  .tasks-list-page--compact .tasks-list-page__header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 4px 8px;
    margin-bottom: 4px;
  }

  .tasks-list-page--compact h1 {
    margin: 0;
    font-size: 1.4rem;
  }

  .tasks-list-page--compact .tasks-list-page__body {
    gap: 8px;
  }

  .tasks-list-page--compact :deep(:is(button, select, input, a)) {
    min-height: 32px;
    max-width: 100%;
    box-sizing: border-box;
  }

  .tasks-list-page--compact :deep(a) {
    display: inline-flex;
    align-items: center;
  }

  .tasks-list-page__filters[hidden] {
    display: none;
  }
}
</style>
