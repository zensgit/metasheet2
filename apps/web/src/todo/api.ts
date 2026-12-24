/**
 * Todo Center API Client (B-2 phase 2, todo-center-design-lock §3/§4).
 *
 * Typed wrappers over the aggregation endpoints B-1 shipped:
 *   GET /api/todo/items  — the grouped-by-source pending list (no body content, id + display
 *                            fields only, per lock §3 "不带正文").
 *   GET /api/todo/count  — the aggregate count the top-nav badge renders.
 *
 * Both responses carry a `sources` map (`'ok' | 'unavailable'` per registered source name) so a
 * caller can tell "zero pending" apart from "this source's own query failed" — lock §3's
 * fail-closed-and-discriminable hard constraint. Neither wrapper collapses that map: it is handed
 * through verbatim for the view/badge to render.
 *
 * `degraded` on `TodoCountResponse` mirrors the shape the PRE-EXISTING
 * `/api/approvals/pending-count` badge path already emits (`routes/approvals.ts` schema-error
 * fallback, `{ count: 0, unreadCount: 0, degraded: true }`) — the todo-center-design-lock's badge
 * criterion (§4/判据 B) requires the badge to treat `degraded: true` as equivalent to "unavailable"
 * even though `/api/todo/count` itself cannot yet emit it (no source registered today reaches that
 * branch; the lock notes it is double-gated by `APPROVALS_OPTIONAL` and unreachable in the test
 * lane). The field stays optional and forward-looking rather than invented-and-asserted: nothing
 * here claims the backend sends it, only that a caller that DOES see it must not treat it as `0`.
 */
import { todoSessionGuard } from './session'
import { resolveViewerTimeZone } from '../tasks/tasksApi'
import { apiFetch, apiGet, type ApiFetchOptions } from '../utils/api'

export type PendingSourceStatus = 'ok' | 'unavailable'

export interface PendingItem {
  source: string
  id: string
  title: string
  dueAt?: string | null
  /** Stored calendar due date (YYYY-MM-DD), supplied only by the task source. */
  dueDate?: string | null
  /** Stored local due time (HH:mm:ss), supplied only by the task source; empty means all-day. */
  dueTime?: string | null
  href: string
  updatedAt: string
  /** Domain-specific: true when the viewer's own action would be accepted right now. Absent for a
   *  source that has no such notion (lock §5 判据 C′). */
  actionable?: boolean
  /** Domain-specific: the approval source's `approval_instances.workflow_key` (`null` when unset), so
   *  a sub-type is picked by key, never by title prefix — 撤销锁增补 P-11 (b), landed on the todo-center
   *  lock's §3 `PendingItem` (RATIFY 追记 2026-09-28). Absent for a source that has no such notion. */
  workflowKey?: string | null
  /** Domain-specific: true when this item can only be handled on its details page, because the in-place
   *  decision endpoint refuses it (approval source: an approval started for a batch of table records).
   *  Absent otherwise. */
  detailsOnly?: boolean
}

export interface TodoItemsResponse {
  items: PendingItem[]
  sources: Record<string, PendingSourceStatus>
}

export interface TodoCountResponse {
  count: number
  sources: Record<string, PendingSourceStatus>
  /** See file-level note: not emitted by `/api/todo/count` today, but the badge must treat it as
   *  "unavailable" rather than ignore it if it ever is. */
  degraded?: boolean
}

/** Limits a read to the named sources (`?sources=a,b`). The server only ever narrows with it. */
export interface TodoReadOptions {
  sources?: string[]
}

function todoPath(path: string, options?: TodoReadOptions): string {
  if (!options?.sources) return path
  return `${path}?sources=${options.sources.map(encodeURIComponent).join(',')}`
}

function todoRequestOptions(): ApiFetchOptions {
  const timeZone = resolveViewerTimeZone()
  return {
    ...(timeZone ? { headers: { 'x-viewer-time-zone': timeZone } } : {}),
    assertSession: todoSessionGuard(),
  }
}

export async function getTodoItems(options?: TodoReadOptions): Promise<TodoItemsResponse> {
  return apiGet(todoPath('/api/todo/items', options), todoRequestOptions())
}

export class TaskPageAccessDenied extends Error {}

// The aggregate returns the first task page. Continue the same all-open list,
// never the personal overdue reminder endpoint.
export async function getTodoTaskPage(offset: number): Promise<{ items: PendingItem[], total: number }> {
  const response = await apiFetch(`/api/tasks/pending?limit=100&offset=${offset}`, todoRequestOptions())
  if (response.status === 403) throw new TaskPageAccessDenied()
  if (!response.ok) throw new Error('TODO_TASK_PAGE_UNAVAILABLE')
  return response.json()
}

export async function getTodoCount(options?: TodoReadOptions): Promise<TodoCountResponse> {
  // A background badge refresh must not navigate away from an unsaved edit.
  return apiGet(todoPath('/api/todo/count', options), {
    ...todoRequestOptions(),
    suppressUnauthorizedRedirect: true,
  })
}

/**
 * True when the response signals the caller should render a discriminable "unavailable" state
 * rather than trust the numeric count at face value — either the legacy `degraded` flag or any
 * registered source reporting `unavailable`.
 *
 * Both header count surfaces use this test. The list shows each source's own status.
 */
export function isTodoResponseDegraded(response: { degraded?: boolean; sources: Record<string, PendingSourceStatus> }): boolean {
  if (response.degraded === true) return true
  return Object.values(response.sources).some((status) => status === 'unavailable')
}
