import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const plugin = require('../../../../plugins/plugin-attendance/index.cjs')
const { resolveWorkContext, buildWorkContextPrefetch } = plugin.__attendanceRuleContextForTests
const { resolveEffectiveCalendar } = plugin.__attendanceReportFieldCatalogForTests
const { HttpError } = plugin.__attendanceW4c2LegacyAttributionForTests

const orgId = 'fixture-org'
const day = '2026-02-02'
const row = { id: 'fixture-rule', org_id: orgId, timezone: 'Europe/Paris', working_days: [1] }
const sharedRow = { ...row, id: 'shared-rule', org_id: 'default', timezone: 'Asia/Tokyo' }
const supplied = { timezone: 'Europe/Paris', workingDays: [1] }

function database(own: typeof row | Error | null, shared: typeof row | null = sharedRow) {
  return { query: vi.fn(async (sql: string, binds: unknown[]) => {
    if (!sql.includes('FROM attendance_rules')) return []
    if (own instanceof Error) throw own
    const rule = binds[0] === 'default' ? shared : own
    return rule ? [rule] : []
  }) }
}

type Db = ReturnType<typeof database>
type Input = { enforceSessionOrg?: unknown; defaultRule?: typeof supplied | null }

const helpers = {
  work: async (db: Db, options: Input) => (await resolveWorkContext({
    db, orgId, workDate: day, holidayPrefetched: true, calendarOverrides: [], ...options,
  })).rule.timezone,
  prefetch: async (db: Db, options: Input) => (await buildWorkContextPrefetch(db, { orgId, ...options })).defaultRule.timezone,
  calendar: async (db: Db, options: Input) => (await resolveEffectiveCalendar(db, {
    orgId, orgOnly: true, from: day, to: day, ...options,
  })).timezone,
}

describe.each(Object.entries(helpers))('AOI-8 %s helper', (_name, resolve) => {
  it('treats omitted and null rules as a strict HttpError after one own-org read', async () => {
    for (const options of [{ enforceSessionOrg: true }, { enforceSessionOrg: true, defaultRule: null }]) {
      const db = database(null)
      const read = resolve(db, options)
      await expect(read).rejects.toBeInstanceOf(HttpError)
      await expect(read).rejects.toMatchObject({ status: 422, code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED' })
      expect(db.query.mock.calls.filter(([sql]) => sql.includes('FROM attendance_rules')).map(([, binds]) => binds)).toEqual([[orgId]])
    }
  })

  it('reads its own stored rule even without a valid posture', async () => {
    const db = database(row)
    await expect(resolve(db, { enforceSessionOrg: null })).resolves.toBe(row.timezone)
    expect(db.query.mock.calls.filter(([sql]) => sql.includes('FROM attendance_rules')).map(([, binds]) => binds)).toEqual([[orgId]])
  })

  it.each([undefined, null, 'false', 0])('rejects a non-boolean posture (%s) before considering a shared rule', async enforceSessionOrg => {
    const db = database(null)
    const result = resolve(db, { enforceSessionOrg })
    await expect(result).rejects.toBeInstanceOf(TypeError)
    await expect(result).rejects.toThrow('explicit boolean enforceSessionOrg')
    expect(db.query.mock.calls.filter(([sql]) => sql.includes('FROM attendance_rules')).map(([, binds]) => binds)).toEqual([[orgId]])
  })

  it.each([false, true])('keeps the missing-table fallback and propagates other SQL errors (enforce=%s)', async enforceSessionOrg => {
    const missingTable = Object.assign(new Error('fixture schema'), { code: '42P01' })
    await expect(resolve(database(missingTable), { enforceSessionOrg })).resolves.toBe('UTC')
    const unavailable = Object.assign(new Error('fixture failure'), { code: '08006' })
    await expect(resolve(database(unavailable), { enforceSessionOrg })).rejects.toBe(unavailable)
  })

  it('borrows the stored shared rule with enforcement off', async () => {
    await expect(resolve(database(null), { enforceSessionOrg: false })).resolves.toBe(sharedRow.timezone)
  })
})

it.each(['work', 'prefetch'] as const)('reuses a supplied rule in the %s helper', async helper => {
  const db = database(null)
  await expect(helpers[helper](db, { enforceSessionOrg: true, defaultRule: supplied })).resolves.toBe(supplied.timezone)
  expect(db.query.mock.calls.filter(([sql]) => sql.includes('FROM attendance_rules'))).toEqual([])
})

// The pre-AOI-8 reader issued these two distinct statements, including whitespace.
it('preserves the legacy borrow query bytes, bind order, and complete mapped row', async () => {
  const db = database(null)
  const result = await buildWorkContextPrefetch(db, { orgId, enforceSessionOrg: false })
  expect(db.query.mock.calls).toEqual([
    [`SELECT id, name, timezone, work_start_time, work_end_time, late_grace_minutes,
              early_grace_minutes, severe_late_threshold_minutes, absence_late_threshold_minutes, rounding_minutes, working_days, is_default, org_id
       FROM attendance_rules
       WHERE is_default = true AND org_id = $1
       ORDER BY created_at DESC
       LIMIT 1`, [orgId]],
    [`SELECT id, name, timezone, work_start_time, work_end_time, late_grace_minutes,
                early_grace_minutes, severe_late_threshold_minutes, absence_late_threshold_minutes, rounding_minutes, working_days, is_default, org_id
         FROM attendance_rules
         WHERE is_default = true AND org_id = $1
         ORDER BY created_at DESC
         LIMIT 1`, ['default']],
  ])
  expect(result.defaultRule).toEqual(plugin.__attendanceReportFieldCatalogForTests.mapRuleRow(sharedRow))
  const fallback = await buildWorkContextPrefetch(database(null, null), { orgId, enforceSessionOrg: false })
  expect(fallback.defaultRule).toMatchObject({ orgId, timezone: 'UTC' })
  expect(fallback.defaultRule).not.toHaveProperty('id')
})

it('ignores a supplied calendar rule in both postures', async () => {
  await expect(helpers.calendar(database(null), { enforceSessionOrg: false, defaultRule: supplied })).resolves.toBe(sharedRow.timezone)
  await expect(helpers.calendar(database(null), { enforceSessionOrg: true, defaultRule: supplied }))
    .rejects.toMatchObject({ status: 422, code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED' })
})
