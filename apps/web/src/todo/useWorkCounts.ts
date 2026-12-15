import { computed, onMounted, onScopeDispose, ref, watch } from 'vue'
import type { Ref } from 'vue'
import { getTodoCount, isTodoResponseDegraded } from './api'
import { useTodoCountsRealtime } from './useTodoCountsRealtime'
import { TASKS_SIGNAL_WINDOW_MS } from '../tasks/useTasksBadge'
import { onTasksChanged } from '../tasks/tasksBadgeBus'
import { getAuthPrincipalKey, readAuthSessionSignature } from '../composables/authPrincipal'

type SourceName = 'approval' | 'task'

export function useWorkCounts(
  props: { approvals: boolean, tasks: boolean, publicRoute: boolean },
  open: Readonly<Ref<boolean>>,
) {
  const total = ref<number | null>(null)
  const approval = ref<number | null>(null)
  const task = ref<number | null>(null)
  const aggregateBad = ref(false)
  const approvalBad = ref(false)
  const taskBad = ref(false)
  let alive = true
  let refreshEpoch = 0
  let menuEpoch = 0
  let taskWindow: ReturnType<typeof setTimeout> | undefined
  const partial = computed(() => aggregateBad.value || (open.value && props.approvals && props.tasks && (approvalBad.value || taskBad.value)))
  const selected = (): SourceName[] => (['approval', 'task'] as const).filter((source) => source === 'approval' ? props.approvals : props.tasks)
  const signedIn = () => {
    try { return getAuthPrincipalKey() !== null && readAuthSessionSignature() !== 'invalid' } catch { return false }
  }
  const canRead = () => alive && !props.publicRoute && signedIn()
  const still = (signature: string, epoch: number, menu: boolean) => alive && !props.publicRoute
    && signature !== 'invalid' && readAuthSessionSignature() === signature && signedIn()
    && (menu ? open.value && epoch === menuEpoch : epoch === refreshEpoch)
  function clearWindow(): void {
    if (taskWindow === undefined) return
    clearTimeout(taskWindow)
    taskWindow = undefined
  }
  const clearCounts = () => {
    total.value = approval.value = task.value = null
    aggregateBad.value = approvalBad.value = taskBad.value = false
  }
  const clearMenu = () => {
    if (!props.approvals || !props.tasks) return
    approval.value = task.value = null
    approvalBad.value = taskBad.value = false
  }
  async function read(sources: SourceName[], epoch: number, menu: boolean): Promise<number | null | undefined> {
    const signature = readAuthSessionSignature()
    try {
      const body = await getTodoCount({ sources })
      if (!still(signature, epoch, menu)) return undefined
      if (!body?.sources || sources.some((source) => body.sources[source] !== 'ok')) return null
      if (isTodoResponseDegraded(body) || typeof body.count !== 'number' || !Number.isInteger(body.count) || body.count < 0) return null
      return body.count
    } catch {
      return still(signature, epoch, menu) ? null : undefined
    }
  }
  async function applyAggregate(sources: SourceName[], epoch: number) {
    const count = await read(sources, epoch, false)
    if (count === undefined || epoch !== refreshEpoch) return
    aggregateBad.value = count === null || approvalBad.value || taskBad.value
    total.value = count
    if (sources.length !== 1) return
    approval.value = sources[0] === 'approval' ? count : null
    task.value = sources[0] === 'task' ? count : null
  }
  async function applyOne(source: SourceName, epoch: number) {
    const count = await read([source], epoch, true)
    if (count === undefined || epoch !== menuEpoch || !props.approvals || !props.tasks) return
    const slot = source === 'approval' ? approval : task
    const bad = source === 'approval' ? approvalBad : taskBad
    slot.value = count
    bad.value = count === null
    if (count === null) aggregateBad.value = true
  }
  function loadMenu() {
    if (!canRead() || !open.value) return
    const epoch = ++menuEpoch
    if (props.approvals && props.tasks) {
      void applyOne('approval', epoch)
      void applyOne('task', epoch)
    }
  }
  function refresh() {
    if (!alive) return
    clearWindow()
    const epoch = ++refreshEpoch
    const sources = selected()
    if (!canRead() || sources.length === 0) {
      menuEpoch += 1
      clearCounts()
      return
    }
    void applyAggregate(sources, epoch)
    if (open.value) {
      clearMenu()
      loadMenu()
    }
  }
  const delayedRefresh = () => {
    if (!canRead() || taskWindow !== undefined) return
    taskWindow = setTimeout(refresh, TASKS_SIGNAL_WINDOW_MS)
  }
  if (!props.publicRoute) {
    try {
      useTodoCountsRealtime({ onCountsUpdated: refresh, onTasksCountsUpdated: delayedRefresh })
    } catch {
      // A socket failure should not prevent navigation or the initial REST read.
    }
  }
  const stopTasks = onTasksChanged(refresh)
  watch(() => [props.approvals, props.tasks, props.publicRoute], () => {
    clearCounts()
    refresh()
  })
  watch(open, (isOpen) => {
    if (!isOpen && (approvalBad.value || taskBad.value)) aggregateBad.value = true
    menuEpoch += 1
    clearMenu()
    if (!isOpen) return
    if (aggregateBad.value || total.value === null) refresh()
    else loadMenu()
  })
  watch([total, approval, task], ([all, approvals, tasks]) => {
    if (!open.value || all === null || approvals === null || tasks === null) return
    // Independent reads can straddle a write. Never replace the total with a sum.
    if (all !== approvals + tasks) aggregateBad.value = true
  })
  onMounted(refresh)
  onScopeDispose(() => {
    alive = false
    refreshEpoch += 1
    menuEpoch += 1
    clearWindow()
    stopTasks()
  })
  return { total, approval, task, partial }
}
