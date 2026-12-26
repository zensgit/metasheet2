import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, reactive, type App } from 'vue'
import { attendanceSessionGuardKey, createAttendanceSessionGuard } from '../src/composables/useAttendanceSessionGuard'
import { useLocale } from '../src/composables/useLocale'
import { apiFetch } from '../src/utils/api'
import AttendanceDisplayTimezonesPanel from '../src/views/attendance/AttendanceDisplayTimezonesPanel.vue'
import { sameAttendanceZone } from '../src/views/attendance/attendanceCompanyZoneDisplay'
import { buildTimezoneOptions } from '../src/views/attendance/attendanceTimezones'

vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))

const ENDPOINT = '/api/attendance/display-timezones'
const send = vi.mocked(apiFetch)
// Runtimes differ in which of its two ids they list for India; the picker offers that one.
const INDIA = buildTimezoneOptions(null).find(zone => sameAttendanceZone(zone, 'Asia/Kolkata'))!
const INDIA_ALIAS = INDIA === 'Asia/Kolkata' ? 'Asia/Calcutta' : 'Asia/Kolkata'
const { isZh, setLocale } = useLocale()
let app: App | null = null
let root: HTMLDivElement
let identity = 'admin-a'
let guard = createAttendanceSessionGuard('', () => identity)
let host = reactive({ active: true, companyTimezone: 'Asia/Shanghai' as string | null })

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const list = (timezones: unknown, version: unknown) => reply({ ok: true, data: { timezones, version } })
const refused = (status: number, code: string) => reply({ ok: false, error: { code, message: 'server text' } }, status)

function mount(props: Partial<typeof host> = {}) {
  host = reactive({ active: true, companyTimezone: 'Asia/Shanghai', ...props })
  app = createApp(defineComponent({ setup: () => () => h(AttendanceDisplayTimezonesPanel, {
    tr: (en: string, zh: string) => (isZh.value ? zh : en), active: host.active, companyTimezone: host.companyTimezone,
  }) }))
  app.provide(attendanceSessionGuardKey, guard)
  app.mount(root)
}
async function settle() {
  for (let i = 0; i < 12; i += 1) { await Promise.resolve(); await nextTick() }
}
async function open(timezones: string[], version: number, props: Partial<typeof host> = {}) {
  send.mockResolvedValueOnce(list(timezones, version))
  mount(props)
  await settle()
}

const pickers = () => Array.from(root.querySelectorAll<HTMLInputElement>('[data-attendance-timezone-query]'))
const values = () => pickers().map(input => input.dataset.attendanceTimezoneValue)
const text = (selector: string) => root.querySelector(selector)?.textContent?.trim() ?? null
const status = () => text('[data-display-timezones-status]')
const refusal = () => text('[data-display-timezones-refusal]')
// The picker adds the ids of its own notes to the same attribute.
const rowMessage = (index: number) => {
  const ids = (pickers()[index]!.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean)
  const notes = ids.map(id => root.querySelector(`#${id}`))
  if (notes.includes(null)) return 'missing element'
  return notes.find(note => note!.matches('[data-display-timezones-row-message]'))?.textContent ?? null
}
const unmatched = (index: number) =>
  pickers()[index]!.closest('[data-attendance-timezone-field]')!.querySelector('[data-attendance-timezone-unmatched]')?.textContent ?? null
const saveButton = () => root.querySelector<HTMLButtonElement>('[data-display-timezones-save]')!
const canSave = () => saveButton().getAttribute('aria-disabled') !== 'true'
const readButton = () => root.querySelector<HTMLButtonElement>('[data-display-timezones-read]')!
const puts = () => send.mock.calls.filter(([, init]) => init?.method === 'PUT')

async function pick(index: number, value: string) {
  const input = pickers()[index]!
  input.focus()
  await nextTick()
  const option = root.querySelector<HTMLButtonElement>(`[data-attendance-timezone-option][data-value="${value}"]`)
  if (!option) throw new Error(`no option ${value}`)
  option.click()
  input.blur()
  await settle()
}
async function type(index: number, value: string) {
  const input = pickers()[index]!
  input.value = value
  input.dispatchEvent(new Event('change'))
  await settle()
}
async function save(answer: Response | Error) {
  if (answer instanceof Error) send.mockRejectedValueOnce(answer)
  else send.mockResolvedValueOnce(answer)
  saveButton().click()
  await settle()
}

beforeEach(() => {
  setLocale('zh-CN')
  identity = 'admin-a'
  guard = createAttendanceSessionGuard('', () => identity)
  send.mockReset()
  send.mockImplementation(async () => { throw new Error('unexpected request') })
  root = document.createElement('div')
  document.body.appendChild(root)
})
afterEach(() => {
  app?.unmount()
  app = null
  root.remove()
  setLocale('en')
})

describe('reading the list', () => {
  it('waits for the section to be shown, then reads once', async () => {
    mount({ active: false })
    await settle()
    expect(send).not.toHaveBeenCalled()
    expect(pickers()).toHaveLength(0)

    send.mockResolvedValueOnce(list(['Europe/London', 'Asia/Kolkata'], 4))
    host.active = true
    await settle()
    expect(send.mock.calls).toEqual([[ENDPOINT]])
    expect(values()).toEqual(['Europe/London', 'Asia/Kolkata', ''])

    host.active = false
    await settle()
    host.active = true
    await settle()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('does not read again by itself after a failed read', async () => {
    send.mockResolvedValueOnce(refused(503, 'ATTENDANCE_TIMEZONE_STORE_UNAVAILABLE'))
    mount()
    await settle()
    host.active = false
    await settle()
    host.active = true
    await settle()
    expect(send).toHaveBeenCalledTimes(1)
    send.mockResolvedValueOnce(list([], 0))
    readButton().click()
    await settle()
    expect(status()).toBe('未设置，各页面只显示公司时区。')
    expect(pickers()).toHaveLength(3)
  })

  it('says it is loading, and shows no picker and no save before the answer', async () => {
    let answer!: (response: Response) => void
    send.mockReturnValueOnce(new Promise<Response>(resolve => { answer = resolve }))
    mount()
    await settle()
    expect(status()).toBe('正在读取附属时区...')
    expect(pickers()).toHaveLength(0)
    expect(saveButton()).toBeNull()
    readButton().click()
    await settle()
    expect(send).toHaveBeenCalledTimes(1)
    answer(list([], 0))
    await settle()
    expect(values()).toEqual(['', '', ''])
    expect(canSave()).toBe(false)
  })

  it.each([
    ['a failed read', () => refused(503, 'ATTENDANCE_TIMEZONE_STORE_UNAVAILABLE'), '未能读取附属时区，暂时不能修改。'],
    ['another organization in the request', () => refused(404, 'NOT_FOUND'), '未能读取附属时区，暂时不能修改。'],
    ['an answer that is not JSON', () => new Response('<html>', { status: 502 }), '未能读取附属时区，暂时不能修改。'],
    ['the table is missing', () => refused(503, 'DB_NOT_READY'), '此功能尚未启用，请联系系统管理员。目前各页面只显示公司时间。'],
    ['no permission', () => refused(403, 'FORBIDDEN'), '没有权限：只有本组织的考勤管理员可以修改附属时区。'],
    ['no database grant', () => refused(403, 'ATTENDANCE_TIMEZONE_FORBIDDEN'), '没有权限：只有本组织的考勤管理员可以修改附属时区。'],
    ['a body of another endpoint', () => reply({ ok: true, data: { items: [], summary: null } }), '未能读取附属时区，暂时不能修改。'],
    ['ok is not true', () => reply({ ok: false, data: { timezones: [], version: 0 } }), '未能读取附属时区，暂时不能修改。'],
    ['a list with a number', () => list(['Asia/Tokyo', 5], 1), '未能读取附属时区，暂时不能修改。'],
    ['more than three', () => list(['Asia/Tokyo', 'Asia/Seoul', 'Europe/London', 'Asia/Kolkata'], 1), '未能读取附属时区，暂时不能修改。'],
    ['no version', () => list(['Asia/Tokyo'], undefined), '未能读取附属时区，暂时不能修改。'],
    ['a version as text', () => list(['Asia/Tokyo'], '1'), '未能读取附属时区，暂时不能修改。'],
    ['a negative version', () => list(['Asia/Tokyo'], -1), '未能读取附属时区，暂时不能修改。'],
    ['a version that is no integer', () => list(['Asia/Tokyo'], 1.5), '未能读取附属时区，暂时不能修改。'],
  ])('%s: the fixed text, no picker, no save, no server text', async (_name, answer, message) => {
    send.mockResolvedValueOnce(answer())
    mount()
    await settle()
    expect(status()).toBe(message)
    expect(pickers()).toHaveLength(0)
    expect(saveButton()).toBeNull()
    expect(refusal()).toBeNull()
    expect(root.textContent).not.toContain('server text')
    expect(readButton()).not.toBeNull()
  })

  it('a read that fails later takes the pickers away', async () => {
    await open(['Asia/Tokyo'], 1)
    expect(pickers()).toHaveLength(3)
    send.mockRejectedValueOnce(new Error('offline'))
    readButton().click()
    await settle()
    expect(status()).toBe('未能读取附属时区，暂时不能修改。')
    expect(pickers()).toHaveLength(0)
  })
})

describe('the company timezone', () => {
  it.each([
    ['Asia/Shanghai', '公司时区：+08:00 · 北京（在上方「时区」修改）', 'Company timezone: +08:00 · Asia/Shanghai (change it in Timezone above)'],
    ['Asia/Kolkata', '公司时区：+05:30 · 加尔各答（在上方「时区」修改）', 'Company timezone: +05:30 · Asia/Kolkata (change it in Timezone above)'],
    [null, '公司时区：未读取到本组织保存的默认规则', 'Company timezone: no saved default rule was read for this organization'],
  ])('%s is named in both languages', async (companyTimezone, zh, en) => {
    await open([], 0, { companyTimezone })
    expect(text('[data-display-timezones-company]')).toBe(zh)
    setLocale('en')
    await nextTick()
    expect(text('[data-display-timezones-company]')).toBe(en)
  })

  it('New York is named with the offset of today', async () => {
    await open([], 0, { companyTimezone: 'America/New_York' })
    expect(text('[data-display-timezones-company]')).toMatch(/^公司时区：-0[45]:00 · 纽约（在上方「时区」修改）$/)
  })

  it.each([
    ['America/New_York', 'US/Eastern', ['Europe/London', INDIA]],
    ['Asia/Kolkata', 'Asia/Calcutta', ['Europe/London', 'America/New_York']],
    ['Asia/Shanghai', 'Asia/Shanghai', ['Asia/Tokyo', 'Asia/Taipei']],
  ])('company %s: its own zone is refused, also as %s; others are not', async (companyTimezone, stored, others) => {
    await open([stored], 1, { companyTimezone })
    expect(rowMessage(0)).toBe('这是公司时区，已作为主要时间显示，请改选或选「不显示」。')
    await pick(0, others[0]!)
    await pick(1, others[1]!)
    expect([rowMessage(0), rowMessage(1)]).toEqual([null, null])
    expect(canSave()).toBe(true)
  })

  it('a listed zone that becomes the company timezone gets the message at once, and must be changed', async () => {
    await open(['Asia/Tokyo', 'Europe/London'], 2)
    expect(rowMessage(0)).toBeNull()
    host.companyTimezone = 'Asia/Tokyo'
    await settle()
    expect(rowMessage(0)).toBe('这是公司时区，已作为主要时间显示，请改选或选「不显示」。')
    await pick(1, INDIA)
    expect(canSave()).toBe(false)
    await pick(0, '')
    expect(canSave()).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
  })
})

describe('the pickers', () => {
  it('offer None first, then cities only', async () => {
    await open([], 0)
    pickers()[0]!.focus()
    await nextTick()
    const options = Array.from(root.querySelectorAll<HTMLElement>('[data-attendance-timezone-option]'))
    expect(options[0]!.dataset.value).toBe('')
    expect(options[0]!.textContent?.trim()).toBe('不显示')
    const zones = options.slice(1).map(option => option.dataset.value!)
    expect(zones).toEqual(expect.arrayContaining(['Europe/London', 'America/New_York', 'Asia/Tokyo']))
    expect(zones.filter(zone => /^(utc|gmt|etc\/)/i.test(zone))).toEqual([])
  })

  it('mark a saved id that is not a city, which the server would refuse in the next save', async () => {
    await open([], 0)
    // The second line: ids a browser knows and the server refuses, because they do not name a region and a city.
    for (const wrong of ['Atlantis', 'Nowhere/City', 'UTC', 'Etc/GMT-7',
      'Japan', 'Portugal', 'CET', 'PRC', 'asia/kolkata', '+12:34', '-12:00', 'SystemV/EST5']) {
      send.mockResolvedValueOnce(list(['Asia/Tokyo', wrong], 1))
      readButton().click()
      await settle()
      expect.soft([rowMessage(0), rowMessage(1)], wrong).toEqual([null, '请从列表中选择城市时区。'])
      await pick(2, 'Europe/London')
      expect.soft(canSave(), wrong).toBe(false)
    }
    await pick(1, '')
    expect(rowMessage(1)).toBeNull()
    expect(canSave()).toBe(true)
  })

  it('keep the zone when a typed text matches none, and say so', async () => {
    await open(['Asia/Tokyo', 'Europe/London'], 1)
    for (const wrong of ['Atlantis', 'Nowhere/City', 'UTC', 'Etc/GMT-7', 'CET', '+12:34', '-12:00']) {
      await type(1, wrong)
      expect.soft([values()[1], unmatched(1), rowMessage(1)], wrong).toEqual(['Europe/London', '没有唯一匹配，已保留原来的值。', null])
      expect.soft(canSave(), wrong).toBe(false)
    }
    await type(1, '')
    expect([values()[1], unmatched(1)]).toEqual(['', null])
    expect(canSave()).toBe(true)
  })

  it.each([
    ['Portugal', 'Europe/Lisbon', null],
    ['asia/kolkata', INDIA, null],
    ['Japan', 'Asia/Tokyo', '与附属时区 1 重复，请改选或选「不显示」。'],
    ['PRC', 'Asia/Shanghai', '这是公司时区，已作为主要时间显示，请改选或选「不显示」。'],
  ])('store the city for its other name %s', async (typed, zone, message) => {
    await open(['Asia/Tokyo'], 1)
    await type(1, typed)
    expect([values()[1], unmatched(1), rowMessage(1)]).toEqual([zone, null, message])
    expect(canSave()).toBe(message === null)
  })

  it('mark a saved id in the wrong case, which the server would refuse in the next save', async () => {
    await open(['Europe/London', 'Asia/TOKYO'], 1)
    expect([rowMessage(0), rowMessage(1)]).toEqual([null, '请从列表中选择城市时区。'])
  })

  it('mark none of the zones they offer', async () => {
    const zones = buildTimezoneOptions(null)
    expect(zones.length).toBeGreaterThan(400)
    await open([], 0, { companyTimezone: null })
    const marked: string[] = []
    for (let start = 0; start < zones.length; start += 3) {
      const three = zones.slice(start, start + 3)
      send.mockResolvedValueOnce(list(three, 1))
      readButton().click()
      await settle()
      expect(values().slice(0, three.length)).toEqual(three)
      three.forEach((zone, index) => { if (rowMessage(index)) marked.push(zone) })
    }
    expect(marked).toEqual([])
  })

  it('store the id of their list for its other name, also when the field is left after Enter', async () => {
    setLocale('en')
    await open([], 0)
    const input = pickers()[0]!
    input.focus()
    input.value = INDIA_ALIAS
    input.dispatchEvent(new Event('input'))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await settle()
    expect(input.value).toBe('+05:30 · Asia/Kolkata')
    // Enter put this label in place of the typed id, so a browser reports a change when the field is left.
    input.dispatchEvent(new Event('change'))
    input.blur()
    await settle()
    expect(values()).toEqual([INDIA, '', ''])
    expect([rowMessage(0), unmatched(0)]).toEqual([null, null])
    expect(canSave()).toBe(true)
  })

  it('say which earlier row has the same zone, also under its other name', async () => {
    await open([INDIA_ALIAS], 1)
    expect(pickers()[0]!.value).toBe('+05:30 · 加尔各答')
    await pick(2, INDIA)
    expect(pickers()[2]!.value).toBe('+05:30 · 加尔各答')
    expect(rowMessage(2)).toBe('与附属时区 1 重复，请改选或选「不显示」。')
    expect(rowMessage(0)).toBeNull()
    expect(canSave()).toBe(false)
    await pick(0, 'Asia/Tokyo')
    expect(rowMessage(2)).toBeNull()
    await pick(1, INDIA)
    expect(rowMessage(2)).toBe('与附属时区 2 重复，请改选或选「不显示」。')
  })

  it('carry their own name, and point to their message', async () => {
    await open(['Asia/Tokyo'], 1)
    expect(root.querySelector('fieldset > legend')?.textContent).toBe('附属显示时区')
    expect(pickers().map(input => input.getAttribute('aria-label'))).toEqual(['附属时区 1', '附属时区 2', '附属时区 3'])
    expect(pickers().map(input => root.querySelector(`label[for="${input.id}"]`)?.textContent)).toEqual(['附属时区 1', '附属时区 2', '附属时区 3'])
    expect(pickers().map(input => input.getAttribute('aria-invalid'))).toEqual([null, null, null])
    await pick(1, 'Asia/Tokyo')
    expect(pickers().map(input => input.getAttribute('aria-invalid'))).toEqual([null, 'true', null])
    expect(rowMessage(1)).toBe('与附属时区 1 重复，请改选或选「不显示」。')
    expect(root.querySelector('[data-display-timezones-status]')?.getAttribute('role')).toBe('status')
  })
})

describe('saving', () => {
  it('sends the chosen zones in screen order with the version read, and nothing else', async () => {
    await open(['Europe/London'], 7, { companyTimezone: 'America/New_York' })
    expect(canSave()).toBe(false)
    saveButton().click()
    await settle()
    expect(puts()).toHaveLength(0)

    await pick(2, INDIA)
    expect(status()).toBe('有未保存的修改。')
    saveButton().focus()
    await save(list(['Europe/London', INDIA], 8))
    expect(puts()).toEqual([[ENDPOINT, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ timezones: ['Europe/London', INDIA], expectedVersion: 7 }),
    }]])
    expect(status()).toBe('附属时区已保存，考勤计算不受影响。总览约一分钟内更新，考勤申请重新打开后更新。')
    expect(refusal()).toBeNull()
    // The empty second picker closed up, as the pages show it.
    expect(values()).toEqual(['Europe/London', INDIA, ''])
    expect(canSave()).toBe(false)
    expect(document.activeElement).toBe(saveButton())
    expect(saveButton().disabled).toBe(false)
    expect(send).toHaveBeenCalledTimes(2)

    // The next save stands on the new version.
    await pick(0, '')
    expect(status()).toBe('有未保存的修改。')
    await save(list([INDIA], 9))
    expect(JSON.parse(String(puts()[1]![1]!.body))).toEqual({ timezones: [INDIA], expectedVersion: 8 })
  })

  it('an order change is a change; an empty picker moved is not', async () => {
    await open(['Asia/Tokyo', 'Europe/London'], 1)
    await pick(0, 'Asia/Seoul')
    await pick(1, 'Asia/Tokyo')
    await pick(0, 'Europe/London')
    expect(canSave()).toBe(true)
    app!.unmount()
    await open(['Asia/Tokyo'], 1)
    await pick(0, '')
    await pick(2, 'Asia/Tokyo')
    expect(canSave()).toBe(false)
    expect(status()).toBe('')
  })

  it('clears the list with three empty pickers', async () => {
    await open(['Asia/Tokyo'], 3)
    await pick(0, '')
    await save(list([], 4))
    expect(JSON.parse(String(puts()[0]![1]!.body))).toEqual({ timezones: [], expectedVersion: 3 })
    expect(status()).toBe('已清空附属时区。总览约一分钟内更新，考勤申请重新打开后更新。')
  })

  it('sends one request for two presses, and takes no edit while it runs', async () => {
    await open([], 0)
    await pick(0, 'Asia/Tokyo')
    let answer!: (response: Response) => void
    send.mockReturnValueOnce(new Promise<Response>(resolve => { answer = resolve }))
    saveButton().click()
    await settle()
    expect(saveButton().textContent?.trim()).toBe('保存中...')
    expect(canSave()).toBe(false)
    // A browser takes the focus from a button that gets the disabled attribute; jsdom does not.
    expect([saveButton().disabled, readButton().disabled]).toEqual([false, false])
    expect(pickers().every(input => input.disabled)).toBe(true)
    saveButton().click()
    readButton().click()
    await type(1, 'Europe/London')
    expect(values()).toEqual(['Asia/Tokyo', '', ''])
    expect(send).toHaveBeenCalledTimes(2)
    answer(list(['Asia/Tokyo'], 1))
    await settle()
    expect(values()).toEqual(['Asia/Tokyo', '', ''])
    expect(saveButton().textContent?.trim()).toBe('保存附属时区')
  })

  const conflict = '其他管理员已修改附属时区，本次没有保存。请重新读取后再改。'
  const unknown = '无法确认是否已保存，请重新读取。'
  const again = '没有保存，请重新读取后再试。'
  const forbidden = '没有权限：只有本组织的考勤管理员可以修改附属时区。'
  it.each([
    ['409', () => refused(409, 'ATTENDANCE_TIMEZONE_CONFIG_CHANGED'), conflict, true],
    ['400 zone', () => refused(400, 'ATTENDANCE_DISPLAY_TIMEZONES_INVALID_ZONE'), '没有保存：服务器不接受其中一个时区，请改选。', false],
    ['422 company zone', () => refused(422, 'ATTENDANCE_DISPLAY_TIMEZONES_COMPANY_ZONE'), '没有保存：其中一个时区现在是公司时区，请改选或选「不显示」。', false],
    ['400 duplicate', () => refused(400, 'ATTENDANCE_DISPLAY_TIMEZONES_DUPLICATE'), again, true],
    ['400 too many', () => refused(400, 'ATTENDANCE_DISPLAY_TIMEZONES_TOO_MANY'), again, true],
    ['400 shape', () => refused(400, 'ATTENDANCE_TIMEZONE_INVALID_INPUT'), again, true],
    ['400 without a body', () => new Response('', { status: 400 }), again, true],
    ['403', () => refused(403, 'ATTENDANCE_TIMEZONE_FORBIDDEN'), forbidden, true],
    ['503 table missing', () => refused(503, 'DB_NOT_READY'), '此功能尚未启用，请联系系统管理员。目前各页面只显示公司时间。', true],
    ['503', () => refused(503, 'ATTENDANCE_TIMEZONE_STORE_UNAVAILABLE'), unknown, true],
    ['500', () => refused(500, 'INTERNAL_ERROR'), unknown, true],
    ['404', () => refused(404, 'NOT_FOUND'), unknown, true],
    ['422 with another code', () => refused(422, 'SOMETHING_ELSE'), unknown, true],
    ['no answer', () => new Error('offline'), unknown, true],
    ['200 that is not JSON', () => new Response('<html>'), unknown, true],
    ['200 with another list', () => list(['Asia/Tokyo'], 6), unknown, true],
    ['200 with another order', () => list(['Europe/London', 'Asia/Tokyo'], 6), unknown, true],
    ['200 with the old version', () => list(['Asia/Tokyo', 'Europe/London'], 5), unknown, true],
    ['200 with a later version', () => list(['Asia/Tokyo', 'Europe/London'], 7), unknown, true],
  ])('%s: one message above the button, the edit is kept, no success text', async (_name, answer, message, staysOnEdit) => {
    await open(['Asia/Tokyo'], 5)
    await pick(1, 'Europe/London')
    await save(answer())
    expect(refusal()).toBe(message)
    // Only an unconfirmed save may have been stored already.
    expect(canSave()).toBe(message !== unknown)
    const alert = root.querySelector('[data-display-timezones-refusal]')!
    expect(alert.getAttribute('role')).toBe('alert')
    expect(alert.compareDocumentPosition(saveButton()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(status()).toBe('有未保存的修改。')
    expect([rowMessage(0), rowMessage(1), rowMessage(2)]).toEqual([null, null, null])
    expect(values()).toEqual(['Asia/Tokyo', 'Europe/London', ''])
    expect(root.textContent).not.toContain('server text')

    await pick(1, INDIA)
    expect(refusal()).toBe(staysOnEdit ? message : null)
    send.mockResolvedValueOnce(list(['Asia/Seoul'], 9))
    readButton().click()
    await settle()
    expect(refusal()).toBeNull()
    expect(values()).toEqual(['Asia/Seoul', '', ''])
    expect(status()).toBe('')
  })
})

it('after a save without an answer, takes no second save before the list was read again', async () => {
  const text = '无法确认是否已保存，请重新读取。'
  await open([], 0)
  await pick(0, 'Europe/London')
  await save(new Error('offline'))
  expect(refusal()).toBe(text)
  // The save had arrived. Sent again with the old version, it would be refused as another administrator's change.
  saveButton().click()
  await settle()
  await pick(1, 'Asia/Tokyo')
  saveButton().click()
  await settle()
  expect(puts()).toHaveLength(1)
  expect(refusal()).toBe(text)
  expect(canSave()).toBe(false)

  send.mockResolvedValueOnce(list(['Europe/London'], 1))
  readButton().click()
  await settle()
  expect(refusal()).toBeNull()
  await pick(1, 'Asia/Tokyo')
  expect(canSave()).toBe(true)
  await save(list(['Europe/London', 'Asia/Tokyo'], 2))
  expect(JSON.parse(String(puts()[1]![1]!.body))).toEqual({ timezones: ['Europe/London', 'Asia/Tokyo'], expectedVersion: 1 })
  expect(status()).toContain('附属时区已保存')
})

describe('the page session', () => {
  it('drops the list and offers nothing when the session changed', async () => {
    await open(['Asia/Tokyo'], 1)
    identity = 'admin-b'
    expect(guard.isCurrent()).toBe(false)
    await settle()
    expect(status()).toBe('会话已切换，请刷新页面。')
    expect(pickers()).toHaveLength(0)
    expect(saveButton()).toBeNull()
    expect(readButton()).toBeNull()
    expect(root.textContent).not.toContain('Asia/Tokyo')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('does not show an answer that arrives after the session changed', async () => {
    let answer!: (response: Response) => void
    send.mockReturnValueOnce(new Promise<Response>(resolve => { answer = resolve }))
    mount()
    await settle()
    identity = 'admin-b'
    answer(list(['Asia/Tokyo'], 1))
    await settle()
    expect(status()).toBe('会话已切换，请刷新页面。')
    expect(pickers()).toHaveLength(0)
  })

  it('does not call a save of the former session saved', async () => {
    await open([], 0)
    await pick(0, 'Asia/Tokyo')
    let answer!: (response: Response) => void
    send.mockReturnValueOnce(new Promise<Response>(resolve => { answer = resolve }))
    saveButton().click()
    await settle()
    identity = 'admin-b'
    answer(list(['Asia/Tokyo'], 1))
    await settle()
    expect(status()).toBe('会话已切换，请刷新页面。')
    expect(refusal()).toBeNull()
  })
})

it('is English throughout when the page is', async () => {
  setLocale('en')
  await open([], 0, { companyTimezone: 'America/New_York' })
  expect(root.querySelector('legend')?.textContent).toBe('Additional display timezones')
  expect(root.textContent).toContain('Calculation, rules, punches and approvals use only the company timezone.')
  expect(status()).toBe('None set. Pages show only the company timezone.')
  expect(pickers()[2]!.getAttribute('aria-label')).toBe('Display timezone 3')
  await pick(0, 'America/New_York')
  expect(rowMessage(0)).toBe('This is the company timezone, already shown as the main time. Choose another or None.')
  await pick(0, 'Europe/London')
  await pick(1, 'Europe/London')
  expect(rowMessage(1)).toBe('Same as display timezone 1. Choose another or None.')
  await type(1, 'Atlantis')
  expect(unmatched(1)).toBe('No unique match. Kept the previous value.')
  await pick(1, INDIA)
  await save(refused(409, 'ATTENDANCE_TIMEZONE_CONFIG_CHANGED'))
  expect(refusal()).toBe('Another administrator changed the list. Nothing was saved. Read it again first.')
  expect(root.textContent).not.toMatch(/[㐀-鿿]/)
})
