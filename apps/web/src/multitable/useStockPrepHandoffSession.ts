import { onBeforeUnmount, onMounted, type ObjectDirective } from 'vue'
import { onAuthPrincipalChange, readAuthSessionSignature } from '../composables/authPrincipal'
import { readStockPrepBrowserScope } from '../utils/stockPrepBrowserScope'

/** Invalidate the displayed handoff without fetching the previous account's batch. */
export function useStockPrepHandoffSession(invalidate: () => void) {
  let session = readAuthSessionSignature()
  let scope = readStockPrepBrowserScope()
  let disposed = false

  function checkSession(): boolean {
    if (disposed) return false
    const next = readAuthSessionSignature()
    const nextScope = readStockPrepBrowserScope()
    if (next === session && next !== 'invalid' && nextScope === scope && nextScope !== null) return true
    session = next
    scope = nextScope
    invalidate()
    return false
  }

  // An interaction can precede the cross-tab storage event. Stop it before the
  // outgoing form, record link or approval action can consume the new scope.
  function guardInteraction(event: Event) {
    if (checkSession()) return
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  const interactions = ['click', 'input', 'change', 'submit']
  const vHandoffSession: ObjectDirective<HTMLElement> = {
    mounted(element) {
      for (const name of interactions) element.addEventListener(name, guardInteraction, true)
    },
    beforeUnmount(element) {
      for (const name of interactions) element.removeEventListener(name, guardInteraction, true)
    },
  }

  // The reset signal precedes the storage update. Compare both keys afterwards,
  // even if only a tenant hint changed and the account signature stayed the same.
  const unsubscribe = onAuthPrincipalChange(() => { void Promise.resolve().then(checkSession) })
  onMounted(() => {
    window.addEventListener('storage', checkSession)
    window.addEventListener('focus', checkSession)
    window.addEventListener('popstate', checkSession)
  })
  onBeforeUnmount(() => {
    disposed = true
    unsubscribe()
    window.removeEventListener('storage', checkSession)
    window.removeEventListener('focus', checkSession)
    window.removeEventListener('popstate', checkSession)
  })
  return { checkSession, vHandoffSession }
}
