import { onBeforeUnmount, ref } from 'vue'
import { onAuthSessionSwitch, readAuthSessionSignature } from './authPrincipal'
import { readStockPrepBrowserScope } from '../utils/stockPrepBrowserScope'

/** A mounted project may never be resumed with a different account's credentials. */
export function useStockPrepSessionGuard() {
  const initial = readAuthSessionSignature()
  const initialScope = readStockPrepBrowserScope()
  const expired = ref(initial === 'invalid' || initialScope === null)
  let disposed = false

  function current(): boolean {
    if (disposed || expired.value) return false
    if (readAuthSessionSignature() !== initial || readStockPrepBrowserScope() !== initialScope) expired.value = true
    return !expired.value
  }

  // Cross-tab storage events can arrive after an interaction with the outgoing screen.
  function guardInteraction(event: Event): void {
    if (current()) return
    event.preventDefault()
    event.stopImmediatePropagation()
  }

  const unsubscribe = onAuthSessionSwitch(current)
  window.addEventListener('storage', current)
  window.addEventListener('focus', current)
  onBeforeUnmount(() => {
    disposed = true
    unsubscribe()
    window.removeEventListener('storage', current)
    window.removeEventListener('focus', current)
  })
  return { expired, current, guardInteraction }
}
