<template>
  <div ref="root" class="todo-center" data-testid="todo-center">
    <h1 class="todo-center__title" tabindex="-1">{{ isZh ? '我的待办' : 'My to-dos' }}</h1>

    <div v-if="canWriteTasks()" :key="createEpoch">
      <div class="todo-center__create">
        <input
          ref="createInput" :value="createTitle" type="text" autocomplete="off" data-testid="todo-create-title"
          :aria-label="t.todoCreate" :placeholder="t.todoCreate" :readonly="creating"
          @input="onTitleInput" @keydown.enter="onTitleEnter"
          @compositionstart="composing = true" @compositionend="composing = false" @change="composing = false"
        />
        <button
          type="button" data-testid="todo-create-submit" :disabled="creating || composing || !createTitle.trim()"
          @keydown.enter="ignoreHeldKey" @click="$event.detail < 2 && saveTask()"
        >{{ creating ? t.editorSaving : createError === 'todoUnconfirmed' ? t.todoRetry : t.save }}</button>
      </div>
      <div role="status">
        <p v-if="createdHref || createError" class="todo-center__status todo-center__notice" data-testid="todo-create-notice">
          <template v-if="createdHref">
            {{ t.todoSaved }}
            <router-link :to="createdHref" @click.capture="rememberPosition($event, createdHref)">{{ t.detailTitle }}</router-link>
          </template>
          <template v-else-if="createError">{{ t[createError] }}</template>
        </p>
      </div>
    </div>

    <div role="status">
      <p v-if="notice" class="todo-center__status todo-center__notice" data-testid="todo-quick-notice">
        <template v-if="notice.kind === 'completed'">{{ isZh ? '任务已完成' : 'Task completed.' }}</template>
        <template v-else-if="notice.kind === 'personal'">{{ isZh ? '你已完成，其他负责人仍需处理' : 'You completed your part. Other assignees are still working.' }}</template>
        <template v-else-if="notice.kind === 'uncertain'">{{ isZh ? '无法确认结果，请先核对任务状态' : 'Could not confirm the result. Check the task before trying again.' }}</template>
        <template v-else>{{ isZh ? '暂时无法完成，请查看任务详情' : 'Unable to complete this task. Check its details.' }}</template>
        <router-link
          v-if="notice.kind !== 'changed'"
          :to="notice.href"
          @click.capture="rememberPosition($event, notice.href)"
        >{{ isZh ? '查看详情' : 'View details' }} · {{ notice.title }}</router-link>
      </p>
    </div>

    <QuickApproval ref="decision" :is-zh="isZh" @refresh="refresh" />

    <p
      v-if="loadFailed"
      class="todo-center__status todo-center__status--failed"
      data-testid="todo-center-load-failed"
      role="alert"
    >
      {{ isZh ? '待办列表暂时无法加载,请稍后重试' : 'Could not load your to-dos right now. Please try again later.' }}
      <button type="button" @click="refresh">{{ isZh ? '重试' : 'Retry' }}</button>
    </p>

    <!-- The picker keeps an illegal draft that the model does not. Hiding this block must not unmount it, or a failed refresh paints the last accepted day while the draft still blocks the list. -->
    <div v-show="!loadFailed">
      <div v-show="groups.length" class="todo-center__toolbar">
        <div class="todo-center__filters" role="group" :aria-label="isZh ? '来源' : 'Source'">
          <button
            v-for="key in filters" :key="key"
            type="button" :data-testid="`todo-filter-${key}`"
            :aria-pressed="source === key" @click="chooseSource(key)"
          >
            {{ sourceLabel(key) }}
            <span>{{ countFor(key) ?? '—' }}</span>
          </button>
        </div>
        <div class="todo-center__search">
          <input
            ref="searchInput" v-model="query" type="search" autocomplete="off"
            data-testid="todo-search" :aria-label="searchLabel" :placeholder="searchLabel"
          />
          <button
            v-if="query" type="button" data-testid="todo-search-clear"
            :aria-label="isZh ? '清除搜索' : 'Clear search'" @click="clearSearch"
          >×</button>
        </div>
        <label>
          {{ isZh ? '排序' : 'Sort' }}
          <select v-model="sort" data-testid="todo-sort" @change="goToPage(1)">
            <option value="updated">{{ isZh ? '最近更新' : 'Latest update' }}</option>
            <option value="due">{{ isZh ? '最早截止' : 'Earliest due' }}</option>
          </select>
        </label>
        <div class="todo-center__due">
          <label>
            {{ isZh ? '截止' : 'Due' }}
            <select v-model="due" data-testid="todo-due-filter" @change="onDueFilterChange">
              <option value="all">{{ isZh ? '不限' : 'Any date' }}</option>
              <option value="today">{{ isZh ? '今天' : 'Today' }}</option>
              <option value="tomorrow">{{ isZh ? '明天' : 'Tomorrow' }}</option>
              <option value="week">{{ isZh ? '本周' : 'This week' }}</option>
              <option value="overdue">{{ isZh ? '已逾期' : 'Overdue' }}</option>
              <option value="due_now">{{ isZh ? '逾期与今天到期' : 'Overdue or due today' }}</option>
              <option value="date">{{ isZh ? '指定日期' : 'Specific date' }}</option>
            </select>
          </label>
          <MsDatePicker
            v-if="due === 'date'"
            v-model="dueDate"
            :today="localTodayIso(now)"
            quick
            data-testid="todo-due-date"
            :aria-label="isZh ? '指定日期' : 'Specific date'"
            @invalid="onDueInvalid"
          />
        </div>
      </div>
      <p
        v-if="loading"
        class="todo-center__status"
        :class="{ 'todo-center__status--background': groups.length > 0 }"
        role="status"
        data-testid="todo-center-loading"
      >{{ isZh ? '加载中…' : 'Loading…' }}</p>
      <p v-else-if="incomplete" data-testid="todo-more-failed" role="status" class="todo-center__status todo-center__status--unavailable">
        {{ isZh ? '部分任务未能载入，当前仅显示已加载的待办。' : 'Some tasks could not be loaded. Only available items are shown.' }}
        <button type="button" @click="refresh">{{ isZh ? '重试' : 'Retry' }}</button>
      </p>
      <p
        v-if="dueDateBlocked"
        class="todo-center__status"
        role="status"
        data-testid="todo-due-hint"
      >{{ isZh ? '请选择或修正日期。' : 'Choose or correct the date.' }}</p>
      <p
        v-if="noMatches"
        data-testid="todo-no-match" class="todo-center__status" role="status"
      >
        <template v-if="keyword">{{ isZh ? '没有匹配的待办，请试试其他关键词' : 'No matching to-dos. Try a different search.' }}</template>
        <template v-else>
          {{ isZh ? '没有符合该截止日期的待办。' : 'No to-dos match this due date.' }}
          <button type="button" @click="clearDueFilter">{{ isZh ? '清除筛选' : 'Clear filter' }}</button>
        </template>
      </p>
      <section
        v-for="group in visibleGroups"
        :key="group.source"
        class="todo-center__group"
        :data-testid="`todo-center-group-${group.source}`"
      >
        <h2 class="todo-center__group-title">{{ sourceLabel(group.source) }}</h2>

        <!-- 判据 B negative control: `unavailable` and "checked, zero items" must never share a
             DOM shape — one says "could not tell", the other says "told you: none". -->
        <p
          v-if="group.status === 'unavailable'"
          class="todo-center__status todo-center__status--unavailable"
          data-testid="todo-center-group-unavailable"
          role="status"
        >
          {{ isZh ? '暂时无法查看，请稍后重试' : "Can't be shown right now — please try again shortly." }}
        </p>
        <button v-if="group.status === 'unavailable'" type="button" @click="refresh">{{ isZh ? '重试' : 'Retry' }}</button>
        <p
          v-else-if="group.items.length === 0"
          class="todo-center__status todo-center__status--empty"
          data-testid="todo-center-group-empty"
        >
          {{ isZh ? '暂无待办' : 'Nothing pending' }}
        </p>
        <ul v-else class="todo-center__items">
          <li
            v-for="item in group.items" :key="`${item.source}:${item.id}`"
            class="todo-center__item" :data-todo-key="`${item.source}:${item.id}`"
          >
            <span v-if="group.source === 'all'" class="todo-center__source">{{ sourceLabel(item.source) }}</span>
            <!-- P3-6 (gate `impl-gate-B2-round1-20260918.md`): a source-produced href that is not a
                 site-relative path renders INERT (this branch), never a `<router-link>` that would
                 silently resolve to a no-op/broken route — see `isSameOriginRelativeHref`'s docblock
                 below for why this is not an open-redirect fix (`router-link` never treats the string
                 as a URL to follow). -->
            <button
              v-if="isQuickApprovalEligible(item)"
              type="button"
              class="todo-center__quick-approval"
              data-testid="todo-approval-open"
              :aria-label="(isZh ? '快捷审批 ' : 'Quick approval ') + item.title"
              @click="openDecision(item.id)"
            >{{ isZh ? '快捷审批' : 'Quick approval' }}</button>
            <router-link
              v-else-if="isDetailsApproval(item)"
              :to="item.href"
              class="todo-center__quick-approval"
              data-testid="todo-approval-review"
              :aria-label="(isZh ? '查看并审批 ' : 'Review and decide ') + item.title"
              @click.capture="rememberPosition($event, item.href)"
            >{{ isZh ? '查看并审批' : 'Review and decide' }}</router-link>
            <span
              v-if="!item.navigable"
              class="todo-center__item-link todo-center__item-link--unlinkable"
              data-testid="todo-center-item-unlinkable"
            >
              <span class="todo-center__item-main">
                <span class="todo-center__item-title">{{ item.title }}</span>
                <span
                  v-if="item.cancelRound"
                  class="todo-center__pill todo-center__pill--subtype"
                  data-testid="todo-center-item-subtype"
                  data-subtype="cancel-round"
                >{{ cancelRoundSubtypeLabel() }}</span>
              </span>
              <span
                v-if="item.actionable === false"
                class="todo-center__pill todo-center__pill--view-only"
                data-testid="todo-center-item-view-only"
              >{{ isZh ? '仅查看' : 'View only' }}</span>
            </span>
            <router-link
              v-else
              :to="item.href"
              class="todo-center__item-link"
              data-testid="todo-center-item"
              @click.capture="rememberPosition($event, item.href)"
            >
              <span class="todo-center__item-main">
                <span class="todo-center__item-title">{{ item.title }}</span>
                <!-- 撤销锁增补 P-11 (b) (owner 2026-09-29 18:3x 「Shown + subtype label (Recommended)」): a cancel
                     round carries a sub-type label picked by `workflowKey`, never by the title prefix. The
                     link is the server's `href` (P-11 (a): the original leave), passed through untouched. -->
                <span
                  v-if="item.cancelRound"
                  class="todo-center__pill todo-center__pill--subtype"
                  data-testid="todo-center-item-subtype"
                  data-subtype="cancel-round"
                >{{ cancelRoundSubtypeLabel() }}</span>
                <!-- Show the supplied update time and optional due information. All-day tasks
                     use their stored date so the viewer's time zone cannot shift the day. -->
                <span class="todo-center__item-meta" data-testid="todo-center-item-meta">
                  <span data-testid="todo-center-item-updated-at">{{ updatedAtLabel(item.updatedAt, item) }}</span>
                  <span v-if="hasDueLabel(item)" data-testid="todo-center-item-due-at">{{ dueAtLabel(item) }}</span>
                </span>
              </span>
              <!-- 判据 C′: an item the viewer cannot currently act on renders visibly differently
                   from an actionable one (a view-only pill), never the same shape. Absent when the
                   source has no such notion (item.actionable === undefined) — nothing to render. -->
              <span
                v-if="item.actionable === false"
                class="todo-center__pill todo-center__pill--view-only"
                data-testid="todo-center-item-view-only"
              >{{ isZh ? '仅查看' : 'View only' }}</span>
            </router-link>
            <template v-if="canFinish(item)">
              <span v-if="confirmId === item.id" class="todo-center__confirmation">
                <button
                  type="button" class="todo-center__complete" data-testid="todo-quick-confirm"
                  :aria-label="(isZh ? '确认完成整项任务 ' : 'Confirm for everyone ') + item.title"
                  @keydown.enter="ignoreHeldKey"
                  @click="quickAction($event, item, 'confirm')"
                >{{ isZh ? '确认完成整项任务' : 'Confirm for everyone' }}</button>
                <button
                  type="button" class="todo-center__complete" data-testid="todo-quick-cancel"
                  @keydown.enter="ignoreHeldKey"
                  @click="quickAction($event, item, 'cancel')"
                >{{ isZh ? '取消' : 'Cancel' }}</button>
              </span>
              <button
                v-else type="button" class="todo-center__complete"
                data-testid="todo-quick-complete" :disabled="activeId !== null"
                :aria-label="(isZh ? '完成任务 ' : 'Complete task ') + item.title"
                @keydown.enter="ignoreHeldKey"
                @click="quickAction($event, item, 'complete')"
              >
                {{ activeId === item.id ? (isZh ? '提交中…' : 'Saving…') : (isZh ? '完成' : 'Complete') }}
              </button>
            </template>
          </li>
        </ul>
      </section>
      <nav v-if="totalPages > 1 && !waitingForReminder" class="todo-center__pager" :aria-label="isZh ? '待办分页' : 'To-do pages'">
        <button type="button" data-testid="todo-previous" :disabled="page === 1" @click="goToPage(page - 1)">
          {{ isZh ? '上一页' : 'Previous' }}
        </button>
        <span aria-live="polite">{{ page }} / {{ totalPages }}</span>
        <button type="button" data-testid="todo-next" :disabled="page === totalPages" @click="goToPage(page + 1)">
          {{ isZh ? '下一页' : 'Next' }}
        </button>
      </nav>

      <p
        v-if="!loading && groups.length === 0"
        class="todo-center__status"
        data-testid="todo-center-no-sources"
      >
        {{ isZh ? '暂无可用的待办来源' : 'No todo sources are registered' }}
      </p>
    </div>
  </div>
</template>

<script setup lang="ts">
// Todo Center page (B-2 phase 2, todo-center-design-lock v2.14 §4 front-end half).
//
// GROUPING RULE, and why it is the one thing this file must get right: groups are derived from
// `response.sources` (every registered source name, each already carrying its own `ok`/`unavailable`
// status), NOT from `response.items`. An `unavailable` source contributes zero items by
// construction (`pending-source-registry.ts`'s fail-closed catch) — deriving groups from `items`
// alone would make that source's group silently vanish, rendering byte-identical to "checked this
// source, it had nothing" (`ok` + 0 items). Lock §5 判据 B's negative control names exactly this:
// the two must never share a DOM shape. `sources`-driven grouping is what keeps them apart.
//
// 判据 E (代数守卫): copied WHOLE from `ApprovalTodoBadge.vue`'s mechanism (not re-derived item by
// item — see that file's docblock for why the microtask defer + `hasSession()` gate around the
// re-read are load-bearing, not incidental). Two independent monotonic-generation bumps:
//   * `refresh()`'s own bump discards a stale response when the transition issues its OWN new read
//     (a session remains — org/account switch).
//   * the auth-transition listener's bump discards a stale response when the transition issues NO
//     new read of its own (sign-out — nothing else would supersede the in-flight read).
// Both clear the rendered state synchronously on transition so the departing principal's list never
// lingers for the width of the new read.
//
// The list refreshes on a count signal and after a reconnect. Final complete task reads retire absent
// or ineligible pre-submit quick actions; partial reads preserve them.
// Permission or account changes invalidate the list and the socket subscription.
// Block pushes until the auth funnel has finished writing the new session.
//
// Wrapped in try/catch like the badge, for a different reason: `router-view` in `App.vue` carries
// no `ShellChromeBoundary` (that only wraps nav-shell children), so a throw from this composable's
// setup would not be isolated to this route the way the badge's throw is isolated to the nav — it
// would propagate up uncaught. Losing it degrades the page to "loads once on mount and on auth
// transitions", which is still a correct, honest page.
//
// HREF GUARD (fix round 2, gate `impl-gate-B2-round1-20260918.md` P3-6): `approval-pending-source.ts`
// only ever produces `/approvals/<id>` today, so this is defensive, not a fix for an observed
// production bug — but the lock leaves `href`'s shape unconstrained for any FUTURE source
// registered ahead of this one. This is NOT an open-redirect fix: `router-link`'s `:to` resolves
// whatever string it is given as an internal ROUTE PATH via `router.resolve`, it never navigates
// the browser to an arbitrary URL, so an absolute/off-site href cannot make this page leave the
// site. The actual failure mode is SILENCE — a non-route-shaped string resolves to a no-op or a
// broken route, and the row still looks like a normal, clickable link. Lock §4's literal text
// ("点击 `href` 导航") describes the navigation mechanism when it happens; it does not require every
// row to render as a link, so a malformed href renders the row INERT (no `<router-link>`, see
// template) plus a `console.error` so the condition is discoverable — never a link that quietly
// does nothing on click.
// H-4 (B-3 polish, 2026-09-22, closes real-browser-acceptance-20260920.md findings F-5/F-6):
// Each item shows its update time and any supplied due timestamp. All-day tasks show their
// stored due date instead, preserving the calendar day across viewer time zones.
//   * F-6 — the C′ "view-only" pill's CODE predates this slice (already shipped and unit-tested,
//     see the mutation-guarded case in `TodoCenterView.spec.ts`); this slice's job was only to
//     exercise it in a REAL browser, which needed a real seat that is active-and-counted but not
//     on the current node — no template/script change here, see the verification MD.
//   * The per-source "could not be checked" copy (`group.status === 'unavailable'` branch below)
//     was reworded to drop "该来源"/"this source" — the internal `PendingSourceRegistry` grouping
//     vocabulary — since the group's own heading already names the domain (`sourceLabel()`); the
//     message itself no longer needs to repeat which internal bucket failed. Same discriminability
//     contract as before (lock §5 判据 B): still its own paragraph, own `data-testid`, never the
//     same shape as the zero-items empty state.
import { computed, getCurrentInstance, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { rememberTodoPosition, takeTodoPosition, type TodoPosition } from '../todoReturn'
import { compareTodoItems } from '../todoSort'
import { civilIso, localTodayIso } from '../../shared/date/calendarDate'
import MsDatePicker from '../../shared/date/MsDatePicker.vue'
import { isAllDayTodo, isTodoDueFilter, matchesTodoDue, useTodoDueClock, type TodoDueFilter } from '../todoDue'
import { loadAdditionalTasks, PAGE_SIZE } from '../todoPages'
import { getTodoItems, getTodoTaskPage, type PendingItem, type PendingSourceStatus, type TodoItemsResponse } from '../api'
import { useLocale } from '../../composables/useLocale'
import { getAuthPrincipalKey, readAuthSessionSignature } from '../../composables/authPrincipal'
import { onTodoSessionChange, todoSessionGuard } from '../session'
import { useTodoCountsRealtime, type TodoCountsUpdatedPayload } from '../useTodoCountsRealtime'
import { isCancelRoundWorkflow } from '../../approvals/cancelRound'
import QuickApproval from '../QuickApproval.vue'
import { TASKS_SIGNAL_WINDOW_MS } from '../../tasks/useTasksBadge'
import { useAuth } from '../../composables/useAuth'
import { useFeatureFlags } from '../../stores/featureFlags'
import { canDispatchTasks } from '../../tasks/tasksAccess'
import { TASKS_EN, TASKS_ZH } from '../../tasks/labels'
import { checkTaskTitle } from '../../tasks/tasksDraft'
import { isInputMethodKey } from '../../tasks/focusTrap'
import { createTaskAttempt } from '../../tasks/taskCreateAttempt'
import { createTask } from '../../tasks/tasksApi'
import { notifyTasksChanged } from '../../tasks/tasksBadgeBus'
import { useQuickTask } from '../useQuickTask'
import { apiFetch } from '../../utils/api'
import { listApprovals } from '../../approvals/api'
import { ATTENDANCE_WORKFLOW_KEY } from '../../views/approval/attendanceRowDisplay'
import { formatAttendanceRowInstant, readDeviceTimezone } from '../../views/attendance/attendanceCompanyZoneDisplay'
import { useAttendanceCompanyTimezone } from '../../views/attendance/useAttendanceCompanyTimezone'

interface RenderableItem extends PendingItem {
  normalizedTitle: string
  // Precomputed once per `applyResult()` call (not re-evaluated per render in the template) —
  // whether `href` is safe to hand to `router-link`. See the HREF GUARD file-level note.
  navigable: boolean
  // P-11 (b): the item is a cancel round (`workflowKey === 'approval.cancel-round'`). The `href`
  // is the server's (P-11 (a): the original leave) and is passed through untouched.
  cancelRound: boolean
}

interface TodoGroup {
  source: string
  status: PendingSourceStatus
  items: RenderableItem[]
}

// A site-relative path: starts with exactly one leading `/` (not `//`, which a browser/router can
// treat as protocol-relative), not a backslash variant of the same trick, and carries no URL scheme
// (`javascript:`, `https:`, ...) before its first `/`/`?`/`#` — rejected defensively even though
// `router-link` would not execute it as a URL. Local to this component, not exported: unrelated to
// `isTodoResponseDegraded` (`todo/api.ts`), which only `ApprovalTodoBadge.vue` calls — this page is
// the only consumer of `item.href`, so there is nothing here to centralize with anything else (see
// `todo/api.ts`'s corrected docblock for the sibling mistake of overclaiming a shared rule that had
// only one caller).
function isSameOriginRelativeHref(href: string): boolean {
  if (typeof href !== 'string' || href.length === 0) return false
  if (!href.startsWith('/') || href.startsWith('//') || href.startsWith('/\\')) return false
  return !/^\/[^/?#]*:/.test(href)
}

/**
 * F-5 closure (real-browser-acceptance-20260920.md): render `item.updatedAt`/`item.dueAt`
 * (both plain ISO strings off the wire per `PendingItem`, `todo/api.ts`) instead of leaving them
 * unused. Mirrors the house pattern already used for approval detail dates
 * (`approvals/detailField.ts`'s `formatDisplayDate`: locale `toLocaleString`, raw value passed
 * through unchanged rather than surfacing JS's "Invalid Date" string when a value fails to parse)
 * — not centralized with it because that function is private to its own module and this page is
 * the only other caller; duplicating the four-line guard is cheaper than exporting a shared util
 * for one second caller. Locale-aware here (that helper is zh-CN only) since this page already
 * branches on `isZh` for every other string.
 */
function formatItemTimestamp(value: string, locale: string): string {
  // Defensive against a future source violating its own `updatedAt: string` (non-optional) type at
  // runtime: `new Date(undefined)` is NOT NaN-as-a-date-parse-failure, it IS an Invalid Date, but
  // `Number.isNaN(...getTime())` still catches it — so `undefined`/`null` fall into the SAME
  // pass-through branch as an unparseable string rather than rendering "Invalid Date" (the same
  // failure mode `detailField.ts`'s `formatDisplayDate` guards against). Rendered as '' rather than
  // the literal word "undefined" so a missing value degrades to "no timestamp shown" instead of a
  // visibly broken string.
  if (value === undefined || value === null) return ''
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString(locale)
}

function updatedAtLabel(value: string, item?: PendingItem): string {
  const stamp = (item && isAttendanceTodoItem(item) ? attendanceTodoTimestamps.value.get(item.id) : null)
    ?? formatItemTimestamp(value, isZh.value ? 'zh-CN' : 'en-US')
  if (stamp === '') return ''
  return isZh.value ? `更新于 ${stamp}` : `Updated ${stamp}`
}

function hasDueLabel(item: PendingItem): boolean {
  return Boolean(item.dueAt) || isAllDayTodo(item)
}

function dueAtLabel(item: PendingItem): string {
  let stamp = item.dueDate
  if (!isAllDayTodo(item)) {
    if (!item.dueAt) return ''
    stamp = formatItemTimestamp(item.dueAt, isZh.value ? 'zh-CN' : 'en-US')
  }
  return isZh.value ? `截止 ${stamp}` : `Due ${stamp}`
}

function cancelRoundSubtypeLabel(): string {
  return isZh.value ? '撤销申请' : 'Cancellation request'
}

const SOURCE_LABELS_ZH: Record<string, string> = { approval: '审批', handler: '办理', task: '任务' }
const SOURCE_LABELS_EN: Record<string, string> = { approval: 'Approvals', handler: 'Process steps', task: 'Tasks' }

function hasSession(): boolean {
  try {
    return getAuthPrincipalKey() !== null
  } catch {
    // A storage read can throw (Safari private mode). "Cannot tell" is not "signed out", so the
    // re-read is still issued and the server decides — same rationale as the badge's identical guard.
    return true
  }
}

const { isZh } = useLocale()
const auth = useAuth()

const features = useFeatureFlags()
const { activeId, confirmId, notice, complete, reset, retireUnlessEligible } = useQuickTask(readTodos)
let listSession = readAuthSessionSignature()

function canWriteTasks(): boolean {
  return canDispatchTasks({ ...features, hasPermission: auth.hasPermission })
}

const t = computed(() => isZh.value ? TASKS_ZH : TASKS_EN)
const createInput = ref<HTMLInputElement | null>(null)
const createTitle = ref('')
const composing = ref(false)
const creating = ref(false)
const createdHref = ref('')
const createError = ref<'createInvalidTitle' | 'createFailed' | 'createKeyConflict' | 'todoUnconfirmed' | null>(null)
const attempt = createTaskAttempt()
const createEpoch = ref(0)

function resetCreate(): void {
  // Retire the input along with its unfinished composition.
  createEpoch.value += 1
  attempt.reset()
  composing.value = false
  creating.value = false
  createTitle.value = ''
  createdHref.value = ''
  createError.value = null
}

function onTitleInput(event: Event): void {
  if (listSession === 'invalid' || creating.value || !createInput.value || event.target !== createInput.value) return
  createTitle.value = createInput.value.value
  createError.value = null
}

function onTitleEnter(event: KeyboardEvent): void {
  if (!event.repeat && !isInputMethodKey(event)) void saveTask()
}

async function saveTask(): Promise<void> {
  const title = createTitle.value.trim()
  if (!title || composing.value || creating.value || !canWriteTasks()) return
  if (listSession === 'invalid' || listSession !== readAuthSessionSignature()) return resetCreate()
  createdHref.value = ''
  if (checkTaskTitle(title) !== 'ok') {
    createError.value = 'createInvalidTitle'
    return
  }
  const epoch = createEpoch.value
  const createKey = attempt.keyFor({ title })
  creating.value = true
  createError.value = null
  const result = await createTask({ title, createKey })
  if (disposed || epoch !== createEpoch.value) return
  if (listSession !== readAuthSessionSignature() || !canWriteTasks()) return resetCreate()
  creating.value = false
  attempt.settle(createKey, result)
  if (result.kind === 'ok') {
    createTitle.value = ''
    createdHref.value = `/tasks/${encodeURIComponent(result.id)}`
    notifyTasksChanged()
    void refresh()
  } else if (result.kind === 'error' && result.status === 409) {
    createError.value = 'createKeyConflict'
    attempt.release(createKey)
  } else if (result.kind === 'error' && (!result.status || result.status < 400 || result.status === 408 || result.status >= 500)) {
    createError.value = 'todoUnconfirmed'
  } else {
    createError.value = result.kind === 'invalid_title' ? 'createInvalidTitle' : 'createFailed'
  }
}

function canFinish(item: RenderableItem): boolean {
  return item.source === 'task' && item.navigable && item.actionable !== false
    && item.href === `/tasks/${item.id}` && /^tsk_[A-Za-z0-9]+$/.test(item.id)
    && canWriteTasks()
}

function finish(item: RenderableItem, confirmed: boolean): Promise<void> {
  const signature = listSession
  return complete(item, () => auth.getCurrentUserId(false, { revalidate: true }), () => {
    if (signature === 'invalid' || signature !== readAuthSessionSignature() || !canFinish(item)) {
      throw new Error('TODO_ACCESS_CHANGED')
    }
  }, confirmed)
}

const root = ref<HTMLElement | null>(null)
let restore = takeTodoPosition()
const source = ref(restore?.source ?? 'all')
const sort = ref(restore?.sort ?? 'updated')
const searchInput = ref<HTMLInputElement | null>(null)
const searchLabel = computed(() => isZh.value ? '搜索待办标题' : 'Search to-do titles')
const query = ref(restore?.query ?? '')
const page = ref(restore?.page ?? 1)
const due = ref<TodoDueFilter>(restore?.due && isTodoDueFilter(restore.due) ? restore.due : 'all')
const dueDate = ref(civilIso(restore?.dueDate ?? '') ?? '')
const dueInvalid = ref(false)
const incomplete = ref(false)
const loading = ref(true)
const waitingForReminder = ref(false)
// The first page can be shown while the reminder still needs more pages or a retry.
let reminderPending = false

let quickFocus: AbortController | null = null

function cancelQuickFocus(): void {
  quickFocus?.abort()
  quickFocus = null
}

watch([source, sort, query, due, dueDate, dueInvalid], cancelQuickFocus, { flush: 'sync' })
watch([source, due], () => { reminderPending = false }, { flush: 'sync' })

function focusNeighbor(order: string[], key: string): void {
  // A mixed list can become a single-source list, replacing even the surviving rows.
  const controls = new Map<string, HTMLElement>()
  for (const row of Array.from(root.value?.querySelectorAll<HTMLElement>('[data-todo-key]') ?? [])) {
    const target = row.querySelector<HTMLElement>('button:enabled') ?? row.querySelector<HTMLElement>('a[href]')
    if (target && row.dataset.todoKey !== key) controls.set(row.dataset.todoKey!, target)
  }
  const at = order.indexOf(key)
  // The next page may have been unknown when the user completed the last visible task.
  const replacement = sorted.value[at]
  if (replacement) order.push(`${replacement.source}:${replacement.id}`)
  for (const id of [...order.slice(at + 1), ...order.slice(0, at).reverse(), ...controls.keys()]) {
    const target = controls.get(id)
    if (target) return target.focus()
  }
  root.value?.querySelector<HTMLElement>('.todo-center__title')?.focus()
}

function ignoreHeldKey(event: KeyboardEvent): void {
  if (event.repeat) event.preventDefault()
}

async function quickAction(event: MouseEvent, item: RenderableItem, action: 'complete' | 'confirm' | 'cancel'): Promise<void> {
  const row = (event.currentTarget as HTMLElement).closest('li')
  const mine = generation
  const focus = row?.contains(document.activeElement) ? new AbortController() : null
  const order = focus && action !== 'cancel' ? sorted.value.map(entry => `${entry.source}:${entry.id}`) : []
  if (focus) {
    quickFocus = focus
    // A later render may remove the control the user moved to, leaving focus on the body again.
    const options = { capture: true, signal: focus.signal }
    document.addEventListener('focusin', cancelQuickFocus, options)
    document.addEventListener('pointerdown', cancelQuickFocus, options)
    document.addEventListener('click', cancelQuickFocus, options)
    window.addEventListener('blur', cancelQuickFocus, { signal: focus.signal })
  }
  if (action === 'cancel') reset()
  else await finish(item, action === 'confirm')
  await nextTick()
  if (!focus || focus.signal.aborted || !row) return
  const completed = notice.value?.kind === 'completed' || notice.value?.kind === 'personal'
  const restoreFocus = () => {
    cancelQuickFocus()
    if (listSession !== readAuthSessionSignature()) return
    if (document.activeElement !== document.body && !row.contains(document.activeElement)) return
    if (completed && !loadFailed.value) {
      focusNeighbor(order, row.dataset.todoKey!)
    } else if (generation === mine) {
      const target = action === 'cancel' ? 'todo-quick-complete' : 'todo-quick-confirm'
      row.querySelector<HTMLElement>(`[data-testid="${target}"]`)?.focus()
    }
  }
  // A task signal can start a newer read before the completion read returns.
  if (completed && loading.value) {
    const stop = watch(loading, restoreFocus, { flush: 'post' })
    focus.signal.addEventListener('abort', stop)
  } else restoreFocus()
}

function rememberPosition(event: MouseEvent, href: string): void {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  const scrollTop = root.value?.closest('.app-main')?.scrollTop ?? 0
  const position: TodoPosition = {
    source: source.value, sort: sort.value, query: query.value, page: page.value, scrollTop,
  }
  // Keep the default snapshot identical for callers that never touch the due filter.
  if (due.value !== 'all' || dueDate.value !== '') {
    position.due = due.value
    position.dueDate = dueDate.value
  }
  rememberTodoPosition(href, position)
}

const groups = shallowRef<TodoGroup[]>([])
const loadFailed = ref(false)
const nowMs = useTodoDueClock(() => groups.value.flatMap(group => group.status === 'ok' ? group.items : []))
const now = computed(() => new Date(nowMs.value))
const selectedDay = computed(() => dueInvalid.value ? null : civilIso(dueDate.value))
const dueDateBlocked = computed(() => due.value === 'date' && !selectedDay.value)

function dueAllows(item: PendingItem): boolean {
  return due.value === 'all' || matchesTodoDue(item, due.value, now.value, selectedDay.value)
}

// Company-zone display (owner ruling 2026-12-17): an attendance approval's 更新于 is shown in the
// company zone (the org's default attendance-rule zone). The todo item carries no organization, so
// the page reads the viewer's pending attendance approvals (`formSnapshot.orgId` per instance) and
// the company zone (rules/me), only for a viewer who may read attendance and only while the page
// holds an attendance item; a list refresh repeats only a read that failed. An item whose
// organization matches the zone's gets the company zone; any other gets the device zone with the
// attendance offset label. Other items are unchanged.
// Both reads carry the page's own session check, so a late 401 from a retired session cannot sign
// out the new account.
function isAttendanceTodoItem(item: PendingItem): boolean {
  return item.source === 'approval' && item.workflowKey === ATTENDANCE_WORKFLOW_KEY
}
const attendanceTodoIds = computed(() => groups.value
  .flatMap(group => group.status === 'ok' ? group.items : [])
  .filter(isAttendanceTodoItem)
  .map(item => item.id))
// `hasPermission` reads stored data and is not reactive, so the list is read first: a grant takes
// effect when the list is replaced, and the page replaces it on a permission change (todo/session.ts).
const attendanceTodoEnabled = computed(() => attendanceTodoIds.value.length > 0 && auth.hasPermission('attendance:read'))
const attendanceCompany = useAttendanceCompanyTimezone({
  send: (path, options) => apiFetch(path, { ...options, assertSession: todoSessionGuard() }),
  enabled: () => attendanceTodoEnabled.value,
})
// Per item id: its organization; '' when the list did not return it (not asked for again); null when
// the lookup failed (asked for again by the next list refresh). No entry: the first lookup is
// running, and only that item waits for it.
const attendanceTodoOrgs = ref(new Map<string, string | null>())
const attendanceTodoOrgsRetry = ref(0)
let attendanceTodoOrgsReading = false
let attendanceTodoOrgsGeneration = 0
watch([
  () => attendanceTodoEnabled.value ? attendanceTodoIds.value.filter(id => attendanceTodoOrgs.value.get(id) == null).join(',') : null,
  attendanceTodoOrgsRetry,
] as const, async ([missing]) => {
  const seq = ++attendanceTodoOrgsGeneration
  attendanceTodoOrgsReading = Boolean(missing)
  if (missing === null) attendanceTodoOrgs.value = new Map()
  if (!missing) return
  try {
    const result = await listApprovals({ tab: 'pending', workflowKey: ATTENDANCE_WORKFLOW_KEY, page: 1, pageSize: 100 }, todoSessionGuard())
    if (seq !== attendanceTodoOrgsGeneration) return
    const next = new Map(attendanceTodoOrgs.value)
    for (const row of result.data) {
      const orgId = row.formSnapshot?.orgId
      if (typeof orgId === 'string' && orgId.trim()) next.set(row.id, orgId.trim())
    }
    // Ids the list does not return stay unmatched (device zone), and are not asked for again.
    for (const id of missing.split(',')) if (next.get(id) == null) next.set(id, '')
    attendanceTodoOrgs.value = next
  } catch {
    // No organization known: those items use the labeled device zone until a later refresh.
    if (seq === attendanceTodoOrgsGeneration) {
      attendanceTodoOrgs.value = new Map([...attendanceTodoOrgs.value, ...missing.split(',').map(id => [id, null] as const)])
    }
  } finally {
    if (seq === attendanceTodoOrgsGeneration) attendanceTodoOrgsReading = false
  }
}, { immediate: true })
/** The page's own refresh asks again for what failed last time, and for nothing else. */
function retryAttendanceTodoZone(): void {
  attendanceCompany.retryIfUnavailable()
  if (!attendanceTodoOrgsReading && attendanceTodoIds.value.some(id => attendanceTodoOrgs.value.get(id) === null)) {
    attendanceTodoOrgsRetry.value += 1
  }
}
// Built when the list, the zone or the organizations change, not on each render: typing in the
// search box re-renders every row. The device zone is read once per page.
const attendanceDeviceZone = readDeviceTimezone()
const attendanceTodoTimestamps = computed(() => {
  const company = { zone: attendanceCompany.zone.value, orgId: attendanceCompany.serverOrgId.value, state: attendanceCompany.state.value }
  const items = groups.value.flatMap(group => group.status === 'ok' ? group.items : []).filter(isAttendanceTodoItem)
  return new Map(items.map((item) => {
    const orgId = attendanceTodoOrgs.value.get(item.id)
    const waiting = orgId === undefined && company.state === 'ready'
    return [item.id, formatAttendanceRowInstant(item.updatedAt, isZh.value ? 'zh-CN' : 'en-US', orgId ?? null,
      waiting ? { ...company, state: 'loading' as const } : company, attendanceDeviceZone)]
  }))
})

function sourceLabel(source: string): string {
  if (source === 'all') return isZh.value ? '全部' : 'All'
  const table = isZh.value ? SOURCE_LABELS_ZH : SOURCE_LABELS_EN
  return table[source] ?? source
}

const filters = computed(() => ['all', 'approval', 'handler', 'task'].filter(key => key === 'all' || groups.value.some(g => g.source === key)))
const keyword = computed(() => query.value.normalize('NFKC').trim().toLowerCase())
const filteredGroups = computed(() => {
  const term = keyword.value
  if (!term) return groups.value
  return groups.value.map(group => {
    if (group.status !== 'ok') return group
    return {
      ...group,
      items: group.items.filter(item => item.normalizedTitle.includes(term)),
    }
  })
})
const selected = computed(() => filteredGroups.value.filter(g => source.value === 'all' || g.source === source.value))
const dueNarrowing = computed(() => due.value !== 'all' && !dueDateBlocked.value)
const noMatches = computed(() => !dueDateBlocked.value && !loading.value && selected.value.length > 0
  && countFor(source.value) === 0 && (keyword.value !== '' || dueNarrowing.value))
const updatedOrder = computed(() => groups.value
  .flatMap(group => group.status === 'ok' ? group.items : [])
  .sort((a, b) => compareTodoItems(a, b, 'updated')))
const dueOrder = computed(() => groups.value
  .flatMap(group => group.status === 'ok' ? group.items : [])
  .sort((a, b) => compareTodoItems(a, b, 'due')))
const sorted = computed(() => {
  const term = keyword.value
  const order = sort.value === 'due' ? dueOrder.value : updatedOrder.value
  return order.filter(item => (source.value === 'all' || item.source === source.value)
    && (!term || item.normalizedTitle.includes(term))
    && dueAllows(item))
})
const totalPages = computed(() => Math.max(1, Math.ceil(sorted.value.length / PAGE_SIZE)))

watch(query, () => goToPage(1))
watch(totalPages, (pages) => {
  if (loading.value) return
  if (page.value > pages) page.value = pages
})
watch(dueDate, (value, previous) => {
  if (due.value !== 'date' || value === previous) return
  goToPage(1)
  if (value === '' && previous) {
    // Let the picker clear its own invalid state before this control leaves the date mode.
    void nextTick(() => {
      if (due.value === 'date' && dueDate.value === '') {
        due.value = 'all'
        dueInvalid.value = false
      }
    })
  }
})

function clearSearch(): void {
  query.value = ''
  searchInput.value?.focus()
}

function chooseSource(key: string): void {
  if (key !== 'approval' && key !== 'handler' && key !== 'task' && key !== 'all') return
  restore = null
  source.value = key
  page.value = 1
}

function resetDueFilter(): void {
  due.value = 'all'
  dueDate.value = ''
  dueInvalid.value = false
}

function clearDueFilter(): void {
  resetDueFilter()
  goToPage(1)
}

function onDueFilterChange(): void {
  dueInvalid.value = false
  nowMs.value = Date.now()
  goToPage(1)
}

// `/todo?due=…` from the Work Center reminder: show exactly the tasks it counts. The query is dropped
// once applied, so a reload or the way back does not override what the viewer chose afterwards.
const props = defineProps<{ dueLink?: string }>()
const router = getCurrentInstance()?.appContext.config.globalProperties.$router
watch(() => props.dueLink, (link) => {
  if (link !== 'overdue' && link !== 'due_now') return
  restore = null
  source.value = 'task'
  query.value = ''
  dueDate.value = ''
  due.value = link
  onDueFilterChange()
  reminderPending = true
  // The first visit already reads on mount. A later reminder can be newer than the open list.
  if (root.value && acceptPushes) {
    closeTaskSignalWindow()
    waitingForReminder.value = true
    void refresh()
  }
  void router?.replace('/todo')
}, { immediate: true })

function onDueInvalid(invalid: boolean): void {
  dueInvalid.value = invalid
  if (invalid) goToPage(1)
}

function countFor(key: string): number | null {
  const matching = filteredGroups.value.filter(g => key === 'all' || g.source === key)
  if (matching.some(g => g.status !== 'ok' || (g.source === 'task' && (incomplete.value || loading.value)))) return null
  return matching.reduce((sum, g) => sum + (due.value === 'all' ? g.items.length : g.items.filter(dueAllows).length), 0)
}

function goToPage(next: number): void {
  restore = null
  page.value = Math.max(1, Math.min(next, totalPages.value))
  const main = root.value?.closest('.app-main')
  if (main) main.scrollTop = 0
}

// A search or due filter has one empty state. Keep unavailable notices visible in both modes.
const visibleGroups = computed<TodoGroup[]>(() => {
  if (waitingForReminder.value) return []
  if (dueDateBlocked.value) return selected.value.filter(group => group.status !== 'ok')
  const items = sorted.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE)
  const empty = selected.value.filter(g => g.status !== 'ok'
    || (!keyword.value && !g.items.length && !(dueNarrowing.value && items.length === 0)))
  if (!items.length) return empty
  const key = items.every(item => item.source === items[0].source) ? items[0].source : 'all'
  return [...empty, { source: key, status: 'ok', items }]
})

function applyResult(response: TodoItemsResponse | null): void {
  waitingForReminder.value = false
  // A failed refresh also hides the row. Keep an already settled write's notice.
  if (response?.sources.task !== 'ok' && !notice.value) reset()
  if (response === null) {
    // The aggregation endpoint itself threw (a bug in the aggregator, not a per-source outage —
    // `routes/todo.ts` reserves 500 for exactly that case) or the read never reached the server.
    // Discriminable from every per-source `unavailable` group: this is "the whole page failed",
    // not "one source could not be checked".
    loadFailed.value = true
    groups.value = []
    retireIneligibleQuickApproval()
    return
  }
  loadFailed.value = false
  groups.value = Object.entries(response.sources).map(([source, status]) => ({
    source,
    status,
    items: response.items
      .filter((item) => item?.source === source)
      .map((item) => {
        const navigable = isSameOriginRelativeHref(item.href)
        if (!navigable) {
          // Discoverable, not silent — see HREF GUARD file-level note.
          console.error(`[todo-center] source "${source}" produced a non-site-relative href; rendering item "${item.id}" inert instead of linking to it: ${item.href}`)
        }
        return {
          ...item,
          normalizedTitle: item.title.normalize('NFKC').toLowerCase(),
          navigable,
          cancelRound: isCancelRoundWorkflow(item),
        }
      }),
  }))
  retireIneligibleQuickApproval()
}

const decision = ref<InstanceType<typeof QuickApproval> | null>(null)
let approvalSession = readAuthSessionSignature()

function openDecision(id: string) {
  const signature = approvalSession
  void decision.value?.open(id, () => {
    if (signature === 'invalid' || signature !== readAuthSessionSignature()) throw new Error('TODO_SESSION_CHANGED')
  })
}

function isQuickApprovalEligible(item: RenderableItem): boolean {
  return isDecidableApproval(item) && !item.detailsOnly
}

function isDetailsApproval(item: RenderableItem): boolean {
  return isDecidableApproval(item) && item.detailsOnly === true
}

function isDecidableApproval(item: RenderableItem): boolean {
  return item.source === 'approval' && item.actionable === true && item.navigable && !item.cancelRound
    && item.workflowKey === 'approval-product-template' && item.href === '/approvals/' + encodeURIComponent(item.id)
}

function retireIneligibleQuickTask(): void {
  retireUnlessEligible(id => {
    const taskGroup = groups.value.find(group => group.source === 'task')
    if (!taskGroup || taskGroup.status !== 'ok') return false
    return taskGroup.items.some(item => item.id === id && canFinish(item))
  })
}

function retireIneligibleQuickApproval(): void {
  decision.value?.retireUnlessEligible(id => {
    const approvalGroup = groups.value.find(group => group.source === 'approval')
    if (!approvalGroup || approvalGroup.status !== 'ok') return false
    return approvalGroup.items.some(item => item.id === id && isQuickApprovalEligible(item))
  })
}

let generation = 0
let disposed = false

function refresh(): Promise<void> {
  cancelQuickFocus()
  return readTodos()
}

async function readTodos(): Promise<void> {
  generation += 1
  const mine = generation
  loading.value = true
  const signature = readAuthSessionSignature()
  function current(): boolean {
    if (disposed || mine !== generation) return false
    if (signature !== 'invalid' && signature === readAuthSessionSignature()) return true
    restore = null
    query.value = ''
    resetDueFilter()
    groups.value = []
    return false
  }
  if (!current()) return
  try {
    const result = await getTodoItems()
    if (!current()) return
    incomplete.value = false
    // A task reminder cannot be answered by falling back to the other sources.
    if (reminderPending && !result.sources.task) return applyResult(null)
    const tasks = result.sources.task === 'ok' ? result.items.filter(item => item?.source === 'task') : []
    if (tasks.length) {
      const others = result.items.filter(item => item?.source !== 'task')
      const applyTasks = (items: PendingItem[]) => applyResult({ ...result, items: [...others, ...items] })
      const more = await loadAdditionalTasks(tasks, getTodoTaskPage, current, (items) => {
        // Drop withdrawn links even while subsequent task pages are loading.
        applyTasks(items)
        if (!filters.value.includes(source.value)) chooseSource('all')
      })
      if (!current()) return
      incomplete.value = more.incomplete
      if (more.denied) {
        if (reminderPending) return applyResult(null)
        const sources = { ...result.sources }
        delete sources.task
        applyResult({ items: others, sources })
      } else {
        applyTasks(more.items)
      }
    } else {
      applyResult(result)
    }
    if (!incomplete.value && result.sources.task === 'ok') reminderPending = false
    if (!filters.value.includes(source.value)) chooseSource('all')
    // Only the final unfiltered list can establish that a later-page task has disappeared.
    if (!incomplete.value) retireIneligibleQuickTask()
    retryAttendanceTodoZone()
    page.value = Math.min(restore?.page ?? page.value, totalPages.value)
    loading.value = false
    if (restore && countFor(source.value) !== null) {
      await nextTick()
      if (!current() || !restore) return
      const main = root.value?.closest('.app-main')
      if (main) main.scrollTop = restore.scrollTop
      restore = null
    }
  } catch {
    if (!current()) return
    applyResult(null)
  } finally {
    if (mine === generation) loading.value = false
  }
}

// Sign-out half of 判据 E for the push path (see file-level note): starts `true` so mount-time and
// steady-state pushes are unaffected; set by the auth-transition listener's own deferred check
// below, NOT re-derived from live storage at push time — same rationale as the badge's identical
// flag.
let acceptPushes = true

// The push carries no items (`{ count, sources }`) — re-running `refresh()` is the only correct
// reaction; see the file-level note for why this is not a second judgment on the payload.
function handleCountsUpdated(_payload: TodoCountsUpdatedPayload): void {
  if (!acceptPushes) return
  void refresh()
}

// Task signals and reconnects share one window. A task write sends one signal per recipient, so a bulk
// write is a burst. The first signal opens a window of `TASKS_SIGNAL_WINDOW_MS`, signals inside it are
// absorbed, and one read runs when it closes. Same length as the tasks badge's window; the badge
// keeps its own.
let taskSignalWindow: ReturnType<typeof setTimeout> | null = null

function closeTaskSignalWindow(): void {
  if (taskSignalWindow !== null) {
    clearTimeout(taskSignalWindow)
    taskSignalWindow = null
  }
}

function handleTasksCountsUpdated(): void {
  if (!acceptPushes || taskSignalWindow !== null) return
  taskSignalWindow = setTimeout(() => {
    taskSignalWindow = null
    void readTodos()
  }, TASKS_SIGNAL_WINDOW_MS)
}

// Isolated for the same reason `ApprovalTodoBadge.vue` isolates this call — see file-level note.
try {
  useTodoCountsRealtime({ onCountsUpdated: handleCountsUpdated, onTasksCountsUpdated: handleTasksCountsUpdated, onReconnected: handleTasksCountsUpdated })
} catch {
  // No realtime refresh for this session; refresh() on mount and on auth transitions still keeps
  // the list current.
}

const unsubscribeAuthPrincipal = onTodoSessionChange(() => {
  resetCreate()
  cancelQuickFocus()
  acceptPushes = false
  closeTaskSignalWindow()
  decision.value?.retire()
  approvalSession = 'invalid'
  generation += 1
  restore = null
  groups.value = []
  incomplete.value = false
  loading.value = false
  chooseSource('all')
  sort.value = 'updated'
  query.value = ''
  resetDueFilter()
  loadFailed.value = false
  reset()
  listSession = 'invalid'
  void Promise.resolve().then(() => {
    if (disposed) return
    approvalSession = readAuthSessionSignature()
    if (!hasSession()) {
      // Sign-out CONFIRMED: retire any push landing on the still-open socket too, same as the REST
      // re-read is retired above.
      acceptPushes = false
      return
    }
    listSession = readAuthSessionSignature()
    acceptPushes = true
    void refresh()
  })
})

// Another handler can finish the step without notifying a former assignee.
function refreshProcessSteps(): void {
  if (acceptPushes && groups.value.some(group => group.source === 'handler')) void refresh()
}

onMounted(() => {
  window.addEventListener('focus', refreshProcessSteps)
  void refresh()
})

onUnmounted(() => {
  cancelQuickFocus()
  window.removeEventListener('focus', refreshProcessSteps)
  disposed = true
  generation += 1
  closeTaskSignalWindow()
  unsubscribeAuthPrincipal()
})

defineExpose({ refresh })
</script>

<style scoped>
.todo-center {
  position: relative;
  padding: 16px 24px;
}

.todo-center__title {
  font-size: 20px;
  font-weight: 600;
  margin: 0 0 16px;
}

.todo-center__group {
  margin-bottom: 24px;
}

.todo-center__group-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--el-text-color-secondary, #666);
  margin: 0 0 8px;
}

.todo-center__status {
  font-size: 13px;
  color: var(--el-text-color-secondary, #666);
  margin: 0;
}

.todo-center__status--unavailable {
  color: var(--el-color-warning, #e6a23c);
}

/* Background reads must not move a row between pointer down and pointer up. */
.todo-center__status--background {
  position: absolute;
  inset-inline-end: 24px;
  top: 20px;
  pointer-events: none;
}

.todo-center__toolbar,
.todo-center__filters,
.todo-center__pager {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.todo-center__toolbar {
  justify-content: space-between;
  margin-bottom: 18px;
  font-size: 14px;
  max-width: 100%;
}

.todo-center__due {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
}

.todo-center__due select,
.todo-center__due :deep(.ms-date) {
  box-sizing: border-box;
  min-width: 0;
  max-width: min(100%, 12rem);
}

@media (max-width: 520px) {
  .todo-center__due {
    flex: 1 1 100%;
  }
}

.todo-center__pager {
  justify-content: center;
  padding-bottom: 16px;
}

.todo-center button,
.todo-center select,
.todo-center__create input,
.todo-center__search input {
  background: var(--el-bg-color, white);
  color: inherit;
  border: 1px solid var(--el-border-color, #dcdfe6);
  border-radius: 6px;
  padding: 6px 10px;
  font: inherit;
  cursor: pointer;
}

.todo-center__create {
  display: flex;
  gap: 8px;
  margin-bottom: 12px;
}

.todo-center__create input {
  flex: 1;
  min-width: 0;
  cursor: text;
}

.todo-center__search {
  position: relative;
  flex: 1 1 190px;
  max-width: 320px;
  margin-inline-start: auto;
  min-width: 0;
}

.todo-center__search input {
  box-sizing: border-box;
  width: 100%;
  padding-inline-end: 32px;
  cursor: text;
}

.todo-center__search input::-webkit-search-cancel-button {
  display: none;
}

.todo-center__search button {
  position: absolute;
  inset: 1px 1px 1px auto;
  border: 0;
  padding: 0 9px;
  background: transparent;
  font-size: 18px;
}

.todo-center button[aria-pressed="true"] {
  color: var(--el-color-primary, #2563eb);
  background: var(--el-color-primary-light-9, #eff6ff);
  border-color: currentColor;
}

.todo-center button:disabled {
  opacity: 0.5;
  cursor: default;
}

.todo-center__source {
  color: var(--el-text-color-secondary, #666);
  font-size: 13px;
  white-space: nowrap;
}

.todo-center__status--failed {
  color: var(--el-color-danger, #f56c6c);
}

.todo-center__items {
  list-style: none;
  margin: 0;
  padding: 0;
}

.todo-center__notice {
  margin-bottom: 14px;
  color: var(--el-text-color-regular, #475569);
}

.todo-center__notice a {
  margin-inline-start: 0.5em;
  overflow-wrap: anywhere;
}

.todo-center__complete {
  flex-shrink: 0;
  max-width: 40%;
  padding: 5px 12px;
  border: 1px solid var(--el-border-color, #dcdfe6);
  border-radius: 6px;
  background: var(--el-bg-color, white);
  color: var(--el-color-primary, #2563eb);
  cursor: pointer;
}

.todo-center__complete:hover:not(:disabled) {
  background: var(--el-color-primary-light-9, #eff6ff);
  border-color: currentColor;
}

.todo-center__complete:disabled {
  opacity: 0.6;
  cursor: default;
}

.todo-center__confirmation {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}

.todo-center__confirmation .todo-center__complete {
  max-width: 100%;
  white-space: nowrap;
}

.todo-center__item {
  display: flex;
  align-items: center;
  gap: 14px;
  border-bottom: 1px solid var(--el-border-color-lighter, #ebeef5);
}

@media (max-width: 520px) {
  .todo-center__item:has(.todo-center__confirmation) {
    flex-wrap: wrap;
    row-gap: 0;
    padding-bottom: 10px;
  }

  .todo-center__confirmation {
    flex-basis: 100%;
  }
}

.todo-center__item-link {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 4px;
  text-decoration: none;
  color: inherit;
}

.todo-center__item-link--unlinkable {
  color: var(--el-text-color-secondary, #666);
  cursor: default;
}

.todo-center__item:has(.todo-center__quick-approval) {
  display: flex;
  align-items: center;
  gap: 8px;
}

.todo-center__item:has(.todo-center__quick-approval) .todo-center__item-link {
  flex: 1;
  min-width: 0;
}

.todo-center__quick-approval {
  order: 1;
  flex: none;
  background: transparent;
  border: 1px solid var(--el-color-primary, #3465cd);
  border-radius: 6px;
  padding: 6px 10px;
  color: var(--el-color-primary, #3465cd);
  cursor: pointer;
  text-decoration: none;
}

.todo-center__item-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.todo-center__item-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 12px;
  font-size: 12px;
  color: var(--el-text-color-secondary, #999);
}

.todo-center__pill {
  font-size: 12px;
  padding: 1px 8px;
  border-radius: 9px;
  background: var(--el-fill-color-light, #f0f2f5);
  color: var(--el-text-color-secondary, #666);
  white-space: nowrap;
}

.todo-center__pill--subtype {
  align-self: flex-start;
  color: var(--ms-color-warning);
}
</style>
