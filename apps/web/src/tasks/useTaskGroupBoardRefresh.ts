import { watchPostEffect } from 'vue'

export const TASK_GROUP_BOARD_REFRESH_INTERVAL_MS = 30_000

interface RefreshOptions {
  enabled?: () => boolean
  identityHolds: () => boolean
  canRefresh: () => boolean
  interactionGeneration: () => number
  reload: (options?: { items?: boolean; isCurrent?: () => boolean }) => Promise<void>
  intervalMs?: number
}

export function useTaskGroupBoardRefresh(options: RefreshOptions): void {
  watchPostEffect((onCleanup) => {
    if (options.enabled?.() === false) return
    onCleanup(startRefresh(options))
  })
}

function startRefresh(options: RefreshOptions): () => void {
  let disposed = false
  let refreshing = false

  function visible(): boolean {
    return typeof document === 'undefined' || document.visibilityState === 'visible'
  }

  async function refresh(): Promise<void> {
    if (disposed || refreshing || !visible() || !options.identityHolds() || !options.canRefresh()) return
    const generation = options.interactionGeneration()
    const isCurrent = () =>
      !disposed && generation === options.interactionGeneration() && options.identityHolds() && options.canRefresh()
    refreshing = true
    try {
      await options.reload({ items: true, isCurrent })
    } catch {
      return
    } finally {
      refreshing = false
    }
  }

  function request(): void {
    void refresh()
  }

  document.addEventListener('visibilitychange', request)
  window.addEventListener('focus', request)
  const timer = window.setInterval(request, options.intervalMs ?? TASK_GROUP_BOARD_REFRESH_INTERVAL_MS)

  return () => {
    disposed = true
    window.clearInterval(timer)
    document.removeEventListener('visibilitychange', request)
    window.removeEventListener('focus', request)
  }
}
