/**
 * Makeup-punch policy and report digest calculate in the company timezone: the timezone of the
 * organization's own default rule, or the business timezone when it is not set. Real plugin
 * functions; only the database is a fake that answers per organization.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const plugin = createRequire(import.meta.url)('../../../../plugins/plugin-attendance/index.cjs')
const makeup = plugin.__attendanceMakeupPunchPolicyForTests
const digest = plugin.__attendanceReportDigestForTests

const zones: Record<string, string | undefined> = {
  newYork: 'America/New_York', shanghai: 'Asia/Shanghai', notSet: 'UTC', noRule: undefined, default: 'America/New_York',
  invalid: 'Beijing',
}
const ruleRows = (sql: string, orgId: unknown) => sql.includes('FROM attendance_rules')
  ? (zones[String(orgId)] ? [{ timezone: zones[String(orgId)] }] : []) : null

beforeEach(() => {
  vi.stubEnv('ATTENDANCE_REPORT_DIGEST_ENABLED', 'true')
  vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', '')
  vi.useFakeTimers({ toFake: ['Date'] })
})
afterEach(() => {
  plugin.resetAttendanceSettingsCacheForTests()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('makeup-punch policy', () => {
  /** The refusal code of the two date checks, or `date accepted` when both let the date through. */
  async function check(orgId: string, now: string, workDate: string, days: number, stored?: string) {
    vi.setSystemTime(new Date(now))
    const policy = makeup.normalizeMakeupPunchPolicySetting({ enabled: true, timezone: stored, submitWindow: { days } })
    const trx = { query: async (sql: string, binds: unknown[]) => ruleRows(sql, binds[0]) ?? [] }
    try {
      await makeup.enforceMakeupPunchPolicy(trx, {
        policy, orgId, subjectUserId: 'u', requesterId: 'u', requestId: null, enforceSessionOrg: true,
        draft: { workDate, requestType: 'missed_check_in', reason: 'r', metadata: {} },
      })
    } catch (error) {
      const { code } = error as { code: string }
      // The next step reads attendance records through a host port that this suite does not install.
      if (code === 'W4_ACTIVE_CURRENT_PORT_UNAVAILABLE') return 'date accepted'
      if (code === 'MAKEUP_PUNCH_FUTURE_DATE_UNSUPPORTED') return 'future'
      if (code === 'MAKEUP_PUNCH_WINDOW_EXPIRED') return 'expired'
      throw error
    }
    throw new Error('EXPECTED_A_STOP')
  }

  it.each([
    // 13:00 in New York, and already the next day in Shanghai (02:00 in winter, 01:00 in summer).
    ['winter', '2026-01-14T18:00:00Z', '2026-01-13', '2026-01-14', '2026-01-15'],
    ['summer', '2026-07-14T17:00:00Z', '2026-07-13', '2026-07-14', '2026-07-15'],
  ])('uses the New York day in %s, whatever zone is stored in the settings', async (_season, now, yesterday, today, tomorrow) => {
    for (const stored of [undefined, 'Asia/Shanghai', 'America/New_York']) {
      expect(await check('newYork', now, tomorrow, 1, stored)).toBe('future')
      expect(await check('newYork', now, today, 0, stored)).toBe('date accepted')
      expect(await check('newYork', now, yesterday, 1, stored)).toBe('date accepted')
      expect(await check('newYork', now, yesterday, 0, stored)).toBe('expired')
    }
  })

  it.each(['shanghai', 'notSet', 'noRule', 'invalid'])('keeps the Shanghai day for the %s organization', async orgId => {
    // 02:00 on the 15th in Shanghai. The rule of the `default` organization (New York) is never borrowed.
    const now = '2026-01-14T18:00:00Z'
    expect(await check(orgId, now, '2026-01-16', 1, 'Asia/Shanghai')).toBe('future')
    expect(await check(orgId, now, '2026-01-15', 0, 'Asia/Shanghai')).toBe('date accepted')
    expect(await check(orgId, now, '2026-01-14', 1, 'Asia/Shanghai')).toBe('date accepted')
    expect(await check(orgId, now, '2026-01-13', 1, 'Asia/Shanghai')).toBe('expired')
  })

  it('follows the deployment business timezone when the company timezone is not set', async () => {
    vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', 'America/Los_Angeles')
    expect(await check('notSet', '2026-01-14T18:00:00Z', '2026-01-15', 1)).toBe('future')
  })

  it('does not go on in another zone when the zone cannot be read', async () => {
    const policy = makeup.normalizeMakeupPunchPolicySetting({ enabled: true })
    const trx = { query: vi.fn().mockRejectedValue(new Error('READ_FAILED')) }
    await expect(makeup.enforceMakeupPunchPolicy(trx, {
      policy, orgId: 'newYork', subjectUserId: 'u', requestId: null, enforceSessionOrg: true,
      draft: { workDate: '2026-01-14', requestType: 'missed_check_in', reason: 'r', metadata: {} },
    })).rejects.toThrow('READ_FAILED')
  })

  it('records the zone it was given in the snapshot, never one from the settings', () => {
    const policy = makeup.normalizeMakeupPunchPolicySetting({ enabled: true, timezone: 'Asia/Shanghai' })
    expect(policy).not.toHaveProperty('timezone')
    expect(makeup.buildMakeupPunchPolicySnapshot(policy, {
      matchedAnomalyTypes: ['late'], requestEvaluatedAt: new Date('2026-01-14T18:00:00Z'), timezone: 'America/New_York',
    })).toMatchObject({ version: 1, timezone: 'America/New_York' })
  })
})

describe('report digest', () => {
  type Sent = { at: string; period: string }
  type Cadence = { sendAt: string; weekday?: number; dayOfMonth?: number }

  /** Runs one tick per step for every organization; returns the rows created, keyed as the outbox is. */
  async function run(orgs: string[], from: string, to: string, cadences: Record<string, Cadence>, {
    stepMinutes = 60, stored = 'Asia/Shanghai' as string | undefined, failZoneReadsBefore = '',
  } = {}) {
    const sent = Object.fromEntries(orgs.map(org => [org, [] as Sent[]]))
    const keys = new Set<string>()
    const failures: string[] = []
    let now = new Date(from)
    plugin.resetAttendanceSettingsCacheForTests()
    const settings = { attendanceReportDigestPolicy: { enabled: true, timezone: stored,
      cadences: Object.fromEntries(Object.entries(cadences).map(([name, value]) => [name, { enabled: true, recipients: ['self'], ...value }])) } }
    const query = async (sql: string, binds: unknown[] = []) => {
      if (sql.includes('FROM system_configs')) return [{ value: JSON.stringify(settings) }]
      if (sql.includes('FROM attendance_rules') && now.toISOString() < failZoneReadsBefore) throw new Error('READ_FAILED')
      const rule = ruleRows(sql, binds[0])
      if (rule) return rule
      if (sql.startsWith('SELECT u.id')) return [{ id: 'u' }]
      if (sql.includes('INSERT INTO attendance_notification_deliveries')) {
        const key = String(binds[3])
        if (keys.has(key)) return []
        keys.add(key)
        sent[String(binds[0])].push({ at: now.toISOString().slice(0, 16), period: String(binds[2]).split(':').slice(3).join('..') })
        return [{ id: key }]
      }
      return []
    }
    const db = { query, transaction: (work: (trx: { query: typeof query }) => Promise<unknown>) => work({ query }) }
    for (; now <= new Date(to); now = new Date(now.getTime() + stepMinutes * 60_000)) {
      for (const orgId of orgs) {
        await digest.runAttendanceReportDigestOnce(db, { orgId, now, enforceSessionOrg: false })
          .catch((error: Error) => { failures.push(error.message) })
      }
    }
    return { sent, failures }
  }

  it.each([
    ['winter', '2026-01-14T12:00:00Z', '2026-01-15T11:59:00Z', '2026-01-14T23:30', '2026-01-13'],
    ['summer', '2026-07-14T12:00:00Z', '2026-07-15T11:59:00Z', '2026-07-14T22:30', '2026-07-13'],
  ])('sends the New York day at 18:30 New York time in %s', async (_season, from, to, at, period) => {
    for (const stored of [undefined, 'Asia/Shanghai']) {
      const { sent } = await run(['newYork'], from, to, { daily: { sendAt: '18:30' } }, { stepMinutes: 30, stored })
      expect(sent.newYork).toEqual([{ at, period }])
    }
  })

  it('uses the New York Monday and first of the month, not the Shanghai ones', async () => {
    const weekly = await run(['newYork'], '2026-12-27T00:00:00Z', '2026-12-29T00:00:00Z', { weekly: { weekday: 1, sendAt: '09:00' } })
    // Before: Sunday 27 December 20:00 in New York, with the week not over.
    expect(weekly.sent.newYork).toEqual([{ at: '2026-12-28T14:00', period: '2026-12-21..2026-12-27' }])
    const monthly = await run(['newYork'], '2026-12-31T00:00:00Z', '2027-01-02T00:00:00Z', { monthly: { dayOfMonth: 1, sendAt: '09:00' } })
    expect(monthly.sent.newYork).toEqual([{ at: '2027-01-01T14:00', period: '2026-12-01..2026-12-31' }])
  })

  it('gives each organization its own zone in the same ticks', async () => {
    const orgs = ['newYork', 'shanghai', 'notSet', 'noRule', 'invalid']
    const { sent, failures } = await run(orgs, '2026-01-14T06:00:00Z', '2026-01-15T05:00:00Z', { daily: { sendAt: '18:00' } })
    const shanghai = [{ at: '2026-01-14T10:00', period: '2026-01-13' }]
    expect(sent).toEqual({
      newYork: [{ at: '2026-01-14T23:00', period: '2026-01-13' }], shanghai, notSet: shanghai, noRule: shanghai, invalid: shanghai,
    })
    expect(failures).toEqual([])
  })

  it('sends once, and on the same day, when the send time falls in the skipped hour', async () => {
    // New York, 8 March 2026: 01:59 is followed by 03:00 (07:00Z).
    const { sent } = await run(['newYork'], '2026-03-08T05:00:00Z', '2026-03-09T06:50:00Z', { daily: { sendAt: '02:30' } }, { stepMinutes: 10 })
    expect(sent.newYork).toEqual([
      { at: '2026-03-08T07:00', period: '2026-03-07' }, { at: '2026-03-09T06:30', period: '2026-03-08' },
    ])
  })

  it('sends once when the send time falls in the repeated hour', async () => {
    // New York, 1 November 2026: 01:30 comes twice, at 05:30Z and at 06:30Z.
    const { sent } = await run(['newYork'], '2026-11-01T04:00:00Z', '2026-11-02T06:40:00Z', { daily: { sendAt: '01:30' } }, { stepMinutes: 10 })
    expect(sent.newYork).toEqual([
      { at: '2026-11-01T05:30', period: '2026-10-31' }, { at: '2026-11-02T06:30', period: '2026-11-01' },
    ])
  })

  it('sends nothing while the zone cannot be read, and the right period once it can', async () => {
    const { sent, failures } = await run(['newYork'], '2026-01-14T12:00:00Z', '2026-01-15T01:00:00Z',
      { daily: { sendAt: '08:00' } }, { failZoneReadsBefore: '2026-01-14T18:00:00.000Z' })
    expect(failures).toEqual(Array(6).fill('READ_FAILED'))
    expect(sent.newYork).toEqual([{ at: '2026-01-14T18:00', period: '2026-01-13' }])
  })
})

describe('published settings contract', () => {
  type Schema = { type?: string; minItems?: number; items?: Schema; properties?: Record<string, Schema> }
  const doc = JSON.parse(readFileSync(new URL('../../../openapi/dist/openapi.json', import.meta.url), 'utf8'))
  const lists = (schema: Schema, path: string): Array<[string, number | undefined]> => schema.type === 'array'
    ? [[path, schema.minItems]]
    : Object.entries(schema.properties ?? {}).flatMap(([name, child]) => lists(child, `${path}.${name}`))

  // The settings PUT answers 400 for an empty list; the round-trip cases of attendance-plugin.test.ts send one to each.
  it('does not offer an empty list that the settings PUT refuses', () => {
    const { attendanceReportDigestPolicy, makeupPunchPolicy } = doc.components.schemas.AttendanceSettings.properties
    expect([...lists(attendanceReportDigestPolicy, 'digest'), ...lists(makeupPunchPolicy, 'makeup')]).toEqual([
      ['digest.cadences.daily.recipients', 1], ['digest.cadences.weekly.recipients', 1], ['digest.cadences.monthly.recipients', 1],
      ['makeup.quota.countStatuses', 1], ['makeup.allowedAnomalyTypes', 1], ['makeup.allowedRequestTypes', 1],
    ])
  })
})
