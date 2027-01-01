import { shallowRef } from 'vue'
import { isNavigationFailure, NavigationFailureType, type RouteLocationNormalized, type Router } from 'vue-router'
import { readAuthSessionSignature } from '../composables/authPrincipal'
import { onTodoSessionChange } from '../todo/session'
import { readDispatchIdentity } from './recordTaskDispatchIdentity'
import type { TaskStatusFilter } from './tasksApi'

type ListSort = 'list' | 'due'
export type TaskListReturnState = {
  sort: ListSort
  search: string
  status: TaskStatusFilter
  overdueOnly: boolean
  assignee: string | null
}
type Origin = TaskListReturnState & { href: string, listId: string, signature: string, identity: string, keepOnCancel?: boolean }

let pending: Origin | null = null
const hop = shallowRef<Origin | null>(null)
let returning: Origin | null = null

function clearOrigin(): void {
  pending = null
  hop.value = null
  returning = null
}

function sameSession(origin: Origin): boolean {
  return origin.signature !== 'invalid' && origin.signature === readAuthSessionSignature()
    && origin.identity === readDispatchIdentity()
}

export function installTaskListReturn(router: Router): () => void {
  // The router reports each navigation with the location object it began with. That object says
  // which click a navigation came from: two navigations can share an address and can finish in
  // either order.
  let latest: { to: RouteLocationNormalized, origin: Origin | null } | null = null
  const stopSession = onTodoSessionChange(() => {
    clearOrigin()
    if (latest) latest.origin = null
  })
  const stopStart = router.beforeEach((to) => {
    latest = { to, origin: pending }
    pending = null
  })
  const stopNavigation = router.afterEach((to, from, failure) => {
    if (isNavigationFailure(failure, NavigationFailureType.duplicated)) {
      // It never began, so no navigation took the click.
      clearOrigin()
      return
    }
    if (latest?.to !== to) return
    const candidate = latest.origin
    latest = null
    // Continuing an edit aborts a link or moves browser history back to this same task.
    if (hop.value?.keepOnCancel && (failure || to.fullPath === from.fullPath)) {
      hop.value.keepOnCancel = false
      return
    }
    returning = !failure && to.name === 'task-list-detail' && taskListOrigin(from.fullPath) ? hop.value : null
    const fromList = !failure && from.name === 'task-list-detail' && to.name === 'task-detail'
    hop.value = fromList && candidate && candidate.href === to.fullPath && sameSession(candidate) ? candidate : null
  })
  return () => {
    stopStart()
    stopNavigation()
    stopSession()
    clearOrigin()
  }
}

export function rememberTaskListOrigin(
  href: string,
  listId: string,
  sort: ListSort = 'list',
  search = '',
  status: TaskStatusFilter = 'all',
  overdueOnly = false,
  assignee: string | null = null,
): void {
  pending = {
    href, listId, sort, search, status, overdueOnly, assignee,
    signature: readAuthSessionSignature(), identity: readDispatchIdentity(),
  }
}

export function keepTaskListOrigin(fullPath: string): void {
  if (hop.value && taskListOrigin(fullPath)) hop.value.keepOnCancel = true
}

export function takeTaskListState(listId: string): TaskListReturnState {
  const current = returning
  returning = null
  return current && current.listId === listId && sameSession(current)
    ? { sort: current.sort, search: current.search, status: current.status, overdueOnly: current.overdueOnly, assignee: current.assignee }
    : { sort: 'list', search: '', status: 'all', overdueOnly: false, assignee: null }
}

export function taskListOrigin(fullPath: string | undefined): string | null {
  const current = hop.value
  return current && current.href === fullPath && sameSession(current) ? current.listId : null
}
