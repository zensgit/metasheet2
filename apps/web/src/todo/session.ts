import { onAuthPrincipalChange, readAuthSessionSignature, TOKEN_KEYS } from '../composables/authPrincipal'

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
