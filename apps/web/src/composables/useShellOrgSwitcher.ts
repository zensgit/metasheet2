import { computed, onScopeDispose, ref, shallowRef, watch, type InjectionKey, type Ref } from 'vue'
import type { OrgChipItem } from '../components/layout/shellOrgChipState'
import { apiFetch } from '../utils/api'
import { EXPLICIT_SESSION_ORG_KEY } from '../utils/explicitSessionOrg'
import { explicitSessionOrg, onAuthPrincipalChange, readAuthSessionSignature, readStoredToken, TOKEN_KEYS } from './authPrincipal'
import { useLocale } from './useLocale'
import { useSessionOrg } from './useSessionOrg'

export const shellOrgSwitcherAvailableKey: InjectionKey<Readonly<Ref<boolean>>> = Symbol('shellOrgSwitcherAvailable')

export const shellOrgSwitcherPage = {
  reload: (): void => window.location.reload(),
}

interface OrgProfiles {
  items: OrgChipItem[]
  currentOrgId: string | null
}

function parseProfiles(body: unknown): OrgProfiles | null {
  if (!body || typeof body !== 'object' || !('ok' in body) || body.ok !== true || !('data' in body)) return null
  const data = body.data
  if (!data || typeof data !== 'object' || !('items' in data) || !Array.isArray(data.items)
    || !('currentOrgId' in data)) return null
  const items: OrgChipItem[] = []
  const ids = new Set<string>()
  for (const item of data.items) {
    if (!item || typeof item !== 'object') return null
    const { orgId, name, shortName } = item
    if (typeof orgId !== 'string' || !orgId || orgId !== orgId.trim() || ids.has(orgId)
      || !(name === null || typeof name === 'string') || !(shortName === null || typeof shortName === 'string')) return null
    ids.add(orgId)
    items.push({ orgId, name, shortName })
  }
  const { currentOrgId } = data
  if (!(currentOrgId === null || (typeof currentOrgId === 'string' && ids.has(currentOrgId)))) return null
  return { currentOrgId, items }
}

export function useShellOrgSwitcher(enabled: Readonly<Ref<boolean>>) {
  const { switchSessionOrg } = useSessionOrg()
  const { isZh } = useLocale()
  const profiles = shallowRef<OrgProfiles | null>(null)
  const items = computed(() => profiles.value?.items ?? [])
  const currentOrgId = computed(() => profiles.value?.currentOrgId ?? null)
  const available = computed(() => items.value.some((item) => item.orgId !== currentOrgId.value))
  const pendingOrgId = ref<string | null>(null)
  const switching = computed(() => pendingOrgId.value !== null)
  const failed = ref(false)
  const error = computed(() => failed.value
    ? (isZh.value ? '切换企业失败，请重试。' : 'Could not switch enterprise. Please try again.')
    : '')
  let generation = 0
  let session = readAuthSessionSignature()
  let deferredRead = false
  let disposed = false

  async function loadProfiles(): Promise<void> {
    if (disposed) return
    const request = ++generation
    profiles.value = null
    failed.value = false
    // setToken and clearToken announce the reset before updating storage in the same turn.
    await Promise.resolve()
    if (request !== generation) return
    const requestSession = readAuthSessionSignature()
    session = requestSession
    deferredRead = false
    const token = readStoredToken()
    if (!enabled.value || !token || requestSession === 'invalid') return
    try {
      // The switch may already have installed the selected session. Let it reload the page first.
      if (pendingOrgId.value !== null && explicitSessionOrg(token) === pendingOrgId.value) {
        deferredRead = true
        return
      }
      const response = await apiFetch('/api/org-profiles/mine', { suppressUnauthorizedRedirect: true })
      if (!response.ok) return
      const body: unknown = await response.json()
      if (request === generation && requestSession === readAuthSessionSignature()) profiles.value = parseProfiles(body)
    } catch {
      // An unavailable shell list leaves the page's own organization selector available.
    }
  }

  function syncStoredSession(): void {
    if (session !== readAuthSessionSignature()) void loadProfiles()
  }

  function onStorage(event: StorageEvent): void {
    if (event.storageArea && event.storageArea !== localStorage) return
    if (event.key === null || event.key === EXPLICIT_SESSION_ORG_KEY || TOKEN_KEYS.some((key) => key === event.key)) {
      syncStoredSession()
    }
  }

  const unsubscribe = onAuthPrincipalChange(loadProfiles)
  window.addEventListener('storage', onStorage)
  watch(enabled, loadProfiles, { immediate: true, flush: 'sync' })
  onScopeDispose(() => {
    disposed = true
    generation++
    unsubscribe()
    window.removeEventListener('storage', onStorage)
  })

  async function requestSwitch(orgId: string): Promise<void> {
    if (disposed) return
    syncStoredSession()
    if (!enabled.value || switching.value || orgId === currentOrgId.value
      || !items.value.some((item) => item.orgId === orgId)) return
    const started = generation
    const startedSession = session
    pendingOrgId.value = orgId
    failed.value = false
    let acceptedSession: string | null = null
    try {
      if (await switchSessionOrg(orgId)) {
        const signature = readAuthSessionSignature()
        if (signature !== 'invalid' && explicitSessionOrg(readStoredToken()) === orgId) acceptedSession = signature
      }
    } catch {
      // The switch helper normally returns false for refusals. A rejection has the same UI.
    } finally {
      pendingOrgId.value = null
    }
    if (disposed) return
    const currentSession = readAuthSessionSignature()
    if (acceptedSession === currentSession) shellOrgSwitcherPage.reload()
    else if (started === generation && startedSession === currentSession) failed.value = true
    else if (deferredRead || session !== currentSession) void loadProfiles()
  }

  return { items, currentOrgId, available, switching, error, requestSwitch }
}
