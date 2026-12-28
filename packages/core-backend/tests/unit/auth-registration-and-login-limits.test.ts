/** Real HTTP through the auth router with local account fixtures. */
import { randomUUID } from 'node:crypto'
import { hash } from 'bcryptjs'
import express from 'express'
import request from 'supertest'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const service = vi.hoisted(() => ({ login: vi.fn(), register: vi.fn() }))
const query = vi.hoisted(() => vi.fn())
vi.mock('../../src/integration/db/connection-pool', () => ({
  poolManager: { get: () => ({ query, getInternalPool: () => ({ query }) }) },
}))
vi.mock('../../src/rbac/service', () => ({
  isAdmin: async () => false,
  listUserPermissions: async () => ['attendance:read'],
}))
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

  async function passwordLogin(onQuery?: (sql: string) => void) {
    vi.stubEnv('AUTH_LOGIN_USE_ALIASES', 'false')
    const { authService } = await vi.importActual<typeof import('../../src/auth/AuthService')>('../../src/auth/AuthService')
    service.login.mockImplementation(authService.login.bind(authService))
    const id = randomUUID()
    const user = {
      id, role: 'user', is_active: true, activation_status: 'activated', local_password_set: true,
      password_hash: await hash(account.password, 4),
    }
    query.mockImplementation(async (sql: string, args: unknown[]) => {
      onQuery?.(sql)
      if (sql.includes('INSERT INTO user_sessions')) return { rows: [{ id: args[0], user_id: id }] }
      if (sql.includes('FROM users')) return { rows: [user] }
      return { rows: [] }
    })
    return (password = account.password) => request(pinned.url()).post('/api/auth/login').send({ identifier: id, password })
  }

  it.each([
    ['FROM users', '08006'], ['INSERT INTO user_sessions', '08006'],
  ])('allows a correct password after six failures at %s', async (statement, code) => {
    let unavailable = true
    const login = await passwordLogin(sql => {
      if (unavailable && sql.includes(statement)) throw Object.assign(new Error('Database unavailable'), { code })
    })
    for (let i = 0; i < 6; i++) {
      const response = await login()
      expect(response.status).toBe(503)
      expect(response.body).toMatchObject({ success: false, code: 'AUTH_UNAVAILABLE' })
    }
    unavailable = false
    expect((await login()).status).toBe(200)
  })

  it('charges an identifier with a NUL character and never sends it to the database', async () => {
    service.login.mockClear()
    for (let i = 0; i < 5; i++) expect((await attempt('user\0', '192.0.2.1')).status).toBe(400)
    expect((await attempt('user\0', '192.0.2.1')).status).toBe(429)
    expect(service.login).not.toHaveBeenCalled()
  })

  it('counts every spelling of one mobile number together', async () => {
    for (const spelling of ['13800000000', '138 0000 0000', '1 3800000000', '138\u00a000000000', '1380 0000000']) {
      expect((await attempt(spelling, '192.0.2.7')).status).toBe(401)
    }
    expect((await attempt('13 800000000', '192.0.2.7')).status).toBe(429)
    // Without aliases these find other accounts, so they count for themselves.
    expect((await attempt('13800000001', '192.0.2.7')).status).toBe(401)
    expect((await attempt('138-0000-0000', '192.0.2.7')).status).toBe(401)
    vi.stubEnv('AUTH_LOGIN_USE_ALIASES', 'true')
    for (const spelling of ['13900000000', '139-0000-0000', '+86 139 0000 0000', '(139)00000000', '1390000 0000']) {
      expect((await attempt(spelling, '192.0.2.7')).status).toBe(401)
    }
    expect((await attempt('139 0000-0000', '192.0.2.7')).status).toBe(429)
  })

  it('keeps the alias cutover error and its charge', async () => {
    vi.stubEnv('AUTH_LOGIN_MAX_ATTEMPTS', '1')
    const login = await passwordLogin()
    vi.stubEnv('AUTH_LOGIN_USE_ALIASES', 'true')
    query.mockResolvedValueOnce({ rows: [{ n: 0 }] })
    expect((await login()).status).toBe(500)
    expect((await login()).status).toBe(429)
    expect(service.login).toHaveBeenCalledOnce()
  })

  it('counts all five wrong passwords across outages and keeps a blocked key blocked', async () => {
    const login = await passwordLogin()
    for (let i = 0; i < 5; i++) {
      query.mockRejectedValueOnce(new Error('Connection lost'))
      expect((await login()).status).toBe(503)
      expect((await login('wrong')).status).toBe(401)
    }
    expect((await login()).status).toBe(429)
    query.mockRejectedValue(new Error('Connection lost'))
    expect((await login()).status).toBe(429)
    expect(service.login).toHaveBeenCalledTimes(10)
  })

  it('starts the full window at the first counted attempt after an outage', async () => {
    const login = await passwordLogin()
    const start = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    try {
      query.mockRejectedValueOnce(new Error('Connection lost'))
      expect((await login()).status).toBe(503)
      clock.mockReturnValue(start + 14 * 60_000)
      for (let i = 0; i < 5; i++) expect((await login('wrong')).status).toBe(401)
      clock.mockReturnValue(start + 16 * 60_000)
      expect((await login()).status).toBe(429)
    } finally {
      clock.mockRestore()
    }
  })

  it('does not refund a delayed error against attempts made after a successful login', async () => {
    const identifier = randomUUID()
    const login = () => request(pinned.url()).post('/api/auth/login').send({ identifier, password: account.password })
    let fail!: () => void
    const started = new Promise<void>(resolve => {
      service.login.mockImplementationOnce(() => new Promise((_resolve, reject) => {
        fail = () => reject(Object.assign(new Error(), { code: 'AUTH_UNAVAILABLE' }))
        resolve()
      }))
    })
    const pending = login().then(response => response.status)
    await started
    service.login.mockResolvedValueOnce({ user: { id: identifier }, token: randomUUID() }).mockResolvedValue(null)
    expect((await login()).status).toBe(200)
    expect((await login()).status).toBe(401)
    fail()
    expect(await pending).toBe(503)
    for (let i = 0; i < 4; i++) expect((await login()).status).toBe(401)
    expect((await login()).status).toBe(429)
  })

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
