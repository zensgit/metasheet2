import { shallowRef } from 'vue'
import { isNavigationFailure, NavigationFailureType, type RouteLocationNormalized, type Router } from 'vue-router'
import { readAuthSessionSignature } from '../composables/authPrincipal'
import { onTodoSessionChange } from '../todo/session'

type Origin = { href: string, listId: string, signature: string }

let pending: Origin | null = null
const hop = shallowRef<Origin | null>(null)

function clearOrigin(): void {
  pending = null
  hop.value = null
}

function sameSession(origin: Origin): boolean {
  return origin.signature !== 'invalid' && origin.signature === readAuthSessionSignature()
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
      pending = null
      hop.value = null
      return
    }
    if (latest?.to !== to) return
    const candidate = latest.origin
    latest = null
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

export function rememberTaskListOrigin(href: string, listId: string): void {
  pending = { href, listId, signature: readAuthSessionSignature() }
}

export function taskListOrigin(fullPath: string | undefined): string | null {
  const current = hop.value
  return current && current.href === fullPath && sameSession(current) ? current.listId : null
}
