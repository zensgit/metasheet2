import { shallowRef } from 'vue'
import type { Router } from 'vue-router'
import { readAuthSessionSignature } from '../composables/authPrincipal'
import { onTodoSessionChange } from './session'

export type TodoPosition = {
  scrollTop: number
  source: 'all' | 'approval' | 'task'
  sort: 'updated' | 'due'
  page: number
}

type Snapshot = { fullPath: string, signature: string, position: TodoPosition }

let pending: Snapshot | null = null
const hop = shallowRef<Snapshot | null>(null)
let armed: Snapshot | null = null

function clearTrusted(): void {
  pending = null
  hop.value = null
  armed = null
}

function sameSession(snapshot: Snapshot): boolean {
  return snapshot.signature !== 'invalid' && snapshot.signature === readAuthSessionSignature()
}

export function installTodoReturn(router: Router): () => void {
  const stopPrincipalWatch = onTodoSessionChange(clearTrusted)
  const stopNavigation = router.afterEach((to, from, failure) => {
    const candidate = pending
    pending = null
    if (failure) return

    // Only a click on this exact item can establish a one-hop return to /todo.
    armed = to.name === 'todo-center' && cameFromTodo(from.fullPath) ? hop.value : null
    hop.value = from.name === 'todo-center' && (to.name === 'approval-detail' || to.name === 'task-detail')
      && candidate?.fullPath === to.fullPath && sameSession(candidate) ? candidate : null
  })
  return () => {
    stopNavigation()
    stopPrincipalWatch()
    clearTrusted()
  }
}

export function cameFromTodo(fullPath: string): boolean {
  return !!hop.value && hop.value.fullPath === fullPath && sameSession(hop.value)
}

export function rememberTodoPosition(href: string, position: TodoPosition): void {
  pending = { fullPath: href, signature: readAuthSessionSignature(), position: { ...position } }
}

export function takeTodoPosition(): TodoPosition | null {
  const current = armed
  armed = null
  return current && sameSession(current) ? current.position : null
}
