import type { Request } from 'express'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { resolveClientAddress } from '../../src/auth/client-address'

function from(forwarded: string | undefined, peer = '172.18.0.5'): string {
  return resolveClientAddress({
    headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
    socket: { remoteAddress: peer },
    ip: peer,
  } as unknown as Request)
}

afterEach(() => { vi.unstubAllEnvs() })

describe('resolveClientAddress', () => {
  it('takes the entry our proxy added, not the ones the caller sent', () => {
    expect(from('203.0.113.9')).toBe('203.0.113.9')
    expect(from('198.51.100.1, 203.0.113.9')).toBe('203.0.113.9')
    expect(from('198.51.100.2,198.51.100.3, 203.0.113.9')).toBe('203.0.113.9')
    expect(from('spoof, 2001:db8::1')).toBe('2001:db8::1')
  })

  it('uses the connection when there is no usable header', () => {
    expect(from(undefined)).toBe('172.18.0.5')
    expect(from('')).toBe('172.18.0.5')
    expect(from('203.0.113.9, not-an-address')).toBe('172.18.0.5')
  })

  it('counts the configured number of proxies', () => {
    vi.stubEnv('AUTH_TRUSTED_PROXY_COUNT', '2')
    expect(from('198.51.100.1, 203.0.113.9, 10.0.0.2')).toBe('203.0.113.9')
    expect(from('10.0.0.2')).toBe('172.18.0.5')
    vi.stubEnv('AUTH_TRUSTED_PROXY_COUNT', '0')
    expect(from('203.0.113.9')).toBe('172.18.0.5')
  })

  it('falls back to one proxy on an invalid setting', () => {
    for (const value of ['', ' ', '-1', '1.5', 'two', '99']) {
      vi.stubEnv('AUTH_TRUSTED_PROXY_COUNT', value)
      expect(from('198.51.100.1, 203.0.113.9')).toBe('203.0.113.9')
    }
  })
})
