import { onBeforeUnmount, onMounted } from 'vue'

export const TASK_GROUP_BOARD_REFRESH_INTERVAL_MS = 30_000

export function useTaskGroupBoardRefresh(options: {
  identityHolds: () => boolean
  canRefresh: () => boolean
  interactionGeneration: () => number
  reload: (options?: { items?: boolean; isCurrent?: () => boolean }) => Promise<void>
  intervalMs?: number
}): void {
  let disposed = false
  let refreshing = false
  let timer: number | null = null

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

  onMounted(() => {
    document.addEventListener('visibilitychange', request)
    window.addEventListener('focus', request)
    timer = window.setInterval(request, options.intervalMs ?? TASK_GROUP_BOARD_REFRESH_INTERVAL_MS)
  })

  onBeforeUnmount(() => {
    disposed = true
    if (timer !== null) window.clearInterval(timer)
    document.removeEventListener('visibilitychange', request)
    window.removeEventListener('focus', request)
  })
}
