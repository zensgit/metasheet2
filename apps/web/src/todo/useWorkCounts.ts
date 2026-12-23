import { onMounted, onScopeDispose, ref, watch } from 'vue'
import type { Ref } from 'vue'
import { getTodoCount, isTodoResponseDegraded, type TodoCountResponse } from './api'
import { useTodoCountsRealtime } from './useTodoCountsRealtime'
import { TASKS_SIGNAL_WINDOW_MS } from '../tasks/useTasksBadge'
import { onTasksChanged } from '../tasks/tasksBadgeBus'
import { getAuthPrincipalKey, readAuthSessionSignature } from '../composables/authPrincipal'

type SourceName = 'approval' | 'task' | 'handler'

export function useWorkCounts(
  props: { approvals: boolean, tasks: boolean, publicRoute: boolean },
  open: Readonly<Ref<boolean>>,
) {
  const total = ref<number | null>(null)
  const approval = ref<number | null>(null)
  const task = ref<number | null>(null)
  const handler = ref<number | null>(null)
  const aggregateBad = ref(false)
  let pending = false
  let available: SourceName[] = []
  const counts = { approval, task, handler }
  let alive = true
  let refreshEpoch = 0
  let menuEpoch = 0
  let taskWindow: ReturnType<typeof setTimeout> | undefined
  const selected = (): SourceName[] => {
    const sources: SourceName[] = []
    if (props.approvals) sources.push('approval')
    if (props.tasks) sources.push('task')
    if (props.approvals) sources.push('handler')
    return sources
  }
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
  function clearMenu() {
    menuEpoch += 1
    approval.value = task.value = handler.value = null
  }
  async function read(sources: SourceName[], epoch: number, menu: boolean) {
    const signature = readAuthSessionSignature()
    try {
      const body = await getTodoCount({ sources })
      if (!still(signature, epoch, menu)) return undefined
      return body ?? null
    } catch {
      return still(signature, epoch, menu) ? null : undefined
    }
  }
  function countOf(body: TodoCountResponse, sources: SourceName[]) {
    if (sources.some(source => body.sources[source] !== 'ok') || isTodoResponseDegraded(body)
      || !Number.isInteger(body.count) || body.count < 0) return null
    return body.count
  }
  async function applyAggregate(sources: SourceName[], epoch: number) {
    const body = await read(sources, epoch, false)
    if (epoch !== refreshEpoch) return
    pending = false
    if (body === undefined) return
    if (!body?.sources) {
      total.value = null
      aggregateBad.value = true
      return
    }
    const status = body.sources
    // Older services omit the step source alongside a healthy approval response.
    const legacy = sources.includes('approval') && status.approval === 'ok' && status.handler === undefined
    const items = legacy ? sources.filter(source => source !== 'handler') : sources
    available = items.filter(source => status[source] === 'ok'
      && (source !== 'handler' || status.approval !== undefined))
    total.value = countOf(body, items)
    aggregateBad.value = total.value === null
    loadMenu()
  }
  async function applyOne(source: SourceName, epoch: number) {
    const body = await read([source], epoch, true)
    if (body === undefined || epoch !== menuEpoch || !available.includes(source)) return
    // Both use the same permission. A missing grant invalidates even a late sibling response.
    if (source !== 'task' && body?.sources?.[source] === undefined) {
      approval.value = handler.value = null
      available = available.filter(item => item === 'task')
      aggregateBad.value = true
      return
    }
    const count = body?.sources ? countOf(body, [source]) : null
    counts[source].value = count
    if (count === null) aggregateBad.value = true
  }
  function loadMenu() {
    if (!canRead() || !open.value) return
    if (available.length === 1 && total.value !== null) {
      counts[available[0]].value = total.value
      return
    }
    for (const source of available) void applyOne(source, menuEpoch)
  }
  function refresh() {
    if (!alive) return
    clearWindow()
    clearMenu()
    available = []
    pending = false
    const epoch = ++refreshEpoch
    const sources = selected()
    if (!canRead() || sources.length === 0) {
      total.value = null
      aggregateBad.value = false
      return
    }
    pending = true
    void applyAggregate(sources, epoch)
  }
  const delayedRefresh = () => {
    if (!canRead() || taskWindow !== undefined) return
    taskWindow = setTimeout(refresh, TASKS_SIGNAL_WINDOW_MS)
  }
  if (!props.publicRoute) {
    try {
      useTodoCountsRealtime({ onCountsUpdated: refresh, onTasksCountsUpdated: delayedRefresh, onReconnected: delayedRefresh })
    } catch {
      // A socket failure should not prevent navigation or the initial REST read.
    }
  }
  const stopTasks = onTasksChanged(refresh)
  watch(() => [props.approvals, props.tasks, props.publicRoute], () => {
    total.value = null
    aggregateBad.value = false
    refresh()
  })
  watch(open, (isOpen) => {
    clearMenu()
    if (!isOpen || pending) return
    if (aggregateBad.value || total.value === null) refresh()
    else loadMenu()
  })
  watch([total, approval, task, handler], ([all]) => {
    if (!open.value || all === null || !available.length) return
    // Independent reads can straddle a write. Never replace the total with a sum.
    const values = available.map(source => counts[source].value)
    if (values.every(value => value !== null) && values.reduce((sum, value) => sum + value, 0) !== all) {
      aggregateBad.value = true
    }
  })
  onMounted(() => {
    window.addEventListener('focus', refresh)
    refresh()
  })
  onScopeDispose(() => {
    window.removeEventListener('focus', refresh)
    alive = false
    refreshEpoch += 1
    menuEpoch += 1
    clearWindow()
    stopTasks()
  })
  return { total, approval, task, handler, partial: aggregateBad }
}
