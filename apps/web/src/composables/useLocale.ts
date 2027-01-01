import { computed, ref } from 'vue'
// The decision itself (explicit choice, else the browser's language preferences, any Chinese tag
// meaning zh-CN) lives in `utils/localePreference.ts` so that the two non-reactive readers of the
// same answer (`utils/networkErrors.ts`, the router guard in `main.ts`) cannot drift from this one.
import {
  LOCALE_STORAGE_KEY,
  accountLocaleEnabled,
  setSessionLocaleChoice,
  normalizeLocale,
  resolvePreferredLocale,
  type AppLocale,
} from '../utils/localePreference'

export type { AppLocale }

const localeState = ref<AppLocale>(resolvePreferredLocale())
let storageListenerBound = false

function setDocumentLang(locale: AppLocale): void {
  if (typeof document === 'undefined') return
  document.documentElement.lang = locale
}

function persistLocale(locale: AppLocale): void {
  if (typeof window === 'undefined') return
  if (typeof window.localStorage?.setItem !== 'function') return
  window.localStorage.setItem(LOCALE_STORAGE_KEY, locale)
}

function ensureStorageListener(): void {
  if (storageListenerBound || typeof window === 'undefined') return
  if (accountLocaleEnabled()) {
    window.addEventListener('languagechange', () => {
      localeState.value = resolvePreferredLocale()
      setDocumentLang(localeState.value)
    })
    storageListenerBound = true
    return
  }
  window.addEventListener('storage', (event) => {
    if (event.key !== LOCALE_STORAGE_KEY) return
    // Another tab changed (or removed) the explicit choice. A removed choice goes back to what the
    // browser asks for, the same answer a fresh page load would give.
    const next = event.newValue ? normalizeLocale(event.newValue) : resolvePreferredLocale()
    localeState.value = next
    setDocumentLang(next)
  })
  storageListenerBound = true
}

setDocumentLang(localeState.value)

export function useLocale() {
  ensureStorageListener()

  const locale = computed(() => localeState.value)
  const isZh = computed(() => localeState.value === 'zh-CN')

  function setLocale(nextLocale: unknown): void {
    if (accountLocaleEnabled()) {
      setSessionLocaleChoice(nextLocale === null ? null : normalizeLocale(nextLocale))
      localeState.value = resolvePreferredLocale()
      setDocumentLang(localeState.value)
      return
    }
    const normalized = normalizeLocale(nextLocale)
    if (localeState.value === normalized) return
    localeState.value = normalized
    persistLocale(normalized)
    setDocumentLang(normalized)
  }

  return {
    locale,
    isZh,
    setLocale,
    normalizeLocale,
    supportedLocales: ['en', 'zh-CN'] as const,
  }
}
