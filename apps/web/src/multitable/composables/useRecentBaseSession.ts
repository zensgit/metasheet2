import { onScopeDispose, ref } from 'vue'
import { onAuthSessionSwitch, readAuthSessionSignature } from '../../composables/authPrincipal'
import { readRecentBaseOpens, rememberRecentBaseOpen } from '../utils/base-local-state'

export function useRecentBaseSession(onSwitch: () => void) {
  const recentBaseOpens = ref(readRecentBaseOpens())
  let signature = readAuthSessionSignature()
  let revision = 0
  let disposed = false

  function syncSession(): void {
    const next = readAuthSessionSignature()
    if (next === signature) return
    signature = next
    revision += 1
    recentBaseOpens.value = readRecentBaseOpens()
    onSwitch()
  }

  // Check storage at completion too: a cross-tab reply can arrive before the storage event.
  function captureBaseSession(): () => boolean {
    const captured = revision
    return () => !disposed && revision === captured && signature === readAuthSessionSignature()
  }

  function rememberRecentBase(baseId: string): void {
    recentBaseOpens.value = rememberRecentBaseOpen(baseId)
  }

  const unsubscribe = onAuthSessionSwitch(syncSession)
  if (typeof window !== 'undefined') window.addEventListener('storage', syncSession)
  onScopeDispose(() => {
    disposed = true
    unsubscribe()
    if (typeof window !== 'undefined') window.removeEventListener('storage', syncSession)
  })
  return { recentBaseOpens, captureBaseSession, rememberRecentBase }
}
