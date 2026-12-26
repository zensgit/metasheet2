import { ref } from 'vue'
import { YidaOwnerClientError, type YidaEditDraft, type YidaEditDraftContent, type YidaOwnerClient } from '../services/integration/yidaOwner'

interface EditSession {
  client: YidaOwnerClient
  sheetId: string
  targetRef: string
  restored?: YidaEditDraft
  enabled: boolean
  signal: AbortSignal
  snapshot: () => YidaEditDraftContent
  changed: (targetRef: string, item?: YidaEditDraft) => void
  warn: (message: string) => void
}

// Serialize writes per editor. Only an acknowledged version may be used for another write or removal.
export function useYidaTargetEditDraft(session: EditSession) {
  const { client, targetRef, sheetId, signal } = session
  let version = session.restored?.version ?? 0
  const status = ref(version ? '草稿已保存' : '')
  let pending = false
  let failed = false
  let writing: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true })

  function changed() {
    if (!session.enabled || signal.aborted || failed) return
    status.value = '尚未同步'
    pending = true
    clearTimeout(timer)
    timer = setTimeout(() => { void flush() }, 1500)
  }
  async function write() {
    pending = false
    try {
      const draft = session.snapshot()
      version = await client.saveEditDraft({ sheetId, targetRef, draft, expectedVersion: version }, signal)
      if (signal.aborted) return
      session.changed(targetRef, { targetRef, version, draft, connectionRevoked: false })
      if (!pending) status.value = '草稿已保存'
    } catch (reason) {
      if (signal.aborted) return
      failed = true
      const code = reason instanceof YidaOwnerClientError ? reason.code : ''
      status.value = code === 'YIDA_SETUP_DRAFT_CONFLICT'
        ? '尚未同步。另一窗口已更新草稿，请返回列表刷新后核对。'
        : code === 'YIDA_SETUP_DRAFT_INPUT' || code === 'YIDA_OWNER_INPUT_INVALID'
          ? '尚未同步。草稿内容不符合要求或超过大小限制，这次不会自动保存。'
          : '尚未同步。草稿服务不可用，这次不会自动保存。仍可正式保存配置。'
    }
  }
  async function flush() {
    clearTimeout(timer)
    while (!failed && !signal.aborted && (pending || writing)) {
      writing ??= write().finally(() => { writing = undefined })
      await writing
    }
  }
  async function remove() {
    if (!version || signal.aborted) return
    try {
      await client.discardEditDraft({ sheetId, targetRef, expectedVersion: version }, signal)
      if (!signal.aborted) session.changed(targetRef)
    } catch (reason) {
      if (signal.aborted) return
      session.warn(reason instanceof YidaOwnerClientError && reason.code === 'YIDA_SETUP_DRAFT_CONFLICT'
        ? '另一窗口已更新草稿，已保留新草稿，请刷新列表。' : '未能清除草稿，请刷新列表后核对。')
    }
  }
  return { changed, flush, remove, status, syncing: () => !failed && (pending || !!writing), failed: () => failed }
}
