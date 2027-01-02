import { ref } from 'vue'
import { YidaOwnerClientError, type YidaEditDraft, type YidaEditDraftContent, type YidaOwnerClient } from '../services/integration/yidaOwner'

interface EditSession {
  client: YidaOwnerClient
  sheetId: string
  registrationId: string
  targetRef: string
  restored?: YidaEditDraft
  enabled: boolean
  versionChanged: boolean
  signal: AbortSignal
  snapshot: () => YidaEditDraftContent
  update: (targetRef: string, item?: YidaEditDraft) => void
  refresh: (reason: 'conflict' | 'unknown') => void
}

// Serialize writes. Until an acknowledgement arrives, even a return to the old input
// could leave a different draft on the server.
export function useYidaTargetEditDraft(session: EditSession) {
  const { client, sheetId, registrationId, signal } = session
  let targetRef = session.targetRef
  let saved = session.restored
  const status = ref(saved ? '草稿已保存' : '')
  const stopped = ref(session.versionChanged)
  const unsynced = ref(false)
  let pending = false, invalid = false
  let writing: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true })

  function stop(reason: 'conflict' | 'unknown') {
    if (!session.enabled || signal.aborted) return
    clearTimeout(timer)
    stopped.value = true
    status.value = reason === 'conflict' ? '草稿或配置已变，请返回列表刷新。' : '操作结果未确认，请返回列表刷新核对。'
    session.refresh(reason)
  }
  function changed() {
    if (!session.enabled || signal.aborted) return
    unsynced.value = true
    if (stopped.value) return
    status.value = '尚未同步'
    pending = true
    clearTimeout(timer)
    timer = setTimeout(() => { void flush() }, 1500)
  }
  async function write() {
    pending = false; invalid = false
    try {
      const draft = session.snapshot()
      const version = await client.saveEditDraft({ sheetId, registrationId, targetRef, draft, expectedVersion: saved?.version ?? 0 }, signal)
      if (signal.aborted) return
      saved = { targetRef, version, draft, connectionRevoked: false }
      session.update(targetRef, saved)
      if (!pending) { status.value = '草稿已保存'; unsynced.value = false }
    } catch (reason) {
      if (signal.aborted) return
      const code = reason instanceof YidaOwnerClientError ? reason.code : ''
      if (code === 'YIDA_EDIT_DRAFT_TOO_LARGE') {
        // No request was sent. Formal saves can still check the last acknowledged version.
        if (!pending) status.value = '内容过大，本次修改未保存为草稿。可直接保存配置。'
      } else if (code === 'YIDA_SETUP_DRAFT_INPUT' || code === 'YIDA_OWNER_INPUT_INVALID') {
        invalid = true
        if (!pending) status.value = '尚未同步。请检查草稿内容或缩短选项。'
      } else stop(code.endsWith('_CONFLICT') || code.endsWith('_REFRESH_REQUIRED') ? 'conflict' : 'unknown')
    }
  }
  async function flush() {
    clearTimeout(timer)
    while (!stopped.value && !signal.aborted && (pending || writing)) {
      writing ??= write().finally(() => { writing = undefined })
      await writing
    }
    return !signal.aborted && !stopped.value && !invalid
  }
  function registered(newTargetRef: string) {
    if (!session.enabled) return
    session.update(targetRef)
    targetRef = newTargetRef
    if (!saved) return
    saved = { ...saved, targetRef }
    session.update(targetRef, saved)
  }
  function committed() {
    if (!session.enabled) return
    session.update(targetRef)
    saved = undefined
    unsynced.value = false
    status.value = ''
  }
  return { status, stopped, unsynced, changed, flush, stop, registered, committed,
    syncing: () => !stopped.value && (pending || !!writing),
    observed: () => session.enabled ? { registrationId, expectedDraftVersion: saved?.version ?? 0 } : {},
  }
}
