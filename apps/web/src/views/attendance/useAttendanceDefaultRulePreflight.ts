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
    // A failed check is not a current block. Leave the form free to save.
    if (result.kind === 'clear' || result.kind === 'unknown') notice.value = null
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

  function releaseController(controller: AbortController): void {
    if (activeTimer) {
      clearTimeout(activeTimer)
      activeTimer = 0
    }
    if (activeController === controller) activeController = null
  }

  function check(
    payload: unknown,
    whenUnblocked?: (result: AttendanceDefaultRulePreflightResult) => void,
  ): Promise<AttendanceDefaultRulePreflightResult> {
    if (disposed) return Promise.resolve({ kind: 'unknown' })
    if (inflight) return inflight
    const epoch = formEpoch
    const timeoutMs = options.timeoutMs
    const controller = new AbortController()
    activeController = controller
    if (timeoutMs) activeTimer = setTimeout(() => controller.abort(), timeoutMs)
    checking.value = true
    const finish = (result: AttendanceDefaultRulePreflightResult): AttendanceDefaultRulePreflightResult => {
      releaseController(controller)
      inflight = null
      checking.value = false
      if (disposed) return { kind: 'unknown' }
      if (epoch !== formEpoch) return { kind: 'stale' }
      publish(result, epoch)
      // Start the PUT on this turn. The guarded response already spent its own
      // turns, and another reaction leaves the screen on the old rule.
      if (whenUnblocked && (result.kind === 'clear' || result.kind === 'unknown')) whenUnblocked(result)
      return result
    }
    const classify = (body: unknown): AttendanceDefaultRulePreflightResult => {
      if (disposed) return { kind: 'unknown' }
      const counts = readCounts(body)
      if (!counts) return { kind: 'unknown' }
      if (counts.conflictingUsers > 0) return { kind: 'blocked', counts }
      return { kind: 'clear' }
    }
    let promise: Promise<AttendanceDefaultRulePreflightResult>
    try {
      promise = request(ATTENDANCE_DEFAULT_RULE_PREVIEW_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      }).then((response) => {
        // The PUT owns 403. An empty gateway 403 must not hide the admin surface.
        if (disposed || controller.signal.aborted || response.status !== 200) return finish({ kind: 'unknown' })
        return response.json().then(
          (body: unknown) => finish(classify(body)),
          () => finish({ kind: 'unknown' }),
        )
      }, () => finish({ kind: 'unknown' }))
    } catch {
      releaseController(controller)
      checking.value = false
      return Promise.resolve({ kind: 'unknown' })
    }
    inflight = promise
    return promise
  }

  return { checking, notice, check, dismiss }
}
