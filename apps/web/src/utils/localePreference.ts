/**
 * Which of the app's two languages a person gets.
 *
 * ONE DEFINITION, THREE READERS. The reactive locale (`composables/useLocale.ts`), the transport
 * error copy (`utils/networkErrors.ts`) and the router guard's document title (`main.ts`) each used
 * to carry their own copy of this decision, and the copies had already drifted: two of them knew
 * only the literals `zh`, `zh-cn` and `zh-hans`, the third matched any tag starting with `zh`. A
 * browser reporting `zh-TW` therefore got a Chinese tab title over an English page.
 *
 * NO IMPORTS, ON PURPOSE. `utils/networkErrors.ts` is reached from `utils/api.ts`, a leaf hundreds
 * of specs import, many of which replace the `useLocale` composable with a partial stub. This
 * module has no dependency that a stub could break, so all three readers can share it.
 *
 * THE RULE.
 *   1. An explicit choice wins. In account mode only the current session's confirmed choice
 *      counts. The legacy interface stores a device-wide choice instead.
 *   2. Otherwise the browser decides. Its language preferences are walked in order and the first
 *      one the app has a translation for wins: any Chinese tag means `zh-CN` (the only Chinese
 *      copy there is), any English tag means `en`.
 *   3. Otherwise `en`.
 */

export type AppLocale = 'en' | 'zh-CN'

export function accountLocaleEnabled(): boolean {
  return import.meta.env.VITE_ACCOUNT_LOCALE_ENABLED === 'true'
}

let sessionChoice: AppLocale | null = null

export function setSessionLocaleChoice(value: AppLocale | null): void {
  sessionChoice = value
}

/** The key `useLocale().setLocale()` persists the explicit choice under. */
export const LOCALE_STORAGE_KEY = 'metasheet_locale'

type LanguageSource = {
  language?: unknown
  languages?: unknown
}

/** The primary language subtag of a BCP 47 tag, lower-cased: `zh-Hant-TW` and `zh_CN` are `zh`. */
function primarySubtag(tag: unknown): string {
  if (typeof tag !== 'string') return ''
  return tag.trim().toLowerCase().split(/[-_]/)[0] ?? ''
}

/**
 * Maps any language tag onto a supported locale: every Chinese tag (`zh`, `zh-CN`, `zh-TW`,
 * `zh-HK`, `zh-Hans-CN`, `zh_CN`, ...) is `zh-CN`; everything else, including a missing value, is
 * `en`.
 */
export function normalizeLocale(value: unknown): AppLocale {
  return primarySubtag(value) === 'zh' ? 'zh-CN' : 'en'
}

/**
 * The locale the browser asks for when the person has made no explicit choice.
 *
 * `navigator.languages` is the ordered preference list and `navigator.language` is by definition
 * its first entry; some embedded webviews expose only the latter, so it is appended as a last
 * candidate rather than relied on. A preference the app has no translation for (`ja`, `de`) is
 * skipped instead of being read as English, so `['ja', 'zh-CN']` is Chinese.
 */
export function detectBrowserLocale(source?: LanguageSource | null): AppLocale {
  const nav = source === undefined
    ? (typeof navigator !== 'undefined' ? navigator as LanguageSource : null)
    : source
  if (!nav) return 'en'
  const candidates: unknown[] = []
  try {
    if (Array.isArray(nav.languages)) candidates.push(...nav.languages)
    candidates.push(nav.language)
  } catch {
    return 'en'
  }
  for (const candidate of candidates) {
    const primary = primarySubtag(candidate)
    if (primary === 'zh') return 'zh-CN'
    if (primary === 'en') return 'en'
  }
  return 'en'
}

/** The explicit choice, or null when the person has never made one (or storage is unreadable). */
export function readStoredLocaleChoice(): AppLocale | null {
  if (typeof window === 'undefined') return null
  try {
    const stored = typeof window.localStorage?.getItem === 'function'
      ? window.localStorage.getItem(LOCALE_STORAGE_KEY)
      : null
    return stored ? normalizeLocale(stored) : null
  } catch {
    return null
  }
}

/** The locale to use right now: the explicit choice, else what the browser asks for. */
export function resolvePreferredLocale(): AppLocale {
  return (accountLocaleEnabled() ? sessionChoice : readStoredLocaleChoice()) ?? detectBrowserLocale()
}
