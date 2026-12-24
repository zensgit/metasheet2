// #6867 — recognising "a network security device intercepted this request".
//
// The customer LAN gateway resets native DELETE and bodies containing `<script>`/SQL, and rewrites
// this server's JSON 4xx/5xx into NUL-padded HTML. The user must be told so (with time and request
// id) instead of seeing "request failed" / "cannot reach the server" and reporting an app bug. The
// other half matters just as much: our OWN non-JSON answers — nginx maintenance 503, restart 502,
// timeout 504, upload 413, an HTML 404 WITH the server's stamp — must NOT be called interception.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import MetaToast from '../src/multitable/components/MetaToast.vue'
import {
  GATEWAY_HEALTH_PROBE_PATH,
  classifyGatewayResponse,
  explainTransportFailure,
  inspectGatewayResponse,
  isApiRequestPath,
  newGatewayRequestId,
  resetGatewayDiagnostics,
  serverRequestIdOf,
  hasServerStamp,
  hasSeenServer,
  noteGatewayResponse,
} from '../src/utils/gatewayDiagnostics'
import {
  GATEWAY_INTERFERENCE,
  GATEWAY_INTERFERENCE_COPY,
  createGatewayInterferenceError,
  formatLocalTimestamp,
  gatewayInterferenceMessage,
  isGatewayInterferenceError,
} from '../src/utils/networkErrors'
import { apiFetch, apiGet } from '../src/utils/api'
import { MultitableApiClient } from '../src/multitable/api/client'
import { createNetworkUnavailableError } from '../src/utils/networkErrors'

function res(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers })
}

const html503 = '<html><body><h1>503 Service Temporarily Unavailable</h1></body></html>'

describe('classifyGatewayResponse', () => {
  const base = { serverStamped: false, serverSeen: true, contentType: 'text/html' }

  it('NUL-padded body is interception at any error status, with or without the server stamp', () => {
    const padded = `Internal Server Error${'\u0000'.repeat(20)}`
    expect(classifyGatewayResponse({ ...base, status: 500, body: padded })).toBe('nul-padded-body')
    expect(classifyGatewayResponse({ ...base, status: 500, body: padded, serverStamped: true })).toBe('nul-padded-body')
    expect(classifyGatewayResponse({ ...base, status: 503, body: padded })).toBe('nul-padded-body')
  })

  it('our own maintenance/restart/timeout/upload pages are NOT interception', () => {
    for (const status of [502, 503, 504, 413]) {
      expect(classifyGatewayResponse({ ...base, status, body: html503 })).toBeNull()
    }
  })

  it('a non-JSON error only counts when the server stamp is missing AND the server was seen', () => {
    expect(classifyGatewayResponse({ ...base, status: 500, body: html503 })).toBe('rewritten-error-page')
    expect(classifyGatewayResponse({ ...base, status: 404, body: '<html>not found</html>' })).toBe('rewritten-error-page')
    expect(classifyGatewayResponse({ ...base, status: 500, body: html503, serverStamped: true })).toBeNull()
    expect(classifyGatewayResponse({ ...base, status: 500, body: html503, serverSeen: false })).toBeNull()
  })

  it('typed JSON errors, successful responses and empty bodies are left alone', () => {
    const json = JSON.stringify({ ok: false, error: { code: 'RECOVERY_ARCHIVE_SCOPE_UNAVAILABLE' } })
    expect(classifyGatewayResponse({ ...base, status: 503, body: json, contentType: 'application/json' })).toBeNull()
    expect(classifyGatewayResponse({ ...base, status: 500, body: json, contentType: null })).toBeNull()
    expect(classifyGatewayResponse({ ...base, status: 200, body: html503 })).toBeNull()
    expect(classifyGatewayResponse({ ...base, status: 401, body: '' })).toBeNull()
  })
})

describe('gateway error copy and shape', () => {
  it('names the reason, the local time and the request id, in the user language', () => {
    const at = new Date(2026, 11, 4, 9, 5, 7)
    expect(formatLocalTimestamp(at)).toBe('2026-12-04 09:05:07')
    expect(gatewayInterferenceMessage('web-abc', at, true)).toBe(
      '请求可能被网络安全设备拦截，请联系网络管理员（时间：2026-12-04 09:05:07；请求 ID：web-abc）',
    )
    expect(gatewayInterferenceMessage('web-abc', at, false)).toBe(
      'The request may have been blocked by a network security device. Please contact your network administrator. (Time: 2026-12-04 09:05:07; Request ID: web-abc)',
    )
    expect(gatewayInterferenceMessage('web-abc', at, false, 'nginx-1')).toBe(
      'The request may have been blocked by a network security device. Please contact your network administrator. (Time: 2026-12-04 09:05:07; Request ID: web-abc; ID returned by the network device: nginx-1)',
    )
    expect(gatewayInterferenceMessage('web-abc', at, true, 'web-abc')).toBe(gatewayInterferenceMessage('web-abc', at, true))
    expect(GATEWAY_INTERFERENCE_COPY.zh).toBe('请求可能被网络安全设备拦截，请联系网络管理员')
  })

  it('carries code, status, reason, request id and instant', () => {
    const error = createGatewayInterferenceError({ status: 500, reason: 'rewritten-error-page', requestId: 'web-1', isZh: true })
    expect(error.code).toBe(GATEWAY_INTERFERENCE)
    expect(error.status).toBe(500)
    expect(error.reason).toBe('rewritten-error-page')
    expect(error.requestId).toBe('web-1')
    expect(new Date(error.occurredAt).toISOString()).toBe(error.occurredAt)
    expect(isGatewayInterferenceError(error)).toBe(true)
    expect(isGatewayInterferenceError(createNetworkUnavailableError(new TypeError('x')))).toBe(false)
  })
})

describe('request paths and ids', () => {
  it('matches only segment-anchored /api paths', () => {
    expect(isApiRequestPath('/api/records')).toBe(true)
    expect(isApiRequestPath('/api')).toBe(true)
    expect(isApiRequestPath('http://host:8900/api/health')).toBe(true)
    expect(isApiRequestPath('/apifoo')).toBe(false)
    expect(isApiRequestPath('/health')).toBe(false)
  })

  it('generates ids the backend accepts', () => {
    expect(newGatewayRequestId()).toMatch(/^web-[A-Za-z0-9-]{8,128}$/)
  })

  it('reads the server stamp, and only the ECHO of the id we sent counts as the server', () => {
    expect(serverRequestIdOf(res(500, 'x', { 'x-request-id': 'web-abc123' }))).toBe('web-abc123')
    expect(serverRequestIdOf(res(500, 'x', { 'x-request-id': 'bad id!' }))).toBeUndefined()
    expect(serverRequestIdOf(res(500, 'x'))).toBeUndefined()
    expect(hasServerStamp(res(500, 'x', { 'x-request-id': 'web-abc123' }), 'web-abc123')).toBe(true)
    // A proxy that adds ITS OWN request id to a page it substituted is not the server.
    expect(hasServerStamp(res(500, 'x', { 'x-request-id': 'nginx-0f0f0f0f0f' }), 'web-abc123')).toBe(false)
    expect(hasServerStamp(res(500, 'x', { 'x-correlation-id': 'web-abc123' }), 'web-abc123')).toBe(false)
  })
})

/** Mark the server as seen on this page: a response echoing the id that was sent. */
function seeServer(): void {
  noteGatewayResponse(res(200, '{"ok":true}', { 'x-request-id': 'web-seen' }), 'web-seen')
}

describe('classification of nginx own refusals', () => {
  it('does not report nginx request-level refusals (header too large, slow client, long URI) as interception', () => {
    for (const status of [400, 408, 414, 431, 494]) {
      expect(classifyGatewayResponse({
        status,
        body: '<html>nginx</html>',
        contentType: 'text/html',
        serverStamped: false,
        serverSeen: true,
      })).toBeNull()
    }
  })
})

describe('inspectGatewayResponse', () => {
  beforeEach(() => resetGatewayDiagnostics())

  it('throws the classified error and leaves the response body readable', async () => {
    seeServer()
    const response = res(500, `Internal Server Error${'\u0000'.repeat(10)}`, { 'content-type': 'text/html' })
    const error = await inspectGatewayResponse(response, 'web-sent')
    expect(error?.reason).toBe('nul-padded-body')
    expect(error?.requestId).toBe('web-sent')
    expect(await response.text()).toContain('Internal Server Error')
  })

  it('keeps the id it sent as THE request id; a different id on the page is labelled as the device\'s', async () => {
    seeServer()
    window.localStorage.setItem('metasheet_locale', 'zh')
    const error = await inspectGatewayResponse(res(500, '\u0000', { 'x-request-id': 'f5-response-id' }), 'web-sent')
    expect(error?.requestId).toBe('web-sent')
    expect(error?.responseRequestId).toBe('f5-response-id')
    expect(error?.message).toContain('请求 ID：web-sent；网络设备返回的 ID：f5-response-id')
  })

  it('shows a single id when the response echoed the one we sent', async () => {
    seeServer()
    const error = await inspectGatewayResponse(res(500, '\u0000', { 'x-request-id': 'web-sent' }), 'web-sent')
    expect(error?.requestId).toBe('web-sent')
    expect(error?.responseRequestId).toBeUndefined()
    expect(error?.message).not.toContain('f5')
    expect(error?.message.match(/web-sent/g)).toHaveLength(1)
  })

  it('a proxy-stamped HTML page is still interception; the echoed one is not', async () => {
    seeServer()
    const proxyPage = res(500, '<html>blocked</html>', { 'content-type': 'text/html', 'x-request-id': 'f5-1234567890' })
    expect((await inspectGatewayResponse(proxyPage, 'web-sent'))?.reason).toBe('rewritten-error-page')
    const ours = res(404, '<html>Cannot GET</html>', { 'content-type': 'text/html', 'x-request-id': 'web-sent' })
    expect(await inspectGatewayResponse(ours, 'web-sent')).toBeUndefined()
  })

  it('returns nothing for typed JSON errors', async () => {
    seeServer()
    const response = res(503, JSON.stringify({ ok: false, error: { code: 'RECOVERY_ARCHIVE_SCOPE_UNAVAILABLE' } }), {
      'content-type': 'application/json',
    })
    expect(await inspectGatewayResponse(response, 'web-sent')).toBeUndefined()
  })
})

function idOf(init: RequestInit): string {
  return new Headers(init.headers).get('x-request-id') ?? ''
}

/** A health endpoint that echoes the probe's id, like the real backend. */
function echoingHealth() {
  return vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe(GATEWAY_HEALTH_PROBE_PATH)
    return res(200, '{"status":"ok"}', { 'x-request-id': idOf(init) })
  })
}

describe('explainTransportFailure', () => {
  beforeEach(() => resetGatewayDiagnostics())

  const transport = () => createNetworkUnavailableError(new TypeError('Failed to fetch'))

  it('stays a plain network error before the server was ever seen', async () => {
    const error = transport()
    const fetchFn = vi.fn()
    expect(await explainTransportFailure(error, { sentRequestId: 'web-1', apiBase: '', fetchFn })).toBe(error)
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('becomes interception when /api/health echoes its probe id on a network that served us before', async () => {
    seeServer()
    expect(hasSeenServer()).toBe(true)
    const error = await explainTransportFailure(transport(), { sentRequestId: 'web-1', apiBase: '', fetchFn: echoingHealth() })
    expect(isGatewayInterferenceError(error)).toBe(true)
    expect((error as { status: number }).status).toBe(0)
    expect((error as { reason: string }).reason).toBe('connection-reset')
  })

  it('a 200 without the echo (captive portal) does not prove the server is reachable', async () => {
    seeServer()
    const original = transport()
    expect(await explainTransportFailure(original, {
      sentRequestId: 'web-1',
      apiBase: '',
      fetchFn: async () => res(200, '<html>Welcome</html>'),
    })).toBe(original)
  })

  it('stays a plain network error when the health probe also fails, or the caller aborted', async () => {
    seeServer()
    const original = transport()
    expect(await explainTransportFailure(original, {
      sentRequestId: 'web-1',
      apiBase: '',
      fetchFn: async () => { throw new TypeError('Failed to fetch') },
    })).toBe(original)
    const controller = new AbortController()
    controller.abort()
    expect(await explainTransportFailure(original, {
      sentRequestId: 'web-1',
      apiBase: '',
      signal: controller.signal,
      fetchFn: echoingHealth(),
    })).toBe(original)
  })

  it('returns the original error when the caller aborts while the probe runs', async () => {
    seeServer()
    const original = transport()
    const controller = new AbortController()
    const fetchFn = vi.fn(async (_url: string, init: RequestInit) => {
      controller.abort()
      return res(200, '{}', { 'x-request-id': idOf(init) })
    })
    expect(await explainTransportFailure(original, {
      sentRequestId: 'web-1',
      apiBase: '',
      signal: controller.signal,
      fetchFn,
    })).toBe(original)
  })

  it('concurrent failures share one health probe', async () => {
    seeServer()
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const fetchFn = vi.fn(async (_url: string, init: RequestInit) => {
      await gate
      return res(200, '{}', { 'x-request-id': idOf(init) })
    })
    const pending = [1, 2, 3].map((n) => explainTransportFailure(transport(), { sentRequestId: `web-${n}`, apiBase: '', fetchFn }))
    release()
    const results = await Promise.all(pending)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(results.every((error) => isGatewayInterferenceError(error))).toBe(true)
    expect(results.map((error) => (error as { requestId: string }).requestId)).toEqual(['web-1', 'web-2', 'web-3'])
  })
})

/** A fetch double that behaves like the backend: echoes the x-request-id it receives. */
function echo(status: number, body: string, headers: Record<string, string> = {}) {
  return (init: RequestInit) => res(status, body, { ...headers, 'x-request-id': idOf(init) })
}

describe('apiFetch integration', () => {
  beforeEach(() => {
    resetGatewayDiagnostics()
    vi.unstubAllGlobals()
    window.localStorage.setItem('metasheet_locale', 'zh')
  })

  it('sends a request id, learns the server echo, then reports interception on a rewritten error', async () => {
    const seen: Array<{ url: string; headers: Headers; method: string }> = []
    const responses: Array<(init: RequestInit) => Response> = [
      echo(200, '{"ok":true}'),
      () => res(500, `Internal Server Error${'\u0000'.repeat(384)}`, { 'content-type': 'text/html' }),
    ]
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      seen.push({ url, headers: new Headers(init.headers), method: String(init.method ?? 'GET') })
      return responses.shift()!(init)
    }))
    await expect(apiGet('/api/health')).resolves.toEqual({ ok: true })
    expect(seen[0].headers.get('x-request-id')).toMatch(/^web-/)

    const failure = await apiFetch('/api/records/1', { method: 'PATCH', body: '{"a":1}' }).catch((error) => error)
    expect(isGatewayInterferenceError(failure)).toBe(true)
    expect(failure.message).toContain('请求可能被网络安全设备拦截')
    expect(failure.message).toContain(`请求 ID：${seen[1].headers.get('x-request-id')}`)
  })

  it('passes our own JSON errors and typed 503s through untouched', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => echo(200, '{}')(init)))
    await apiGet('/api/health')
    vi.stubGlobal('fetch', vi.fn(async () => res(503, JSON.stringify({ ok: false, error: { code: 'SOMETHING_UNAVAILABLE' } }), {
      'content-type': 'application/json',
    })))
    const response = await apiFetch('/api/archive/restore', { method: 'POST', body: '{}' })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ ok: false, error: { code: 'SOMETHING_UNAVAILABLE' } })
  })

  it('turns a reset into interception only when /api/health still answers', async () => {
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      call += 1
      if (url.endsWith('/api/method-probe')) return echo(200, '{}')(init)
      if (url.endsWith(GATEWAY_HEALTH_PROBE_PATH)) return echo(200, '{"status":"ok"}')(init)
      throw new TypeError('Failed to fetch')
    }))
    await apiGet('/api/method-probe')
    const before = call
    const failure = await apiFetch('/api/records/1', { method: 'DELETE' }).catch((error) => error)
    // sendDelete may spend one POST + X-HTTP-Method-Override retry before the transport error, and
    // then exactly one health probe decides the classification.
    expect(call).toBeGreaterThanOrEqual(before + 2)
    expect(isGatewayInterferenceError(failure)).toBe(true)
  })

  it('leaves the DELETE transport probe raw (bypassDeleteFallback)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => echo(200, '{}')(init)))
    await apiGet('/api/health')
    vi.stubGlobal('fetch', vi.fn(async () => res(404, '<html>nope</html>', { 'content-type': 'text/html' })))
    const response = await apiFetch('/api/method-probe', { method: 'DELETE', bypassDeleteFallback: true })
    expect(response.status).toBe(404)
  })

  it('reaches the recovery-archive modal unchanged through the multitable client (NUL-padded 500 instead of a typed 503)', async () => {
    const responses: Array<(init: RequestInit) => Response> = [
      echo(200, '{"ok":true}'),
      () => res(500, `Internal Server Error${'\u0000'.repeat(384)}`, { 'content-type': 'text/html' }),
    ]
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => responses.shift()!(init)))
    await apiGet('/api/health')
    const client = new MultitableApiClient()
    const failure = await client.listRecoveryArchiveJobs('sheet_1').catch((error) => error)
    expect(isGatewayInterferenceError(failure)).toBe(true)
    expect(failure.status).toBe(500)
  })

  it('does not diagnose non-/api paths', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => res(404, '<html>nope</html>', { 'content-type': 'text/html' })))
    const response = await apiFetch('/health')
    expect(response.status).toBe(404)
  })
})

describe('multitable toast', () => {
  let app: App | undefined
  let toast: InstanceType<typeof MetaToast>
  const shown = () => [...document.querySelectorAll('.meta-toast__message')].map((el) => el.textContent)
  const notice = (id: string, isZh = true) => gatewayInterferenceMessage(id, new Date(2026, 11, 24, 8, 0, 0), isZh)

  beforeEach(() => {
    vi.useFakeTimers()
    app = createApp(MetaToast)
    toast = app.mount(document.createElement('div')) as InstanceType<typeof MetaToast>
  })

  afterEach(() => {
    app?.unmount()
    vi.useRealTimers()
  })

  it.each([true, false])('keeps the interception notice until the user closes it (zh: %s)', async (isZh) => {
    toast.showError(notice('web-1', isZh))
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(shown()).toEqual([notice('web-1', isZh)])
    document.querySelector<HTMLButtonElement>('.meta-toast__close')!.click()
    await nextTick()
    await vi.advanceTimersByTimeAsync(1000)
    expect(shown()).toEqual([])
  })

  it('keeps only the latest interception notice and leaves other toasts alone', async () => {
    toast.showError('保存失败')
    toast.showError(notice('web-1'))
    toast.showError(notice('web-2'))
    await nextTick()
    await vi.advanceTimersByTimeAsync(1000)
    expect(shown()).toEqual(['保存失败', notice('web-2')])
  })

  it('still closes every other error after five seconds', async () => {
    toast.showError('保存失败')
    await nextTick()
    expect(shown()).toEqual(['保存失败'])
    await vi.advanceTimersByTimeAsync(6000)
    expect(shown()).toEqual([])
  })
})
