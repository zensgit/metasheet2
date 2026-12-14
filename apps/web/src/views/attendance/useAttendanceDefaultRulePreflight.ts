import { getCurrentScope, onScopeDispose, ref, watch } from 'vue'
import { apiFetch } from '../../utils/api'

// Same body the default-rule PUT sends. One click, one request: the preview locks the org.
export const ATTENDANCE_DEFAULT_RULE_PREVIEW_PATH = '/api/attendance/timezone-policy/default-rule-preview'

export interface AttendanceDefaultRulePreflightCounts {
  evaluatedUsers: number
  conflictingUsers: number
  startedContext: number
  tripContext: number
  invalidTargetContext: number
}

export type AttendanceDefaultRulePreflightResult =
  | { kind: 'clear' }
  | { kind: 'blocked'; counts: AttendanceDefaultRulePreflightCounts }
  | { kind: 'forbidden' }
  | { kind: 'unknown' }
  | { kind: 'stale' }

export type AttendanceDefaultRulePreflightRequest = (
  path: string,
  init: RequestInit,
) => Promise<Response>

function isWholeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function readCounts(body: unknown): AttendanceDefaultRulePreflightCounts | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const envelope = body as { ok?: unknown; data?: unknown }
  if (envelope.ok !== true) return null
  const data = envelope.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const record = data as {
    evaluatedUsers?: unknown
    conflictingUsers?: unknown
    conflictCounts?: unknown
  }
  const counts = record.conflictCounts
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) return null
  const conflict = counts as {
    startedContext?: unknown
    tripContext?: unknown
    invalidTargetContext?: unknown
  }
  if (!isWholeCount(record.evaluatedUsers) || !isWholeCount(record.conflictingUsers)) return null
  if (!isWholeCount(conflict.startedContext)
    || !isWholeCount(conflict.tripContext)
    || !isWholeCount(conflict.invalidTargetContext)) return null
  if (conflict.startedContext + conflict.tripContext + conflict.invalidTargetContext !== record.conflictingUsers) {
    return null
  }
  // A conflict cannot name more people than the preview evaluated.
  if (record.conflictingUsers > record.evaluatedUsers) return null
  if (conflict.startedContext > record.evaluatedUsers
    || conflict.tripContext > record.evaluatedUsers
    || conflict.invalidTargetContext > record.evaluatedUsers) return null
  return {
    evaluatedUsers: record.evaluatedUsers,
    conflictingUsers: record.conflictingUsers,
    startedContext: conflict.startedContext,
    tripContext: conflict.tripContext,
    invalidTargetContext: conflict.invalidTargetContext,
  }
}

async function defaultRequest(path: string, init: RequestInit): Promise<Response> {
  return apiFetch(path, init)
}

export function useAttendanceDefaultRulePreflight(options: {
  form: object
  request?: AttendanceDefaultRulePreflightRequest
  timeoutMs?: number
}) {
  const checking = ref(false)
  const notice = ref<AttendanceDefaultRulePreflightCounts | null>(null)
  const request = options.request ?? defaultRequest
  let formEpoch = 0
  let inflight: Promise<AttendanceDefaultRulePreflightResult> | null = null
  let disposed = false
  let activeController: AbortController | null = null
  let activeTimer = 0

  watch(options.form, () => {
    formEpoch += 1
    notice.value = null
  }, { flush: 'sync' })

  function dismiss(): void {
    notice.value = null
  }

  function publish(result: AttendanceDefaultRulePreflightResult, epoch: number): void {
    if (epoch !== formEpoch) return
    if (result.kind === 'blocked') {
      notice.value = result.counts
      return
    }
    if (result.kind === 'clear') notice.value = null
  }

  function abortInflight(): void {
    if (activeTimer) {
      clearTimeout(activeTimer)
      activeTimer = 0
    }
    activeController?.abort()
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      disposed = true
      abortInflight()
    })
  }

  async function run(payload: unknown): Promise<AttendanceDefaultRulePreflightResult> {
    const timeoutMs = options.timeoutMs
    const controller = new AbortController()
    activeController = controller
    try {
      if (timeoutMs) {
        activeTimer = setTimeout(() => controller.abort(), timeoutMs)
      }
      if (disposed) return { kind: 'unknown' }
      const response = await request(ATTENDANCE_DEFAULT_RULE_PREVIEW_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
      if (disposed || controller.signal.aborted) return { kind: 'unknown' }
      if (response.status === 403) return { kind: 'forbidden' }
      if (response.status !== 200) return { kind: 'unknown' }
      let body: unknown
      try {
        body = await response.json()
      } catch {
        return { kind: 'unknown' }
      }
      const counts = readCounts(body)
      if (!counts) return { kind: 'unknown' }
      if (counts.conflictingUsers > 0) return { kind: 'blocked', counts }
      return { kind: 'clear' }
    } catch {
      return { kind: 'unknown' }
    } finally {
      if (activeTimer) {
        clearTimeout(activeTimer)
        activeTimer = 0
      }
      if (activeController === controller) activeController = null
    }
  }

  function check(payload: unknown): Promise<AttendanceDefaultRulePreflightResult> {
    if (disposed) return Promise.resolve({ kind: 'unknown' })
    if (inflight) return inflight
    const epoch = formEpoch
    checking.value = true
    inflight = (async () => {
      try {
        const result = await run(payload)
        // Dispose wins: the caller must not publish, and a new view may preview again.
        if (disposed) return { kind: 'unknown' }
        // The answer describes the form from when this request started.
        if (epoch !== formEpoch) return { kind: 'stale' }
        publish(result, epoch)
        return result
      } finally {
        inflight = null
        checking.value = false
      }
    })()
    return inflight
  }

  return { checking, notice, check, dismiss }
}
