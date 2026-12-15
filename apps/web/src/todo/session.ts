import { onAuthPrincipalChange, readAuthSessionSignature, TOKEN_KEYS } from '../composables/authPrincipal'

// apiFetch invokes this before sending and before handling a 401. A retired
// request must not clear the replacement account's credentials.
export function todoSessionGuard(): () => void {
  const signature = readAuthSessionSignature()
  return () => {
    if (signature === 'invalid' || signature !== readAuthSessionSignature()) throw new Error('TODO_SESSION_CHANGED')
  }
}

// The normal auth funnel covers same-tab changes and explicit organization
// switches. Other tabs can also replace an ordinary token without that signal.
export function onTodoSessionChange(reset: () => void): () => void {
  let signature = readAuthSessionSignature()
  const stop = onAuthPrincipalChange(() => {
    reset()
    queueMicrotask(() => { signature = readAuthSessionSignature() })
  })
  function onStorage(event: StorageEvent): void {
    if (event.storageArea && event.storageArea !== localStorage) return
    // The permission refresh also dispatches storage events in the current tab.
    if (event.key === 'user_permissions' || event.key === 'user_roles') {
      reset()
      return
    }
    if (event.key !== null && !TOKEN_KEYS.some(key => key === event.key)) return
    const next = readAuthSessionSignature()
    if (next === signature) return
    signature = next
    reset()
  }
  window.addEventListener('storage', onStorage)
  return () => {
    stop()
    window.removeEventListener('storage', onStorage)
  }
}
