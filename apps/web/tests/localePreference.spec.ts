/**
 * Which language a person gets (`src/utils/localePreference.ts`), and that the three readers of
 * that answer — the reactive locale, the transport error copy, and the router guard's document
 * title — are the same answer.
 *
 * The language select is no longer on the top bar (it lives in the account menu), so the first
 * impression is whatever this module decides. Before it existed, only the literals `zh`, `zh-cn`
 * and `zh-hans` were Chinese: a browser set to `zh-TW` or `zh-Hans-CN` got an English app.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  LOCALE_STORAGE_KEY,
  detectBrowserLocale,
  normalizeLocale,
  readStoredLocaleChoice,
  resolvePreferredLocale,
} from '../src/utils/localePreference'

function resolveWebFile(relativePath: string): string {
  const candidates = [
    resolve(process.cwd(), relativePath),
    resolve(process.cwd(), 'apps/web', relativePath),
  ]
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]
}

/** What the browser reports. `language` is by definition the first of `languages`. */
function stubBrowserLanguages(languages: readonly string[] | undefined, language?: string): void {
  vi.stubGlobal('navigator', {
    languages,
    language: language ?? languages?.[0],
  })
}

beforeEach(() => {
  window.localStorage.clear()
  document.documentElement.lang = ''
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.resetModules()
  window.localStorage.clear()
})

describe('normalizeLocale', () => {
  it.each([
    'zh', 'zh-CN', 'zh-cn', 'ZH-CN', 'zh_CN', 'zh-TW', 'zh-HK', 'zh-MO', 'zh-SG',
    'zh-Hans', 'zh-Hant', 'zh-Hans-CN', 'zh-Hant-TW', 'zh_Hant_HK', '  zh-CN  ',
  ])('reads %j as Chinese', (tag) => {
    expect(normalizeLocale(tag)).toBe('zh-CN')
  })

  it.each([
    'en', 'en-US', 'en-GB', 'ja', 'ja-JP', 'de', 'fr-FR', 'ko',
    // Not the Chinese primary subtag, merely starting with the same two letters.
    'zha', 'zhx-CN', 'zh2',
    // Chinese somewhere other than the primary subtag.
    'en-zh', 'x-zh-CN',
    '', '   ', undefined, null, 42, {}, ['zh-CN'],
  ])('reads %j as English', (tag) => {
    expect(normalizeLocale(tag)).toBe('en')
  })
})

describe('detectBrowserLocale', () => {
  it('follows the first language preference, whatever `language` says', () => {
    expect(detectBrowserLocale({ languages: ['zh-TW', 'en'], language: 'en-US' })).toBe('zh-CN')
    expect(detectBrowserLocale({ languages: ['en-US', 'zh-CN'], language: 'zh-CN' })).toBe('en')
  })

  it('skips a preference the app has no translation for instead of reading it as English', () => {
    expect(detectBrowserLocale({ languages: ['ja', 'zh-CN', 'en'] })).toBe('zh-CN')
    expect(detectBrowserLocale({ languages: ['ja', 'en-GB', 'zh-CN'] })).toBe('en')
    expect(detectBrowserLocale({ languages: ['fr', 'de'] })).toBe('en')
  })

  it('falls back to `language` when the preference list is missing or empty', () => {
    expect(detectBrowserLocale({ language: 'zh-HK' })).toBe('zh-CN')
    expect(detectBrowserLocale({ languages: [], language: 'zh-Hans-CN' })).toBe('zh-CN')
    expect(detectBrowserLocale({ languages: undefined, language: 'en-US' })).toBe('en')
    expect(detectBrowserLocale({ languages: 'zh-CN', language: 'en-US' })).toBe('en')
  })

  it('is English when the browser says nothing usable', () => {
    expect(detectBrowserLocale(null)).toBe('en')
    expect(detectBrowserLocale({})).toBe('en')
    expect(detectBrowserLocale({ languages: [null, 7, ''], language: undefined })).toBe('en')
    expect(detectBrowserLocale({
      get languages(): string[] { throw new Error('blocked') },
      language: 'zh-CN',
    })).toBe('en')
  })

  it('reads the real navigator when called without an argument', () => {
    stubBrowserLanguages(['zh-TW', 'en-US'])
    expect(detectBrowserLocale()).toBe('zh-CN')
    stubBrowserLanguages(['en-US', 'zh-CN'])
    expect(detectBrowserLocale()).toBe('en')
  })
})

describe('resolvePreferredLocale: an explicit choice wins, otherwise the browser decides', () => {
  it('follows the browser when nothing has been chosen', () => {
    stubBrowserLanguages(['zh-TW', 'en'])
    expect(readStoredLocaleChoice()).toBeNull()
    expect(resolvePreferredLocale()).toBe('zh-CN')

    stubBrowserLanguages(['en-US'])
    expect(resolvePreferredLocale()).toBe('en')
  })

  it('keeps an explicit English choice in a Chinese browser', () => {
    stubBrowserLanguages(['zh-CN', 'zh'])
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'en')

    expect(readStoredLocaleChoice()).toBe('en')
    expect(resolvePreferredLocale()).toBe('en')
  })

  it('keeps an explicit Chinese choice in an English browser', () => {
    stubBrowserLanguages(['en-US', 'en'])
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'zh-CN')

    expect(readStoredLocaleChoice()).toBe('zh-CN')
    expect(resolvePreferredLocale()).toBe('zh-CN')
  })

  it('follows the browser when storage cannot be read', () => {
    stubBrowserLanguages(['zh-CN'])
    vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => { throw new Error('SecurityError') })

    expect(readStoredLocaleChoice()).toBeNull()
    expect(resolvePreferredLocale()).toBe('zh-CN')
  })

  it('uses the key the locale composable persists under', () => {
    expect(LOCALE_STORAGE_KEY).toBe('metasheet_locale')
  })
})

describe('the three readers give the same answer', () => {
  const cases: Array<{ name: string; stored: string | null; languages: string[]; zh: boolean }> = [
    { name: 'zh-CN browser, no choice', stored: null, languages: ['zh-CN', 'zh', 'en'], zh: true },
    { name: 'zh-TW browser, no choice', stored: null, languages: ['zh-TW'], zh: true },
    { name: 'zh-Hans-CN browser, no choice', stored: null, languages: ['zh-Hans-CN'], zh: true },
    { name: 'en-US browser, no choice', stored: null, languages: ['en-US', 'en'], zh: false },
    { name: 'en first, zh second, no choice', stored: null, languages: ['en-US', 'zh-CN'], zh: false },
    { name: 'ja first, zh second, no choice', stored: null, languages: ['ja', 'zh-CN'], zh: true },
    { name: 'explicit en in a zh browser', stored: 'en', languages: ['zh-CN'], zh: false },
    { name: 'explicit zh-CN in an en browser', stored: 'zh-CN', languages: ['en-US'], zh: true },
  ]

  it.each(cases)('$name', async ({ stored, languages, zh }) => {
    stubBrowserLanguages(languages)
    if (stored) window.localStorage.setItem(LOCALE_STORAGE_KEY, stored)
    vi.resetModules()

    // 1. The reactive locale, as a freshly loaded page resolves it.
    const { useLocale } = await import('../src/composables/useLocale')
    const { locale, isZh } = useLocale()
    expect(isZh.value).toBe(zh)
    expect(locale.value).toBe(zh ? 'zh-CN' : 'en')
    expect(document.documentElement.lang).toBe(zh ? 'zh-CN' : 'en')

    // 2. The transport error copy, which cannot import the composable.
    const { isZhLocale } = await import('../src/utils/networkErrors')
    expect(isZhLocale()).toBe(zh)

    // 3. What the router guard asks for the document title.
    const preference = await import('../src/utils/localePreference')
    expect(preference.resolvePreferredLocale() === 'zh-CN').toBe(zh)
  })

  it('has no second copy of the decision in any of the three', async () => {
    const [composable, networkErrors, main] = await Promise.all([
      readFile(resolveWebFile('src/composables/useLocale.ts'), 'utf8'),
      readFile(resolveWebFile('src/utils/networkErrors.ts'), 'utf8'),
      readFile(resolveWebFile('src/main.ts'), 'utf8'),
    ])

    for (const [name, source] of [['useLocale.ts', composable], ['networkErrors.ts', networkErrors], ['main.ts', main]] as const) {
      expect(source, name).toContain('resolvePreferredLocale(')
      expect(source, name).toMatch(/from '\.{1,2}\/(utils\/)?localePreference'/)
      // No private reading of the browser or of the stored choice, and no private tag matching.
      expect(source, name).not.toMatch(/navigator\??\.languages?\b/)
      expect(source, name).not.toContain("'metasheet_locale'")
      // Case-sensitive on purpose: the supported locale 'zh-CN' is a legitimate literal, while the
      // lower-cased comparisons and the prefix regex were the private copies.
      expect(source, name).not.toMatch(/'zh-cn'|'zh-hans'|\^zh/)
    }
  })
})

describe('useLocale with the shared decision', () => {
  it('persists an explicit pick, normalised, and applies it', async () => {
    stubBrowserLanguages(['en-US'])
    vi.resetModules()
    const { useLocale } = await import('../src/composables/useLocale')
    const { locale, setLocale } = useLocale()
    expect(locale.value).toBe('en')

    setLocale('zh-TW')

    expect(locale.value).toBe('zh-CN')
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('zh-CN')
    expect(document.documentElement.lang).toBe('zh-CN')
  })

  it('stores nothing until the person actually changes the language', async () => {
    stubBrowserLanguages(['zh-CN'])
    vi.resetModules()
    const { useLocale } = await import('../src/composables/useLocale')
    const { locale, setLocale } = useLocale()
    expect(locale.value).toBe('zh-CN')

    // Picking what is already shown is not a choice: the app keeps following the browser.
    setLocale('zh-CN')

    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBeNull()
  })

  it('follows another tab: a new choice is applied, a removed choice goes back to the browser', async () => {
    stubBrowserLanguages(['zh-CN'])
    vi.resetModules()
    const { useLocale } = await import('../src/composables/useLocale')
    const { locale } = useLocale()
    expect(locale.value).toBe('zh-CN')

    window.dispatchEvent(new StorageEvent('storage', { key: LOCALE_STORAGE_KEY, newValue: 'en' }))
    expect(locale.value).toBe('en')
    expect(document.documentElement.lang).toBe('en')

    // The other tab removed the key. That is "no explicit choice", not "English".
    window.dispatchEvent(new StorageEvent('storage', { key: LOCALE_STORAGE_KEY, newValue: null }))
    expect(locale.value).toBe('zh-CN')
    expect(document.documentElement.lang).toBe('zh-CN')

    // Unrelated keys are ignored.
    window.dispatchEvent(new StorageEvent('storage', { key: 'something_else', newValue: 'en' }))
    expect(locale.value).toBe('zh-CN')
  })
})
