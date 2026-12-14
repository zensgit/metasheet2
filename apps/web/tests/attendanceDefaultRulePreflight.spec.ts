import { effectScope, nextTick, reactive } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import { apiFetch } from '../src/utils/api'
import {
  ATTENDANCE_DEFAULT_RULE_PREVIEW_PATH,
  useAttendanceDefaultRulePreflight,
  type AttendanceDefaultRulePreflightCounts,
  type AttendanceDefaultRulePreflightRequest,
} from '../src/views/attendance/useAttendanceDefaultRulePreflight'

vi.mock('../src/utils/api', () => ({
  apiFetch: vi.fn(),
}))

function jsonResponse(status: number, payload: unknown, jsonThrows = false): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (jsonThrows) throw new Error('malformed json')
      return payload
    },
  } as unknown as Response
}

function previewData(partial: Partial<{
  evaluatedUsers: number
  conflictingUsers: number
  startedContext: number
  tripContext: number
  invalidTargetContext: number
}> = {}) {
  const startedContext = partial.startedContext ?? 0
  const tripContext = partial.tripContext ?? 0
  const invalidTargetContext = partial.invalidTargetContext ?? 0
  const conflictingUsers = partial.conflictingUsers ?? startedContext + tripContext + invalidTargetContext
  const evaluatedUsers = partial.evaluatedUsers ?? conflictingUsers
  return {
    ok: true,
    data: {
      evaluatedUsers,
      conflictingUsers,
      conflictCounts: { startedContext, tripContext, invalidTargetContext },
      note: 'server-supplied text must never surface',
    },
  }
}

function blockedCounts(): AttendanceDefaultRulePreflightCounts {
  return {
    evaluatedUsers: 6,
    conflictingUsers: 3,
    startedContext: 1,
    tripContext: 1,
    invalidTargetContext: 1,
  }
}

function createHarness(request?: AttendanceDefaultRulePreflightRequest) {
  const form = reactive({
    name: 'Default',
    timezone: 'UTC',
    workStartTime: '09:00',
    workEndTime: '18:00',
  })
  const preflight = useAttendanceDefaultRulePreflight(request ? { form, request } : { form })
  return { form, preflight }
}

describe('useAttendanceDefaultRulePreflight', () => {
  it('posts the same payload through apiFetch when the host does not inject a request', async () => {
    vi.mocked(apiFetch).mockResolvedValue(jsonResponse(200, previewData()))
    const { preflight } = createHarness()
    const payload = { name: 'Default', timezone: 'Asia/Shanghai', orgId: 'org-1' }
    const result = await preflight.check(payload)
    expect(result).toEqual({ kind: 'clear' })
    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(apiFetch).toHaveBeenCalledWith(ATTENDANCE_DEFAULT_RULE_PREVIEW_PATH, expect.objectContaining({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }))
    const init = vi.mocked(apiFetch).mock.calls[0][1] as RequestInit
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(init.signal?.aborted).toBe(false)
    expect(preflight.notice.value).toBeNull()
  })

  it('blocks only when 200 ok reports conflictingUsers > 0 and stores the counts', async () => {
    const request = vi.fn<AttendanceDefaultRulePreflightRequest>(async () => jsonResponse(200, previewData({
      evaluatedUsers: 6,
      conflictingUsers: 3,
      startedContext: 1,
      tripContext: 1,
      invalidTargetContext: 1,
    })))
    const { preflight } = createHarness(request)
    const result = await preflight.check({ name: 'Default' })
    expect(result).toEqual({ kind: 'blocked', counts: blockedCounts() })
    expect(preflight.notice.value).toEqual(blockedCounts())
    expect(JSON.stringify(preflight.notice.value)).not.toContain('server-supplied')
  })

  it('is clear when 200 ok reports conflictingUsers === 0', async () => {
    const request = vi.fn<AttendanceDefaultRulePreflightRequest>(async () => jsonResponse(200, previewData({
      evaluatedUsers: 4,
      conflictingUsers: 0,
      startedContext: 0,
      tripContext: 0,
      invalidTargetContext: 0,
    })))
    const { preflight } = createHarness(request)
    const result = await preflight.check({ name: 'Default' })
    expect(result).toEqual({ kind: 'clear' })
    expect(preflight.notice.value).toBeNull()
  })

  it('treats a preview 403 as unknown even when the body cannot be read', async () => {
    const request = vi.fn<AttendanceDefaultRulePreflightRequest>(async () => jsonResponse(403, { ok: false, error: { code: 'FORBIDDEN', message: 'secret' } }, true))
    const { preflight } = createHarness(request)
    const result = await preflight.check({ name: 'Default' })
    expect(result).toEqual({ kind: 'unknown' })
    expect(preflight.notice.value).toBeNull()
    expect(JSON.stringify(result)).not.toContain('secret')
  })

  it.each([400, 404, 409, 422, 503])('treats HTTP %s as unknown', async (status) => {
    const request = vi.fn<AttendanceDefaultRulePreflightRequest>(async () => jsonResponse(status, {
      ok: false,
      error: { code: 'ATTENDANCE_TIMEZONE_PREVIEW_UNAVAILABLE', message: 'secret-body' },
    }))
    const { preflight } = createHarness(request)
    const result = await preflight.check({ name: 'Default' })
    expect(result).toEqual({ kind: 'unknown' })
    expect(preflight.notice.value).toBeNull()
  })

  it('clears a blocked notice when a later check is unknown', async () => {
    const request = vi.fn<AttendanceDefaultRulePreflightRequest>()
    request.mockResolvedValueOnce(jsonResponse(200, previewData({
      evaluatedUsers: 6,
      conflictingUsers: 3,
      startedContext: 1,
      tripContext: 1,
      invalidTargetContext: 1,
    })))
    request.mockRejectedValueOnce(new Error('ATTENDANCE_SESSION_CHANGED_RELOAD_REQUIRED'))
    const { preflight } = createHarness(request)
    await preflight.check({ name: 'Default' })
    expect(preflight.notice.value).toEqual(blockedCounts())
    expect(await preflight.check({ name: 'Default' })).toEqual({ kind: 'unknown' })
    expect(preflight.notice.value).toBeNull()
  })

  it('treats a network failure as unknown and allows a later check', async () => {
    const request = vi.fn<AttendanceDefaultRulePreflightRequest>()
    request.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    request.mockResolvedValueOnce(jsonResponse(200, previewData({ evaluatedUsers: 1 })))
    const { preflight } = createHarness(request)
    expect(await preflight.check({ name: 'Default' })).toEqual({ kind: 'unknown' })
    expect(preflight.checking.value).toBe(false)
    expect(await preflight.check({ name: 'Default' })).toEqual({ kind: 'clear' })
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('treats a timeout as unknown', async () => {
    vi.useFakeTimers()
    try {
      let signal: AbortSignal | undefined
      const request = vi.fn<AttendanceDefaultRulePreflightRequest>((_path, init) => new Promise((_resolve, reject) => {
        signal = init.signal
        init.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'))
        })
      }))
      const form = reactive({ name: 'Default' })
      const preflight = useAttendanceDefaultRulePreflight({ form, request, timeoutMs: 45_000 })
      const pending = preflight.check({ name: 'Default' })
      await vi.advanceTimersByTimeAsync(44_999)
      expect(signal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(signal?.aborted).toBe(true)
      expect(await pending).toEqual({ kind: 'unknown' })
      expect(preflight.notice.value).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ['json throws', { ok: true }, true],
    ['null body', null, false],
    ['array body', [], false],
    ['ok false', { ok: false, data: previewData().data }, false],
    ['ok missing', { data: previewData().data }, false],
    ['data null', { ok: true, data: null }, false],
    ['data array', { ok: true, data: [] }, false],
    ['counts missing', { ok: true, data: { evaluatedUsers: 1, conflictingUsers: 1 } }, false],
    ['conflictCounts null', { ok: true, data: { evaluatedUsers: 1, conflictingUsers: 1, conflictCounts: null } }, false],
    ['float conflictingUsers', { ok: true, data: { evaluatedUsers: 1, conflictingUsers: 1.5, conflictCounts: { startedContext: 1, tripContext: 0, invalidTargetContext: 0 } } }, false],
    ['negative count', { ok: true, data: { evaluatedUsers: 1, conflictingUsers: 1, conflictCounts: { startedContext: -1, tripContext: 2, invalidTargetContext: 0 } } }, false],
    ['string count', { ok: true, data: { evaluatedUsers: 1, conflictingUsers: 1, conflictCounts: { startedContext: '1', tripContext: 0, invalidTargetContext: 0 } } }, false],
    ['sum mismatch while conflicting', { ok: true, data: { evaluatedUsers: 4, conflictingUsers: 2, conflictCounts: { startedContext: 1, tripContext: 0, invalidTargetContext: 0 } } }, false],
    ['sum mismatch while zero', { ok: true, data: { evaluatedUsers: 4, conflictingUsers: 0, conflictCounts: { startedContext: 1, tripContext: 0, invalidTargetContext: 0 } } }, false],
    ['NaN', { ok: true, data: { evaluatedUsers: 1, conflictingUsers: Number.NaN, conflictCounts: { startedContext: 0, tripContext: 0, invalidTargetContext: 0 } } }, false],
    ['boolean ok', { ok: 1, data: previewData().data }, false],
  ])('treats a bad shape (%s) as unknown', async (_label, payload, jsonThrows) => {
    const request = vi.fn<AttendanceDefaultRulePreflightRequest>(async () => jsonResponse(200, payload, jsonThrows))
    const { preflight } = createHarness(request)
    const result = await preflight.check({ name: 'Default' })
    expect(result).toEqual({ kind: 'unknown' })
    expect(preflight.notice.value).toBeNull()
  })

  it('does not start a second request while one is in flight, including a different payload', async () => {
    let release: (response: Response) => void = () => {}
    const bodies: unknown[] = []
    const request = vi.fn<AttendanceDefaultRulePreflightRequest>((_path, init) => {
      bodies.push(JSON.parse(String(init.body)))
      return new Promise<Response>((resolve) => {
        release = resolve
      })
    })
    const { preflight } = createHarness(request)
    const first = preflight.check({ name: 'A' })
    const second = preflight.check({ name: 'B' })
    expect(request).toHaveBeenCalledTimes(1)
    expect(bodies).toEqual([{ name: 'A' }])
    expect(preflight.checking.value).toBe(true)
    release(jsonResponse(200, previewData({
      evaluatedUsers: 6,
      conflictingUsers: 3,
      startedContext: 1,
      tripContext: 1,
      invalidTargetContext: 1,
    })))
    const [left, right] = await Promise.all([first, second])
    expect(left).toEqual({ kind: 'blocked', counts: blockedCounts() })
    expect(right).toEqual(left)
    expect(preflight.checking.value).toBe(false)
    expect(request).toHaveBeenCalledTimes(1)
    const third = preflight.check({ name: 'C' })
    expect(request).toHaveBeenCalledTimes(2)
    expect(bodies[1]).toEqual({ name: 'C' })
    release(jsonResponse(200, previewData({ evaluatedUsers: 2 })))
    await third
  })

  it('hides the notice when a watched form field changes and does not republish a stale block', async () => {
    let release: (response: Response) => void = () => {}
    const request = vi.fn<AttendanceDefaultRulePreflightRequest>(() => new Promise<Response>((resolve) => {
      release = resolve
    }))
    const { form, preflight } = createHarness(request)
    const blocked = jsonResponse(200, previewData({
      evaluatedUsers: 6,
      conflictingUsers: 3,
      startedContext: 1,
      tripContext: 1,
      invalidTargetContext: 1,
    }))
    release = () => {}
    request.mockResolvedValueOnce(blocked)
    await preflight.check({ name: 'Default' })
    expect(preflight.notice.value).toEqual(blockedCounts())
    preflight.dismiss()
    expect(preflight.notice.value).toBeNull()

    request.mockImplementation(() => new Promise<Response>((resolve) => {
      release = resolve
    }))
    const pending = preflight.check({ name: 'Default' })
    form.workEndTime = '19:00'
    expect(preflight.notice.value).toBeNull()
    release(blocked)
    expect(await pending).toEqual({ kind: 'stale' })
    expect(preflight.notice.value).toBeNull()
    await nextTick()
    expect(preflight.notice.value).toBeNull()
  })

  it('clears an existing notice when a later check is clear', async () => {
    const request = vi.fn<AttendanceDefaultRulePreflightRequest>()
    request.mockResolvedValueOnce(jsonResponse(200, previewData({
      evaluatedUsers: 6,
      conflictingUsers: 3,
      startedContext: 1,
      tripContext: 1,
      invalidTargetContext: 1,
    })))
    request.mockResolvedValueOnce(jsonResponse(200, previewData({ evaluatedUsers: 6 })))
    const { preflight } = createHarness(request)
    await preflight.check({ name: 'Default' })
    expect(preflight.notice.value).toEqual(blockedCounts())
    expect(await preflight.check({ name: 'Default' })).toEqual({ kind: 'clear' })
    expect(preflight.notice.value).toBeNull()
  })

  it('treats conflictingUsers above evaluatedUsers as unknown', async () => {
    const request = vi.fn<AttendanceDefaultRulePreflightRequest>(async () => jsonResponse(200, {
      ok: true,
      data: {
        evaluatedUsers: 0,
        conflictingUsers: 1,
        conflictCounts: { startedContext: 1, tripContext: 0, invalidTargetContext: 0 },
      },
    }))
    const { preflight } = createHarness(request)
    expect(await preflight.check({ name: 'Default' })).toEqual({ kind: 'unknown' })
    expect(preflight.notice.value).toBeNull()
  })

  it('aborts the in-flight preview when the scope is disposed and publishes nothing', async () => {
    let signal: AbortSignal | undefined
    const request = vi.fn<AttendanceDefaultRulePreflightRequest>((_path, init) => new Promise((_resolve, reject) => {
      signal = init.signal
      init.signal?.addEventListener('abort', () => {
        reject(new DOMException('The operation was aborted.', 'AbortError'))
      })
    }))
    const scope = effectScope()
    let pending: Promise<unknown> | undefined
    let notice: { value: unknown } | undefined
    scope.run(() => {
      const { preflight } = createHarness(request)
      notice = preflight.notice
      pending = preflight.check({ name: 'Default' })
    })
    expect(request).toHaveBeenCalledTimes(1)
    scope.stop()
    expect(signal?.aborted).toBe(true)
    expect(await pending).toEqual({ kind: 'unknown' })
    expect(notice?.value).toBeNull()
  })
})
