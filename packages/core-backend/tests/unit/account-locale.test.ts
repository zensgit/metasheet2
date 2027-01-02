import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { accountLocaleBodyError, authRouter } from '../../src/routes/auth'
import { usePinnedServer } from '../utils/pinned-server'

const { verifyToken, read, save } = vi.hoisted(() => ({
  verifyToken: vi.fn(), read: vi.fn(), save: vi.fn(),
}))
vi.mock('../../src/auth/AuthService', () => ({ authService: { verifyToken } }))
vi.mock('../../src/auth/account-locale', () => ({ readAccountLocale: read, saveAccountLocale: save }))

const pinned = usePinnedServer()
const path = '/api/auth/me/locale'
const call = (method: 'get' | 'put') => request(pinned.url())[method](path).auth('session', { type: 'bearer' })

describe('current account display language', () => {
  beforeEach(() => {
    vi.stubEnv('ACCOUNT_LOCALE_ENABLED', 'true')
    pinned.setApp(express().use(express.json()).use(express.urlencoded({ extended: true }))
      .use(path, accountLocaleBodyError).use('/api/auth', authRouter))
    verifyToken.mockResolvedValue({ id: 'self', role: 'admin', tenantId: 'home' })
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetAllMocks()
  })

  it('returns only the confirmed locale and never caches it', async () => {
    read.mockResolvedValue('zh-CN')
    const res = await call('get').expect(200)
    expect(res.body).toEqual({ success: true, data: { locale: 'zh-CN' } })
    expect(res.headers['cache-control']).toContain('no-store')
    expect(verifyToken).toHaveBeenCalledWith('session', { throwOnReadFailure: true })
    expect(read).toHaveBeenCalledWith('self')
  })

  it.each(['en', 'zh-CN', null])('saves %s for the verified subject', async locale => {
    save.mockResolvedValue(locale)
    const res = await call('put').set('x-user-id', 'other').send({ locale }).expect(200)
    expect(res.body).toEqual({ success: true, data: { locale } })
    expect(save.mock.calls[0]?.slice(0, 2)).toEqual(['self', locale])
  })

  it.each([undefined, '', 'True', '1', ' true ', 'false'])('stays closed for %s', async flag => {
    vi.stubEnv('ACCOUNT_LOCALE_ENABLED', flag)
    await call('get').expect(404)
    await call('put').send({ locale: 'en' }).expect(404)
    await call('put').type('json').send('{"locale":incomplete}').expect(404, { success: false, code: 'NOT_FOUND' })
    expect(read).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  })

  it.each(['get', 'put'] as const)('rejects anonymous, invalid and unavailable sessions on %s', async method => {
    await request(pinned.url())[method](path).expect(401)
    verifyToken.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('secret'))
    await call(method).expect(401)
    const res = await call(method).expect(503)
    expect(res.text).not.toContain('secret')
    expect(read).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  })

  it('accepts only JSON and returns a fixed response for parse errors', async () => {
    const denied = { success: false, code: 'INVALID_ACCOUNT_LOCALE' }
    await call('put').type('form').send({ locale: 'en' }).expect(400, denied)
    await call('put').type('json').send('{"locale":incomplete}').expect(400, denied)
    expect(save).not.toHaveBeenCalled()
  })

  it('rejects non-canonical values, extra keys and query selectors before storage', async () => {
    const invalid = ['EN', 'zh', 'en ', 'fr', '', true, 1, ['en'], {}].map(locale => ({ locale }))
    for (const body of [...invalid, {}, [], { locale: 'en', userId: 'other' }]) {
      const res = await call('put').send(body).expect(400)
      expect(res.body).toEqual({ success: false, code: 'INVALID_ACCOUNT_LOCALE' })
    }
    await call('get').query({ userId: 'other' }).expect(400)
    await call('put').query({ userId: 'other' }).send({ locale: null }).expect(400)
    expect(read).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  })

  it.each(['get', 'put'] as const)('fails closed on account loss or storage failure on %s', async method => {
    const store = method === 'get' ? read : save
    store.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('secret'))
    const invoke = () => method === 'get' ? call(method) : call(method).send({ locale: 'en' })
    await invoke().expect(401)
    const res = await invoke().expect(503)
    expect(res.body).toEqual({ success: false, code: 'ACCOUNT_LOCALE_UNAVAILABLE' })
  })
})
