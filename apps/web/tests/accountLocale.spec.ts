import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import { useLocale } from '../src/composables/useLocale'
import { clearStoredAuthState } from '../src/utils/api'
import { isZhLocale } from '../src/utils/networkErrors'
import { resolvePreferredLocale, type AppLocale } from '../src/utils/localePreference'
import {
  clearAccountLocale, ensureAccountLocale, installAccountLocaleSync, useAccountLocale,
} from '../src/composables/useAccountLocale'

const request = vi.fn<typeof fetch>()
const reply = (locale: unknown) => Response.json({ success: true, data: { locale } })
const { choice, state, refresh, save } = useAccountLocale()
let dispose: () => void
let languages: string[]

function displayed(value: AppLocale) {
  expect(useLocale().locale.value).toBe(value)
  expect(document.documentElement.lang).toBe(value)
  expect(resolvePreferredLocale()).toBe(value)
  expect(isZhLocale()).toBe(value === 'zh-CN')
}

beforeEach(() => {
  vi.stubEnv('VITE_ACCOUNT_LOCALE_ENABLED', 'true')
  languages = ['en-GB']
  vi.spyOn(navigator, 'languages', 'get').mockImplementation(() => languages)
  vi.stubGlobal('fetch', (url: RequestInfo | URL, init?: RequestInit) => {
    // The real organization switch also installs the independent admin capability focus refresh.
    if (String(url).endsWith('/api/admin/access-capabilities')) return Promise.resolve(new Response(null, { status: 403 }))
    return request(url, init)
  })
  localStorage.setItem('auth_token', 'account-a')
  localStorage.setItem('metasheet_locale', 'zh-CN')
  clearAccountLocale()
  dispose = installAccountLocaleSync()
})

afterEach(() => {
  dispose()
  clearAccountLocale()
  localStorage.clear()
  request.mockReset()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('account display language', () => {
  it('loads once per active session and applies a saved choice to every reader', async () => {
    request.mockResolvedValueOnce(reply('zh-CN'))
    await Promise.all([ensureAccountLocale(), ensureAccountLocale()])
    await ensureAccountLocale()
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0][0]).toMatch(/\/api\/auth\/me\/locale$/)
    expect(request.mock.calls[0][1]).toMatchObject({ cache: 'no-store' })
    expect(choice.value).toBe('zh-CN')
    expect(state.value).toBe('ready')
    displayed('zh-CN')
    languages = ['fr']
    window.dispatchEvent(new Event('languagechange'))
    displayed('zh-CN')
  })

  it('pins English even when it is already displayed and can restore browser following', async () => {
    request.mockResolvedValueOnce(reply(null)).mockResolvedValueOnce(reply('en')).mockResolvedValueOnce(reply(null))
    await ensureAccountLocale()
    displayed('en')
    expect(await save('en')).toBe(true)
    expect(request.mock.calls[1][1]).toMatchObject({ method: 'PUT', body: '{"locale":"en"}' })
    expect(choice.value).toBe('en')
    languages = ['zh-Hant']
    window.dispatchEvent(new Event('languagechange'))
    displayed('en')
    expect(await save(null)).toBe(true)
    expect(request.mock.calls[2][1]).toMatchObject({ method: 'PUT', body: '{"locale":null}' })
    expect(choice.value).toBeNull()
    displayed('zh-CN')
    languages = ['it']
    window.dispatchEvent(new Event('languagechange'))
    displayed('en')
    expect(localStorage.getItem('metasheet_locale')).toBe('zh-CN')
  })

  it('recovers from a failed load without silently overwriting the saved value', async () => {
    request.mockResolvedValueOnce(new Response('', { status: 503 })).mockResolvedValueOnce(reply('zh-CN'))
    await ensureAccountLocale()
    expect(state.value).toBe('load-error')
    expect(await save('en')).toBe(false)
    expect(request).toHaveBeenCalledTimes(1)
    displayed('en')
    await refresh()
    expect(state.value).toBe('ready')
    displayed('zh-CN')
  })

  it.each([null, 'zh-CN', 'fr', undefined])('keeps the last confirmed language on an inconsistent write response %s', async (value) => {
    request.mockResolvedValueOnce(reply('zh-CN')).mockResolvedValueOnce(reply(value))
    await ensureAccountLocale()
    expect(await save('en')).toBe(false)
    expect(state.value).toBe('save-error')
    expect(choice.value).toBe('zh-CN')
    displayed('zh-CN')
  })

  it('cannot save or apply a pending read for a different tab session', async () => {
    let finish!: (r: Response) => void
    request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const pending = ensureAccountLocale()
    localStorage.setItem('auth_token', 'account-b')
    request.mockResolvedValueOnce(reply('en'))
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    await vi.waitFor(() => expect(state.value).toBe('ready'))
    finish(reply('zh-CN'))
    await pending
    expect(choice.value).toBe('en')
    displayed('en')
    localStorage.setItem('auth_token', 'account-c')
    expect(await save('zh-CN')).toBe(false)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('recovers from a sign-out and another sign-in in a different tab without navigation', async () => {
    request.mockResolvedValueOnce(reply('zh-CN')).mockResolvedValueOnce(reply('en'))
    await ensureAccountLocale()
    localStorage.removeItem('auth_token')
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    displayed('en')
    expect(state.value).toBe('idle')
    localStorage.setItem('auth_token', 'account-b')
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    await vi.waitFor(() => expect(choice.value).toBe('en'))
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('discards an in-flight save on sign-out, including a return to the same account', async () => {
    let finish!: (r: Response) => void
    request.mockResolvedValueOnce(reply(null)).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await ensureAccountLocale()
    const pending = save('zh-CN')
    expect(await save('en')).toBe(false)
    notifyAuthPrincipalChange()
    localStorage.removeItem('auth_token')
    expect(state.value).toBe('idle')
    localStorage.setItem('auth_token', 'account-a')
    request.mockResolvedValueOnce(reply('en'))
    await ensureAccountLocale()
    finish(reply('zh-CN'))
    expect(await pending).toBe(false)
    expect(choice.value).toBe('en')
    displayed('en')
  })

  it('clears the session choice when the API signs out without navigating', async () => {
    request.mockResolvedValueOnce(reply('zh-CN'))
    await ensureAccountLocale()
    clearStoredAuthState()
    expect(choice.value).toBeNull()
    displayed('en')
    await ensureAccountLocale()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('loads the saved language again after an in-page organization change', async () => {
    const { useAuth } = await import('../src/composables/useAuth')
    const session = (tenantId: string) => {
      const encoded = btoa(JSON.stringify({ userId: 'self', tenantId, exp: Math.floor(Date.now() / 1000) + 300 }))
        .replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
      return `synthetic.${encoded}.test`
    }
    const first = session('one')
    localStorage.setItem('auth_token', first)
    request.mockResolvedValueOnce(reply('zh-CN')).mockResolvedValueOnce(reply('zh-CN'))
    await ensureAccountLocale()
    expect(useAuth().setExplicitSessionOrg(session('two'), 'two', first)).toBe(true)
    await vi.waitFor(() => expect(state.value).toBe('ready'))
    displayed('zh-CN')
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('reconciles an uncertain write on returning to the profile', async () => {
    request.mockResolvedValueOnce(reply(null)).mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(reply('zh-CN'))
    await ensureAccountLocale()
    expect(await save('zh-CN')).toBe(false)
    await ensureAccountLocale()
    expect(state.value).toBe('ready')
    displayed('zh-CN')
  })

  it('refreshes a changed device preference on focus and ignores an older read after saving', async () => {
    let finish!: (r: Response) => void
    request.mockResolvedValueOnce(reply('en')).mockResolvedValueOnce(reply('zh-CN'))
    await ensureAccountLocale()
    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(choice.value).toBe('zh-CN'))
    request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve })).mockResolvedValueOnce(reply('en'))
    window.dispatchEvent(new Event('focus'))
    expect(await save('en')).toBe(true)
    finish(reply('zh-CN'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(choice.value).toBe('en')
    displayed('en')
  })

  it.each(['false', 'TRUE', '1', ' true '])('does no account I/O under flag %s', async (flag) => {
    vi.stubEnv('VITE_ACCOUNT_LOCALE_ENABLED', flag)
    await ensureAccountLocale()
    await refresh()
    expect(await save('en')).toBe(false)
    expect(request).not.toHaveBeenCalled()
  })

  it.each([
    [['de-DE', 'fr'], 'zh-CN', 'en'],
    [['ja', 'zh-Hant-TW'], 'en', 'zh-CN'],
    [['en-GB', 'zh-CN'], 'zh-CN', 'en'],
    [[], 'zh-CN', 'en'],
  ] as const)('uses the browser order %j, never an unowned choice', async (order, previous, expected) => {
    languages = [...order]
    vi.spyOn(navigator, 'language', 'get').mockReturnValue(order[0] ?? '')
    localStorage.setItem('metasheet_locale', previous)
    vi.resetModules()
    const { useLocale: fresh } = await import('../src/composables/useLocale')
    const { locale } = fresh()
    window.dispatchEvent(new StorageEvent('storage', { key: 'metasheet_locale', newValue: previous }))
    expect(locale.value).toBe(expected)
    expect(document.documentElement.lang).toBe(expected)
    expect(localStorage.getItem('metasheet_locale')).toBe(previous)
    expect((await import('../src/utils/networkErrors')).isZhLocale()).toBe(expected === 'zh-CN')
  })
})
