import { onScopeDispose, readonly, ref, watch } from 'vue'
import type { ApiFetchOptions } from '../../utils/api'
import { companyZoneFromDefaultRule, companyZoneFromRulesMe } from './attendanceCompanyZoneDisplay'
import { parseAttendanceCurrentTimeContext } from './attendanceCurrentTimeContext'
import { ATTENDANCE_RULES_ME_OMIT_HEADERS } from './rulesMeContract'

export type AttendanceCompanyTimezoneState = 'idle' | 'loading' | 'ready' | 'unavailable'

type CompanyZoneFetch = (path: string, options?: ApiFetchOptions) => Promise<Response>

/**
 * Reads the company zone (the timezone of this organization's default attendance rule) for a
 * surface that does not already hold the viewer's rules/me snapshot.
 *
 * 1. `GET /api/attendance/rules/me` (self subject, so the override headers are omitted). A
 *    `system_default` source is the company zone; with the switch OFF that is every viewer.
 *    When `expectedOrgId` is given, the server-resolved `orgId` must equal it (the record's or
 *    request's organization); a mismatch, or a null/empty expected organization, is unavailable.
 *    An `expectedOrgId` that returns `undefined` means "no record bound yet": no check.
 * 2. Only when the source is something else (switch ON): `GET /api/attendance/rules/default`,
 *    accepted only as this organization's own saved rule with a real zone.
 * 3. Anything else (401/403/404/422, a throw, an org mismatch, a borrowed or built-in rule) is
 *    unavailable. The built-in UTC rule is never presented as the company zone.
 */
export function useAttendanceCompanyTimezone(input: {
  send: CompanyZoneFetch
  enabled: () => boolean
  expectedOrgId?: () => string | null | undefined
  isCurrent?: () => boolean
}) {
  const zone = ref<string | null>(null)
  const serverOrgId = ref<string | null>(null)
  const state = ref<AttendanceCompanyTimezoneState>('idle')
  let generation = 0
  const current = (seq: number) => seq === generation && (input.isCurrent ? input.isCurrent() : true)

  async function readJson(path: string, options?: ApiFetchOptions): Promise<Record<string, unknown> | null> {
    const response = await (options ? input.send(path, options) : input.send(path))
    const body = await response.json().catch(() => null) as Record<string, unknown> | null
    return response.ok && body?.ok === true ? body : null
  }

  async function refresh(): Promise<void> {
    const seq = ++generation
    zone.value = null
    serverOrgId.value = null
    if (!input.enabled()) {
      state.value = 'idle'
      return
    }
    const expected = input.expectedOrgId ? input.expectedOrgId() : undefined
    state.value = 'loading'
    try {
      const me = await readJson('/api/attendance/rules/me', { omitHeaders: ATTENDANCE_RULES_ME_OMIT_HEADERS })
      if (!current(seq)) return
      const data = me?.data && typeof me.data === 'object' ? me.data as Record<string, unknown> : null
      const orgId = typeof data?.orgId === 'string' && data.orgId.trim() ? data.orgId.trim() : null
      if (!data || !orgId || (expected !== undefined && orgId !== (expected ?? '').trim())) {
        state.value = 'unavailable'
        return
      }
      let resolved = companyZoneFromRulesMe(data, expected)
      const context = parseAttendanceCurrentTimeContext(data.attendanceTimeContext)
      if (!resolved && context && context.timezoneSource !== 'system_default') {
        const rule = await readJson('/api/attendance/rules/default')
        if (!current(seq)) return
        resolved = companyZoneFromDefaultRule(rule?.data, orgId)
      }
      serverOrgId.value = orgId
      zone.value = resolved
      state.value = resolved ? 'ready' : 'unavailable'
    } catch {
      if (current(seq)) state.value = 'unavailable'
    }
  }

  const sources = input.expectedOrgId ? [input.enabled, input.expectedOrgId] : [input.enabled]
  watch(sources, () => { void refresh() }, { immediate: true })
  onScopeDispose(() => { generation++ })
  return { zone: readonly(zone), serverOrgId: readonly(serverOrgId), state: readonly(state), refresh }
}
