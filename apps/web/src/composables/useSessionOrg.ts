import { computed, getCurrentScope, onScopeDispose, ref } from 'vue'
import { apiFetch } from '../utils/api'
import { finishSessionOrgSwitch, reserveSessionOrgSwitch } from '../utils/explicitSessionOrg'
import { onAuthPrincipalChange, readAuthSessionSignature, readStoredToken } from './authPrincipal'
import { useAuth } from './useAuth'

// Adapted from #5145's explicit list/switch flow. No default-login filtering,
// stored choice restoration or history/punch organization mutation.
export function useSessionOrg() {
  const auth = useAuth()
  const loading = ref(false)
  const switching = ref(false)
  const errorMessage = ref('')
  const orgs = ref<string[]>([])
  const orgsLoaded = ref(false)
  const currentOrgId = ref<string | null>(null)
  let generation = 0
  let listRequest = 0
  const invalidate = onAuthPrincipalChange(() => {
    generation++
    orgsLoaded.value = false
    orgs.value = []
    currentOrgId.value = null
    errorMessage.value = ''
  })
  if (getCurrentScope()) onScopeDispose(() => { generation++; invalidate() })

  async function loadSessionOrgs() {
    const token = readStoredToken()
    const signature = readAuthSessionSignature()
    const started = generation
    const request = ++listRequest
    const current = () => started === generation && signature === readAuthSessionSignature() && request === listRequest
    orgsLoaded.value = false
    loading.value = true
    errorMessage.value = ''
    try {
      if (!token || signature === 'invalid') {
        orgs.value = []
        currentOrgId.value = null
        if (token) errorMessage.value = 'SESSION_ORGS_UNAVAILABLE'
        return
      }
      const response = await apiFetch('/api/auth/session-orgs', { suppressUnauthorizedRedirect: true })
      const payload = await response.json()
      if (!current()) return
      if (!response.ok || payload?.success !== true || !Array.isArray(payload.data?.orgs)
        || !payload.data.orgs.every((org: unknown) => typeof org === 'string' && org.length > 0)
        || !(payload.data.currentOrgId === null || payload.data.orgs.includes(payload.data.currentOrgId))) {
        throw new Error('SESSION_ORGS_UNAVAILABLE')
      }
      orgs.value = payload.data.orgs
      currentOrgId.value = payload.data.currentOrgId
      orgsLoaded.value = true
    } catch {
      if (current()) errorMessage.value = 'SESSION_ORGS_UNAVAILABLE'
    } finally {
      if (request === listRequest) loading.value = false
    }
  }

  async function switchSessionOrg(orgId: string): Promise<boolean> {
    const chosen = orgId.trim()
    const token = readStoredToken()
    if (!chosen || !token || switching.value) return false
    const signature = readAuthSessionSignature()
    if (signature === 'invalid') {
      errorMessage.value = 'SESSION_ORG_SWITCH_REFUSED'
      return false
    }
    const started = generation
    const current = () => started === generation && signature === readAuthSessionSignature()
    switching.value = true
    errorMessage.value = ''
    try {
      const intent = await reserveSessionOrgSwitch(current)
      if (!intent || !current()) return false
      let nextToken: string | null = null
      try {
        const response = await apiFetch('/api/auth/session-org', {
          method: 'POST', body: JSON.stringify({ orgId: chosen }), suppressUnauthorizedRedirect: true,
        })
        const payload = await response.json()
        if (response.ok && payload?.success === true && payload.data?.currentOrgId === chosen
          && typeof payload.data.token === 'string') nextToken = payload.data.token
      } catch {
        // A refusal or network failure belongs only to the still-current choice.
      }
      let publishedSignature: string | null = null
      const published = await finishSessionOrgSwitch(intent, () => {
        if (!current()) return false
        const memberships = orgs.value
        if (!nextToken || !auth.setExplicitSessionOrg(nextToken, chosen, token)) {
          errorMessage.value = 'SESSION_ORG_SWITCH_REFUSED'
          return false
        }
        orgs.value = memberships
        currentOrgId.value = chosen
        publishedSignature = readAuthSessionSignature()
        return true
      })
      return published && publishedSignature !== 'invalid' && publishedSignature === readAuthSessionSignature()
    } catch {
      if (current()) errorMessage.value = 'SESSION_ORG_SWITCH_REFUSED'
      return false
    } finally { switching.value = false }
  }

  return {
    loading, switching, errorMessage, orgs, orgsLoaded, currentOrgId,
    selectedOrgId: computed(() => currentOrgId.value ?? ''),
    hasMultipleOrgs: computed(() => orgs.value.length > 1),
    loadSessionOrgs, switchSessionOrg,
  }
}
