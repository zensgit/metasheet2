import { onScopeDispose, readonly, ref, watch } from 'vue'
import { parseJwtPayload, readStoredToken } from '../../composables/authPrincipal'
import type { ApiFetchOptions } from '../../utils/api'
import {
  companyZoneFromDefaultRule, companyZoneFromRulesMe, displayTimezonesFromRulesMe, type AttendanceCompanyTimezoneState,
} from './attendanceCompanyZoneDisplay'
import { parseAttendanceCurrentTimeContext } from './attendanceCurrentTimeContext'
import { isAttendanceDefaultRulePlaceholderTimezone } from './attendanceDefaultRuleSource'
import { ATTENDANCE_RULES_ME_OMIT_HEADERS } from './rulesMeContract'

export type { AttendanceCompanyTimezoneState }

type CompanyZoneFetch = (path: string, options?: ApiFetchOptions) => Promise<Response>

function sessionOrgClaim(): string {
  const claim = parseJwtPayload(readStoredToken() ?? '')?.tenantId
  return typeof claim === 'string' ? claim.trim() : ''
}

/**
 * Reads the company zone (the timezone of this organization's default attendance rule) for a
 * surface that does not already hold the viewer's rules/me snapshot.
 *
 * 1. `GET /api/attendance/rules/me` (self subject, so the override headers are omitted). A
 *    `system_default` source is the company zone; with the switch OFF that is every viewer. A
 *    UTC-like zone there is a default rule nobody chose a zone for: the company zone is `unset`.
 *    When `expectedOrgId` is given, the server-resolved `orgId` must equal it (the record's or
 *    request's organization); a mismatch, or a null/empty expected organization, is unavailable.
 *    An `expectedOrgId` that returns `undefined` means "no record bound yet": no check.
 *    422 `ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED` (no default rule was ever saved) is `unset` too.
 * 2. Only when the source is something else (switch ON): `GET /api/attendance/rules/default`,
 *    accepted only as this organization's own saved rule with a real zone.
 * 3. Anything else (401/403/404, any other 422, a throw, an org mismatch, a borrowed or built-in
 *    rule) is unavailable. The built-in UTC rule is never presented as the company zone.
 *
 * A failed read is repeated only when the page asks: its own refresh calls `retryIfUnavailable`.
 *
 * `displayTimezones`: the zones this organization chose to show besides the company zone, from the
 * same rules/me body (no request of their own). Empty unless the company zone is `ready`.
 */
export function useAttendanceCompanyTimezone(input: {
  send: CompanyZoneFetch
  enabled: () => boolean
  expectedOrgId?: () => string | null | undefined
  isCurrent?: () => boolean
}) {
  const zone = ref<string | null>(null)
  const displayTimezones = ref<string[]>([])
  const serverOrgId = ref<string | null>(null)
  const state = ref<AttendanceCompanyTimezoneState>('idle')
  let generation = 0
  let reading = false
  const current = (seq: number) => seq === generation && (input.isCurrent ? input.isCurrent() : true)

  async function readJson(path: string, options?: ApiFetchOptions): Promise<Record<string, unknown> | null> {
    const response = await (options ? input.send(path, options) : input.send(path))
    const body = await response.json().catch(() => null) as Record<string, unknown> | null
    const noDefaultRule = response.status === 422 && body?.ok === false
      && (body.error as { code?: unknown } | null | undefined)?.code === 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED'
    return (response.ok && body?.ok === true) || noDefaultRule ? body : null
  }

  async function refresh(): Promise<void> {
    zone.value = null
    displayTimezones.value = []
    serverOrgId.value = null
    state.value = input.enabled() ? 'loading' : 'idle'
    await read()
  }

  /**
   * For a page's own refresh (list reload, tab or page change, retry): reads again only after a
   * failed read, at most one read at a time. The fallback stays on screen until the answer, so a
   * read that keeps failing does not blank the times on every reload.
   */
  function retryIfUnavailable(): void {
    if (state.value === 'unavailable' && !reading) void read()
  }

  async function read(): Promise<void> {
    const seq = ++generation
    reading = input.enabled()
    if (!reading) return
    const expected = input.expectedOrgId ? input.expectedOrgId() : undefined
    const sessionOrg = sessionOrgClaim()
    try {
      const me = await readJson('/api/attendance/rules/me', { omitHeaders: ATTENDANCE_RULES_ME_OMIT_HEADERS })
      if (!current(seq)) return
      if (me?.ok === false) {
        // This answer names no organization; rules/me takes it only from the signed session, so the token's claim must match.
        const tied = expected === undefined || (sessionOrg !== '' && sessionOrg === expected?.trim())
        state.value = tied ? 'unset' : 'unavailable'
        return
      }
      const data = me?.data && typeof me.data === 'object' ? me.data as Record<string, unknown> : null
      const orgId = typeof data?.orgId === 'string' && data.orgId.trim() ? data.orgId.trim() : null
      if (!data || !orgId || (expected !== undefined && orgId !== (expected ?? '').trim())) {
        state.value = 'unavailable'
        return
      }
      let resolved = companyZoneFromRulesMe(data, expected)
      if (resolved && isAttendanceDefaultRulePlaceholderTimezone(resolved)) {
        serverOrgId.value = orgId
        state.value = 'unset'
        return
      }
      const context = parseAttendanceCurrentTimeContext(data.attendanceTimeContext)
      if (!resolved && context && context.timezoneSource !== 'system_default') {
        const rule = await readJson('/api/attendance/rules/default')
        if (!current(seq)) return
        resolved = companyZoneFromDefaultRule(rule?.data, orgId)
      }
      serverOrgId.value = orgId
      zone.value = resolved
      displayTimezones.value = resolved ? displayTimezonesFromRulesMe(data) : []
      state.value = resolved ? 'ready' : 'unavailable'
    } catch {
      if (current(seq)) state.value = 'unavailable'
    } finally {
      if (seq === generation) reading = false
    }
  }

  const sources = input.expectedOrgId ? [input.enabled, input.expectedOrgId] : [input.enabled]
  watch(sources, () => { void refresh() }, { immediate: true })
  onScopeDispose(() => { generation++ })
  return {
    zone: readonly(zone), displayTimezones: readonly(displayTimezones), serverOrgId: readonly(serverOrgId), state: readonly(state),
    refresh, retryIfUnavailable,
  }
}
