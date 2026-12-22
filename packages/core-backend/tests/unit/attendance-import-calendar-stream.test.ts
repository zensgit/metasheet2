import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

const {
  canonicalImportWorkDate,
  canonicalizeImportRowWorkDate,
  isCanonicalImportWorkDate,
  iterateImportCalendarRows,
  normalizeImportCalendarRows,
  parseImportRowInstant,
} = require('../../../../plugins/plugin-attendance/lib/attendance-import-calendar.cjs')

function source(count: number) {
  const parsed: number[] = []
  const iterateRows = async (onRow: (row: { workDate: string; ordinal: number }, index: number) => Promise<boolean>) => {
    for (let ordinal = 0; ordinal < count; ordinal++) {
      parsed.push(ordinal)
      if (await onRow({ workDate: String(ordinal), ordinal }, ordinal) === false) break
    }
    return { rowCount: parsed.length, warnings: ['synthetic warning'], maxRows: 100000, limitExceeded: false }
  }
  return { parsed, iterateRows }
}

describe('streamed import calendar normalization', () => {
  it('normalizes bounded batches and preserves order, row indexes and parser diagnostics', async () => {
    const raw = source(1001)
    const batches: number[] = []
    const seen: number[] = []
    const result = await iterateImportCalendarRows({
      iterateRows: raw.iterateRows,
      normalizeRows: async (rows: Array<{ workDate: string; ordinal: number }>) => {
        batches.push(rows.length)
        return rows.map(row => ({ ...row, workDate: '2026-09-23' }))
      },
      onRow: async (row: { workDate: string; ordinal: number }, index: number) => {
        expect(row.workDate).toBe('2026-09-23')
        expect(index).toBe(row.ordinal)
        seen.push(index)
        return true
      },
    })
    expect(batches).toEqual([500, 500, 1])
    expect(seen).toEqual(Array.from({ length: 1001 }, (_, i) => i))
    expect(result).toEqual({ rowCount: 1001, warnings: ['synthetic warning'], maxRows: 100000, limitExceeded: false })
  })
  it('stops delivery at the first false callback and bounds parser read-ahead', async () => {
    const raw = source(1200)
    const onRow = vi.fn(async (_row: unknown, index: number) => index < 20)
    const result = await iterateImportCalendarRows({ iterateRows: raw.iterateRows, normalizeRows: async (rows: unknown[]) => rows, onRow })
    expect(result.rowCount).toBe(21)
    expect(onRow).toHaveBeenCalledTimes(21)
    expect(raw.parsed).toHaveLength(500)
  })
  it('propagates calendar ambiguity before delivering any row in that batch', async () => {
    const raw = source(501)
    const onRow = vi.fn()
    const failure = new Error('IMPORT_CALENDAR_DATE_UNRESOLVED')
    await expect(iterateImportCalendarRows({ iterateRows: raw.iterateRows, normalizeRows: async () => { throw failure }, onRow })).rejects.toBe(failure)
    expect(onRow).not.toHaveBeenCalled()
    expect(raw.parsed).toHaveLength(500)
  })
  it('preserves an empty-source diagnostic without resolving a calendar', async () => {
    const normalizeRows = vi.fn()
    const result = await iterateImportCalendarRows({ iterateRows: source(0).iterateRows, normalizeRows })
    expect(normalizeRows).not.toHaveBeenCalled()
    expect(result).toEqual({ rowCount: 0, warnings: ['synthetic warning'], maxRows: 100000, limitExceeded: false })
  })
})

describe('import row work date canonicalization', () => {
  const canonicalInputs = [
    '2026-1-5',
    '2026/1/5',
    '2026.01.05',
    ' 2026-01-05 ',
    '2026-01-05T08:00:00',
    '2026-01-05 08:00',
    '20260105',
    '2026-01-05',
  ]

  it.each(canonicalInputs)('canonicalizes %j', (value) => {
    expect(canonicalizeImportRowWorkDate(value)).toBe('2026-01-05')
  })

  it.each([
    '2026-02-30',
    '20260230',
    'not-a-date',
    '06-01-2020',
    '2026-01-05T08:00:00Z',
  ])('leaves unsupported or invalid input %j unchanged', (value) => {
    expect(canonicalizeImportRowWorkDate(value)).toBe(value)
  })

  it.each([undefined, null, 20260105])('returns non-string input %j unchanged', (value) => {
    expect(canonicalizeImportRowWorkDate(value)).toBe(value)
  })

  it('canonicalizes each row before non-coalescing calendar normalization', async () => {
    const unexpectedCall = () => { throw new Error('unexpected calendar helper call') }
    const result = await normalizeImportCalendarRows({
      db: {},
      orgId: 'org',
      payload: {},
      rows: [...canonicalInputs, 'not-a-date'].map(workDate => ({ workDate })),
      coalesce: false,
    }, {
      loadDefaultRule: unexpectedCall,
      loadAttendanceGroupRuleSetMap: unexpectedCall,
      loadRuleSetConfigById: unexpectedCall,
      resolveAttendanceGroupKey: unexpectedCall,
      normalizeRuleOverride: unexpectedCall,
      toWorkDate: unexpectedCall,
      normalizeDateOnly: unexpectedCall,
      resolveRowUserId: unexpectedCall,
      resolveImportRowUserReference: unexpectedCall,
      loadAttendanceImportUserIdentifierIndex: unexpectedCall,
      loadRotationAssignment: unexpectedCall,
      loadShiftAssignment: unexpectedCall,
      addDaysToDateKey: unexpectedCall,
      HttpError: unexpectedCall,
    })

    expect(result.rows.map((row: { workDate: string }) => row.workDate)).toEqual([
      ...canonicalInputs.map(() => '2026-01-05'),
      'not-a-date',
    ])
  })

  it('canonicalizes after normalizeDateOnly when coalescing calendar rows', async () => {
    const unexpectedCall = () => { throw new Error('unexpected calendar helper call') }
    const result = await normalizeImportCalendarRows({
      db: {},
      orgId: 'org',
      payload: {},
      rows: [
        { userId: 'slash', workDate: '2026/1/5' },
        { userId: 'dash', workDate: '2026-1-5' },
        { userId: 'day-first', workDate: '06-01-2020' },
      ],
      coalesce: true,
    }, {
      loadDefaultRule: unexpectedCall,
      loadAttendanceGroupRuleSetMap: unexpectedCall,
      loadRuleSetConfigById: unexpectedCall,
      resolveAttendanceGroupKey: unexpectedCall,
      normalizeRuleOverride: unexpectedCall,
      toWorkDate: unexpectedCall,
      normalizeDateOnly(value: unknown) {
        if (!value) return null
        if (value instanceof Date && !Number.isNaN(value.getTime())) {
          const year = value.getFullYear()
          const month = String(value.getMonth() + 1).padStart(2, '0')
          const day = String(value.getDate()).padStart(2, '0')
          return `${year}-${month}-${day}`
        }
        const raw = String(value).trim()
        if (!raw) return null
        if (/^\d{10,13}$/.test(raw)) {
          const ts = Number(raw.length === 10 ? `${raw}000` : raw)
          if (Number.isFinite(ts)) return new Date(ts).toISOString().slice(0, 10)
        }
        const match = raw.match(/(\d{2,4})-(\d{1,2})-(\d{1,2})/)
        if (match) {
          let year = match[1]
          const month = match[2].padStart(2, '0')
          const day = match[3].padStart(2, '0')
          if (year.length === 2) year = `20${year}`
          return `${year.padStart(4, '0')}-${month}-${day}`
        }
        if (raw.includes('T')) return raw.slice(0, 10)
        if (raw.includes(' ')) return raw.split(' ')[0]
        return raw.slice(0, 10)
      },
      resolveRowUserId: unexpectedCall,
      resolveImportRowUserReference: unexpectedCall,
      loadAttendanceImportUserIdentifierIndex: unexpectedCall,
      loadRotationAssignment: unexpectedCall,
      loadShiftAssignment: unexpectedCall,
      addDaysToDateKey: unexpectedCall,
      HttpError: unexpectedCall,
    })

    expect(result.rows).toHaveLength(3)
    // Pin normalizeDateOnly's existing day-first behavior, a separate known issue that must stay unchanged.
    expect(result.rows.map((row: { workDate: string }) => row.workDate)).toEqual([
      '2026-01-05',
      '2026-01-05',
      '2006-01-20',
    ])
  })
})

describe('one canonical year-first work date per import row', () => {
  const unexpectedCall = () => { throw new Error('unexpected calendar helper call') }
  const noCalendarHelpers = {
    loadDefaultRule: unexpectedCall,
    loadAttendanceGroupRuleSetMap: unexpectedCall,
    loadRuleSetConfigById: unexpectedCall,
    resolveAttendanceGroupKey: unexpectedCall,
    normalizeRuleOverride: unexpectedCall,
    toWorkDate: unexpectedCall,
    normalizeDateOnly: unexpectedCall,
    resolveRowUserId: unexpectedCall,
    resolveImportRowUserReference: unexpectedCall,
    loadAttendanceImportUserIdentifierIndex: unexpectedCall,
    loadRotationAssignment: unexpectedCall,
    loadShiftAssignment: unexpectedCall,
    addDaysToDateKey: unexpectedCall,
    HttpError: unexpectedCall,
  }

  it.each([
    ['2026-1-5', '2026-01-05'],
    ['2026/1/5', '2026-01-05'],
    ['2026.01.05', '2026-01-05'],
    [' 2026-01-05 ', '2026-01-05'],
    ['20260105', '2026-01-05'],
    ['2026-01-05 08:00', '2026-01-05'],
    ['2026-01-05 00:00:00+08', '2026-01-05'],
    ['2026-1-5 08:00+08', '2026-01-05'],
    ['2026-01-05T23:30:00-05', '2026-01-05'],
    ['2026-01-05 08:00:00.123 +0800', '2026-01-05'],
    // A time without a zone is ignored, whatever it says.
    ['2026-07-24 99:99', '2026-07-24'],
    ['2026/07/24T24:00:00', '2026-07-24'],
    ['1790094600', '2026-09-22'],
    ['1790094600000', '2026-09-22'],
    [1790094600000, '2026-09-22'],
    [20260105, '2026-01-05'],
  ])('reads %j as %j (the date as written)', (value, expected) => {
    expect(canonicalImportWorkDate(value)).toBe(expected)
  })

  it.each([
    '07/24/2026',
    '05-01-2026',
    '24.07.2026',
    '26-01-05',
    '2026-02-30',
    '2026-13-01',
    '0026-01-05',
    '2026-01-05+08',
    '2026-01-05 Monday',
    // Only 10 (seconds) or 13 (milliseconds) digits are an epoch value; 11 and 12 digits were read as
    // milliseconds (1970-08-23, 1976-06-02).
    '20260724083',
    '202607240830',
    20260724083,
    202607240830,
    // A zone-suffixed time that no clock shows, and an offset more than 14 hours from UTC.
    '2026-07-24T99:99:00+99:99',
    '2026-07-24T24:00:00+08',
    '2026-07-24T08:60:00+08',
    '2026-07-24T08:00:60+08',
    '2026-07-24 08:00+15',
    '2026-07-24 08:00+14:01',
    '2026-07-24 08:00+08:60',
    '2026/07/24T24:00:00Z',
    'not-a-date',
    '',
    '   ',
    null,
    undefined,
    {},
  ])('refuses %j instead of guessing', (value) => {
    expect(canonicalImportWorkDate(value)).toBeNull()
    expect(isCanonicalImportWorkDate(value)).toBe(false)
  })

  it('treats only a real calendar day in YYYY-MM-DD as canonical', () => {
    expect(isCanonicalImportWorkDate('2026-01-05')).toBe(true)
    expect(isCanonicalImportWorkDate('2028-02-29')).toBe(true)
    expect(isCanonicalImportWorkDate('2026-02-29')).toBe(false)
    expect(isCanonicalImportWorkDate('2026-1-5')).toBe(false)
    expect(isCanonicalImportWorkDate(' 2026-01-05')).toBe(false)
  })

  it('canonicalizes a zone-suffixed row date and leaves a month- or day-first one for the importer to refuse', async () => {
    const result = await normalizeImportCalendarRows({
      db: {},
      orgId: 'org',
      payload: {},
      rows: ['07/24/2026', '05-01-2026', '2026-1-5 08:00+08', '2026-01-05 00:00:00+08'].map(workDate => ({ workDate })),
      coalesce: false,
    }, noCalendarHelpers)
    expect(result.rows.map((row: { workDate: string }) => row.workDate)).toEqual([
      '07/24/2026',
      '05-01-2026',
      '2026-01-05',
      '2026-01-05',
    ])
  })

  it('leaves an 11- or 12-digit row date for the importer to refuse; it is no instant and no epoch date', async () => {
    // Neither is an instant, so no calendar helper runs. Read as epoch milliseconds, the rows were
    // written on 1976-06-02 and 1970-08-23.
    const result = await normalizeImportCalendarRows({
      db: {},
      orgId: 'org',
      payload: {},
      rows: ['202607240830', '20260724083'].map(workDate => ({ workDate })),
      coalesce: false,
    }, noCalendarHelpers)
    expect(result.rows.map((row: { workDate: string }) => row.workDate)).toEqual(['202607240830', '20260724083'])
  })
})

describe('a direct slash or dot row date with a full offset is an instant', () => {
  class TestHttpError extends Error {
    constructor(public status: number, public code: string, message: string) { super(message) }
  }
  const unexpectedCall = () => { throw new Error('unexpected calendar helper call') }
  const addDays = (date: string, days: number) => new Date(Date.parse(date + 'T00:00:00Z') + days * 86_400_000).toISOString().slice(0, 10)
  // A rule in UTC and no published shift, so an instant selects its UTC date.
  const utcHelpers = (overrides: Record<string, unknown> = {}) => ({
    loadDefaultRule: async () => ({ timezone: 'UTC', workingDays: [0, 1, 2, 3, 4, 5, 6] }),
    loadAttendanceGroupRuleSetMap: async () => new Map(),
    loadRuleSetConfigById: unexpectedCall,
    resolveAttendanceGroupKey: () => null,
    normalizeRuleOverride: () => null,
    toWorkDate: (instant: Date) => instant.toISOString().slice(0, 10),
    normalizeDateOnly: unexpectedCall,
    resolveRowUserId: ({ row }: { row: { userId: string } }) => row.userId,
    resolveImportRowUserReference: (row: { userId: string }) => ({ userId: row.userId }),
    loadAttendanceImportUserIdentifierIndex: async () => new Map(),
    loadRotationAssignment: async () => null,
    loadShiftAssignment: async () => null,
    addDaysToDateKey: addDays,
    HttpError: TestHttpError,
    ...overrides,
  })
  const normalize = (dates: string[], options: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) => normalizeImportCalendarRows({
    db: {}, orgId: 'org', payload: {}, rows: dates.map(workDate => ({ userId: 'u:' + workDate, workDate })), coalesce: false, ...options,
  }, utcHelpers(overrides))
  const dates = (result: { rows: Array<{ workDate: string }> }) => result.rows.map(row => row.workDate)

  it.each([
    '2026-07-24T00:30:00+08:00',
    '2026/07/24T00:30:00+08:00',
    '2026.07.24 00:30+0800',
    '2026/7/24 0:30:00 +08:00',
  ])('reads %j as the instant it names', async (value) => {
    expect(parseImportRowInstant(value)?.toISOString()).toBe('2026-07-23T16:30:00.000Z')
    expect(dates(await normalize([value]))).toEqual(['2026-07-23'])
  })

  it.each([
    '2026-07-24 08:00+08',
    '2026/07/24 08:00+08',
    '2026-07-24T08:00:00',
    '2026/07/24',
    '2026/02/30T12:00:00Z',
    '2026/07/24T24:00:00Z',
    '07/24/2026T08:00:00Z',
  ])('reads %j as no instant', (value) => {
    expect(parseImportRowInstant(value)).toBeNull()
  })

  // As on main: a hyphen date parseImportAbsoluteDate does not read keeps the date as written.
  const writtenHyphenDates = ['2026-7-24T00:30:00+08:00', '2026-07-24 0:30+08:00', '2026-07-24 00:30:00 +08:00', '2026-7-24T16:30:00Z']
  it.each(writtenHyphenDates)('keeps the date as written in %j', async (value) => {
    expect(parseImportRowInstant(value)).toBeNull()
    // Read without any rule or shift, so neither can fail the row nor move its day.
    expect(dates(await normalize([value], {}, { loadDefaultRule: unexpectedCall, loadShiftAssignment: unexpectedCall }))).toEqual(['2026-07-24'])
  })

  it('does not fail the import when the instant of a written hyphen date has no single calendar day', async () => {
    // A default rule in UTC and a published Shanghai shift that ends on 2026-07-24: midnight in Shanghai on
    // 07-25 is 07-24 in UTC, so neither day shows the instant.
    const offsets: Record<string, number> = { UTC: 0, 'Asia/Shanghai': 8 }
    const shanghaiUntilFriday = {
      toWorkDate: (instant: Date, timeZone: string) => new Date(instant.getTime() + offsets[timeZone] * 3_600_000).toISOString().slice(0, 10),
      loadShiftAssignment: async (_db: unknown, _org: unknown, _user: unknown, date: string) => (date <= '2026-07-24' ? { shift: { timezone: 'Asia/Shanghai' } } : null),
    }
    const written = await normalize(['2026-7-25T00:00:00+08:00'], {}, shanghaiUntilFriday)
    expect(written.calendarError).toBeNull()
    expect(dates(written)).toEqual(['2026-07-25'])
    // Control: the padded spelling is an instant, on main too, and has no single day here.
    const padded = await normalize(['2026-07-25T00:00:00+08:00'], {}, shanghaiUntilFriday)
    expect(padded.calendarError).toMatchObject({ status: 422, code: 'IMPORT_CALENDAR_DATE_UNRESOLVED' })
  })

  it('looks up the subject and authorizes the possible days of every such row', async () => {
    const subjects: unknown[] = []
    await normalize(['2026/07/24T00:30:00+08:00'], {}, {
      loadAttendanceImportUserIdentifierIndex: async (_db: unknown, _org: unknown, ids: unknown[]) => { subjects.push(...ids); return new Map() },
    })
    expect(subjects).toEqual(['u:2026/07/24T00:30:00+08:00'])
    const deferred = await normalize(['2026/07/24T00:30:00+08:00'], { enforceSessionOrg: true, deferCalendarErrors: true }, {
      loadDefaultRule: async () => { throw new TestHttpError(422, 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED', 'default required') },
    })
    expect(deferred.calendarError).toMatchObject({ code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED' })
    expect(deferred.scopeRows.map((row: { workDate: string }) => row.workDate)).toEqual(['2026-07-22', '2026-07-23', '2026-07-24'])
  })

  it('keeps the written date of a slash spelling in the coalescing lanes', async () => {
    // As on main: normalizeDateOnly takes its first ten characters.
    const result = await normalize(['2026/07/24T00:30:00+08:00'], { coalesce: true }, { normalizeDateOnly: (value: string) => value.slice(0, 10) })
    expect(dates(result)).toEqual(['2026-07-24'])
  })

  it('reads no epoch value from digits a coalescing lane cut from a longer value, also when its rows are read again', async () => {
    // What normalizeDateOnly returns for each: the first ten characters, or the part before a space.
    const cut: Record<string, string> = {
      '10000000000000': '1000000000', '20260724083000': '2026072408', '1790094600000 x': '1790094600000', '20260724 x': '20260724',
    }
    const once = await normalize(Object.keys(cut), { coalesce: true }, { normalizeDateOnly: (value: string) => cut[value] })
    // The cut value keeps its whole text, which a preview shows and the import plan keeps as raw evidence.
    const expected = ['10000000000000', '20260724083000', '1790094600000 x', '2026-07-24']
    expect(dates(once)).toEqual(expected)
    // Integration sync stores these rows in payload.rows, and the commit reads them again as direct rows.
    const twice = await normalizeImportCalendarRows({ db: {}, orgId: 'org', payload: {}, rows: once.rows, coalesce: false },
      utcHelpers({ loadDefaultRule: unexpectedCall }))
    expect(dates(twice)).toEqual(expected)
    expect(expected.map(value => isCanonicalImportWorkDate(value))).toEqual([false, false, false, true])
  })

  it('does not merge two values with the same first ten digits', async () => {
    const rows = ['10000000000000', '10000000001111'].map(workDate => ({ userId: 'u', workDate, fields: {} }))
    const result = await normalizeImportCalendarRows({ db: {}, orgId: 'org', payload: {}, rows, coalesce: true },
      utcHelpers({ normalizeDateOnly: (value: string) => value.slice(0, 10) }))
    expect(dates(result)).toEqual(['10000000000000', '10000000001111'])
  })
})

const csvParser = require('../../../../plugins/plugin-attendance/index.cjs').__attendanceImportCsvHeaderForTests
const csvTemp = mkdtempSync(join(tmpdir(), 'csv-calendar-stream-'))
afterAll(() => rmSync(csvTemp, { recursive: true, force: true }))

function realFileSource() {
  const file = join(csvTemp, 'rows.csv')
  const lines = ['Synthetic export,,,,', '', 'UserId,日期,上班1打卡时间,下班1打卡时间,sequence']
  for (let i = 0; i < 1001; i++) {
    if (i === 500) lines.push(',,,,')
    const date = i === 499 ? '1790094600000' : i === 500 ? '2026-09-23' : '2030-01-01'
    lines.push('synthetic,' + date + ',09:00,18:00,' + i)
  }
  writeFileSync(file, lines.join('\n'))
  return (onRow: (row: unknown, index: number) => Promise<boolean>) =>
    csvParser.iterateImportRowsFromCsvFileAsync({ csvPath: file, csvOptions: {}, maxRows: 2000, onRow })
}

describe('real CSV parser with bounded calendar wrapper', () => {
  it('keeps source ordinals across title/blank rows and the 499/500 batch boundary', async () => {
    const rows: Array<{ index: number; sequence: number; date: string }> = []
    const batches: number[] = []
    const result = await iterateImportCalendarRows({
      iterateRows: realFileSource(),
      normalizeRows: async (input: Array<{ workDate: string; fields: { sequence: string } }>) => {
        batches.push(input.length)
        return input.map(row => ({ ...row, workDate: row.workDate === '1790094600000' ? '2026-09-23' : row.workDate }))
      },
      onRow: async (row: { workDate: string; fields: { sequence: string } }, index: number) => {
        rows.push({ index, sequence: Number(row.fields.sequence), date: row.workDate })
        return true
      },
    })
    expect(result).toEqual({ rowCount: 1001, warnings: [], limitExceeded: false, maxRows: 2000 })
    expect(batches).toEqual([500, 500, 1])
    expect(rows.map(({ index, sequence }) => ({ index, sequence }))).toEqual(Array.from({ length: 1001 }, (_, i) => ({ index: i, sequence: i })))
    expect(rows.slice(499, 501)).toEqual([{ index: 499, sequence: 499, date: '2026-09-23' }, { index: 500, sequence: 500, date: '2026-09-23' }])
  })
  for (const failingBatch of [2, 3]) {
    it('propagates a calendar failure in batch ' + failingBatch + ' without later callbacks', async () => {
      let batches = 0
      const failure = new Error('synthetic calendar failure')
      const onRow = vi.fn(async () => true)
      await expect(iterateImportCalendarRows({
        iterateRows: realFileSource(), onRow,
        normalizeRows: async (rows: unknown[]) => {
          if (++batches === failingBatch) throw failure
          return rows
        },
      })).rejects.toBe(failure)
      expect(onRow).toHaveBeenCalledTimes((failingBatch - 1) * 500)
      expect(batches).toBe(failingBatch)
    })
  }
  it('propagates callback failure at the second batch without later delivery', async () => {
    const failure = new Error('synthetic callback failure')
    const onRow = vi.fn(async (_row: unknown, index: number) => { if (index === 500) throw failure; return true })
    await expect(iterateImportCalendarRows({ iterateRows: realFileSource(), normalizeRows: async (rows: unknown[]) => rows, onRow })).rejects.toBe(failure)
    expect(onRow).toHaveBeenCalledTimes(501)
  })
  it('preserves a file read error before normalization or callbacks', async () => {
    const normalizeRows = vi.fn()
    const onRow = vi.fn()
    await expect(iterateImportCalendarRows({
      iterateRows: (consume: unknown) => csvParser.iterateImportRowsFromCsvFileAsync({ csvPath: join(csvTemp, 'missing.csv'), csvOptions: {}, onRow: consume }),
      normalizeRows, onRow,
    })).rejects.toMatchObject({ code: 'ENOENT' })
    expect(normalizeRows).not.toHaveBeenCalled()
    expect(onRow).not.toHaveBeenCalled()
  })
})
