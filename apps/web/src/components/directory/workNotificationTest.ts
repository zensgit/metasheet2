import { onScopeDispose, ref, shallowReactive, watchEffect, type Ref } from 'vue'
import { onAuthSessionSwitch, readAuthSessionSignature } from '../../composables/authPrincipal'

type TestWarning = 'unknown' | 'unconfirmed'
type PendingTest = {
  integrationId: string
  matchesContext: (context: string) => boolean
  warning?: TestWarning
}
const pending = shallowReactive<PendingTest[]>([])

type PendingSave = { integrationId: string; sameSession: () => boolean }
const pendingSaves = shallowReactive<PendingSave[]>([])

// Only the submitting view owns its busy state. Other mounts observe the pending test.
export function useWorkNotificationTest(selectedId: Ref<string>, release: (discard: boolean) => void, releaseSave: (discard: boolean) => void) {
  const workNotificationSavePending = ref(false)
  let activeSave: PendingSave | null = null
  const workNotificationTestPending = ref(false)
  const previousWorkTest = ref<'pending' | TestWarning>()
  let active: PendingTest | null = null
  let followed: PendingTest | undefined

  function sync() {
    if (activeSave && !activeSave.sameSession()) {
      activeSave = null
      releaseSave(true)
    }
    workNotificationSavePending.value = pendingSaves.some(
      (entry) => entry !== activeSave && entry.integrationId === selectedId.value && entry.sameSession(),
    )
    if (active && !active.matchesContext(readAuthSessionSignature())) {
      active = null
      release(true)
    }
    const integrationId = selectedId.value
    const matches = (entry: PendingTest) => entry.integrationId === integrationId
      && entry.matchesContext(readAuthSessionSignature())
    const current = pending.find(matches)
    workNotificationTestPending.value = Boolean(current)
    if (current) followed = current !== active ? current : undefined
    else if (followed && (!followed.warning || !matches(followed))) followed = undefined
    previousWorkTest.value = followed && (followed.warning ?? 'pending')
  }

  watchEffect(sync)
  const unsubscribe = onAuthSessionSwitch(sync)
  window.addEventListener('storage', sync)
  onScopeDispose(() => {
    unsubscribe()
    window.removeEventListener('storage', sync)
  })

  function startWorkNotificationTest(integrationId: string) {
    sync()
    if (active || workNotificationTestPending.value) return null
    const capturedContext = readAuthSessionSignature()
    const entry: PendingTest = {
      integrationId,
      matchesContext: (context: string) => context === capturedContext,
    }
    followed = undefined
    previousWorkTest.value = undefined
    pending.push(entry)
    active = entry
    return {
      isCurrent: () => active === entry && entry.matchesContext(readAuthSessionSignature()),
      finish(warning?: TestWarning) {
        entry.warning = warning
        pending.splice(pending.indexOf(entry), 1)
        if (active !== entry) return
        active = null
        release(!entry.matchesContext(readAuthSessionSignature()))
      },
    }
  }

  function startWorkNotificationSave(integrationId: string) {
    sync()
    if (activeSave || workNotificationSavePending.value) return null
    const context = readAuthSessionSignature()
    const entry = { integrationId, sameSession: () => context === readAuthSessionSignature() }
    pendingSaves.push(entry)
    activeSave = entry
    function releasePending() {
      const index = pendingSaves.indexOf(entry)
      if (index !== -1) pendingSaves.splice(index, 1)
    }
    return {
      releasePending,
      isCurrent: () => activeSave === entry && entry.sameSession(),
      finish() {
        releasePending()
        if (activeSave !== entry) return
        activeSave = null
        releaseSave(!entry.sameSession())
      },
    }
  }

  return { workNotificationSavePending, startWorkNotificationSave, workNotificationTestPending, previousWorkTest, startWorkNotificationTest }
}
