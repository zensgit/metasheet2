import { readonly, ref } from 'vue'
import { apiFetch } from '../utils/api'
import { accountLocaleEnabled, type AppLocale } from '../utils/localePreference'
import { onAuthPrincipalChange, readAuthSessionSignature, readStoredToken } from './authPrincipal'
import { useLocale } from './useLocale'

type Choice = AppLocale | null
type State = 'idle' | 'loading' | 'ready' | 'saving' | 'load-error' | 'save-error'

const choice = ref<Choice>(null)
const state = ref<State>('idle')
let session: string | null = null
let revision = 0
let pending: Promise<void> | undefined

function currentSession(): string | null {
  if (!readStoredToken()) return null
  const key = readAuthSessionSignature()
  return key === 'invalid' ? null : key
}

function apply(value: Choice) {
  choice.value = value
  useLocale().setLocale(value)
}

export function clearAccountLocale(): void {
  if (!accountLocaleEnabled()) return
  revision++
  session = null
  pending = undefined
  state.value = 'idle'
  apply(null)
}

function sameSession(): boolean {
  if (session && session === currentSession()) return true
  clearAccountLocale()
  return false
}

async function request(value?: Choice): Promise<Choice> {
  const owner = session
  const writing = value !== undefined
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), writing ? 10000 : 3000)
  try {
    const response = await apiFetch('/api/auth/me/locale', {
      method: writing ? 'PUT' : 'GET',
      body: writing ? JSON.stringify({ locale: value }) : undefined,
      cache: 'no-store',
      signal: controller.signal,
      suppressUnauthorizedRedirect: true,
      assertSession(headers) {
        if (!owner || owner !== currentSession() || headers.get('Authorization') !== `Bearer ${readStoredToken()}`) {
          throw new Error('SESSION_CHANGED')
        }
      },
    })
    if (!response.ok) throw new Error('LOCALE_UNAVAILABLE')
    const body = await response.json()
    const confirmed: unknown = body?.data?.locale
    if (body?.success !== true || (confirmed !== null && confirmed !== 'en' && confirmed !== 'zh-CN')
      || (writing && value !== confirmed)) throw new Error('LOCALE_UNCONFIRMED')
    return confirmed
  } finally {
    window.clearTimeout(timer)
  }
}

async function read(background: boolean): Promise<void> {
  const started = ++revision
  if (!background) state.value = 'loading'
  try {
    const value = await request()
    if (revision !== started || !sameSession()) return
    apply(value)
    state.value = 'ready'
  } catch {
    if (revision === started && sameSession() && !background) state.value = 'load-error'
  } finally {
    if (revision === started) pending = undefined
  }
}

// Called after the route guard confirms a session, even when login primed its cache.
export function ensureAccountLocale(): Promise<void> {
  if (!accountLocaleEnabled()) return Promise.resolve()
  const active = currentSession()
  if (session !== active) clearAccountLocale()
  if (!active) return Promise.resolve()
  session = active
  if (pending) return pending
  if (state.value === 'ready' || state.value === 'saving') return Promise.resolve()
  pending = read(false)
  return pending
}

async function save(value: Choice): Promise<boolean> {
  if (value !== null && value !== 'en' && value !== 'zh-CN') return false
  if (!accountLocaleEnabled() || !sameSession()
    || (state.value !== 'ready' && state.value !== 'save-error')) return false
  const started = ++revision
  pending = undefined
  state.value = 'saving'
  try {
    const confirmed = await request(value)
    if (revision !== started || !sameSession()) return false
    apply(confirmed)
    state.value = 'ready'
    return true
  } catch {
    if (revision === started && sameSession()) state.value = 'save-error'
    return false
  }
}

export function installAccountLocaleSync(onAccountPage: () => boolean = () => true): () => void {
  function syncSession() {
    if (session && session !== currentSession()) clearAccountLocale()
    if (!session && currentSession() && onAccountPage()) void ensureAccountLocale()
  }
  const dispose = onAuthPrincipalChange(() => {
    clearAccountLocale()
    // setToken and clearToken notify before finishing the synchronous storage update.
    queueMicrotask(syncSession)
  })
  function onFocus() {
    syncSession()
    if (session && onAccountPage() && !pending && state.value === 'ready') pending = read(true)
  }
  window.addEventListener('storage', syncSession)
  window.addEventListener('focus', onFocus)
  return () => {
    dispose()
    window.removeEventListener('storage', syncSession)
    window.removeEventListener('focus', onFocus)
  }
}

export function useAccountLocale() {
  return { state: readonly(state), choice: readonly(choice), save, refresh: ensureAccountLocale }
}
