import { ref, watch } from 'vue'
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

  async function run(payload: unknown): Promise<AttendanceDefaultRulePreflightResult> {
    const timeoutMs = options.timeoutMs
    let timer = 0
    let signal: AbortSignal | undefined
    if (timeoutMs) {
      const controller = new AbortController()
      signal = controller.signal
      timer = window.setTimeout(() => controller.abort(), timeoutMs)
    }
    try {
      const response = await request(ATTENDANCE_DEFAULT_RULE_PREVIEW_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        ...(signal ? { signal } : {}),
      })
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
      if (timer) window.clearTimeout(timer)
    }
  }

  function check(payload: unknown): Promise<AttendanceDefaultRulePreflightResult> {
    if (inflight) return inflight
    const epoch = formEpoch
    checking.value = true
    inflight = (async () => {
      try {
        const result = await run(payload)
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
