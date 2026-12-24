import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref, type EffectScope } from 'vue'
import { useAttendanceCompanyTimezone } from '../src/views/attendance/useAttendanceCompanyTimezone'
import { ATTENDANCE_RULES_ME_OMIT_HEADERS } from '../src/views/attendance/rulesMeContract'

function context(zone: string, source = 'system_default', mode = 'default_only') {
  return {
    resolvedForInstant: '2026-12-13T01:00:00.000Z',
    effectiveTimezone: zone,
    timezoneSource: source,
    mode,
    policyVersion: 1,
    referenceId: 'rule-a',
    version: 1,
    currentLocalDate: new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date('2026-12-13T01:00:00.000Z')),
    nextEffectiveBoundary: null,
  }
}
const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200 })
const fail = (status: number) => new Response(JSON.stringify({ ok: false, error: { code: 'X' } }), { status })

let scope: EffectScope | null = null
afterEach(() => { scope?.stop(); scope = null })
async function settle() { for (let i = 0; i < 40; i++) await Promise.resolve(); await nextTick() }
function use(send: ReturnType<typeof vi.fn>, options: { enabled?: () => boolean, expectedOrgId?: () => string | null | undefined, isCurrent?: () => boolean } = {}) {
  scope = effectScope()
  return scope.run(() => useAttendanceCompanyTimezone({ send, enabled: options.enabled ?? (() => true),
    expectedOrgId: options.expectedOrgId, isCurrent: options.isCurrent }))!
}

describe('useAttendanceCompanyTimezone', () => {
  it('sends nothing while disabled', async () => {
    const send = vi.fn()
    const result = use(send, { enabled: () => false })
    await settle()
    expect(send).not.toHaveBeenCalled()
    expect(result.state.value).toBe('idle')
    expect(result.zone.value).toBeNull()
  })

  it('takes a system_default rules/me context as the company zone, with the override headers omitted', async () => {
    const send = vi.fn(async () => ok({ orgId: 'org-a', attendanceTimeContext: context('Asia/Shanghai') }))
    const result = use(send, { expectedOrgId: () => 'org-a' })
    await settle()
    expect(send.mock.calls).toEqual([['/api/attendance/rules/me', { omitHeaders: ATTENDANCE_RULES_ME_OMIT_HEADERS }]])
    expect(result.zone.value).toBe('Asia/Shanghai')
    expect(result.serverOrgId.value).toBe('org-a')
    expect(result.state.value).toBe('ready')
  })

  it.each([401, 403, 404, 422])('is unavailable on %i and never asks for the default rule', async (status) => {
    const send = vi.fn(async () => fail(status))
    const result = use(send)
    await settle()
    expect(send).toHaveBeenCalledTimes(1)
    expect(result.zone.value).toBeNull()
    expect(result.state.value).toBe('unavailable')
  })

  it('is unavailable when the read throws', async () => {
    const send = vi.fn(async () => { throw new Error('network') })
    const result = use(send)
    await settle()
    expect(result.state.value).toBe('unavailable')
  })

  it.each([['org-b'], [''], [null]])('is unavailable when the record organization is %j', async (expected) => {
    const send = vi.fn(async () => ok({ orgId: 'org-a', attendanceTimeContext: context('Asia/Shanghai') }))
    const result = use(send, { expectedOrgId: () => expected })
    await settle()
    expect(result.zone.value).toBeNull()
    expect(result.state.value).toBe('unavailable')
  })

  it('skips the organization check when the expected organization is undefined (no record bound yet)', async () => {
    const send = vi.fn(async () => ok({ orgId: 'org-a', attendanceTimeContext: context('Asia/Shanghai') }))
    const result = use(send, { expectedOrgId: () => undefined })
    await settle()
    expect(result.zone.value).toBe('Asia/Shanghai')
    expect(result.serverOrgId.value).toBe('org-a')
    expect(result.state.value).toBe('ready')
  })

  it('in ON mode accepts only this organization\'s own saved default rule', async () => {
    const send = vi.fn(async (path: string) => path === '/api/attendance/rules/me'
      ? ok({ orgId: 'org-a', attendanceTimeContext: context('Asia/Tokyo', 'trip', 'multi_timezone') })
      : ok({ id: 'rule-1', orgId: 'org-a', timezone: 'Asia/Shanghai' }))
    const result = use(send)
    await settle()
    expect(send.mock.calls.map(call => call[0])).toEqual(['/api/attendance/rules/me', '/api/attendance/rules/default'])
    expect(result.zone.value).toBe('Asia/Shanghai')
    expect(result.state.value).toBe('ready')
  })

  it.each([
    ['built-in', { timezone: 'UTC' }],
    ['borrowed', { id: 'rule-x', orgId: 'org-platform', timezone: 'Asia/Shanghai' }],
    ['placeholder', { id: 'rule-1', orgId: 'org-a', timezone: 'UTC' }],
  ])('in ON mode refuses a %s default rule', async (_name, rule) => {
    const send = vi.fn(async (path: string) => path === '/api/attendance/rules/me'
      ? ok({ orgId: 'org-a', attendanceTimeContext: context('Asia/Tokyo', 'trip', 'multi_timezone') })
      : ok(rule))
    const result = use(send)
    await settle()
    expect(result.zone.value).toBeNull()
    expect(result.state.value).toBe('unavailable')
  })

  it.each(['UTC', 'Etc/UTC', 'GMT'])('with the switch off, a default rule saved as %s means the company zone is not set', async (saved) => {
    const send = vi.fn(async () => ok({ orgId: 'org-a', attendanceTimeContext: context(saved) }))
    const result = use(send, { expectedOrgId: () => 'org-a' })
    await settle()
    expect(send).toHaveBeenCalledTimes(1)
    expect(result.zone.value).toBeNull()
    expect(result.serverOrgId.value).toBe('org-a')
    expect(result.state.value).toBe('unset')
  })

  it('a real zone at offset zero is the company zone, not an unset one', async () => {
    const result = use(vi.fn(async () => ok({ orgId: 'org-a', attendanceTimeContext: context('Europe/London') })))
    await settle()
    expect(result.zone.value).toBe('Europe/London')
    expect(result.state.value).toBe('ready')
  })

  // The answer names no organization, so it counts only for the one the sending session is signed for.
  describe('an organization that never saved a default rule', () => {
    const noRule = (status = 422) => new Response(JSON.stringify({ ok: false, error: { code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED' } }), { status })
    const signIn = (tenantId?: string) => localStorage.setItem('auth_token', `x.${btoa(JSON.stringify({ sub: 'u', tenantId }))}.x`)
    afterEach(() => localStorage.removeItem('auth_token'))

    it.each<[string, (() => string) | undefined]>([
      ['of the record', () => 'org-a'],
      ['when no record is bound', undefined],
    ])('means the company zone is not set for the session organization %s, and a refresh does not read it again', async (_name, expectedOrgId) => {
      signIn('org-a')
      const send = vi.fn(async () => noRule())
      const result = use(send, { expectedOrgId })
      await settle()
      expect(result.state.value).toBe('unset')
      expect(result.zone.value).toBeNull()
      expect(result.serverOrgId.value).toBeNull()
      result.retryIfUnavailable()
      await settle()
      expect(send).toHaveBeenCalledTimes(1)
      expect(send).toHaveBeenCalledWith('/api/attendance/rules/me', expect.anything())
    })

    it.each<[string, string | undefined, string | null]>([
      ['the session is signed for another organization', 'org-b', 'org-a'],
      ['the session names no organization', undefined, 'org-a'],
      ['neither side names an organization', undefined, null],
      ['both sides are blank', ' ', ''],
    ])('stays unavailable when %s', async (_name, session, expected) => {
      signIn(session)
      const result = use(vi.fn(async () => noRule()), { expectedOrgId: () => expected })
      await settle()
      expect(result.state.value).toBe('unavailable')
    })

    it('belongs to the session that sent the read, not to the one that is signed in when it arrives', async () => {
      signIn('org-b')
      let release!: (value: Response) => void
      const result = use(vi.fn(() => new Promise<Response>(resolve => { release = resolve })), { expectedOrgId: () => 'org-a' })
      await settle()
      signIn('org-a')
      release(noRule())
      await settle()
      expect(result.state.value).toBe('unavailable')
    })

    it.each([400, 403, 409, 503])('stays unavailable when the same code comes with status %i', async (status) => {
      signIn('org-a')
      const result = use(vi.fn(async () => noRule(status)), { expectedOrgId: () => 'org-a' })
      await settle()
      expect(result.state.value).toBe('unavailable')
    })
  })

  describe('retryIfUnavailable (the page\'s own refresh)', () => {
    const good = () => ok({ orgId: 'org-a', attendanceTimeContext: context('Asia/Shanghai') })

    it('reads again after a failed read and keeps the fallback on screen until the answer', async () => {
      let release!: (value: Response) => void
      const send = vi.fn()
        .mockResolvedValueOnce(fail(503))
        .mockReturnValueOnce(new Promise<Response>(resolve => { release = resolve }))
      const result = use(send)
      await settle()
      expect(result.state.value).toBe('unavailable')

      result.retryIfUnavailable()
      await settle()
      expect(send).toHaveBeenCalledTimes(2)
      expect(result.state.value).toBe('unavailable')

      release(good())
      await settle()
      expect(result.zone.value).toBe('Asia/Shanghai')
      expect(result.serverOrgId.value).toBe('org-a')
      expect(result.state.value).toBe('ready')
    })

    it('sends one read per refresh while the read keeps failing, and none on its own', async () => {
      const send = vi.fn(async () => fail(503))
      const result = use(send)
      await settle()
      for (let refreshes = 1; refreshes <= 3; refreshes++) {
        result.retryIfUnavailable()
        await settle()
        await settle()
        expect(send).toHaveBeenCalledTimes(1 + refreshes)
      }
      expect(result.state.value).toBe('unavailable')
    })

    it('does not start a second read while one is running', async () => {
      const send = vi.fn().mockResolvedValueOnce(fail(503)).mockReturnValue(new Promise<Response>(() => {}))
      const result = use(send)
      await settle()
      result.retryIfUnavailable()
      result.retryIfUnavailable()
      await settle()
      result.retryIfUnavailable()
      expect(send).toHaveBeenCalledTimes(2)
    })

    it.each([
      ['ready', good, 'ready', 1],
      ['not set', () => ok({ orgId: 'org-a', attendanceTimeContext: context('UTC') }), 'unset', 1],
      ['still loading', () => new Promise<Response>(() => {}), 'loading', 1],
    ])('sends nothing when the zone is %s', async (_name, answer, state, reads) => {
      const send = vi.fn(async () => answer())
      const result = use(send)
      await settle()
      expect(result.state.value).toBe(state)
      result.retryIfUnavailable()
      await settle()
      expect(send).toHaveBeenCalledTimes(reads)
      expect(result.state.value).toBe(state)
    })

    it('sends nothing while disabled', async () => {
      const send = vi.fn()
      const result = use(send, { enabled: () => false })
      await settle()
      result.retryIfUnavailable()
      await settle()
      expect(send).not.toHaveBeenCalled()
      expect(result.state.value).toBe('idle')
    })
  })

  describe('the organization\'s other display zones', () => {
    const listed = (displayTimezones: unknown, zone = 'America/New_York', orgId = 'org-a') =>
      ok({ orgId, attendanceTimeContext: context(zone), displayTimezones })

    it('come with the company zone from the same body, in saved order, without another request', async () => {
      const send = vi.fn(async () => listed(['Europe/London', 'Asia/Kolkata']))
      const result = use(send, { expectedOrgId: () => 'org-a' })
      expect(result.displayTimezones.value).toEqual([])
      await settle()
      expect(result.zone.value).toBe('America/New_York')
      expect(result.displayTimezones.value).toEqual(['Europe/London', 'Asia/Kolkata'])
      expect(send.mock.calls).toEqual([['/api/attendance/rules/me', { omitHeaders: ATTENDANCE_RULES_ME_OMIT_HEADERS }]])
    })

    it('are empty when the body has no such key, and the read is the same', async () => {
      const send = vi.fn(async () => ok({ orgId: 'org-a', attendanceTimeContext: context('America/New_York') }))
      const result = use(send, { expectedOrgId: () => 'org-a' })
      await settle()
      expect(result.state.value).toBe('ready')
      expect(result.displayTimezones.value).toEqual([])
      expect(send.mock.calls).toEqual([['/api/attendance/rules/me', { omitHeaders: ATTENDANCE_RULES_ME_OMIT_HEADERS }]])
    })

    it.each([
      ['another organization answered', () => listed(['Europe/London'], 'America/New_York', 'org-b'), 'unavailable'],
      ['the read is refused', () => fail(403), 'unavailable'],
      ['the company zone is not set', () => listed(['Europe/London'], 'UTC'), 'unset'],
      ['the context cannot be read', () => ok({ orgId: 'org-a', attendanceTimeContext: null, displayTimezones: ['Europe/London'] }), 'unavailable'],
    ])('are empty when %s', async (_name, answer, state) => {
      const result = use(vi.fn(async () => answer()), { expectedOrgId: () => 'org-a' })
      await settle()
      expect(result.state.value).toBe(state)
      expect(result.displayTimezones.value).toEqual([])
    })

    it('are cleared at the start of a refresh, with the company zone', async () => {
      const send = vi.fn().mockResolvedValueOnce(listed(['Europe/London'])).mockReturnValueOnce(new Promise<Response>(() => {}))
      const result = use(send)
      await settle()
      expect(result.displayTimezones.value).toEqual(['Europe/London'])
      void result.refresh()
      expect(result.state.value).toBe('loading')
      expect(result.zone.value).toBeNull()
      expect(result.displayTimezones.value).toEqual([])
    })

    it('appear after a retry of a failed read', async () => {
      const send = vi.fn().mockResolvedValueOnce(fail(503)).mockResolvedValueOnce(listed(['Asia/Kolkata']))
      const result = use(send)
      await settle()
      expect(result.displayTimezones.value).toEqual([])
      result.retryIfUnavailable()
      await settle()
      expect(result.displayTimezones.value).toEqual(['Asia/Kolkata'])
    })
  })

  it('drops a stale answer when the expected organization changes mid-read', async () => {
    const org = ref('org-a')
    let release: (() => void) | null = null
    const send = vi.fn(async () => {
      const asked = org.value
      if (!release) await new Promise<void>(resolve => { release = resolve })
      return ok({ orgId: asked, attendanceTimeContext: context(asked === 'org-b' ? 'Asia/Tokyo' : 'Asia/Shanghai') })
    })
    const result = use(send, { expectedOrgId: () => org.value })
    await settle()
    org.value = 'org-b'
    await settle()
    release!()
    await settle()
    expect(result.zone.value).toBe('Asia/Tokyo')
    expect(result.serverOrgId.value).toBe('org-b')
  })

  it('drops the answer when the session is no longer current', async () => {
    let currentSession = true
    const send = vi.fn(async () => {
      currentSession = false
      return ok({ orgId: 'org-a', attendanceTimeContext: context('Asia/Shanghai') })
    })
    const result = use(send, { isCurrent: () => currentSession })
    await settle()
    expect(result.zone.value).toBeNull()
    expect(result.state.value).toBe('loading')
  })
})
