/** Real HTTP through the auth router; only the account service is replaced. */
import express from 'express'
import request from 'supertest'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

const service = vi.hoisted(() => ({ login: vi.fn(), register: vi.fn() }))
vi.mock('../../src/auth/AuthService', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  authService: service,
}))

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
