/** Real HTTP through the auth router; only the account service and the calls to DingTalk are replaced. */
import express from 'express'
import request from 'supertest'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const service = vi.hoisted(() => ({ login: vi.fn(), register: vi.fn() }))
vi.mock('../../src/auth/AuthService', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  authService: service,
}))
const dingtalk = vi.hoisted(() => ({ exchange: vi.fn() }))
vi.mock('../../src/auth/dingtalk-oauth', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  exchangeEnterpriseAuthCodeForUser: dingtalk.exchange,
}))
vi.mock('../../src/auth/dingtalk-login-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveDingTalkLoginSource: async () => ({ strict: false }),
}))

import { DingTalkLoginPolicyError } from '../../src/auth/dingtalk-oauth'
import { authRouter } from '../../src/routes/auth'
import { usePinnedServer } from '../utils/pinned-server'

const pinned = usePinnedServer()
beforeAll(() => { pinned.setApp(express().use(express.json()).use('/api/auth', authRouter)) })
const account = { email: 'new@example.com', password: 'Str0ng!Passw0rd', name: 'New User' }

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetAllMocks()
})

describe('self-registration', () => {
  it.each([undefined, '', 'false', '1', 'TRUE', ' true'])('is refused before the service when the switch is %j', async (value) => {
    if (value !== undefined) vi.stubEnv('AUTH_SELF_REGISTRATION_ENABLED', value)
    const response = await request(pinned.url()).post('/api/auth/register').send(account)
    expect(response.status).toBe(403)
    expect(response.body.code).toBe('SELF_REGISTRATION_DISABLED')
    expect(service.register).not.toHaveBeenCalled()
  })

  it('reaches the service when it is exactly true', async () => {
    vi.stubEnv('AUTH_SELF_REGISTRATION_ENABLED', 'true')
    service.register.mockResolvedValue(null)
    expect((await request(pinned.url()).post('/api/auth/register').send(account)).status).toBe(409)
    expect(service.register).toHaveBeenCalledOnce()
  })
})

describe('login limit', () => {
  const attempt = (identifier: string, forwarded: string) => request(pinned.url())
    .post('/api/auth/login').set('X-Forwarded-For', forwarded).send({ identifier, password: 'wrong' })

  it('is not reset by a different address in front of the real one', async () => {
    service.login.mockResolvedValue(null)
    const statuses: number[] = []
    for (let i = 1; i <= 7; i += 1) statuses.push((await attempt('victim', `198.51.100.${i}, 203.0.113.9`)).status)
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429])
    expect(service.login).toHaveBeenCalledTimes(5)
  })

  it('does not lock the same account for another address', async () => {
    service.login.mockResolvedValue(null)
    expect((await attempt('victim', '203.0.113.10')).status).toBe(401)
  })
})

describe('DingTalk sign-in limit behind a TLS proxy and nginx', () => {
  // The TLS proxy adds the caller, nginx adds the TLS proxy.
  const attempts = async (caller: string, tlsProxy: string, count: number) => {
    const statuses: number[] = []
    for (let i = 0; i < count; i += 1) {
      const response = await request(pinned.url()).post('/api/auth/login/dingtalk/container')
        .set('X-Forwarded-For', `${caller}, ${tlsProxy}`).send({ authCode: 'code' })
      statuses.push(response.status)
    }
    return statuses
  }
  const refused = [403, 403, 403, 403, 403]

  beforeEach(() => {
    vi.stubEnv('DINGTALK_CONTAINER_LOGIN_ENABLED', 'true')
    dingtalk.exchange.mockRejectedValue(new DingTalkLoginPolicyError('no', { statusCode: 403, code: 'grant_required' }))
  })

  it('is counted per caller when both proxies are configured', async () => {
    vi.stubEnv('AUTH_TRUSTED_PROXY_COUNT', '2')
    expect(await attempts('203.0.113.21', '10.0.0.2', 6)).toEqual([...refused, 429])
    expect(await attempts('203.0.113.22', '10.0.0.2', 1)).toEqual([403])
  })

  // Why the setting matters: with the default of one, everybody is the TLS proxy.
  it('is shared by all callers when the setting is left at one', async () => {
    expect(await attempts('203.0.113.31', '10.0.0.3', 5)).toEqual(refused)
    expect(await attempts('203.0.113.32', '10.0.0.3', 1)).toEqual([429])
  })
})
