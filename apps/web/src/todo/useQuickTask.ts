import { computed, onBeforeUnmount, ref } from 'vue'
import { getTask, completeTask } from '../tasks/tasksApi'
import { notifyTasksChanged } from '../tasks/tasksBadgeBus'

type Notice =
  | { kind: 'completed' | 'personal' | 'uncertain', title: string, href: string }
  | { kind: 'changed' }

export function useQuickTask(refresh: () => Promise<void>) {
  const activeId = ref<string | null>(null)
  const confirmation = ref<{ id: string, version: number, viewer: string } | null>(null)
  const confirmId = computed(() => confirmation.value?.id)
  const notice = ref<Notice | null>(null)
  let generation = 0
  let postSent = false

  function reset(): void {
    generation += 1
    activeId.value = null
    confirmation.value = null
    notice.value = null
    postSent = false
  }

  function retireUnlessEligible(isEligible: (id: string) => boolean): void {
    const id = confirmation.value?.id ?? activeId.value
    // Our own POST may have removed the task before its response arrived.
    if (id && !postSent && !notice.value && !isEligible(id)) reset()
  }
  onBeforeUnmount(reset)

  async function complete(
    item: { id: string, title: string },
    readViewer: () => Promise<string | null>,
    assertCurrent: () => void,
    confirmed: boolean,
  ): Promise<void> {
    if (!item.id || activeId.value !== null) return
    if (confirmed !== (confirmation.value?.id === item.id)) return
    const mine = ++generation
    const { id, title } = item
    const prior = confirmation.value
    confirmation.value = null
    notice.value = null
    activeId.value = id
    postSent = false

    function guard(): void {
      if (mine !== generation) throw new Error('TODO_ACTION_RETIRED')
      assertCurrent()
    }
    async function settle(kind: Notice['kind']): Promise<void> {
      guard()
      notice.value = kind === 'changed' ? { kind } : { kind, title, href: `/tasks/${id}` }
      notifyTasksChanged()
      await refresh()
    }

    try {
      guard()
      const viewer = await readViewer()
      guard()
      if (!viewer) return await settle('changed')
      const loaded = await getTask(id, guard)
      guard()
      if (loaded.kind !== 'ok') return await settle('changed')
      const { task } = loaded
      const { version, completionMode } = task
      if (task.id !== id || task.title !== title || task.status !== 'open' || !task.canComplete
        || !version || !task.assignees.some(row => row.userId === viewer && row.completedAt === null)) {
        return await settle('changed')
      }
      // In any mode this action also marks every other assignee complete.
      if (prior?.id === id) {
        if (completionMode !== 'any' || prior.version !== version || prior.viewer !== viewer) return await settle('changed')
      } else if (completionMode === 'any') {
        confirmation.value = { id, version, viewer }
        return
      }
      postSent = true
      const saved = await completeTask(id, { pending: { version, completionMode }, assertSession: guard })
      guard()
      if (saved.kind === 'ok') return await settle(saved.done ? 'completed' : 'personal')
      const uncertain = saved.kind === 'error' && (!saved.status || saved.status === 200 || saved.status >= 500)
      await settle(uncertain ? 'uncertain' : 'changed')
    } catch {
      // A retired action must not publish results, reload the next session or unlock its action.
      if (mine === generation) reset()
    } finally {
      if (mine === generation) activeId.value = null
    }
  }

  return { activeId, notice, confirmId, complete, reset, retireUnlessEligible }
}
