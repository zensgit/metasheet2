import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import type { IncomingMessage, RequestOptions } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { qianAddressAllowed, qianEndpoint, qianFetch } from '../../src/services/qian-endpoints'

const mock = vi.hoisted(() => ({ request: vi.fn(), lookup: vi.fn() }))
vi.mock('node:http', () => ({ request: mock.request }))
vi.mock('node:https', () => ({ request: mock.request }))
vi.mock('node:dns/promises', () => ({ lookup: mock.lookup }))

const privateUrl = 'http://model.internal:8000/proxy'
const cloudUrl = 'https://service.example/api'
const allow = (...roots: string[]) => ({ STOCK_PREP_ASSISTANT_ENDPOINTS: roots.join(', ') })
const approved = allow(privateUrl, cloudUrl)
const cloudPolicy = JSON.stringify({
  policyId: 'test', policyVersion: 1, activeProvider: { tier: 'cloud' }, cloudDataClasses: ['non-sensitive'],
})
const key = 'synthetic-test-credential'
const init = {
  method: 'POST',
  headers: { Authorization: 'Bearer ' + key, Host: 'other.example', Cookie: 'session' },
  body: '{}',
}
const failure = 'Model connection unavailable'

afterEach(() => { vi.restoreAllMocks() })

describe('OpenAI-compatible root authorization', () => {
  it('normalizes the optional API version and trailing slash but keeps the exact path, scheme and port', () => {
    expect(qianEndpoint(privateUrl + '/v1/', allow(privateUrl + '/'))).toEqual({ baseUrl: privateUrl, scope: 'private' })
    expect(qianEndpoint('HTTP://MODEL.internal:8000/proxy', allow(privateUrl + '/v1'))?.scope).toBe('private')
    expect(qianEndpoint(privateUrl + '2', approved)).toBeNull()
    expect(qianEndpoint(privateUrl.replace('8000', '8080'), approved)).toBeNull()
    expect(qianEndpoint(privateUrl.replace('http:', 'https:'), approved)?.scope).toBe('unapproved')
    expect(qianEndpoint('https://model.internal', allow('https://*.internal'))?.scope).toBe('unapproved')
    expect(qianEndpoint(cloudUrl + '/v1', {})).toEqual({ baseUrl: cloudUrl, scope: 'unapproved' })
  })

  it('requires both a deployment-approved HTTPS root and explicit cloud permission for non-sensitive prompts', () => {
    const env = { ...approved, MULTITABLE_AI_ROUTING_POLICY: 'fixture' }
    expect(qianEndpoint(cloudUrl, approved)?.scope).toBe('unapproved')
    const read = vi.spyOn(fs, 'readFileSync').mockReturnValue(cloudPolicy)
    expect(qianEndpoint(cloudUrl, env)?.scope).toBe('cloud')
    expect(qianEndpoint(privateUrl, env)?.scope).toBe('private')
    expect(qianEndpoint(cloudUrl + '/other', env)?.scope).toBe('unapproved')
    const insecure = cloudUrl.replace('https', 'http')
    expect(qianEndpoint(insecure, { ...env, ...allow(insecure) })).toBeNull()
    read.mockReturnValue('bad')
    expect(qianEndpoint(cloudUrl, env)?.scope).toBe('unapproved')
    expect(qianEndpoint(privateUrl, env)).toBeNull()
  })

  it('excludes the deployment-owned origin even when a different path is approved', () => {
    const builtin = 'https://fixture.internal/other'
    expect(qianEndpoint(builtin, {
      ...allow(builtin), MULTITABLE_AI_BASE_URL: 'https://FIXTURE.internal:443/original',
    })).toBeNull()
  })

  it.each([
    'file:///tmp/mock', 'https://user:pass@test.example', 'https://@test.example',
    cloudUrl + '?', cloudUrl + '#', cloudUrl + '/foo/../bar', cloudUrl + '/./other',
    cloudUrl + '/%2e', cloudUrl + '/foo//bar', cloudUrl + '\\other', cloudUrl + '/chat/completions',
    cloudUrl + '/v1/v1', 'https://test.example\n', 'http://localhost', 'https://dev.localhost',
    'https://168.63.129.16', 'https://169.254.169.254', 'http://[fd00:ec2::254]', 'https://metadata.google.internal',
    'https://[::1]', 'http://127.1', 'https://127.0.0.1', 'https://[::ffff:127.0.0.1]',
  ])('rejects malformed, reserved and local service targets %# even on the allowlist', url => {
    expect(qianEndpoint(url, allow(url))).toBeNull()
  })

  it('keeps private and cloud DNS results disjoint', () => {
    expect(qianAddressAllowed('10.0.1.2', 'private')).toBe(true)
    expect(qianAddressAllowed('fd11::10', 'private')).toBe(true)
    expect(qianAddressAllowed('10.0.1.2', 'cloud')).toBe(false)
    expect(qianAddressAllowed('8.8.8.8', 'private')).toBe(false)
    expect(qianAddressAllowed('8.8.8.8', 'cloud')).toBe(true)
    expect(qianAddressAllowed('fe80::1', 'private')).toBe(false)
    expect(qianAddressAllowed('::ffff:127.0.0.1', 'cloud')).toBe(false)
  })
})

describe('OpenAI-compatible pinned transport', () => {
  const pin = { address: '172.20.0.8', family: 4 }

  function transport(body: string, statusCode = 200, advertised?: string) {
    const res = Object.assign(new EventEmitter(), {
      statusCode, headers: { 'content-length': advertised }, complete: true, destroy: vi.fn(),
    })
    const req = Object.assign(new EventEmitter(), { end: vi.fn() })
    mock.request.mockImplementation((_url: URL, opts: RequestOptions, cb: (reply: IncomingMessage) => void) => {
      req.end.mockImplementation(() => {
        opts.lookup?.('model.internal', { all: true }, err => {
          if (err) return req.emit('error', err)
          cb(res as unknown as IncomingMessage)
          res.emit('data', Buffer.from(body))
          res.emit('end')
        })
      })
      return req
    })
    return { res, req }
  }

  beforeEach(() => {
    mock.request.mockReset()
    mock.lookup.mockReset().mockResolvedValue([pin])
  })

  it('preserves the URL hostname and a single approved IP, strips caller headers and forbids connection pooling', async () => {
    const { req } = transport('{"id":"ok"}')
    mock.lookup.mockResolvedValue([pin, { address: '172.20.0.9', family: 4 }])
    const response = await qianFetch(privateUrl, init, 'private')
    expect(await response.json()).toEqual({ id: 'ok' })
    const [url, options] = mock.request.mock.calls[0]
    expect(url.href).toBe(privateUrl + '/v1/chat/completions')
    expect(options.agent).toBe(false)
    expect(options.headers).toEqual({
      Authorization: init.headers.Authorization, 'Content-Type': 'application/json', 'Content-Length': 2,
    })
    expect(req.end).toHaveBeenCalledWith('{}')
    expect(mock.lookup).toHaveBeenCalledWith('model.internal', { all: true })
    for (const all of [true, false]) {
      const args = await new Promise(resolve => options.lookup('model.internal', { all }, (...values: unknown[]) => resolve(values)))
      expect(args).toEqual(all ? [null, [pin]] : [null, pin.address, pin.family])
    }
  })

  it('refuses the entire DNS response when one address is unsuitable', async () => {
    mock.lookup.mockResolvedValue([pin, { address: '127.0.0.1', family: 4 }])
    transport('{}')
    await expect(qianFetch(privateUrl, init, 'private')).rejects.toThrow(failure)
    mock.lookup.mockRejectedValue(new Error(key))
    await expect(qianFetch(privateUrl, init, 'private')).rejects.toThrow(failure)
  })

  it('refuses cancellation, private literals on cloud, cleartext on cloud or a missing credential before opening a socket', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(qianFetch(privateUrl, { ...init, signal: controller.signal }, 'private')).rejects.toThrow(failure)
    await expect(qianFetch('https://10.0.0.1', init, 'cloud')).rejects.toThrow(failure)
    await expect(qianFetch(privateUrl, init, 'cloud')).rejects.toThrow(failure)
    await expect(qianFetch(privateUrl, { ...init, headers: {} }, 'private')).rejects.toThrow(failure)
    expect(mock.request).not.toHaveBeenCalled()
  })

  it.each([
    [302, '{}', '2'], [200, '{}', '131073'], [200, 'a'.repeat(131073), undefined],
    [200, 'bad json', undefined], [200, JSON.stringify({ content: key }), undefined],
  ] as const)('rejects redirect, oversized, malformed or credential-bearing results %#', async (status, body, advertised) => {
    transport(body, status, advertised)
    await expect(qianFetch(privateUrl, init, 'private')).rejects.toThrow(failure)
    expect(mock.request).toHaveBeenCalledTimes(1)
  })

  it('preserves a non-JSON refusal status while dropping the raw error', async () => {
    transport('credential rejected ' + key, 401)
    const response = await qianFetch(privateUrl, init, 'private')
    expect(response.status).toBe(401)
    expect(await response.text()).not.toContain(key)
  })

  it('keeps usage for accounting without returning the raw provider error', async () => {
    const usage = { prompt_tokens: 11, completion_tokens: 1 }
    transport(JSON.stringify({ error: 'untrusted', usage }), 503)
    const response = await qianFetch(privateUrl, init, 'private')
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ usage })
  })
})
