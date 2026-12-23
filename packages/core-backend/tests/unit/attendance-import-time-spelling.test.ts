import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const PLUGIN_PATH = resolve(__dirname, '../../../../plugins/plugin-attendance/index.cjs')
const plugin = require(PLUGIN_PATH)

// The rule zones, each with its offset on the winter and on the summer date. New York changes its offset.
const ZONES = {
  'America/New_York': { '2026-03-04': '-05:00', '2026-07-15': '-04:00' },
  'Asia/Shanghai': { '2026-03-04': '+08:00', '2026-07-15': '+08:00' },
  'Asia/Kolkata': { '2026-03-04': '+05:30', '2026-07-15': '+05:30' },
} as const
const PROCESS_ZONES = ['UTC', 'Asia/Shanghai', 'America/Los_Angeles']
const D = '2026-03-04'
const NEXT = '2026-03-05'
const SUMMER = '2026-07-15'

type Shift = 'day' | 'night'
type Slot = 'in' | 'out'
type Case = { text: string; workDate: string; shift: Shift; slot: Slot; wall: string | null }
const cases: Case[] = []
function add(shift: Shift, slot: Slot, workDate: string, rows: Array<[text: string, wall: string | null]>) {
  for (const [text, wall] of rows) cases.push({ text, workDate, shift, slot, wall })
}

// New spellings: a one-digit hour, slashes, one-digit months and days, half-day marks.
add('day', 'in', D, [
  ['9:05', `${D}T09:05:00`],
  ['9:05:30', `${D}T09:05:30`],
  ['2026-03-04 9:05', `${D}T09:05:00`],
  ['2026-03-04 9:05:30.250', `${D}T09:05:30`],
  ['2026/3/4 9:05', `${D}T09:05:00`],
  ['2026/03/04 09:05', `${D}T09:05:00`],
  ['2026-3-4T9:05', `${D}T09:05:00`],
  ['9:05 AM', `${D}T09:05:00`],
  ['9:05am', `${D}T09:05:00`],
  ['上午9:05', `${D}T09:05:00`],
  ['12:05 AM', `${D}T00:05:00`],
  ['12:05 PM', `${D}T12:05:00`],
])
add('day', 'out', D, [
  ['6:05 PM', `${D}T18:05:00`],
  ['06:05 pm', `${D}T18:05:00`],
  ['6:05 p.m.', `${D}T18:05:00`],
  ['下午6:05', `${D}T18:05:00`],
  ['6:05下午', `${D}T18:05:00`],
  ['下午 15:30', `${D}T15:30:00`],
  ['2026/3/4 6:05 PM', `${D}T18:05:00`],
  ['2026/3/4 下午6:05', `${D}T18:05:00`],
  // A date in the cell is used, also when it is not the row's work date.
  ['2026/3/5 0:31', `${NEXT}T00:31:00`],
])
add('day', 'in', SUMMER, [
  ['9:05', `${SUMMER}T09:05:00`],
  ['2026/7/15 9:05', `${SUMMER}T09:05:00`],
  ['2026-07-15 09:05', `${SUMMER}T09:05:00`],
])
// Spreadsheet output: 3/4/26 for the date, and day zero for a cell that holds only a time.
add('day', 'in', D, [
  ['3/4/26 9:05', `${D}T09:05:00`],
  ['1/0/00 9:05', `${D}T09:05:00`],
  ['1899-12-30 09:05', `${D}T09:05:00`],
  ['0-Jan-00 9:05', `${D}T09:05:00`],
  // Without the date of day zero this is midnight, not an empty cell.
  ['0:00', `${D}T00:00:00`],
])
// A year-last date is read only when it can be the row's own work date or the day after it.
add('day', 'out', D, [
  ['03/04/2026 18:05', `${D}T18:05:00`],
  ['04/03/2026 18:05', `${D}T18:05:00`],
  ['3/4/2026 6:05 PM', `${D}T18:05:00`],
  ['03/05/2026 00:31', `${NEXT}T00:31:00`],
  ['03/09/2026 18:05', null],
  ['3/9/2026 18:05', null],
])
// Other unambiguous dates in front of a one-digit hour.
add('day', 'in', D, [
  ['4-Mar-26 9:05', `${D}T09:05:00`],
  ['4 March 2026 9:05', `${D}T09:05:00`],
  ['Mar 4, 2026 9:05 AM', `${D}T09:05:00`],
  ['2026/3/4, 9:05', `${D}T09:05:00`],
  ['2026-03-04(周三)9:05', `${D}T09:05:00`],
  ['2026/3/4 (Wed) 9:05', `${D}T09:05:00`],
  ['2026.3.4 9:05', `${D}T09:05:00`],
])
add('day', 'out', D, [
  ['5-Mar-26 0:31', `${NEXT}T00:31:00`],
  ['2026.3.5 0:31', `${NEXT}T00:31:00`],
  // The name of another day is ignored next to a two-digit time, as always.
  ['Mar 9, 2026 18:05', `${D}T18:05:00`],
])
// A label before the time. Its number is not an hour, but in 签到9:05:00, 次日1:09:05 and T1:05:30 the digit is one.
add('day', 'in', D, [
  ['上班:09:05', `${D}T09:05:00`],
  ['签到：09:05', `${D}T09:05:00`],
  ['in:09:05 out:18:05', `${D}T09:05:00`],
  ['上班:09:05-18:05', `${D}T09:05:00`],
  ['上班1:09:05', `${D}T09:05:00`],
  ['上班1：09:05', `${D}T09:05:00`],
  ['3/4:09:05', `${D}T09:05:00`],
  ['次日1:09:05', `${D}T01:09:05`],
  ['星期三1:09:05', `${D}T01:09:05`],
  ['签到9:05:00', `${D}T09:05:00`],
  ['2026/3/4T1:05:30', `${D}T01:05:30`],
  ['上午:09:05 下午:18:05', `${D}T09:05:00`],
  ['09:05 下午:18:05', `${D}T09:05:00`],
  ['2026/03/04 09:05-18:05', `${D}T09:05:00`],
  ['2026-03-04 9:05 -18:00', `${D}T09:05:00`],
  ['2026-03-04 9:05 -10:05', `${D}T09:05:00`],
])
add('day', 'out', D, [
  ['下午:18:05', `${D}T18:05:00`],
  ['下午:06:05', `${D}T18:05:00`],
])
// These import correctly without the new spellings and must keep their result.
add('day', 'in', D, [
  // An offset that does not follow a two-digit time as ISO writes it is ignored.
  ['2026-03-04 09:05 -0800', `${D}T09:05:00`],
  ['2026-03-04 09:05 UTC', `${D}T09:05:00`],
  ['09:05', `${D}T09:05:00`],
  ['09:05:30', `${D}T09:05:30`],
  ['2026-03-04 09:05', `${D}T09:05:00`],
  ['2026-03-04T09:05:30', `${D}T09:05:30`],
  ['2026.03.04 09:05', `${D}T09:05:00`],
  ['2026年3月4日 09:05', `${D}T09:05:00`],
  ['26-03-04 星期三 09:05', `${D}T09:05:00`],
  ['09:05(迟到5分钟)', `${D}T09:05:00`],
  ['09:05 下午补卡', `${D}T09:05:00`],
  ['09:05;12:01', `${D}T09:05:00`],
  ['09:0512:01', `${D}T09:05:00`],
  ['上午 09:05 下午 18:05', `${D}T09:05:00`],
  ['09:05 下午 18:05', `${D}T09:05:00`],
  ['24:00', `${NEXT}T00:00:00`],
  // Hours after midnight and a 24-hour time with PM: imported like this today.
  ['24:05', `${NEXT}T00:05:00`],
  ['25:00', `${NEXT}T01:00:00`],
  ['13:05 PM', `${D}T13:05:00`],
])
add('night', 'in', D, [
  ['22:05', `${D}T22:05:00`],
  ['10:05 PM', `${D}T22:05:00`],
  ['0:31', `${NEXT}T00:31:00`],
  ['12:31 AM', `${NEXT}T00:31:00`],
])
add('night', 'out', D, [
  ['05:55', `${NEXT}T05:55:00`],
  ['5:55', `${NEXT}T05:55:00`],
  ['2026/3/4 5:55', `${NEXT}T05:55:00`],
  ['2026/03/05 05:55', `${NEXT}T05:55:00`],
  ['2026/3/5 5:55', `${NEXT}T05:55:00`],
  ['次日 05:55', `${NEXT}T05:55:00`],
  // A date in the cell is final: the night shift does not move it to the next day.
  ['2026-03-04 05:55', `${D}T05:55:00`],
  ['2026/3/6 5:55', '2026-03-06T05:55:00'],
  ['5:55:00(补卡)', `${NEXT}T05:55:00`],
  ['5:55 12:01', `${NEXT}T05:55:00`],
  ['4-Mar-26 5:55', `${NEXT}T05:55:00`],
])

// Digits, but no readable time.
const UNREADABLE = [
  '9:5', '905', '9点05', '9：05', '3天', '晚上 9:05', '次日5:55', '9:05Z', '0.378472', '2026-03-04', '2026/3/4',
  '48:00', '25:00 PM', '09:65', '09:05:60', '99:99', '13:05 AM', '00:05 PM', '上午13:05',
  '2026-02-30 09:05', '2026/2/30 9:05', '2026/13/4 9:05', '2026-02-30T09:05:00Z', '9999-99-99 99:99:99',
  '03/09/2026 9:05', '3/9/26 09:05', 'Mar 9, 2026 9:05', 'Feb 30, 2026 9:05', '2026.2.30 09:05',
  // One digit next to other text, also with a date. The names of zones are not read.
  '上班:9:05', '2026-03-04 9:05(补卡)', '9:05 -0500', '上午9:05 -0500', '2026-03-04 9:05 EST', '3/4/2026 9:05 AM CST', '2026-02-30 9:05 UTC',
]
// No digits, or day zero of a spreadsheet program at midnight or alone: there is no punch.
const NO_PUNCH = [
  '-', '--', '未打卡', '缺卡', 'N/A', '九点零五',
  '1/0/00 0:00', '1900/1/0 12:00 AM', '1900-01-00 00:00', '1/0/1900 0:00', '0-Jan-00 0:00', '1899-12-30 00:00:00', '1/0/00',
]
add('day', 'in', D, [...UNREADABLE, ...NO_PUNCH].map((text): [string, null] => [text, null]))

const instants: Array<[text: string, iso: string]> = [
  ['2026-03-04T14:05:00Z', '2026-03-04T14:05:00.000Z'],
  ['2026-03-04T09:05:00.250+05:30', '2026-03-04T03:35:00.250Z'],
  ['2026-03-04 09:05:00+0800', '2026-03-04T01:05:00.000Z'],
  ['2026/3/4 9:05+08:00', '2026-03-04T01:05:00.000Z'],
  ['2026-03-04 9:05 -0500', '2026-03-04T14:05:00.000Z'],
  ['2026-03-04 9:05 -05:00', '2026-03-04T14:05:00.000Z'],
  ['2026-03-04 9:05-0500', '2026-03-04T14:05:00.000Z'],
  ['2026/3/4 9:05 AM GMT-5', '2026-03-04T14:05:00.000Z'],
  ['2026-03-04 9:05 PM UTC+8', '2026-03-04T13:05:00.000Z'],
  ['2026-03-04 9:05 UTC', '2026-03-04T09:05:00.000Z'],
  ['3/4/2026 5:55 +08:00', '2026-03-03T21:55:00.000Z'],
  ['1772633100', '2026-03-04T14:05:00.000Z'],
  ['1772633100000', '2026-03-04T14:05:00.000Z'],
]

const CHILD = `
const [pluginPath, input] = process.argv.slice(1)
const { cases, zones } = JSON.parse(input)
const { parseImportedPunchDateTimes } = require(pluginPath).__attendanceLivePunchWorkDateForTests
const read = (c, timezone) => {
  const rule = c.shift === 'night'
    ? { timezone, workStartTime: '22:00', workEndTime: '06:00', isOvernight: true }
    : { timezone, workStartTime: '09:00', workEndTime: '18:00' }
  const punches = parseImportedPunchDateTimes({
    [c.slot === 'in' ? 'firstInValue' : 'lastOutValue']: c.text, workDate: c.workDate, rule,
  })
  return (c.slot === 'in' ? punches.firstInAt : punches.lastOutAt)?.toISOString() ?? null
}
process.stdout.write(JSON.stringify({
  processZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  results: Object.fromEntries(zones.map(zone => [zone, cases.map(c => read(c, zone))])),
}), () => process.exit(0))
`

describe('punch text is read in the rule zone, whatever zone the server runs in', () => {
  const all: Case[] = [
    ...cases,
    ...instants.map(([text]): Case => ({ text, workDate: D, shift: 'day', slot: 'in', wall: null })),
    // An instant is final: the night shift does not move it to the next day.
    ...instants.map(([text]): Case => ({ text, workDate: D, shift: 'night', slot: 'out', wall: null })),
  ]
  const byProcessZone = new Map<string, { processZone: string; results: Record<string, Array<string | null>> }>()

  beforeAll(async () => {
    await Promise.all(PROCESS_ZONES.map(async (TZ) => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ['-e', CHILD, PLUGIN_PATH, JSON.stringify({ cases: all, zones: Object.keys(ZONES) })],
        { env: { ...process.env, TZ }, maxBuffer: 8 * 1024 * 1024 },
      )
      byProcessZone.set(TZ, JSON.parse(stdout))
    }))
  }, 180_000)

  for (const processZone of PROCESS_ZONES) {
    for (const zone of Object.keys(ZONES) as Array<keyof typeof ZONES>) {
      it(`server ${processZone}, rule ${zone}`, () => {
        const child = byProcessZone.get(processZone)
        expect(child?.processZone).toBe(processZone)
        const label = (c: Case) => `${c.shift} ${c.slot} ${c.workDate} ${c.text}`
        const expected = all.map((c, index) => {
          if (index >= cases.length) return [label(c), instants[(index - cases.length) % instants.length][1]]
          const offset = ZONES[zone][c.workDate as typeof D | typeof SUMMER]
          return [label(c), c.wall && new Date(c.wall + offset).toISOString()]
        })
        expect(all.map((c, index) => [label(c), child?.results[zone][index]])).toEqual(expected)
      })
    }
  }
})

const ORG = 'synthetic-import-time'
const USER = '00000000-0000-4000-8000-000000001223'
type Handler = (req: unknown, res: unknown) => Promise<void>
type PreviewBody = {
  ok: boolean
  data: { items: Array<Record<string, any>>; preview: Array<Record<string, any>>; stats?: Record<string, number> }
}
const routes = new Map<string, Handler>()
const db = {
  query: async (sql: string) => {
    if (sql.includes('FROM attendance_rules')) {
      return [{
        org_id: ORG, timezone: 'America/New_York', work_start_time: '09:00', work_end_time: '18:00', late_grace_minutes: 0,
        early_grace_minutes: 0, rounding_minutes: 1, working_days: [0, 1, 2, 3, 4, 5, 6], is_default: true,
      }]
    }
    if (/^\s*(SELECT|WITH)/i.test(sql)) return []
    throw new Error('Unexpected write during preview')
  },
  transaction: async (callback: (client: unknown) => Promise<unknown>) => callback(db),
}

async function invoke(path: string, body: Record<string, unknown>) {
  const response = {
    statusCode: 200,
    body: null as unknown as PreviewBody,
    status(code: number) { this.statusCode = code; return this },
    json(result: PreviewBody) { this.body = result; return this },
  }
  await routes.get(`POST /api/attendance/${path}`)!(
    { user: { id: USER, orgId: ORG }, headers: {}, query: {}, params: {}, body }, response,
  )
  return response
}

async function previewRows(rows: unknown[], extra: Record<string, unknown> = {}) {
  const response = await invoke('import/preview', { userId: USER, rows, ...extra })
  expect(response.statusCode, JSON.stringify(response.body)).toBe(200)
  return response.body.data.items
}

describe('registered preview routes of a New York company', () => {
  beforeAll(async () => {
    vi.stubEnv('RBAC_BYPASS', 'true')
    vi.stubEnv('ATTENDANCE_IMPORT_ASYNC_ENABLED', 'false')
    await plugin.activate({
      api: {
        database: db,
        events: { emit: async () => undefined },
        http: { addRoute: (verb: string, path: string, handler: Handler) => routes.set(`${verb} ${path}`, handler) },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    })
  })
  beforeEach(() => plugin.resetAttendanceSettingsCacheForTests())
  afterAll(async () => {
    await plugin.deactivate()
    vi.unstubAllEnvs()
  })

  it.each([
    ['winter', '2026-03-04', '2026-03-04T14:05:00.000Z', '2026-03-04T23:05:00.000Z'],
    ['summer', '2026-07-15', '2026-07-15T13:05:00.000Z', '2026-07-15T22:05:00.000Z'],
  ])('counts 9:05 to 18:05 in %s as 540 minutes and 5 minutes late', async (_season, workDate, firstInAt, lastOutAt) => {
    const [item] = await previewRows([{ workDate, fields: { firstInAt: '9:05', lastOutAt: '18:05' } }])
    expect(item).toMatchObject({ workDate, firstInAt, lastOutAt, workMinutes: 540, lateMinutes: 5, warnings: [] })
  })

  it('imports a labelled time as before', async () => {
    const [item] = await previewRows(
      [{ workDate: D, fields: { 上班1打卡时间: '上班:09:05', 下班1打卡时间: '下班1:18:05' } }], { mappingProfileId: 'dingtalk_csv_daily_summary' },
    )
    expect(item).toMatchObject({
      firstInAt: '2026-03-04T14:05:00.000Z', lastOutAt: '2026-03-04T23:05:00.000Z', workMinutes: 540, lateMinutes: 5, warnings: [],
    })
  })

  it('makes a row with an unreadable time invalid and names the column and the row', async () => {
    const items = await previewRows([
      { workDate: '2026-03-02', fields: { 上班1打卡时间: '9:05', 下班1打卡时间: '18:05' } },
      { workDate: '2026-03-03', fields: { 上班1打卡时间: '9点05', 下班1打卡时间: '18:65' } },
      { workDate: '2026-03-04', fields: { 上班1打卡时间: '未打卡', 下班1打卡时间: '18:05' } },
    ], { mappingProfileId: 'dingtalk_csv_daily_summary' })
    expect(items.map(({ workDate, status, firstInAt, lastOutAt }) => ({ workDate, status, firstInAt, lastOutAt }))).toEqual([
      { workDate: '2026-03-02', status: 'late', firstInAt: '2026-03-02T14:05:00.000Z', lastOutAt: '2026-03-02T23:05:00.000Z' },
      { workDate: '2026-03-03', status: 'invalid', firstInAt: null, lastOutAt: null },
      { workDate: '2026-03-04', status: 'partial', firstInAt: null, lastOutAt: '2026-03-04T23:05:00.000Z' },
    ])
    expect(items[1].warnings).toEqual([
      'Unreadable time "9点05" in column "上班1打卡时间", data row 2 (第 2 行「上班1打卡时间」的时间无法识别)',
      'Unreadable time "18:65" in column "下班1打卡时间", data row 2 (第 2 行「下班1打卡时间」的时间无法识别)',
    ])
  })

  it('reports every text that holds digits but no time, and no empty cell', async () => {
    const items = await previewRows([...UNREADABLE, ...NO_PUNCH].map((text, index) => ({
      workDate: '2026-03-04', userId: `${USER.slice(0, -2)}${String(index).padStart(2, '0')}`, fields: { firstInAt: text },
    })))
    expect(items.map(item => item.status === 'invalid')).toEqual([...UNREADABLE.map(() => true), ...NO_PUNCH.map(() => false)])
  })

  // The commit aborts the whole batch on such a date, so the preview must show the row.
  it.each([
    ['rows', (workDate: string, userId: string) => ({ rows: [{ workDate, userId, fields: { firstInAt: '09:05' } }] })],
    ['entries', (workDate: string, userId: string) => ({ entries: [{ workDate, userId, column: 'firstInAt', value: '09:05' }] })],
  ])('reports a work date with the year last sent as %s and reads a year-first one', async (_lane, build) => {
    const read = async (workDate: string) => {
      const response = await invoke('import/preview', { userId: USER, ...build(workDate, USER) })
      return response.body.data.items.map(item => [item.workDate, item.status, item.warnings])
    }
    for (const workDate of ['03/04/2026', '3/4/2026', '3/4/26', '04.03.2026', '03/04/2026 09:05', '03-04-2026']) {
      expect(await read(workDate), workDate).toEqual([['', 'invalid', ['Missing workDate']]])
    }
    for (const workDate of ['2026-03-04', '2026/3/4', '2026.03.04', '20260304']) {
      expect((await read(workDate)).map(([date]) => date), workDate).toEqual(['2026-03-04'])
    }
  })

  it('still reads an entry whose work date starts with a two-digit year', async () => {
    const response = await invoke('import/preview', {
      userId: USER, entries: [{ workDate: '26-03-04', userId: USER, column: 'firstInAt', value: '09:05' }],
    })
    expect(response.body.data.items.map(item => [item.workDate, item.warnings])).toEqual([['2026-03-04', []]])
  })

  it('reports each entry whose work date has the year last', async () => {
    const response = await invoke('import/preview', {
      userId: USER,
      entries: ['03/04/2026', '03/05/2026'].map(workDate => ({ workDate, userId: USER, column: 'firstInAt', value: '09:05' })),
    })
    expect(response.body.data.items.map(item => item.status)).toEqual(['invalid', 'invalid'])
  })

  it('does not check the group membership of a row that will not be imported', async () => {
    const [item] = await previewRows(
      [{ workDate: '2026-03-04', fields: { firstInAt: '9点05', attendanceGroup: 'synthetic group' } }],
      { groupSync: { autoCreate: true, autoAssignMembers: true } },
    )
    expect(item.status).toBe('invalid')
  })

  it('reads the events of a rule set preview in the zone of the rule set', async () => {
    const response = await invoke('rule-sets/preview', {
      config: { rule: { timezone: 'Asia/Kolkata', workStartTime: '09:00', workEndTime: '18:00', lateGraceMinutes: 0 } },
      events: [
        { userId: USER, eventType: 'check_in', occurredAt: '2026-03-04T09:05', workDate: '2026-03-04' },
        { userId: USER, eventType: 'check_out', occurredAt: '2026-03-04T12:35:00Z', workDate: '2026-03-04' },
      ],
    })
    expect(response.body.data.preview).toMatchObject([{
      firstInAt: '2026-03-04T03:35:00.000Z', lastOutAt: '2026-03-04T12:35:00.000Z', workMinutes: 540, lateMinutes: 5,
    }])
  })

  // The page sends a time that the browser cannot read as it was typed.
  it('never reads a rule set preview event with a zone as a wall clock', async () => {
    const texts = [
      ['2026-03-04 22:05 +0800', '2026-03-04T14:05:00.000Z'],
      ['Wed Mar 04 2026 22:05:00 GMT+0800 (China Standard Time)', '2026-03-04T14:05:00.000Z'],
      ['2026-03-04 9:05 -0500', '2026-03-04T14:05:00.000Z'],
      ['2026-03-04 09:05 PM', '2026-03-05T02:05:00.000Z'],
      // These cannot be read. They are left out.
      ['2026-03-04T22:05:00 +08:00', null],
      ['2026-03-04 22:05 JST', null],
      ['2026-02-30T09:05:00Z', null],
      ['22:05 Mar 4, 2026', null],
    ]
    const response = await invoke('rule-sets/preview', {
      config: { rule: { timezone: 'America/New_York' } },
      events: texts.map(([occurredAt], index) => ({ userId: `user-${index}`, eventType: 'check_in', occurredAt, workDate: D })),
    })
    expect(response.statusCode).toBe(200)
    expect(response.body.data.preview.map(({ userId, firstInAt }) => [userId, firstInAt])).toEqual(
      texts.flatMap(([, firstInAt], index) => (firstInAt ? [[`user-${index}`, firstInAt]] : [])),
    )
  })

  it('reads the second and third punch pair the same way and keeps an unreadable text as it was sent', () => {
    const values: Record<string, string> = { clockIn2: '1:05 PM', clockOut2: '9点05', clockIn3: '上班:19:05', clockOut3: '1/0/00 0:00' }
    const meta = plugin.__attendanceReportFieldCatalogForTests.buildAttendanceImportMultiPunchMeta({
      workDate: '2026-03-04', rule: { timezone: 'America/New_York' }, valueFor: (key: string) => values[key],
    })
    const { clockIn2, clockOut2, clockIn3, clockOut3 } = meta
    expect({ clockIn2, clockOut2, clockIn3, clockOut3 }).toEqual({
      clockIn2: '2026-03-04T18:05:00.000Z', clockOut2: '9点05', clockIn3: '2026-03-05T00:05:00.000Z', clockOut3: '1/0/00 0:00',
    })
  })

  it('does not record a time without an offset as an instant in the evidence of a skipped row', () => {
    const evidence = plugin.__attendanceImportForTests.buildRawImportEvidenceV1({
      sourceOrdinal: 0,
      fields: { firstInAt: '2026-03-04 09:05', lastOutAt: '2026/3/4 18:05-05:00' },
      provenance: { batchId: 'b', orgId: ORG, sourceKind: 'direct_rows' },
    })
    expect(evidence.fields.firstInAt).toEqual({ present: true, value: null })
    expect(evidence.fields.lastOutAt).toEqual({ present: true, value: '2026-03-04T23:05:00.000Z' })
  })

  it('ships import samples that hold for every company zone', () => {
    const profiles = plugin.__attendanceImportCsvHeaderForTests.IMPORT_MAPPING_PROFILES as Array<{ templateSampleRow: string[] }>
    expect(profiles).toHaveLength(3)
    for (const { templateSampleRow } of profiles) {
      const punches = templateSampleRow.filter(cell => /\d:\d{2}/.test(cell))
      expect(punches).toEqual(['2026-03-23 09:00', '2026-03-23 18:00'])
    }
  })
})
