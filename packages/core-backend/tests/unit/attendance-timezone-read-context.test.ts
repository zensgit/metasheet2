import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
const require = createRequire(import.meta.url)
const { createAttendanceTimezoneReadContext } = require('../../../../plugins/plugin-attendance/lib/attendance-timezone-read-context.cjs')
const {
  ATTENDANCE_TIMEZONE_CITY_LABELS_ZH,
  ATTENDANCE_TIMEZONE_EXPORT_COLUMNS,
  withTimezoneExportColumns,
} = require('../../../../plugins/plugin-attendance/lib/attendance-timezone-export-columns.cjs')
const { parseImportAbsoluteDate } = require('../../../../plugins/plugin-attendance/lib/attendance-import-calendar.cjs')
const {
  getAttendanceRecordReportFieldValue,
  buildAttendanceImportMultiPunchMeta,
} = require('../../../../plugins/plugin-attendance/index.cjs').__attendanceReportFieldCatalogForTests
class HttpError extends Error {
  constructor(public status: number, public code: string) { super(code) }
}
const base = { timezone: 'UTC', source: 'system_default', mode: 'default_only', policyVersion: 0, referenceId: 'rule', version: 1 }
const at = new Date('2026-10-12T23:30:00Z')
// CJS injection surface uses dynamic database rows, while each assertion below
// checks the exact public DTO or typed failure.
function fixture(select = (date: string) => ({ ...base, targetWorkDate: date })) {
  const optional = vi.fn(async (_sql: string, _args: unknown[]) => [] as Record<string, unknown>[])
  const load = vi.fn(async (input: { workDate: string }) => select(input.workDate))
  const query = vi.fn(async (sql: string, args: unknown[]) => {
    if (sql.includes('FROM users')) return (args[1] as string[]).map(id => ({ id }))
    return optional(sql, args)
  })
  const readTargetTimezoneContext = vi.fn(async (_trx: unknown, input: { orgId: string, userId: string, workDate: string }) => ({
    timezone: 'UTC', contextFingerprint: 'a'.repeat(64), frozen: false, provenance: base,
    isWorkingDay: true, rule: {}, orgId: input.orgId, userId: input.userId, workDate: input.workDate,
  }))
  const readTargetTimezoneContexts = vi.fn(async (trx: unknown, input: { orgId: string, userId: string, workDates: string[] }) =>
    new Map(await Promise.all(input.workDates.map(async workDate => [workDate,
      await readTargetTimezoneContext(trx, { orgId: input.orgId, userId: input.userId, workDate })] as const))))
  const runtime = { loaderFor: () => load, readTargetTimezoneContext, readTargetTimezoneContexts,
    uniqueWallInstant: (date: string, _time: string, zone: string) => new Date(date + (zone === 'Asia/Tokyo' ? 'T00:00:00+09:00' : 'T00:00:00Z')),
  }
  const acquireLocks = vi.fn(async () => {})
  const reader = createAttendanceTimezoneReadContext({ runtime: () => runtime, acquireLocks, HttpError,
    settingsKey: 'attendance.settings', normalizeSettings: (value: unknown) => value,
    validateIanaTimezone: (zone: string) => {
      if (!zone || zone !== zone.trim() || /^[+-]/.test(zone)) throw new Error('zone')
      new Intl.DateTimeFormat('en', { timeZone: zone }); return zone
    },
  })
  return { reader, query, trx: { query }, load, optional, readTargetTimezoneContext, readTargetTimezoneContexts, acquireLocks }
}
describe('attendance readonly timezone context', () => {
  it('reads fresh settings in the supplied transaction without a cache or schema fallback', async () => {
    const f = fixture()
    const value = { calendarPolicy: { overrides: [{ id: 'synthetic' }] } }
    f.optional.mockResolvedValueOnce([{ value: JSON.stringify(value) }])
    expect(await f.reader.readCalendarSettings(f.trx)).toEqual(value)
    expect(f.optional).toHaveBeenCalledWith('SELECT value FROM system_configs WHERE key=$1', ['attendance.settings'])
    f.optional.mockResolvedValueOnce([])
    expect(await f.reader.readCalendarSettings(f.trx)).toEqual({})
  })
  it.each([null, 'invalid-json', '[]', 'null'])('rejects malformed stored settings without fallback (%s)', async value => {
    const f = fixture()
    f.optional.mockResolvedValueOnce([{ value }])
    await expect(f.reader.readCalendarSettings(f.trx)).rejects.toMatchObject({
      status: 503, code: 'ATTENDANCE_TIMEZONE_SETTINGS_SOURCE_INVALID',
    })
  })
  it('propagates settings read failure as a values-free unavailable error', async () => {
    const f = fixture()
    f.optional.mockRejectedValueOnce(new Error('private database detail'))
    await expect(f.reader.readCalendarSettings(f.trx)).rejects.toMatchObject({
      status: 503, code: 'ATTENDANCE_TIMEZONE_SOURCE_UNAVAILABLE', message: 'ATTENDANCE_TIMEZONE_SOURCE_UNAVAILABLE',
    })
  })
  it('OFF resolves the actual local date without touching optional sources', async () => {
    const f = fixture(date => ({ ...base, timezone: 'Asia/Tokyo', targetWorkDate: date }))
    expect(await f.reader.readCurrentTimezoneContext(f.trx, { orgId: 'org', userId: 'user', occurredAt: at })).toEqual({
      resolvedForInstant: at.toISOString(), effectiveTimezone: 'Asia/Tokyo', timezoneSource: 'system_default',
      mode: 'default_only', policyVersion: 0, referenceId: 'rule', version: 1,
      currentLocalDate: '2026-10-13', nextEffectiveBoundary: null,
    })
    expect(f.optional).not.toHaveBeenCalled()
    expect(f.load).toHaveBeenCalledTimes(5)
    expect(f.acquireLocks).toHaveBeenCalledWith(f.trx, { orgId: 'org', userId: 'user', mode: 'shared' })
  })
  it('rejects two local DATE fixed points rather than choosing by order', async () => {
    const f = fixture(date => ({ ...base, targetWorkDate: date,
      timezone: date === '2026-10-13' ? 'Asia/Tokyo' : 'UTC' }))
    await expect(f.reader.readCurrentTimezoneContext(f.trx, { orgId: 'org', userId: 'user', occurredAt: at }))
      .rejects.toMatchObject({ status: 409, code: 'ATTENDANCE_TIMEZONE_CURRENT_CONTEXT_CONFLICT' })
  })
  it('rejects no self-consistent local DATE', async () => {
    const f = fixture(date => ({ ...base, targetWorkDate: date,
      timezone: date === '2026-10-12' ? 'Asia/Tokyo' : 'UTC' }))
    await expect(f.reader.readCurrentTimezoneContext(f.trx, { orgId: 'org', userId: 'user', occurredAt: at }))
      .rejects.toMatchObject({ status: 409, code: 'ATTENDANCE_TIMEZONE_CURRENT_CONTEXT_CONFLICT' })
  })
  it('takes the earliest actual UTC interval boundary, including an end', async () => {
    const f = fixture(date => ({ ...base, mode: 'multi_timezone', policyVersion: 2, targetWorkDate: date }))
    f.optional.mockImplementation(async sql => sql.includes('attendance_employee_timezone_overrides')
      ? [{ starts_at: new Date('2026-10-12T00:00:00Z'), ends_at: new Date('2026-10-13T00:00:00Z'), timezone: 'UTC' },
        { starts_at: new Date('2026-10-13T01:00:00Z'), ends_at: null, timezone: 'Asia/Tokyo' }]
      : sql.includes('attendance_rules') ? [{ timezone: 'UTC' }] : [])
    expect((await f.reader.readCurrentTimezoneContext(f.trx, { orgId: 'org', userId: 'user', occurredAt: at })).nextEffectiveBoundary)
      .toBe('2026-10-13T00:00:00.000Z')
  })
  it('converts a governed membership DATE boundary with the IANA server resolver', async () => {
    const f = fixture(date => ({ ...base, timezone: 'Asia/Tokyo', mode: 'multi_timezone', policyVersion: 2, targetWorkDate: date }))
    f.optional.mockImplementation(async sql => sql.includes('attendance_rules') ? [{ timezone: 'Asia/Tokyo' }]
      : sql.includes('attendance_calculation_group_memberships')
        ? [{ effective_from: '2026-10-14', effective_to: null, timezone: 'Asia/Tokyo' }] : [])
    expect((await f.reader.readCurrentTimezoneContext(f.trx, { orgId: 'org', userId: 'user', occurredAt: at })).nextEffectiveBoundary)
      .toBe('2026-10-13T15:00:00.000Z')
  })
  it('propagates optional source failure without falling back', async () => {
    const f = fixture(date => ({ ...base, mode: 'multi_timezone', targetWorkDate: date }))
    f.optional.mockRejectedValue(new Error('sensitive database value'))
    await expect(f.reader.readCurrentTimezoneContext(f.trx, { orgId: 'org', userId: 'user', occurredAt: at }))
      .rejects.toMatchObject({ status: 503, message: 'ATTENDANCE_TIMEZONE_SOURCE_UNAVAILABLE' })
  })
  it.each(['actor', 'subject'])('requires actual active %s membership', async who => {
    const f = fixture()
    f.query.mockImplementation(async () => [{ id: who === 'actor' ? 'subject' : 'actor' }])
    await expect(f.reader.readCurrentTimezoneContext(f.trx, { orgId: 'org', actorId: 'actor', userId: 'subject', occurredAt: at }))
      .rejects.toMatchObject({ status: 403, code: 'ATTENDANCE_TIMEZONE_MEMBER_REQUIRED' })
    expect(f.load).not.toHaveBeenCalled()
  })
  it('uses one batch target reader for all unique requested calendar dates in the same transaction', async () => {
    const f = fixture()
    const result = await f.reader.readCalendarContexts(f.trx, { orgId: 'org', userId: 'user',
      workDates: ['2026-10-13', '2026-10-12', '2026-10-13'] })
    expect([...result.keys()]).toEqual(['2026-10-12', '2026-10-13'])
    expect(f.readTargetTimezoneContexts).toHaveBeenCalledTimes(1)
    expect(f.readTargetTimezoneContexts).toHaveBeenCalledWith(f.trx, {
      orgId: 'org', userId: 'user', workDates: ['2026-10-12', '2026-10-13'],
    })
  })
  it('reads legacy history from its stored zone without current-policy reads', async () => {
    const f = fixture()
    const result = await f.reader.readStoredContexts(f.trx, { orgId: 'org', userId: 'user',
      records: [{ work_date: '2026-10-12', timezone: 'America/New_York' }] })
    expect(result.get('2026-10-12')).toEqual({
      effectiveTimezone: 'America/New_York', timezoneSource: 'legacy_record', mode: null,
      policyVersion: null, contextFingerprint: null, frozen: true, targetWorkDate: '2026-10-12',
    })
    expect(f.load).not.toHaveBeenCalled()
    expect(f.readTargetTimezoneContexts).not.toHaveBeenCalled()
  })
  it('batch-prefetches legacy calendar rows and never reinterprets them with the current target reader', async () => {
    const f = fixture()
    f.optional.mockImplementation(async sql => sql.includes('FROM attendance_current_records')
      ? [{ work_date: '2026-10-12', timezone: 'America/New_York', is_workday: true }] : [])
    const result = await f.reader.readCalendarContexts(f.trx, { orgId: 'org', userId: 'user', workDates: ['2026-10-12'] })
    expect(result.get('2026-10-12').attendanceTimeContext).toMatchObject({
      effectiveTimezone: 'America/New_York', timezoneSource: 'legacy_record', frozen: true, contextFingerprint: null,
    })
    expect(f.readTargetTimezoneContexts).not.toHaveBeenCalled()
    expect(f.load).not.toHaveBeenCalled()
  })
  it('rejects impossible target dates before source queries', async () => {
    const f = fixture()
    await expect(f.reader.readCalendarContexts(f.trx, { orgId: 'org', userId: 'user', workDates: ['2026-99-99'] }))
      .rejects.toMatchObject({ status: 422, code: 'ATTENDANCE_TIMEZONE_INVALID_WORK_DATE' })
    expect(f.optional).not.toHaveBeenCalled()
  })
  it('rejects corrupted companion fingerprints instead of inventing legacy provenance', async () => {
    const f = fixture()
    f.optional.mockResolvedValue([{
      record_id: 'record', work_date: '2026-10-12', timezone: 'UTC', context_fingerprint: 'b'.repeat(64),
      original_freeze_snapshot: {},
      original_freeze_fingerprint: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
      frame_snapshot: { identity: {}, fingerprint: 'b'.repeat(64), timezone: 'UTC', orgId: 'org', userId: 'user', workDate: '2026-10-12' },
    }])
    await expect(f.reader.readStoredContexts(f.trx, { orgId: 'org', userId: 'user',
      records: [{ id: 'record', work_date: '2026-10-12', timezone: 'UTC' }] }))
      .rejects.toMatchObject({ status: 409, code: 'ATTENDANCE_TIMEZONE_STORED_CONTEXT_INVALID' })
  })
  it('unions mandatory export identity columns with all custom columns', () => {
    const fields = [{ code: 'custom', name: 'Custom' }, { code: 'attendance_timezone', name: 'Zone' }]
    const out = withTimezoneExportColumns(fields)
    expect(out.map((field: { code: string }) => field.code)).toEqual([
      'custom', 'attendance_timezone', 'work_date', 'punch_in_1', 'punch_out_1', 'attendance_timezone_source',
    ])
    expect(fields).toHaveLength(2)
  })
  it('retains configured collisions under unique keys while reserving stored identity columns', () => {
    const fields = [
      { code: 'attendance_timezone', formulaEnabled: true, formulaExpression: '"configured"' },
      { code: 'configured_attendance_timezone', formulaEnabled: true },
      { code: 'label', exportKey: 'attendance_timezone_source' },
    ]
    const out = withTimezoneExportColumns(fields)
    expect(out.slice(0, 3)).toEqual([
      { ...fields[0], exportKey: 'configured_attendance_timezone_2' }, fields[1],
      { ...fields[2], exportKey: 'configured_attendance_timezone_source' },
    ])
    for (const code of ['work_date', 'punch_in_1', 'punch_out_1', 'attendance_timezone', 'attendance_timezone_source']) {
      expect(out.filter((field: { code: string, exportKey?: string }) => (field.exportKey || field.code) === code))
        .toEqual([{ code, exportKey: code, name: expect.any(String) }])
    }
    expect(fields[0]).not.toHaveProperty('exportKey')
  })

  function timezoneLabel(row: Record<string, unknown>) {
    return getAttendanceRecordReportFieldValue(row, 'attendance_timezone')
  }

  it('prints the Chinese place, an offset-only universal id, or the raw id', () => {
    const punches = { work_date: '2026-06-15', first_in_at: '2026-06-15T03:00:00Z', last_out_at: '2026-06-15T10:00:00Z' }
    expect(timezoneLabel({ ...punches, timezone: 'Asia/Bangkok' })).toBe('+07:00 · 曼谷')
    expect(timezoneLabel({ ...punches, timezone: 'Asia/Shanghai' })).toBe('+08:00 · 北京')
    expect(timezoneLabel({ ...punches, timezone: 'UTC' })).toBe('+00:00')
    expect(timezoneLabel({ ...punches, timezone: 'Etc/UTC' })).toBe('+00:00')
    expect(timezoneLabel({ ...punches, timezone: 'Etc/GMT+7' })).toBe('-07:00')
    expect(timezoneLabel({ ...punches, timezone: 'Etc/GMT0' })).toBe('+00:00')
    expect(timezoneLabel({ ...punches, timezone: 'Zulu' })).toBe('+00:00')
    expect(timezoneLabel({
      timezone: 'America/St_Johns', work_date: '2026-01-15',
      first_in_at: '2026-01-15T15:00:00Z', last_out_at: '2026-01-15T23:00:00Z',
    })).toBe('-03:30 · America/St_Johns')
    expect(timezoneLabel({ ...punches, timezone: '' })).toBeNull()
    expect(timezoneLabel({ ...punches, timezone: 'Not/AZone' })).toBeNull()
    expect(timezoneLabel({ ...punches, timezone: 'Factory' })).toBeNull()
    expect(timezoneLabel({ ...punches, timezone: 'Not/AZone' })).not.toBe('+00:00')
  })

  it('shows both New York offsets when the punches straddle the 2026-11-01 fallback', () => {
    const on = (first: string | null, last: string | null) => timezoneLabel({
      timezone: 'America/New_York', work_date: '2026-11-01', first_in_at: first, last_out_at: last,
    })
    expect(on('2026-11-01T05:30:00Z', '2026-11-01T06:30:00Z')).toBe('-04:00→-05:00 · 纽约')
    expect(on('2026-11-01T03:00:00Z', '2026-11-01T12:00:00Z')).toBe('-04:00→-05:00 · 纽约')
    expect(on('2026-11-01T14:00:00Z', '2026-11-01T23:00:00Z')).toBe('-05:00 · 纽约')
    expect(on('2026-11-01T05:30:00Z', null)).toBe('-04:00 · 纽约')
  })

  it('uses the offset at local noon when the row has no punch', () => {
    expect(timezoneLabel({ timezone: 'America/New_York', work_date: '2026-11-01' })).toBe('-05:00 · 纽约')
    expect(timezoneLabel({ timezone: 'Pacific/Tongatapu', work_date: '2002-01-26' })).toBe('+14:00 · Pacific/Tongatapu')
  })

  describe('segment punches in the export timezone label', () => {
    const nyNight = {
      work_date: '2026-10-31',
      timezone: 'America/New_York',
      first_in_at: '2026-11-01T02:00:00.000Z',
      last_out_at: '2026-11-01T05:00:00.000Z',
    }
    const cell = (row: Record<string, unknown>, fieldCode: string) => getAttendanceRecordReportFieldValue(row, fieldCode)

    it('covers every punch cell on a New York night shift that crosses the fallback', () => {
      const row = {
        ...nyNight,
        meta: { clockIn2: '2026-11-01T07:00:00.000Z', clockOut2: '2026-11-01T11:00:00.000Z' },
      }
      expect(cell(row, 'punch_in_1')).toBe('2026-10-31T22:00:00-04:00')
      expect(cell(row, 'punch_out_1')).toBe('2026-11-01T01:00:00-04:00')
      expect(cell(row, 'punch_in_2')).toBe('2026-11-01T02:00:00-05:00')
      expect(cell(row, 'punch_out_2')).toBe('2026-11-01T06:00:00-05:00')
      expect(cell(row, 'attendance_timezone')).toBe('-04:00→-05:00 · 纽约')
    })

    it('builds the later New York segments with the real import meta helper', () => {
      const source: Record<string, string> = {
        '上班2打卡时间': '2026-11-01T02:00:00-05:00',
        '下班2打卡时间': '2026-11-01T06:00:00-05:00',
      }
      const meta = buildAttendanceImportMultiPunchMeta({
        valueFor: (key: string) => source[key],
        workDate: '2026-10-31',
        timezone: 'America/New_York',
      })
      expect(meta.clockIn2).toBe('2026-11-01T07:00:00.000Z')
      expect(cell({
        ...nyNight,
        first_in_at: new Date('2026-11-01T02:00:00.000Z'),
        last_out_at: new Date('2026-11-01T05:00:00.000Z'),
        meta,
      }, 'attendance_timezone')).toBe('-04:00→-05:00 · 纽约')
    })

    it('covers a New York spring-forward shift that starts before the gap', () => {
      const row = {
        work_date: '2026-03-07',
        timezone: 'America/New_York',
        first_in_at: '2026-03-08T03:00:00.000Z',
        last_out_at: '2026-03-08T06:30:00.000Z',
        meta: { clockIn2: '2026-03-08T07:30:00.000Z', clockOut2: '2026-03-08T10:00:00.000Z' },
      }
      expect(cell(row, 'punch_in_2')).toBe('2026-03-08T03:30:00-04:00')
      expect(cell(row, 'attendance_timezone')).toBe('-05:00→-04:00 · 纽约')
    })

    it('covers a Berlin fallback that the later punches cross', () => {
      const row = {
        work_date: '2026-10-24',
        timezone: 'Europe/Berlin',
        first_in_at: '2026-10-24T20:00:00.000Z',
        last_out_at: '2026-10-25T00:30:00.000Z',
        meta: { clockIn2: '2026-10-25T01:45:00.000Z', clockOut2: '2026-10-25T05:00:00.000Z' },
      }
      expect(cell(row, 'attendance_timezone')).toBe('+02:00→+01:00 · 柏林')
    })

    it('reads snake_case and Chinese segment aliases into the timezone label', () => {
      const snake = { ...nyNight, meta: { clock_out_2: '2026-11-01T11:00:00.000Z' } }
      expect(cell(snake, 'punch_out_2')).toBe('2026-11-01T06:00:00-05:00')
      expect(cell(snake, 'attendance_timezone')).toBe('-04:00→-05:00 · 纽约')
      const chinese = { ...nyNight, meta: { '下班3打卡时间': '2026-11-01T11:00:00.000Z' } }
      expect(cell(chinese, 'punch_out_3')).toBe('2026-11-01T06:00:00-05:00')
      expect(cell(chinese, 'attendance_timezone')).toBe('-04:00→-05:00 · 纽约')
    })

    it('uses a later segment when the first segment is empty instead of local noon', () => {
      const row = {
        work_date: '2026-11-01',
        timezone: 'America/New_York',
        first_in_at: null,
        last_out_at: null,
        meta: { clockIn2: '2026-11-01T05:30:00.000Z' },
      }
      expect(cell(row, 'punch_in_2')).toBe('2026-11-01T01:30:00-04:00')
      expect(cell(row, 'attendance_timezone')).toBe('-04:00 · 纽约')
    })

    it('sorts out-of-order punches before printing the offset arrow', () => {
      expect(cell({
        work_date: '2026-11-01',
        timezone: 'America/New_York',
        first_in_at: '2026-11-01T06:30:00.000Z',
        last_out_at: '2026-11-01T05:30:00.000Z',
      }, 'attendance_timezone')).toBe('-04:00→-05:00 · 纽约')
    })

    it('drops falsy segment punches so they do not invent an arrow', () => {
      const row = { ...nyNight, meta: { clockIn2: 0, clockOut2: false } }
      expect(cell(row, 'punch_in_2')).toBe('')
      expect(cell(row, 'punch_out_2')).toBe('')
      expect(cell(row, 'attendance_timezone')).toBe('-04:00 · 纽约')
    })

    it('keeps an unparsed clock string in the cell and out of the offset', () => {
      const row = { ...nyNight, meta: { clockIn2: '09:00', clockOut2: '', clockIn3: null } }
      expect(cell(row, 'punch_in_2')).toBe('09:00')
      expect(cell(row, 'attendance_timezone')).toBe('-04:00 · 纽约')
    })

    it('uses a clock-out-only punch instead of local noon', () => {
      expect(cell({
        work_date: '2026-11-01',
        timezone: 'America/New_York',
        first_in_at: null,
        last_out_at: '2026-11-01T05:30:00.000Z',
      }, 'attendance_timezone')).toBe('-04:00 · 纽约')
    })
  })

  it('never prints UTC or GMT in a place label, export key, or Chinese header', () => {
    const zones = [
      ...Object.keys(ATTENDANCE_TIMEZONE_CITY_LABELS_ZH),
      'UTC', 'Etc/UTC', 'Etc/GMT', 'Etc/GMT0', 'Etc/GMT+7', 'Etc/GMT-14',
      'Zulu', 'UCT', 'Universal', 'Greenwich',
      'America/St_Johns', 'Pacific/Tongatapu', 'Australia/Lord_Howe',
    ]
    for (const timezone of zones) {
      const text = timezoneLabel({ timezone, work_date: '2026-01-15', first_in_at: '2026-01-15T12:00:00Z' })
      expect(text, timezone).toEqual(expect.any(String))
      expect(text, timezone).not.toMatch(/UTC|GMT/i)
    }
    for (const column of ATTENDANCE_TIMEZONE_EXPORT_COLUMNS) {
      expect(column.code).not.toMatch(/UTC|GMT/i)
      expect(column.name).not.toMatch(/UTC|GMT/i)
    }
  })

  it('translates the five timezone sources and passes an unknown value through', () => {
    const source = (timezone_source: string | null, overtime_only = false) =>
      getAttendanceRecordReportFieldValue({ timezone_source, overtime_only }, 'attendance_timezone_source')
    expect(source('system_default')).toBe('系统默认')
    expect(source('trip')).toBe('已批准出差')
    expect(source('employee_override')).toBe('员工配置')
    expect(source('calculation_group')).toBe('考勤组')
    expect(source('legacy_record')).toBe('历史记录（来源版本未知）')
    expect(source('future_policy')).toBe('future_policy')
    expect(source('system_default', true)).toBeNull()
  })

  it('copies the Chinese place table from the attendance UI in both directions', () => {
    const source = readFileSync(fileURLToPath(new URL(
      '../../../../apps/web/src/utils/timezoneCityLabels.ts', import.meta.url,
    )), 'utf8')
    const frontend: Record<string, string> = {}
    for (const match of source.matchAll(/^\s*'([^']+)':\s*'([^']+)',?\s*$/gm)) frontend[match[1]] = match[2]
    expect(Object.keys(frontend).length).toBeGreaterThan(0)
    expect(Object.keys(ATTENDANCE_TIMEZONE_CITY_LABELS_ZH).sort()).toEqual(Object.keys(frontend).sort())
    for (const key of Object.keys(frontend)) expect(ATTENDANCE_TIMEZONE_CITY_LABELS_ZH[key]).toBe(frontend[key])
    for (const key of Object.keys(ATTENDANCE_TIMEZONE_CITY_LABELS_ZH)) expect(frontend[key]).toBe(ATTENDANCE_TIMEZONE_CITY_LABELS_ZH[key])
  })

  it('keeps configured reserved columns once and appends a hidden one', () => {
    const configured = [
      { code: 'custom', name: '自定义' },
      { code: 'work_date', name: '日期' },
      { code: 'punch_in_1', name: '上班1打卡时间' },
      { code: 'punch_out_1', name: '下班1打卡时间' },
    ]
    const out = withTimezoneExportColumns(configured)
    for (const code of ['work_date', 'punch_in_1', 'punch_out_1']) {
      expect(out.filter((field: { code: string, exportKey?: string }) => (field.exportKey || field.code) === code)).toHaveLength(1)
    }
    const hidden = configured.filter(field => field.code !== 'punch_out_1')
    const restored = withTimezoneExportColumns(hidden)
    expect(restored.filter((field: { code: string, exportKey?: string }) => (field.exportKey || field.code) === 'punch_out_1')).toEqual([
      { code: 'punch_out_1', exportKey: 'punch_out_1', name: '下班1打卡时间' },
    ])
  })

  it('renames a formula on punch_in_1 and suffixes the record-value header', () => {
    const fields = [{ code: 'punch_in_1', name: '上班1打卡时间', formulaEnabled: true, formulaExpression: '"x"' }]
    const out = withTimezoneExportColumns(fields)
    expect(out[0]).toMatchObject({ code: 'punch_in_1', exportKey: 'configured_punch_in_1' })
    const appended = out.find((field: { exportKey?: string }) => field.exportKey === 'punch_in_1')
    expect(appended?.name).toBe('上班1打卡时间（记录值）')
    const headers = out.map((field: { name?: string, exportKey?: string, code: string }) => field.name || field.exportKey || field.code)
    expect(new Set(headers).size).toBe(headers.length)
    expect(fields[0]).not.toHaveProperty('exportKey')
  })

  it('round-trips an offset time cell through the import absolute-date parser', () => {
    const row = {
      timezone: 'Asia/Bangkok',
      work_date: '2026-12-14',
      first_in_at: '2026-12-14T02:00:00.000Z',
      last_out_at: '2026-12-14T11:05:00.000Z',
    }
    const cell = getAttendanceRecordReportFieldValue(row, 'punch_in_1')
    expect(cell).toBe('2026-12-14T09:00:00+07:00')
    const parsed = parseImportAbsoluteDate(cell)
    expect(parsed && parsed.toISOString()).toBe('2026-12-14T02:00:00.000Z')
    const outCell = getAttendanceRecordReportFieldValue(row, 'punch_out_1')
    expect(parseImportAbsoluteDate(outCell) && parseImportAbsoluteDate(outCell).toISOString()).toBe('2026-12-14T11:05:00.000Z')
  })

  it.each(['missing', 'wrong_subject', 'wrong_date'])('rejects %s batch results without a per-day fallback', async (kind) => {
    const f = fixture()
    const target = { orgId: 'org', userId: kind === 'wrong_subject' ? 'other' : 'user',
      workDate: kind === 'wrong_date' ? '2026-10-13' : '2026-10-12',
      timezone: 'UTC', contextFingerprint: 'a'.repeat(64), frozen: false, provenance: base,
      isWorkingDay: true, rule: {} }
    f.readTargetTimezoneContexts.mockResolvedValue(kind === 'missing' ? new Map() : new Map([['2026-10-12', target]]))
    await expect(f.reader.readCalendarContexts(f.trx, {
      orgId: 'org', userId: 'user', workDates: ['2026-10-12'],
    })).rejects.toMatchObject({ status: 503, code: 'ATTENDANCE_TIMEZONE_TARGET_BATCH_INVALID' })
    expect(f.readTargetTimezoneContext).not.toHaveBeenCalled()
  })

  it('never attaches a replacement active record companion to an earlier record row', async () => {
    const f = fixture()
    const fingerprint = '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a'
    f.optional.mockResolvedValue([{
      record_id: 'replacement', work_date: '2026-10-12', timezone: 'UTC',
      context_fingerprint: fingerprint, original_freeze_snapshot: {}, original_freeze_fingerprint: fingerprint,
      frame_snapshot: { identity: {}, fingerprint, orgId: 'org', userId: 'user',
        workDate: '2026-10-12', timezone: 'UTC', timezoneContext: base },
    }])
    await expect(f.reader.readStoredContexts(f.trx, { orgId: 'org', userId: 'user',
      records: [{ id: 'earlier', work_date: '2026-10-12', timezone: 'UTC' }] }))
      .rejects.toMatchObject({ status: 409, code: 'ATTENDANCE_TIMEZONE_STORED_CONTEXT_INVALID' })
    const result = await f.reader.readStoredContexts(f.trx, { orgId: 'org', userId: 'user',
      records: [{ id: 'replacement', work_date: '2026-10-12', timezone: 'UTC' }] })
    expect(result.get('2026-10-12').timezoneSource).toBe('system_default')
  })

})
