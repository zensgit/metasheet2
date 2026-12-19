import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import type { IncomingMessage, RequestOptions } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { qianAddressAllowed, qianEndpoint, qianFetch } from '../../src/services/qian-endpoints'

const mock = vi.hoisted(() => ({ request: vi.fn(), lookup: vi.fn(), interfaces: vi.fn(() => ({})) }))
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(), networkInterfaces: mock.interfaces,
}))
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
    expect(qianEndpoint(cloudUrl + '/v1', {})).toEqual({ baseUrl: cloudUrl, scope: 'cloud' })
  })

  it('accepts public HTTPS without deployment approval or general policy grants and keeps the complete proxy prefix', () => {
    const proxy = 'https://model.example:8443/customer/compatible-mode'
    for (const env of [{}, approved, allow(proxy)]) {
      expect(qianEndpoint(proxy + '/v1/', env)).toEqual({ baseUrl: proxy, scope: 'cloud' })
      expect(qianEndpoint(proxy + '/v10', env)).toEqual({ baseUrl: proxy + '/v10', scope: 'cloud' })
    }
    const insecure = cloudUrl.replace('https', 'http')
    expect(qianEndpoint(insecure, allow(insecure))).toBeNull()
  })

  it('uses policy for private host classification only and fails closed when it cannot be read', () => {
    const env = { ...approved, MULTITABLE_AI_ROUTING_POLICY: 'fixture' }
    const read = vi.spyOn(fs, 'readFileSync').mockReturnValue(cloudPolicy)
    expect(qianEndpoint(cloudUrl, env)?.scope).toBe('cloud')
    expect(qianEndpoint(privateUrl, env)?.scope).toBe('private')
    expect(qianEndpoint(cloudUrl + '/other', env)?.scope).toBe('cloud')
    read.mockReturnValue(JSON.stringify({ ...JSON.parse(cloudPolicy), localHosts: ['corp.example'], cloudDataClasses: [] }))
    expect(qianEndpoint(cloudUrl, env)?.scope).toBe('cloud')
    const corp = 'https://corp.example/bridge'
    expect(qianEndpoint(corp, env)?.scope).toBe('unapproved')
    expect(qianEndpoint(corp, { ...env, ...allow(corp) })?.scope).toBe('private')
    read.mockReturnValue('bad')
    expect(qianEndpoint(cloudUrl, env)).toBeNull()
    expect(qianEndpoint(privateUrl, env)).toBeNull()
  })

  it.each(['10.0.0.1', '[fd11::1]', 'model.local', 'model.home.arpa', 'model.lan', 'model.internal'])(
    'does not promote an unapproved private destination to cloud %#', host => {
      const url = 'https://' + host + '/proxy'
      expect(qianEndpoint(url, {})?.scope).toBe('unapproved')
      expect(qianEndpoint(url, allow(url + '/other'))?.scope).toBe('unapproved')
      expect(qianEndpoint(url, allow(url))?.scope).toBe('private')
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
    'https://[::8.8.8.8]', 'https://[64:ff9b::a00:1]', 'https://[2002:a00:1::]', 'https://100.100.100.200',
    'https://0177.0.0.1', 'https://2130706433', 'https://0x7f000001', 'https://0.0.0.0',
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
    mock.request.mockImplementation((url: URL, opts: RequestOptions, cb: (reply: IncomingMessage) => void) => {
      req.end.mockImplementation(() => {
        opts.lookup?.(url.hostname, { all: true }, err => {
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

  it('revalidates all public DNS answers on every request and preserves TLS validation for the original host', async () => {
    transport('{"id":"ok"}')
    const external = { address: '8.8.8.8', family: 4 }
    mock.lookup.mockResolvedValueOnce([external, { address: '2606:4700:4700::1111', family: 6 }])
    const response = await qianFetch(cloudUrl, init, 'cloud')
    expect(await response.json()).toEqual({ id: 'ok' })
    const [url, options] = mock.request.mock.calls[0]
    expect(url.href).toBe(cloudUrl + '/v1/chat/completions')
    expect(options).toMatchObject({ agent: false, rejectUnauthorized: true })
    for (const address of ['169.254.169.254', '168.63.129.16', '10.0.0.1', '127.0.0.1', '::ffff:127.0.0.1', 'fd11::1']) {
      mock.lookup.mockResolvedValueOnce([external, { address, family: address.includes(':') ? 6 : 4 }])
      await expect(qianFetch(cloudUrl, init, 'cloud')).rejects.toThrow(failure)
    }
    await expect(qianFetch(cloudUrl, init, 'cloud')).rejects.toThrow(failure)
    expect(mock.lookup).toHaveBeenCalledTimes(8)
  })

  it('forbids the host’s own public interfaces and private DNS suffixes on the public route', async () => {
    const own = '8.8.8.8'
    mock.interfaces.mockReturnValueOnce({ eth0: [{
      address: own, family: 'IPv4', netmask: '255.255.255.0', mac: '', internal: false, cidr: null,
    }] })
    expect(qianEndpoint('https://' + own, {})).toBeNull()
    await expect(qianFetch('https://model.internal', init, 'cloud')).rejects.toThrow(failure)
    expect(mock.request).not.toHaveBeenCalled()
    transport('{}')
    mock.interfaces.mockReturnValueOnce({ eth0: [{ address: own }] })
    mock.lookup.mockResolvedValueOnce([{ address: own, family: 4 }])
    await expect(qianFetch(cloudUrl, init, 'cloud')).rejects.toThrow(failure)
  })

  it('does not follow redirects to any second destination or send the credential a second time', async () => {
    transport('{}', 307)
    mock.lookup.mockResolvedValue([{ address: '8.8.8.8', family: 4 }])
    await expect(qianFetch(cloudUrl, init, 'cloud')).rejects.toThrow(failure)
    expect(mock.request).toHaveBeenCalledOnce()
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
