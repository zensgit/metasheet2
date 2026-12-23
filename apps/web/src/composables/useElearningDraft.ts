import { inject, onScopeDispose, provide, readonly, ref, type InjectionKey } from 'vue'
import { apiFetch, authHeaders } from '../utils/api'
import { onAuthSessionSwitch, readAuthSessionSignature } from './authPrincipal'

// A form keeps the session in which its inputs were collected, even across
// awaits. Reloading creates a new draft; an old callback retains this one.
export function createElearningDraft(parentIsCurrent?: () => boolean) {
  const signature = readAuthSessionSignature()
  const stale = ref(signature === 'invalid')
  let expectedHeaders: Record<string, string> = {}
  try { expectedHeaders = authHeaders() } catch { stale.value = true }

  function invalidate(): void { stale.value = true }

  function isCurrent(): boolean {
    if (stale.value) return false
    try {
      const live = authHeaders()
      if (signature !== readAuthSessionSignature() || (parentIsCurrent && !parentIsCurrent())
        || live.Authorization !== expectedHeaders.Authorization
        || live['x-tenant-id'] !== expectedHeaders['x-tenant-id']) invalidate()
    } catch { invalidate() }
    return !stale.value
  }

  function assertCurrent(headers: Headers): void {
    if (headers.get('authorization') !== (expectedHeaders.Authorization ?? null)
      || headers.get('x-tenant-id') !== (expectedHeaders['x-tenant-id'] ?? null)) invalidate()
    if (!isCurrent()) throw new Error('ELEARNING_SESSION_CHANGED_RELOAD_REQUIRED')
  }

  const fetch: typeof apiFetch = async (path, options) => {
    if (!isCurrent()) throw new Error('ELEARNING_SESSION_CHANGED_RELOAD_REQUIRED')
    return apiFetch(path, { ...options, assertSession: assertCurrent })
  }

  return { stale: readonly(stale), invalidate, isCurrent, fetch }
}

const draftKey: InjectionKey<ReturnType<typeof createElearningDraft>> = Symbol('elearning-draft')

function observeDraft() {
  const draft = createElearningDraft()
  const unsubscribe = onAuthSessionSwitch(draft.isCurrent)
  window.addEventListener('storage', draft.isCurrent)
  onScopeDispose(() => {
    draft.invalidate()
    unsubscribe()
    window.removeEventListener('storage', draft.isCurrent)
  })
  return draft
}

export function provideElearningDraft() {
  const draft = observeDraft()
  provide(draftKey, draft)
  return draft
}

export function useElearningDraft() {
  const parent = inject(draftKey, null)
  if (!parent) return observeDraft()
  // A child can be removed by Back or a section change while its host remains mounted.
  const child = createElearningDraft(parent.isCurrent)
  onScopeDispose(child.invalidate)
  return child
}
