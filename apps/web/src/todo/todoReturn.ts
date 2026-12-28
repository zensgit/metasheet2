import { shallowRef } from 'vue'
import { isNavigationFailure, NavigationFailureType, type RouteLocationNormalized, type Router } from 'vue-router'
import { readAuthSessionSignature } from '../composables/authPrincipal'
import { onTodoSessionChange } from './session'
import type { TodoDueFilter } from './todoDue'

export type TodoPosition = {
  scrollTop: number
  query: string
  source: 'all' | 'approval' | 'handler' | 'task'
  sort: 'updated' | 'due'
  page: number
  /** Omitted while the due filter is still "any date" and no specific day is stored. */
  due?: TodoDueFilter
  dueDate?: string
}

type Snapshot = { href: string, signature: string, position: TodoPosition }

let pending: Snapshot | null = null
const hop = shallowRef<Snapshot | null>(null)
let armed: Snapshot | null = null

function clearTrusted(): void {
  pending = null
  hop.value = null
  armed = null
}

function sameSession(snapshot: Snapshot): boolean {
  const signature = readAuthSessionSignature()
  return snapshot.signature !== 'invalid' && snapshot.signature === signature
}

export function installTodoReturn(router: Router): () => void {
  // Two clicks can share a URL and finish in either order. The router keeps the same
  // location object from beforeEach to afterEach for each navigation.
  let latest: { to: RouteLocationNormalized, snapshot: Snapshot | null } | null = null
  const stopSession = onTodoSessionChange(() => {
    latest = null
    clearTrusted()
  })
  const stopStart = router.beforeEach((to) => {
    latest = { to, snapshot: pending }
    pending = null
  })
  const stopNavigation = router.afterEach((to, from, failure) => {
    if (isNavigationFailure(failure, NavigationFailureType.duplicated)) {
      // Duplicate navigations skip beforeEach, leaving the click unclaimed.
      pending = null
      return
    }
    if (latest?.to !== to) return
    const candidate = latest.snapshot
    latest = null
    if (failure) return
    const toDetail = to.name === 'approval-detail' || to.name === 'task-detail'
    armed = to.name === 'todo-center' && cameFromTodo(from.fullPath) ? hop.value : null
    // Only a click on this exact item can establish a one-hop return to /todo.
    const clicked = !!candidate && candidate.href === to.fullPath && sameSession(candidate)
    hop.value = from.name === 'todo-center' && toDetail && clicked ? candidate : null
  })
  return () => {
    stopStart()
    stopNavigation()
    stopSession()
    clearTrusted()
  }
}

export function cameFromTodo(fullPath: string): boolean {
  const current = hop.value
  return !!current && current.href === fullPath && sameSession(current)
}

export function rememberTodoPosition(href: string, position: TodoPosition): void {
  pending = { href, signature: readAuthSessionSignature(), position: { ...position } }
}

export function takeTodoPosition(): TodoPosition | null {
  const current = armed
  armed = null
  return current && sameSession(current) ? current.position : null
}
