import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getElearningAppInstallation, installElearningApp, parseElearningAppInstallation, updateElearningAppInstallation,
  type OnboardingDingTalk,
} from '../src/services/elearningApp'

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }))
const settings = { assignment: true, reminder: false, retake: true, completion: false, overdue: true, exception: false }
const extended = { cache: 'no-store', headers: { Prefer: 'include="onboardingDingTalk"' } }
vi.mock('../src/utils/api', () => ({ apiFetch: mocks.fetch }))
beforeEach(() => mocks.fetch.mockReset())

describe('elearning installation client', () => {
  it.each(['not-installed', 'inactive', 'active'])('accepts the closed %s response', (status) => {
    expect(parseElearningAppInstallation({ status, notificationsEnabled: false, canManage: true })).toEqual({ status, notificationsEnabled: false, canManage: true })
  })
  it.each([null, [], {}, { status: 'unknown', notificationsEnabled: false },
    { status: 'active', notificationsEnabled: false },
    { status: 'active', notificationsEnabled: false, canManage: 'true' },
    { status: 'unknown', notificationsEnabled: false, canManage: true },
    { status: 'active', notificationsEnabled: 'true', canManage: true },
    { status: 'active', notificationsEnabled: false, canManage: true, secret: 'sensitive' },
    { status: 'active', notificationsEnabled: 'true' }, { status: 'active' },
    { status: 'active', notificationsEnabled: false, secret: 'sensitive' },
    { data: { status: 'active', notificationsEnabled: false } },
  ])('rejects malformed or expanded responses', (payload) => {
    expect(() => parseElearningAppInstallation(payload)).toThrow('invalid_response')
  })
  it('uses fixed paths and closed commands without org overrides', async () => {
    mocks.fetch.mockImplementation(async () => new Response(JSON.stringify({ status: 'inactive', notificationsEnabled: false, canManage: true })))
    await getElearningAppInstallation()
    await installElearningApp()
    await updateElearningAppInstallation(true, false)
    expect(mocks.fetch.mock.calls).toEqual([
      ['/api/elearning-app/installation', { ...extended, method: 'GET' }],
      ['/api/elearning-app/installation', { ...extended, method: 'POST', body: '{}' }],
      ['/api/elearning-app/installation', { ...extended, method: 'PUT', body: '{"enabled":true,"notificationsEnabled":false}' }],
    ])
    expect(() => updateElearningAppInstallation('true' as unknown as boolean, false)).toThrow('invalid_input')
    expect(mocks.fetch).toHaveBeenCalledTimes(3)
  })
  it('updates and reads the complete DingTalk selection without internal cutoff fields', async () => {
    const state = { status: 'active', notificationsEnabled: true, canManage: true, onboardingDingTalk: settings }
    const send = vi.fn(async () => new Response(JSON.stringify(state)))
    expect(await updateElearningAppInstallation(true, true, send, settings)).toEqual(state)
    expect(send).toHaveBeenCalledWith('/api/elearning-app/installation', {
      ...extended, method: 'PUT', body: JSON.stringify({ enabled: true, notificationsEnabled: true, onboardingDingTalk: settings }),
    })
    expect(() => parseElearningAppInstallation({ ...state, onboardingDingTalkSince: {} })).toThrow('invalid_response')
    expect(() => parseElearningAppInstallation({ ...state, canManage: false })).toThrow('invalid_response')
  })
  it('round-trips the opaque version for installed managers with and without explicit choices', async () => {
    const state = { status: 'inactive', notificationsEnabled: false, canManage: true, configurationVersion: 'a'.repeat(64) }
    const next = { ...state, status: 'active', notificationsEnabled: true, configurationVersion: 'b'.repeat(64), onboardingDingTalk: settings }
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify(state)))
      .mockResolvedValueOnce(new Response(JSON.stringify(next)))
    const received = await getElearningAppInstallation()
    expect(received).toEqual(state)
    expect(await updateElearningAppInstallation(true, true, mocks.fetch, settings, received.configurationVersion)).toEqual(next)
    expect(mocks.fetch).toHaveBeenLastCalledWith('/api/elearning-app/installation', {
      ...extended, method: 'PUT',
      body: JSON.stringify({
        enabled: true, notificationsEnabled: true, onboardingDingTalk: settings, expectedVersion: state.configurationVersion,
      }),
    })
    expect(() => parseElearningAppInstallation({ ...state, canManage: false })).toThrow('invalid_response')
    expect(() => parseElearningAppInstallation({ ...state, status: 'not-installed' })).toThrow('invalid_response')
    expect(() => parseElearningAppInstallation({ ...next, extra: true })).toThrow('invalid_response')
  })
  it.each([null, '', '  ', 1, false, {}])('refuses invalid versions in either direction', (value) => {
    const state = { status: 'active', notificationsEnabled: true, canManage: true, configurationVersion: value }
    expect(() => parseElearningAppInstallation(state)).toThrow('invalid_response')
    expect(() => updateElearningAppInstallation(true, true, mocks.fetch, undefined, value as unknown as string))
      .toThrow('invalid_input')
    expect(mocks.fetch).not.toHaveBeenCalled()
  })
  it('preserves HTTP 409 for version conflicts without exposing details or retrying the PUT', async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'sensitive' }), { status: 409 }))
    await expect(updateElearningAppInstallation(true, false, mocks.fetch, undefined, 'opaque-version')).rejects
      .toMatchObject({ message: 'request_failed', code: 'request_failed', status: 409 })
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    expect(mocks.fetch).toHaveBeenCalledWith('/api/elearning-app/installation', {
      ...extended, method: 'PUT',
      body: JSON.stringify({ enabled: true, notificationsEnabled: false, expectedVersion: 'opaque-version' }),
    })
  })
  it.each([null, { assignment: true }, { ...settings, assignment: 'true' }, { ...settings, extra: false }])(
    'refuses malformed choices in either direction', (value) => {
      const state = { status: 'active', notificationsEnabled: true, canManage: true, onboardingDingTalk: value }
      expect(() => parseElearningAppInstallation(state)).toThrow('invalid_response')
      expect(() => updateElearningAppInstallation(true, true, mocks.fetch, value as unknown as OnboardingDingTalk))
        .toThrow('invalid_input')
      expect(mocks.fetch).not.toHaveBeenCalled()
    },
  )
  it('accepts a readonly response without granting management', () => {
    const payload = { status: 'active', notificationsEnabled: true, canManage: false }
    expect(parseElearningAppInstallation(payload)).toEqual(payload)
  })
  it.each([403, 409, 422, 500])('does not expose HTTP %s payloads', async (status) => {
    mocks.fetch.mockResolvedValue(new Response('sensitive', { status }))
    await expect(installElearningApp()).rejects.toThrow(/^request_failed$/)
  })
  it('keeps the status and only the org-context code, with the closed message', async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'ORG_CONTEXT_REQUIRED' }), { status: 403 }))
    await expect(getElearningAppInstallation()).rejects.toMatchObject({
      message: 'request_failed', status: 403, code: 'ORG_CONTEXT_REQUIRED',
    })
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'forbidden', detail: 'sensitive' }), { status: 403 }))
    const other = await installElearningApp().catch((error: unknown) => error)
    expect(other).toMatchObject({ message: 'request_failed', status: 403, code: 'request_failed' })
    expect(JSON.stringify(other)).not.toContain('sensitive')
    mocks.fetch.mockRejectedValueOnce(new Error('sensitive'))
    await expect(getElearningAppInstallation()).rejects.toMatchObject({
      message: 'request_failed', status: 0, code: 'request_failed',
    })
  })
  it('sanitizes network and JSON failures', async () => {
    mocks.fetch.mockRejectedValueOnce(new Error('sensitive'))
    await expect(getElearningAppInstallation()).rejects.toThrow(/^request_failed$/)
    mocks.fetch.mockResolvedValueOnce(new Response('sensitive'))
    await expect(getElearningAppInstallation()).rejects.toThrow(/^invalid_response$/)
  })
})
