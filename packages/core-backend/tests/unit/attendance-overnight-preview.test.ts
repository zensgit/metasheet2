import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const plugin = require('../../../../plugins/plugin-attendance/index.cjs')
const USER = '00000000-0000-4000-8000-000000007036'
const ORG = 'synthetic-overnight-preview'
const DAY = '2026-12-01'
const TZ = 'Asia/Shanghai'
const night = { timezone: TZ, workStartTime: '22:00', workEndTime: '06:00' }
const day = { timezone: TZ, workStartTime: '09:00', workEndTime: '18:00' }
const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
let previousNightAssignment = false
let assignmentZone = TZ
let assignedSegments = 1
const db = {
  query: async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM attendance_rules')) return [{
      org_id: ORG, timezone: TZ, work_start_time: '22:00', work_end_time: '06:00',
      working_days: [0, 1, 2, 3, 4, 5, 6], is_default: true,
    }]
    if (previousNightAssignment && sql.includes('FROM attendance_shift_assignments a') && params[2] === DAY) return [{
      id: 'assignment', org_id: ORG, user_id: USER, shift_id: 'night', start_date: DAY, end_date: DAY,
      shift_work_start_time: '22:00', shift_work_end_time: '06:00', shift_timezone: assignmentZone,
      shift_is_overnight: true, shift_segment_count: assignedSegments, shift_working_days: [0, 1, 2, 3, 4, 5, 6],
    }]
    if (/^\s*(SELECT|WITH)/i.test(sql)) return []
    throw new Error('Unexpected write during preview')
  },
  transaction: async (callback: (client: unknown) => Promise<unknown>) => callback(db),
}
beforeAll(async () => {
  vi.stubEnv('RBAC_BYPASS', 'true')
  vi.stubEnv('ATTENDANCE_IMPORT_ASYNC_ENABLED', 'false')
  await plugin.activate({ api: { database: db, events: { emit: async () => undefined },
    http: { addRoute: (verb: string, path: string, handler: (req: unknown, res: unknown) => Promise<void>) =>
      routes.set(verb + ' ' + path, handler) } },
    logger: { info() {}, warn() {}, debug() {}, error() {} } })
})
beforeEach(() => { previousNightAssignment = false; assignmentZone = TZ; assignedSegments = 1 })
afterAll(async () => { await plugin.deactivate(); vi.unstubAllEnvs() })

type Result = { ok: boolean; data: { items: Record<string, unknown>[]; preview: Record<string, unknown>[] }; error?: { code: string; message: string } }
async function invoke(path: string, body: Record<string, unknown>) {
  const response = { statusCode: 200, body: null as Result | null,
    status(code: number) { this.statusCode = code; return this },
    json(result: Result) { this.body = result; return this },
  }
  const handler = routes.get('POST /api/attendance/' + path)
  expect(handler).toBeTypeOf('function')
  await handler!({ user: { id: USER, orgId: ORG }, headers: {}, query: {}, params: {}, body }, response)
  return response
}

describe('#7036 imported time-only punches with an overnight shift', () => {
  it.each([
    ['21:55', '06:00', '2026-12-01T13:55:00.000Z', '2026-12-01T22:00:00.000Z', 485, 0],
    ['21:50', '21:55', '2026-12-01T13:50:00.000Z', '2026-12-01T13:55:00.000Z', 5, 0],
    ['22:00', '06:00', '2026-12-01T14:00:00.000Z', '2026-12-01T22:00:00.000Z', 480, 0],
    ['00:00', '06:15', '2026-12-01T16:00:00.000Z', '2026-12-01T22:15:00.000Z', 375, 110],
    ['2026-12-02T00:10:00+08:00', '2026-12-02 06:00', '2026-12-01T16:10:00.000Z', '2026-12-01T22:00:00.000Z', 350, 120],
  ])('previews %s / %s with their actual instants and metrics', async (firstInAt, lastOutAt, first, last, workMinutes, lateMinutes) => {
    const res = await invoke('import/preview', { userId: USER, rows: [{ workDate: DAY, fields: { firstInAt, lastOutAt } }] })
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200)
    expect(res.body?.data.items).toMatchObject([{ workDate: DAY, firstInAt: first, lastOutAt: last, workMinutes, lateMinutes }])
  })
})
function event(eventType: 'check_in' | 'check_out', local: string, workDate?: string, userId = USER) {
  return { userId, eventType, occurredAt: local + '+08:00', workDate }
}
const pair = [event('check_in', DAY + 'T22:00'), event('check_out', '2026-12-02T06:00')]
async function rules(events: ReturnType<typeof event>[], rule = night) {
  return invoke('rule-sets/preview', { config: { rule }, events })
}
describe('#7037 work-date attribution in the registered rule-set preview', () => {
  it('pairs implicitly dated overnight events regardless of input order', async () => {
    const res = await rules([...pair].reverse())
    expect(res.body?.data.preview).toMatchObject([{ userId: USER, workDate: DAY, status: 'normal', workMinutes: 480 }])
  })
  it('keeps a New Year checkout on the prior local work date even when both instants share a UTC date', async () => {
    const result = await rules([
      event('check_out', '2027-01-01T06:00'),
      event('check_in', '2026-12-31T22:00'),
    ])
    expect(result.statusCode, JSON.stringify(result.body)).toBe(200)
    expect(result.body?.data.preview).toMatchObject([{
      userId: USER,
      workDate: '2026-12-31',
      firstInAt: '2026-12-31T14:00:00.000Z',
      lastOutAt: '2026-12-31T22:00:00.000Z',
      status: 'normal',
      workMinutes: 480,
    }])
  })
  it('keeps explicit work dates authoritative, even when they split the shift', async () => {
    const res = await rules([pair[0], { ...pair[1], workDate: '2026-12-02' }])
    expect(res.body?.data.preview).toMatchObject([{ workDate: DAY, status: 'partial' }, { workDate: '2026-12-02', status: 'partial' }])
    const same = await rules(pair.map(e => ({ ...e, workDate: DAY })))
    expect(same.body?.data.preview).toMatchObject([{ workDate: DAY, status: 'normal', workMinutes: 480 }])
  })
  it('keeps ordinary shifts on their local day', async () => {
    const res = await rules([event('check_in', DAY + 'T09:00'), event('check_out', DAY + 'T18:00')], day)
    expect(res.body?.data.preview).toMatchObject([{ workDate: DAY, status: 'normal', workMinutes: 540 }])
  })
  it('keeps consecutive nights and different employees separate', async () => {
    const res = await rules([...pair, event('check_in', '2026-12-02T21:55'), event('check_out', '2026-12-03T06:00'),
      event('check_in', DAY + 'T22:00', undefined, 'other')])
    expect(res.body?.data.preview).toMatchObject([{ userId: USER, workDate: DAY, workMinutes: 480 },
      { userId: USER, workDate: '2026-12-02', workMinutes: 485 }, { userId: 'other', workDate: DAY, status: 'partial' }])
  })
  it('uses the prior date’s actual night assignment instead of only the simulated default', async () => {
    previousNightAssignment = true
    const res = await rules(pair, day)
    expect(res.body?.data.preview).toMatchObject([{ workDate: DAY, status: 'normal', workMinutes: 480 }])
  })
  it('buckets by the assigned shift timezone even two date keys away from the simulated rule', async () => {
    previousNightAssignment = true
    assignmentZone = 'Pacific/Honolulu'
    const res = await rules([
      { ...pair[0], occurredAt: '2026-12-01T22:00:00-10:00' },
      { ...pair[1], occurredAt: '2026-12-02T06:00:00-10:00' },
    ], { ...day, workEndTime: '13:00' })
    expect(res.body?.data.preview).toMatchObject([{ workDate: DAY, status: 'normal', workMinutes: 480 }])
  })
  it('does not apply the previous day’s segment gate to an unrelated day shift', async () => {
    previousNightAssignment = true
    assignedSegments = 2
    const res = await rules([event('check_in', '2026-12-02T09:00'), event('check_out', '2026-12-02T18:00')], day)
    expect(res.body?.data.preview).toMatchObject([{ workDate: '2026-12-02', status: 'normal', workMinutes: 540 }])
  })
  it('requires workDate for an off-window checkout instead of splitting it, and accepts an explicit date', async () => {
    const late = event('check_out', '2026-12-02T06:15')
    const res = await rules([pair[0], late])
    expect(res).toMatchObject({ statusCode: 422, body: { error: { code: 'WORK_DATE_ATTRIBUTION_AMBIGUOUS' } } })
    const fixed = await rules([pair[0], { ...late, workDate: DAY }])
    expect(fixed.body?.data.preview).toMatchObject([{ workDate: DAY, status: 'normal', workMinutes: 495 }])
  })
  it('asks for workDate where night checkout and the next shift start overlap', async () => {
    previousNightAssignment = true
    const res = await rules(pair, { ...day, workStartTime: '06:00' })
    expect(res.statusCode).toBe(422)
    expect(res.body?.error?.message).toMatch(/workDate/)
  })
})
