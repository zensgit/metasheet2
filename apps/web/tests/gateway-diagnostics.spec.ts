// #6867 — recognising "a network security device intercepted this request".
//
// The customer LAN gateway resets native DELETE and bodies containing `<script>`/SQL, and rewrites
// this server's JSON 4xx/5xx into NUL-padded HTML. The user must be told so (with time and request
// id) instead of seeing "request failed" / "cannot reach the server" and reporting an app bug. The
// other half matters just as much: our OWN non-JSON answers — nginx maintenance 503, restart 502,
// timeout 504, upload 413, an HTML 404 WITH the server's stamp — must NOT be called interception.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  GATEWAY_HEALTH_PROBE_PATH,
  classifyGatewayResponse,
  explainTransportFailure,
  inspectGatewayResponse,
  isApiRequestPath,
  newGatewayRequestId,
  resetGatewayDiagnostics,
  serverRequestIdOf,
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

  it('reads the server stamp', () => {
    expect(serverRequestIdOf(res(500, 'x', { 'x-request-id': 'web-abc123' }))).toBe('web-abc123')
    expect(serverRequestIdOf(res(500, 'x', { 'x-request-id': 'bad id!' }))).toBeUndefined()
    expect(serverRequestIdOf(res(500, 'x'))).toBeUndefined()
  })
})

describe('inspectGatewayResponse', () => {
  beforeEach(() => resetGatewayDiagnostics())

  it('throws the classified error and leaves the response body readable', async () => {
    noteGatewayResponse(res(200, '{"ok":true}', { 'x-request-id': 'web-seen' }))
    const response = res(500, `Internal Server Error${'\u0000'.repeat(10)}`, { 'content-type': 'text/html' })
    const error = await inspectGatewayResponse(response, 'web-sent')
    expect(error?.reason).toBe('nul-padded-body')
    expect(error?.requestId).toBe('web-sent')
    expect(await response.text()).toContain('Internal Server Error')
  })

  it('prefers the server id on the response when it has one', async () => {
    noteGatewayResponse(res(200, '{}', { 'x-request-id': 'web-seen' }))
    const error = await inspectGatewayResponse(res(500, '\u0000', { 'x-request-id': 'web-response' }), 'web-sent')
    expect(error?.requestId).toBe('web-response')
  })

  it('returns nothing for typed JSON errors', async () => {
    noteGatewayResponse(res(200, '{}', { 'x-request-id': 'web-seen' }))
    const response = res(503, JSON.stringify({ ok: false, error: { code: 'RECOVERY_ARCHIVE_SCOPE_UNAVAILABLE' } }), {
      'content-type': 'application/json',
    })
    expect(await inspectGatewayResponse(response, 'web-sent')).toBeUndefined()
  })
})

describe('explainTransportFailure', () => {
  beforeEach(() => resetGatewayDiagnostics())

  const transport = () => createNetworkUnavailableError(new TypeError('Failed to fetch'))

  it('stays a plain network error before the server was ever seen', async () => {
    const error = transport()
    const fetchFn = vi.fn()
    expect(await explainTransportFailure(error, { sentRequestId: 'web-1', apiBase: '', fetchFn })).toBe(error)
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('becomes interception when /api/health answers on a network that served us before', async () => {
    noteGatewayResponse(res(200, '{"status":"ok"}', { 'x-request-id': 'web-seen' }))
    expect(hasSeenServer()).toBe(true)
    const fetchFn = vi.fn(async (url: string) => {
      expect(url).toBe(GATEWAY_HEALTH_PROBE_PATH)
      return res(200, '{"status":"ok"}', { 'x-request-id': 'web-probe' })
    })
    const error = await explainTransportFailure(transport(), { sentRequestId: 'web-1', apiBase: '', fetchFn })
    expect(isGatewayInterferenceError(error)).toBe(true)
    expect((error as { status: number }).status).toBe(0)
    expect((error as { reason: string }).reason).toBe('connection-reset')
  })

  it('stays a plain network error when the health probe also fails, or the caller aborted', async () => {
    noteGatewayResponse(res(200, '{}', { 'x-request-id': 'web-seen' }))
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
      fetchFn: async () => res(200, '{}'),
    })).toBe(original)
  })
})

describe('apiFetch integration', () => {
  beforeEach(() => {
    resetGatewayDiagnostics()
    vi.unstubAllGlobals()
    window.localStorage.setItem('metasheet_locale', 'zh')
  })

  it('sends a request id, learns the server stamp, then reports interception on a rewritten error', async () => {
    const seen: Array<{ url: string; headers: Headers; method: string }> = []
    const responses = [
      () => res(200, '{"ok":true}', { 'x-request-id': 'web-first' }),
      () => res(500, `Internal Server Error${'\u0000'.repeat(384)}`, { 'content-type': 'text/html' }),
    ]
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      seen.push({ url, headers: new Headers(init.headers), method: String(init.method ?? 'GET') })
      return responses.shift()!()
    }))
    await expect(apiGet('/api/health')).resolves.toEqual({ ok: true })
    expect(seen[0].headers.get('x-request-id')).toMatch(/^web-/)

    const failure = await apiFetch('/api/records/1', { method: 'PATCH', body: '{"a":1}' }).catch((error) => error)
    expect(isGatewayInterferenceError(failure)).toBe(true)
    expect(failure.message).toContain('请求可能被网络安全设备拦截')
    expect(failure.message).toContain('请求 ID：')
  })

  it('passes our own JSON errors and typed 503s through untouched', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => res(200, '{}', { 'x-request-id': 'web-a' })))
    await apiGet('/api/health')
    vi.stubGlobal('fetch', vi.fn(async () => res(503, JSON.stringify({ ok: false, error: { code: 'SOMETHING_UNAVAILABLE' } }), { 'content-type': 'application/json' })))
    const response = await apiFetch('/api/archive/restore', { method: 'POST', body: '{}' })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ ok: false, error: { code: 'SOMETHING_UNAVAILABLE' } })
  })

  it('turns a reset into interception only when /api/health still answers', async () => {
    let call = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      call += 1
      if (url.endsWith('/api/method-probe')) return res(200, '{}', { 'x-request-id': 'web-a' })
      if (url.endsWith(GATEWAY_HEALTH_PROBE_PATH)) return res(200, '{"status":"ok"}', { 'x-request-id': 'web-b' })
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
    vi.stubGlobal('fetch', vi.fn(async () => res(200, '{}', { 'x-request-id': 'web-a' })))
    await apiGet('/api/health')
    vi.stubGlobal('fetch', vi.fn(async () => res(404, '<html>nope</html>', { 'content-type': 'text/html' })))
    const response = await apiFetch('/api/method-probe', { method: 'DELETE', bypassDeleteFallback: true })
    expect(response.status).toBe(404)
  })

  it('does not diagnose non-/api paths', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => res(404, '<html>nope</html>', { 'content-type': 'text/html' })))
    const response = await apiFetch('/health')
    expect(response.status).toBe(404)
  })
})
