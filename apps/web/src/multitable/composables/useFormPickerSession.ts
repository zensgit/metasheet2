import { onScopeDispose } from 'vue'
import { getAuthPrincipalKey, onAuthSessionSwitch } from '../../composables/authPrincipal'
import { authHeaders } from '../../utils/api'
import { onMultitableBeforeSend } from '../api/beforeSend'

type PickerKind = 'link' | 'person'
type PickerSession = { principal: string | null; tenant: string | undefined }
export type PickerOwner = PickerSession | 'grid'

/** Grid, form, and off-page drawer pickers check their opening session through confirmation and retain their owner for the save reply. */
export function useFormPickerSession(closeDialog: (kind: PickerKind) => void) {
  const owners = new Map<PickerKind, { owner: PickerOwner; session: PickerSession }>()
  let session: PickerSession | null = null
  let disposed = false

  function capture(): PickerSession | null {
    if (disposed) return null
    try {
      const principal = getAuthPrincipalKey()
      const tenant = authHeaders()['x-tenant-id']
      if (!session || principal !== session.principal || tenant !== session.tenant) session = { principal, tenant }
    } catch {
      session = null
    }
    return session
  }

  function holds(owner: PickerOwner): boolean {
    return owner === 'grid' || owner === capture()
  }

  function close(kind: PickerKind) {
    owners.delete(kind)
    closeDialog(kind)
  }

  function open(kind: PickerKind, grid: boolean): boolean {
    const current = capture()
    if (!current) {
      close(kind)
      return false
    }
    owners.set(kind, { owner: grid ? 'grid' : current, session: current })
    return true
  }

  function confirm(kind: PickerKind): PickerOwner | null {
    const opened = owners.get(kind)
    close(kind)
    return opened && holds(opened.session) ? opened.owner : null
  }

  function observe() {
    if (!session) return
    const current = capture()
    for (const [kind, opened] of owners) {
      if (opened.session !== current) close(kind)
    }
  }

  // Notifications distinguish an observed A-to-B-to-A switch from an ordinary same-user token refresh.
  // Explicit organization sessions change on reselection, token expiry, or a refresh that no longer
  // matches the stored session metadata. Without a user ID, any replacement token counts as a switch.
  const stopSession = onAuthSessionSwitch(observe)
  const stopSend = onMultitableBeforeSend(observe)
  if (typeof window !== 'undefined') window.addEventListener('storage', observe)
  onScopeDispose(() => {
    disposed = true
    owners.clear()
    session = null
    stopSession()
    stopSend()
    if (typeof window !== 'undefined') window.removeEventListener('storage', observe)
  })
  function openForm(kind: PickerKind) { return open(kind, false) }
  function openGrid(kind: PickerKind) { return open(kind, true) }
  return { capture, holds, close, openForm, openGrid, confirm }
}
