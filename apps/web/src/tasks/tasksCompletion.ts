/**
 * Task detail — whether the viewer's complete / reopen click would change anything, read from the
 * detail body alone. PURE: no I/O.
 *
 * The server answers 200 to a complete or reopen that changes nothing. In "all assignees complete"
 * mode a complete stamps only the caller's own assignee row, and a reopen with scope `self` clears
 * only the caller's own row (and reopens the task when a row is still open). So a caller the
 * detail's `canComplete` / `canReopen` permits can still click and see nothing happen: a creator or
 * a list editor who is not an assignee, or an assignee whose own part is already done. These
 * helpers name those cases so the page can turn the button off and say why; the server stays the
 * gate for everything else.
 *
 * Mirrors `applyComplete` / `applyReopen` (core-backend `tasks/task-completion.ts`) on main. Any
 * mode, and a task with no assignees, are never a no-op here: an any-mode complete or reopen
 * changes every row, and a task with no assignees is completed and reopened by its creator alone.
 *
 * `viewerId` `null` = the viewer's id is not known (still resolving, or could not be resolved):
 * nothing is reported, and the buttons stay as they were.
 */
import type { CompletionMode, TaskChild, TaskDetail } from './tasksApi'
import { DISPATCH_ASSIGNEE_LIMIT, isValidAssigneeId } from './recordTaskDispatch'

export type TaskCompletionSource = Pick<TaskDetail, 'status' | 'completionMode' | 'assignees' | 'canReopen'>

type MembershipSource = Pick<TaskDetail, 'status' | 'completionMode' | 'assignees'>

// task-membership.ts only promotes on removal. An empty roster keeps its previous status.
export function removalCompletesTask(task: MembershipSource, userId: string): boolean {
  if (task.status !== 'open' || task.completionMode !== 'all') return false
  const remaining = task.assignees.filter((row) => row.userId !== userId)
  return remaining.length < task.assignees.length && remaining.length > 0
    && remaining.every((row) => row.completedAt != null)
}

export function modeChangeCompletesTask(task: MembershipSource, mode: CompletionMode): boolean {
  return task.status === 'open' && task.completionMode === 'all' && mode === 'any'
    && task.assignees.some((row) => row.completedAt != null)
}

export function additionReopensTask(task: MembershipSource, ids: string[]): boolean {
  if (task.status !== 'done' || task.completionMode !== 'all' || task.assignees.length >= DISPATCH_ASSIGNEE_LIMIT) return false
  // Existing assignees are no-ops. A refused add stops the batch before later ids are sent.
  const firstNew = ids.find((id) => !task.assignees.some((row) => row.userId === id))
  return isValidAssigneeId(firstNew)
}

/** Why a complete click would change nothing. */
export type CompleteNoopReason = 'not_assignee' | 'own_part_done'

function isAllModeWithAssignees(task: TaskCompletionSource): boolean {
  return task.completionMode === 'all' && task.assignees.length > 0
}

/** For an open all-mode task: `'not_assignee'` when the viewer has no assignee row, `'own_part_done'`
 *  when their row is already complete; `null` when the click would complete their part, or when
 *  the rule does not apply. An open task whose every assignee row is already complete is never a
 *  no-op: the server recomputes the task from the rows on any permitted complete and marks it
 *  done. */
export function completeNoopReason(task: TaskCompletionSource, viewerId: string | null): CompleteNoopReason | null {
  if (viewerId === null || task.status !== 'open' || !isAllModeWithAssignees(task)) return null
  if (task.assignees.every((row) => row.completedAt !== null)) return null
  const own = task.assignees.find((row) => row.userId === viewerId)
  if (!own) return 'not_assignee'
  if (own.completedAt !== null) return 'own_part_done'
  return null
}

/** For a done all-mode task: `true` when a reopen with scope `self` would change nothing — the
 *  viewer has no completed row of their own and every assignee row is complete, so the task stays
 *  done. (A done task with an open row, carried over from any mode, does reopen.) */
export function reopenSelfIsNoop(task: TaskCompletionSource, viewerId: string | null): boolean {
  if (viewerId === null || task.status !== 'done' || !isAllModeWithAssignees(task)) return false
  const own = task.assignees.find((row) => row.userId === viewerId)
  if (own && own.completedAt !== null) return false
  return task.assignees.every((row) => row.completedAt !== null)
}

/** Whether to offer "reopen for every assignee" (scope `all`): a done all-mode task the viewer may
 *  reopen (`canReopen`; the server takes scope `all` from every such caller) with an assignee other
 *  than the viewer. With the viewer's id unknown, any assignee counts. */
export function offersReopenAll(task: TaskCompletionSource, viewerId: string | null): boolean {
  if (task.status !== 'done' || !task.canReopen || !isAllModeWithAssignees(task)) return false
  if (viewerId === null) return true
  return task.assignees.some((row) => row.userId !== viewerId)
}

// ---- completing or reopening a subtask from its parent's page -----------------------------------

export type ChildToggleRefusal =
  /** The subtask is no longer the one the viewer clicked: moved, renamed, or its status or mode differs. */
  | 'changed'
  /** The viewer's role on the SUBTASK does not allow it. The parent's abilities say nothing here. */
  | 'not_allowed'
  | CompleteNoopReason
  | 'reopen_noop'

export type ChildToggleDecision =
  | { kind: 'refuse'; reason: ChildToggleRefusal }
  /** `affectsOthers`: the write finishes or reopens the part of an assignee other than the viewer,
   *  so it is sent only after a confirmation. */
  | { kind: 'send'; affectsOthers: boolean; pending?: { version: number; completionMode: CompletionMode } }

/** What a click on a subtask row may send, from the subtask's own detail read just before. `shown` is
 *  the row as clicked: a subtask that has changed since is refused, never toggled the other way.
 *  `pending` is set when the viewer's own part is open, and makes the server recheck it. */
export function decideChildToggle(
  shown: Pick<TaskChild, 'id' | 'title' | 'status' | 'completionMode'>,
  parentId: string,
  task: TaskDetail,
  viewerId: string | null,
): ChildToggleDecision {
  if (task.id !== shown.id || task.parentId !== parentId || task.title !== shown.title
    || task.status !== shown.status || task.completionMode !== shown.completionMode) {
    return { kind: 'refuse', reason: 'changed' }
  }
  const affectsOthers = task.completionMode === 'any' && task.assignees.some((row) => row.userId !== viewerId)
  if (task.status === 'done') {
    if (!task.canReopen) return { kind: 'refuse', reason: 'not_allowed' }
    if (reopenSelfIsNoop(task, viewerId)) return { kind: 'refuse', reason: 'reopen_noop' }
    return { kind: 'send', affectsOthers }
  }
  if (!task.canComplete) return { kind: 'refuse', reason: 'not_allowed' }
  const noop = completeNoopReason(task, viewerId)
  if (noop !== null) return { kind: 'refuse', reason: noop }
  const ownPartOpen = viewerId !== null && task.assignees.some((row) => row.userId === viewerId && row.completedAt === null)
  return ownPartOpen && task.version !== undefined
    ? { kind: 'send', affectsOthers, pending: { version: task.version, completionMode: task.completionMode } }
    : { kind: 'send', affectsOthers }
}
