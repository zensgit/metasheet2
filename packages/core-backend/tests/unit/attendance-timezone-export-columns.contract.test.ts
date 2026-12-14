import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const {
  ATTENDANCE_TIMEZONE_CITY_LABELS_ZH,
  formatAttendanceTimezoneSourceLabel,
  withTimezoneExportColumns,
} = require('../../../../plugins/plugin-attendance/lib/attendance-timezone-export-columns.cjs')
const {
  getAttendanceRecordReportFieldValue,
  buildAttendanceImportMultiPunchMeta,
} = require('../../../../plugins/plugin-attendance/index.cjs').__attendanceReportFieldCatalogForTests
const { parseImportAbsoluteDate } = require('../../../../plugins/plugin-attendance/lib/attendance-import-calendar.cjs')

const FORCED_COLUMNS = [
  ['work_date', '日期'],
  ['punch_in_1', '上班1打卡时间'],
  ['punch_out_1', '下班1打卡时间'],
  ['attendance_timezone', '考勤时区'],
  ['attendance_timezone_source', '时区来源'],
] as const
const LEGACY_KEYS = ['first_in_at', 'last_out_at', 'timezone', 'timezone_source']

type ReportField = {
  code: string
  name: string
  exportKey?: string
  formulaEnabled?: boolean
  [key: string]: unknown
}

function exportKey(field: ReportField): string {
  return field.exportKey || field.code
}

function exportColumns(fields: ReportField[]) {
  return fields.map(field => ({ key: exportKey(field), name: field.name }))
}

function fieldValue(overrides: Record<string, unknown>, fieldCode: string) {
  return getAttendanceRecordReportFieldValue({
    work_date: '2026-11-04',
    timezone: null,
    first_in_at: null,
    last_out_at: null,
    timezone_source: 'legacy_record',
    ...overrides,
  }, fieldCode)
}

describe('attendance timezone export cells', () => {
  it.each([
    { zone: 'Asia/Bangkok', workDate: '2026-11-03', expected: '+07:00 · 曼谷' },
    { zone: 'Asia/Shanghai', workDate: '2026-11-03', expected: '+08:00 · 北京' },
    { zone: 'UTC', workDate: '2026-11-04', expected: '+00:00' },
    { zone: 'Etc/UTC', workDate: '2026-11-04', expected: '+00:00' },
    { zone: 'Etc/GMT+7', workDate: '2026-11-04', expected: '-07:00' },
    { zone: 'Etc/GMT0', workDate: '2026-11-04', expected: '+00:00' },
    { zone: 'Zulu', workDate: '2026-11-04', expected: '+00:00' },
    { zone: 'UCT', workDate: '2026-11-04', expected: '+00:00' },
    { zone: 'Etc/UCT', workDate: '2026-11-04', expected: '+00:00' },
    { zone: 'Universal', workDate: '2026-11-04', expected: '+00:00' },
    { zone: 'Etc/Universal', workDate: '2026-11-04', expected: '+00:00' },
    { zone: 'Greenwich', workDate: '2026-11-04', expected: '+00:00' },
    { zone: 'Etc/Greenwich', workDate: '2026-11-04', expected: '+00:00' },
    { zone: 'GMT', workDate: '2026-11-04', expected: '+00:00' },
    { zone: 'America/St_Johns', workDate: '2026-07-01', expected: '-02:30 · America/St_Johns' },
    { zone: '', workDate: '2026-11-04', expected: null },
    { zone: 'Not/AZone', workDate: '2026-11-04', expected: null },
  ])('formats $zone on $workDate without punches', ({ zone, workDate, expected }) => {
    expect(fieldValue({ timezone: zone, work_date: workDate }, 'attendance_timezone')).toBe(expected)
  })

  it.each([
    {
      firstInAt: '2026-11-01T05:30:00.000Z',
      lastOutAt: '2026-11-01T06:30:00.000Z',
      expected: '-04:00→-05:00 · 纽约',
    },
    {
      firstInAt: '2026-11-01T03:00:00.000Z',
      lastOutAt: '2026-11-01T12:00:00.000Z',
      expected: '-04:00→-05:00 · 纽约',
    },
    {
      firstInAt: '2026-11-01T14:00:00.000Z',
      lastOutAt: '2026-11-01T23:00:00.000Z',
      expected: '-05:00 · 纽约',
    },
    {
      firstInAt: '2026-11-01T05:30:00.000Z',
      lastOutAt: null,
      expected: '-04:00 · 纽约',
    },
  ])('uses the actual New York punch offsets: $expected', ({ firstInAt, lastOutAt, expected }) => {
    expect(fieldValue({
      work_date: '2026-11-01',
      timezone: 'America/New_York',
      first_in_at: firstInAt,
      last_out_at: lastOutAt,
    }, 'attendance_timezone')).toBe(expected)
  })

  it('formats both New York time cells with the offset at each instant', () => {
    const row = {
      work_date: '2026-11-01',
      timezone: 'America/New_York',
      first_in_at: '2026-11-01T05:30:00.000Z',
      last_out_at: '2026-11-01T06:30:00.000Z',
    }
    expect(fieldValue(row, 'punch_in_1')).toBe('2026-11-01T01:30:00-04:00')
    expect(fieldValue(row, 'punch_out_1')).toBe('2026-11-01T01:30:00-05:00')
  })

  it.each([
    {
      zone: 'America/New_York',
      workDate: '2026-11-01',
      expected: '-05:00 · 纽约',
    },
    {
      zone: 'Pacific/Tongatapu',
      workDate: '2002-01-26',
      expected: '+14:00 · Pacific/Tongatapu',
    },
  ])('uses local noon when $zone has no punches', ({ zone, workDate, expected }) => {
    expect(fieldValue({ timezone: zone, work_date: workDate }, 'attendance_timezone')).toBe(expected)
  })

  it('formats a Tokyo overnight shift and its shared offset', () => {
    const row = {
      work_date: '2026-11-05',
      timezone: 'Asia/Tokyo',
      first_in_at: '2026-11-05T13:00:00.000Z',
      last_out_at: '2026-11-05T21:00:00.000Z',
    }
    expect(fieldValue(row, 'punch_in_1')).toBe('2026-11-05T22:00:00+09:00')
    expect(fieldValue(row, 'punch_out_1')).toBe('2026-11-06T06:00:00+09:00')
    expect(fieldValue(row, 'attendance_timezone')).toBe('+09:00 · 东京')
  })

  it('never emits UTC or GMT letters in timezone cells, export keys, or headers', () => {
    const zones = [
      ...Object.keys(ATTENDANCE_TIMEZONE_CITY_LABELS_ZH),
      'UTC',
      'etc/utc',
      'GMT',
      'Etc/GMT-14',
      'Universal',
      'Greenwich',
      'America/Argentina/Buenos_Aires',
    ]
    for (const zone of zones) {
      const cell = fieldValue({ timezone: zone, work_date: '2026-11-03' }, 'attendance_timezone')
      expect(cell, zone).toEqual(expect.any(String))
      expect(cell, zone).not.toMatch(/UTC|GMT/i)
    }
    for (const text of [...FORCED_COLUMNS.flat()]) {
      expect(text).not.toMatch(/UTC|GMT/i)
    }
  })

  it('keeps the frozen Chinese place table identical to the frontend table', () => {
    const source = readFileSync(
      new URL('../../../../apps/web/src/utils/timezoneCityLabels.ts', import.meta.url),
      'utf8',
    )
    const frontendLabels = Object.fromEntries(
      [...source.matchAll(/'([^']+)':\s*'([^']+)'/g)].map(match => [match[1], match[2]]),
    )

    expect(Object.isFrozen(ATTENDANCE_TIMEZONE_CITY_LABELS_ZH)).toBe(true)
    for (const [zone, label] of Object.entries(frontendLabels)) {
      expect(ATTENDANCE_TIMEZONE_CITY_LABELS_ZH[zone], zone).toBe(label)
    }
    for (const zone of Object.keys(ATTENDANCE_TIMEZONE_CITY_LABELS_ZH)) {
      expect(frontendLabels, zone).toHaveProperty(zone)
    }
    expect(Object.keys(ATTENDANCE_TIMEZONE_CITY_LABELS_ZH)).toHaveLength(Object.keys(frontendLabels).length)
  })
})

describe('segment punches in the export timezone label', () => {
  const nyNight = {
    work_date: '2026-10-31',
    timezone: 'America/New_York',
    first_in_at: '2026-11-01T02:00:00.000Z',
    last_out_at: '2026-11-01T05:00:00.000Z',
  }

  it('covers every punch cell on a New York night shift that crosses the fallback', () => {
    const row = {
      ...nyNight,
      meta: { clockIn2: '2026-11-01T07:00:00.000Z', clockOut2: '2026-11-01T11:00:00.000Z' },
    }
    expect(fieldValue(row, 'punch_in_1')).toBe('2026-10-31T22:00:00-04:00')
    expect(fieldValue(row, 'punch_out_1')).toBe('2026-11-01T01:00:00-04:00')
    expect(fieldValue(row, 'punch_in_2')).toBe('2026-11-01T02:00:00-05:00')
    expect(fieldValue(row, 'punch_out_2')).toBe('2026-11-01T06:00:00-05:00')
    expect(fieldValue(row, 'attendance_timezone')).toBe('-04:00→-05:00 · 纽约')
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
    expect(fieldValue({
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
    expect(fieldValue(row, 'punch_in_2')).toBe('2026-03-08T03:30:00-04:00')
    expect(fieldValue(row, 'attendance_timezone')).toBe('-05:00→-04:00 · 纽约')
  })

  it('covers a Berlin fallback that the later punches cross', () => {
    const row = {
      work_date: '2026-10-24',
      timezone: 'Europe/Berlin',
      first_in_at: '2026-10-24T20:00:00.000Z',
      last_out_at: '2026-10-25T00:30:00.000Z',
      meta: { clockIn2: '2026-10-25T01:45:00.000Z', clockOut2: '2026-10-25T05:00:00.000Z' },
    }
    expect(fieldValue(row, 'attendance_timezone')).toBe('+02:00→+01:00 · 柏林')
  })

  it('reads snake_case and Chinese segment aliases into the timezone label', () => {
    const snake = { ...nyNight, meta: { clock_out_2: '2026-11-01T11:00:00.000Z' } }
    expect(fieldValue(snake, 'punch_out_2')).toBe('2026-11-01T06:00:00-05:00')
    expect(fieldValue(snake, 'attendance_timezone')).toBe('-04:00→-05:00 · 纽约')
    const chinese = { ...nyNight, meta: { '下班3打卡时间': '2026-11-01T11:00:00.000Z' } }
    expect(fieldValue(chinese, 'punch_out_3')).toBe('2026-11-01T06:00:00-05:00')
    expect(fieldValue(chinese, 'attendance_timezone')).toBe('-04:00→-05:00 · 纽约')
  })

  it('uses a later segment when the first segment is empty instead of local noon', () => {
    const row = {
      work_date: '2026-11-01',
      timezone: 'America/New_York',
      first_in_at: null,
      last_out_at: null,
      meta: { clockIn2: '2026-11-01T05:30:00.000Z' },
    }
    expect(fieldValue(row, 'punch_in_2')).toBe('2026-11-01T01:30:00-04:00')
    expect(fieldValue(row, 'attendance_timezone')).toBe('-04:00 · 纽约')
  })

  it('sorts out-of-order punches before printing the offset arrow', () => {
    expect(fieldValue({
      work_date: '2026-11-01',
      timezone: 'America/New_York',
      first_in_at: '2026-11-01T06:30:00.000Z',
      last_out_at: '2026-11-01T05:30:00.000Z',
    }, 'attendance_timezone')).toBe('-04:00→-05:00 · 纽约')
  })

  it('drops falsy segment punches so they do not invent an arrow', () => {
    const row = { ...nyNight, meta: { clockIn2: 0, clockOut2: false } }
    expect(fieldValue(row, 'punch_in_2')).toBe('')
    expect(fieldValue(row, 'punch_out_2')).toBe('')
    expect(fieldValue(row, 'attendance_timezone')).toBe('-04:00 · 纽约')
  })

  it('keeps an unparsed clock string in the cell and out of the offset', () => {
    const row = { ...nyNight, meta: { clockIn2: '09:00', clockOut2: '', clockIn3: null } }
    expect(fieldValue(row, 'punch_in_2')).toBe('09:00')
    expect(fieldValue(row, 'attendance_timezone')).toBe('-04:00 · 纽约')
  })

  it('uses a clock-out-only punch instead of local noon', () => {
    expect(fieldValue({
      work_date: '2026-11-01',
      timezone: 'America/New_York',
      first_in_at: null,
      last_out_at: '2026-11-01T05:30:00.000Z',
    }, 'attendance_timezone')).toBe('-04:00 · 纽约')
  })
})

describe('attendance timezone source export cells', () => {
  it.each([
    ['system_default', '系统默认'],
    ['trip', '已批准出差'],
    ['employee_override', '员工配置'],
    ['calculation_group', '考勤组'],
    ['legacy_record', '历史记录（来源版本未知）'],
    ['future_source', 'future_source'],
  ])('maps %s to its export text', (source, expected) => {
    expect(formatAttendanceTimezoneSourceLabel(source)).toBe(expected)
    expect(fieldValue({ timezone_source: source }, 'attendance_timezone_source')).toBe(expected)
  })

  it('returns null for an overtime-only row', () => {
    expect(fieldValue({
      overtime_only: true,
      timezone_source: 'system_default',
    }, 'attendance_timezone_source')).toBeNull()
  })
})

describe('forced attendance timezone export columns', () => {
  it('appends all five required columns after configured fields in order', () => {
    const fields: ReportField[] = [
      { code: 'employee_name', name: '姓名' },
      { code: 'late_duration', name: '迟到时长' },
    ]
    expect(exportColumns(withTimezoneExportColumns(fields))).toEqual([
      { key: 'employee_name', name: '姓名' },
      { key: 'late_duration', name: '迟到时长' },
      ...FORCED_COLUMNS.map(([key, name]) => ({ key, name })),
    ])
  })

  it('counts configured non-formula fields as present without duplication', () => {
    const fields: ReportField[] = [
      { code: 'work_date', name: '日期' },
      { code: 'punch_in_1', name: '上班1打卡时间' },
      { code: 'punch_out_1', name: '下班1打卡时间' },
    ]
    const out = withTimezoneExportColumns(fields)
    expect(exportColumns(out)).toEqual([
      { key: 'work_date', name: '日期' },
      { key: 'punch_in_1', name: '上班1打卡时间' },
      { key: 'punch_out_1', name: '下班1打卡时间' },
      { key: 'attendance_timezone', name: '考勤时区' },
      { key: 'attendance_timezone_source', name: '时区来源' },
    ])
    for (const [key] of FORCED_COLUMNS) {
      expect(out.filter((field: ReportField) => exportKey(field) === key)).toHaveLength(1)
    }
  })

  it('renames a reserved formula field and suffixes the forced record-value header', () => {
    const fields: ReportField[] = [{
      code: 'punch_in_1',
      name: '上班1打卡时间',
      formulaEnabled: true,
      formulaExpression: '"configured"',
    }]
    const out = withTimezoneExportColumns(fields)
    expect(exportColumns(out)).toEqual([
      { key: 'configured_punch_in_1', name: '上班1打卡时间' },
      { key: 'work_date', name: '日期' },
      { key: 'punch_in_1', name: '上班1打卡时间（记录值）' },
      { key: 'punch_out_1', name: '下班1打卡时间' },
      { key: 'attendance_timezone', name: '考勤时区' },
      { key: 'attendance_timezone_source', name: '时区来源' },
    ])
    const names = out.map((field: ReportField) => field.name)
    expect(new Set(names).size).toBe(names.length)
  })

  it('returns a new array without mutating the input', () => {
    const fields: ReportField[] = [{
      code: 'punch_in_1',
      name: 'Configured punch',
      formulaEnabled: true,
      formulaExpression: '"configured"',
      nested: { preserve: [1, 2, 3] },
    }]
    const before = structuredClone(fields)
    const out = withTimezoneExportColumns(fields)
    expect(out).not.toBe(fields)
    expect(fields).toEqual(before)
  })

  it('no longer forces the removed legacy export keys', () => {
    const out = withTimezoneExportColumns([{ code: 'employee_name', name: '姓名' }])
    expect(exportColumns(out)).toEqual([
      { key: 'employee_name', name: '姓名' },
      ...FORCED_COLUMNS.map(([key, name]) => ({ key, name })),
    ])
    for (const key of LEGACY_KEYS) {
      expect(out.some((field: ReportField) => exportKey(field) === key)).toBe(false)
    }
  })

  // A tenant's own configured field that happens to use a retired code is the tenant's
  // column: it is neither dropped nor renamed, and it is no longer filled from the UTC getter.
  it('passes a configured field with a retired legacy code through unchanged', () => {
    const fields: ReportField[] = [
      { code: 'employee_name', name: '姓名' },
      ...LEGACY_KEYS.map(code => ({ code, name: `Legacy ${code}` })),
    ]
    const out = withTimezoneExportColumns(fields)
    expect(exportColumns(out)).toEqual([
      { key: 'employee_name', name: '姓名' },
      ...LEGACY_KEYS.map(key => ({ key, name: `Legacy ${key}` })),
      ...FORCED_COLUMNS.map(([key, name]) => ({ key, name })),
    ])
    for (const key of LEGACY_KEYS) {
      const value = fieldValue({
        work_date: '2026-11-04',
        timezone: 'UTC',
        first_in_at: '2026-11-04T01:00:00.000Z',
        last_out_at: '2026-11-04T10:00:00.000Z',
        timezone_source: 'system_default',
      }, key)
      expect(String(value ?? '')).not.toMatch(/\.\d{3}Z$|^UTC$|^system_default$/)
    }
  })
})

describe('attendance export and import instant round-trip', () => {
  it('parses the Bangkok punch cell back to the same instant', () => {
    const cell = fieldValue({
      work_date: '2026-11-03',
      timezone: 'Asia/Bangkok',
      first_in_at: '2026-11-03T02:00:00.000Z',
    }, 'punch_in_1')
    expect(cell).toBe('2026-11-03T09:00:00+07:00')

    const parsed = parseImportAbsoluteDate(cell)
    expect(parsed).toBeInstanceOf(Date)
    expect(parsed.toISOString()).toBe('2026-11-03T02:00:00.000Z')
  })
})
