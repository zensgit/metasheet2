import { shallowRef } from 'vue'
import { isNavigationFailure, NavigationFailureType, type Router } from 'vue-router'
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
  const stopSession = onTodoSessionChange(clearOrigin)
  const stopNavigation = router.afterEach((to, from, failure) => {
    const candidate = pending
    // A second click cancels the navigation of the first. The record then belongs to the
    // navigation that took over, which is still to come.
    if (!isNavigationFailure(failure, NavigationFailureType.cancelled)) pending = null
    const fromList = !failure && from.name === 'task-list-detail' && to.name === 'task-detail'
    hop.value = fromList && candidate && candidate.href === to.fullPath && sameSession(candidate) ? candidate : null
  })
  return () => {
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
