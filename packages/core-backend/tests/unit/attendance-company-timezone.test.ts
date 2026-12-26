import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
// Live import across the package boundary: the web decides which stored rule counts as "not set".
// eslint-disable-next-line import/no-relative-packages
import { isAttendanceDefaultRulePlaceholderTimezone } from '../../../../apps/web/src/views/attendance/attendanceDefaultRuleSource'
import * as core from '../../src/attendance/company-timezone'
import * as business from '../../src/multitable/business-timezone'
import { isValidIanaTimeZone } from '../../src/multitable/automation-timezone'

const plugin = createRequire(import.meta.url)('../../../../plugins/plugin-attendance/lib/attendance-company-timezone.cjs')

const placeholders = [
  undefined, null, '', '  ', 'UTC', ' utc ', 'UCT', 'GMT', 'gmt0', 'GMT+0', 'GMT-0', 'Greenwich', 'Universal', 'Zulu',
  'Etc/UTC', 'Etc/GMT+5', 'etc/gmt-8',
]
const places = ['Asia/Shanghai', 'America/New_York', ' Europe/London ', 'Asia/Kolkata', 'Pacific/Kiritimati']
const rejected = ['Not/AZone', 'Mars/Phobos', 'Beijing']

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('company timezone: plugin, core and web agree', () => {
  it('names the same env key and the same deployment default', () => {
    expect(plugin.BUSINESS_TIMEZONE_ENV_KEY).toBe(business.BUSINESS_TIMEZONE_ENV_KEY)
    expect(plugin.DEFAULT_BUSINESS_TIMEZONE).toBe(business.DEFAULT_BUSINESS_TIMEZONE)
  })

  it.each([undefined, '', '   ', 'UTC', 'Etc/UTC', 'America/New_York', ' Asia/Tokyo ', 'Not/AZone'])(
    'resolves the business timezone alike for the env value %j', raw => {
      const env = { [business.BUSINESS_TIMEZONE_ENV_KEY]: raw }
      expect(plugin.resolveBusinessTimezone(isValidIanaTimeZone, env)).toBe(business.resolveMultitableBusinessTimezone(env))
    },
  )

  it('reads the business timezone from the process environment by default', () => {
    vi.stubEnv(business.BUSINESS_TIMEZONE_ENV_KEY, 'Asia/Tokyo')
    expect(plugin.resolveCompanyTimezone('UTC', isValidIanaTimeZone)).toBe('Asia/Tokyo')
  })

  it.each([...placeholders, ...places, ...rejected])('gives %j one meaning', stored => {
    const unset = placeholders.includes(stored as string)
    expect(isAttendanceDefaultRulePlaceholderTimezone(stored)).toBe(unset)
    expect(core.isCompanyTimezonePlaceholder(stored)).toBe(unset)
    expect(plugin.isCompanyTimezonePlaceholder(stored)).toBe(unset)
    const expected = places.includes(stored as string) ? String(stored).trim() : null
    expect(core.resolveCompanyTimezone(stored)).toBe(expected)
    const env = { [business.BUSINESS_TIMEZONE_ENV_KEY]: 'Asia/Tokyo' }
    expect(plugin.resolveCompanyTimezone(stored, isValidIanaTimeZone, env)).toBe(expected ?? 'Asia/Tokyo')
  })
})

describe('plugin company timezone read', () => {
  const rules: Record<string, string> = { default: 'America/New_York', london: 'Europe/London', utc: 'UTC' }
  const db = () => ({ query: vi.fn(async (_sql: string, binds: string[]) =>
    rules[binds[0]] ? [{ timezone: rules[binds[0]] }] : []) })

  it('reads only the default rule of the organization it was asked for', async () => {
    const world = db()
    expect(await plugin.loadCompanyTimezone(world, 'london', isValidIanaTimeZone)).toBe('Europe/London')
    expect(await plugin.loadCompanyTimezone(world, 'utc', isValidIanaTimeZone)).toBe('Asia/Shanghai')
    // No own rule: the business timezone, never the `default` organization's New York.
    expect(await plugin.loadCompanyTimezone(world, 'no-rule', isValidIanaTimeZone)).toBe('Asia/Shanghai')
    expect(world.query.mock.calls.map(([, binds]) => binds)).toEqual([['london'], ['utc'], ['no-rule']])
    for (const [sql] of world.query.mock.calls) expect(sql).toMatch(/org_id = \$1 AND is_default = true/)
  })

  it('throws on a missing organization and on a failed read instead of using another zone', async () => {
    const world = db()
    await expect(plugin.loadCompanyTimezone(world, ' ', isValidIanaTimeZone)).rejects.toThrow('requires an organization')
    expect(world.query).not.toHaveBeenCalled()
    const failing = { query: vi.fn().mockRejectedValue(new Error('READ_FAILED')) }
    await expect(plugin.loadCompanyTimezone(failing, 'london', isValidIanaTimeZone)).rejects.toThrow('READ_FAILED')
  })
})

describe('core company timezone read for all organizations', () => {
  it('keeps every organization with its own zone and leaves out the ones that have none', async () => {
    const query = vi.fn(async (_sql: string) => ({ rows: [
      { org_id: 'ny', timezone: ' America/New_York ' }, { org_id: 'sh', timezone: 'Asia/Shanghai' },
      { org_id: 'utc', timezone: 'UTC' }, { org_id: 'etc', timezone: 'Etc/GMT+5' }, { org_id: 'bad', timezone: 'Not/AZone' },
    ] }))
    expect([...await core.loadCompanyTimezones(query)]).toEqual([['ny', 'America/New_York'], ['sh', 'Asia/Shanghai']])
    expect(query).toHaveBeenCalledTimes(1)
    expect(query.mock.calls[0][0]).toContain('is_default = true')
  })

  it('gives an empty map, and does not throw, when the read fails', async () => {
    expect((await core.loadCompanyTimezones(async () => { throw new Error('READ_FAILED') })).size).toBe(0)
    expect((await core.loadCompanyTimezones(() => { throw new Error('POOL_CLOSED') })).size).toBe(0)
  })
})

describe('core company timezone read for an approval card', () => {
  it('returns the zone of the approval organization, and null when it is not set', async () => {
    for (const [rows, expected] of [
      [[{ timezone: 'America/New_York' }], 'America/New_York'], [[{ timezone: 'UTC' }], null], [[], null],
    ] as const) {
      const query = vi.fn(async () => ({ rows: [...rows] }))
      expect(await core.loadApprovalCompanyTimezone(query, 'instance-1')).toBe(expected)
      expect(query).toHaveBeenCalledTimes(1)
      expect(query).toHaveBeenCalledWith(expect.stringContaining('rule.org_id = approval.org_id'), ['instance-1'])
    }
  })

  it('gives null, and does not throw, when the read fails', async () => {
    expect(await core.loadApprovalCompanyTimezone(async () => { throw new Error('READ_FAILED') }, 'instance-1')).toBeNull()
    expect(await core.loadApprovalCompanyTimezone(() => { throw new Error('POOL_CLOSED') }, 'instance-1')).toBeNull()
  })

  it('stops waiting for a slow read after the time limit and ignores its later failure', async () => {
    vi.useFakeTimers()
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      let fail: (error: Error) => void = () => undefined
      const pending = core.loadApprovalCompanyTimezone(() => new Promise((_resolve, reject) => { fail = reject }), 'instance-1')
      const settled = vi.fn()
      void pending.then(settled)
      await vi.advanceTimersByTimeAsync(core.APPROVAL_COMPANY_TIMEZONE_TIMEOUT_MS - 1)
      expect(settled).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(await pending).toBeNull()
      fail(new Error('LATE'))
      vi.useRealTimers()
      await new Promise(resolve => setImmediate(resolve))
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('leaves no timer behind after a fast read', async () => {
    vi.useFakeTimers()
    await core.loadApprovalCompanyTimezone(async () => ({ rows: [] }), 'instance-1')
    expect(vi.getTimerCount()).toBe(0)
  })
})
