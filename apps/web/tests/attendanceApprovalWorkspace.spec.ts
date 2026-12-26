import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, reactive, ref, type App } from 'vue'
import Workspace from '../src/views/approval/AttendanceApprovalWorkspace.vue'
import { apiFetch } from '../src/utils/api'
import { ApprovalApiError, listApprovals } from '../src/approvals/api'
import { attendanceSessionGuardKey, createAttendanceSessionGuard } from '../src/composables/useAttendanceSessionGuard'

const route = reactive({ query: {} as Record<string, string> })
const select = vi.fn()
let actor = 'scheduler'
let platformOnly = false
let permissions: string[] = []
vi.mock('vue-router', async importOriginal => ({
  ...await importOriginal<typeof import('vue-router')>(), useRoute: () => route,
}))
vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))
vi.mock('../src/approvals/api', async importOriginal => ({
  ...await importOriginal<typeof import('../src/approvals/api')>(), listApprovals: vi.fn(),
}))
const zh = ref(true)
let deviceZone: string | null = 'Asia/Shanghai'
vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ isZh: zh }) }))
vi.mock('../src/views/attendance/attendanceCompanyZoneDisplay', async importOriginal => ({
  ...await importOriginal<typeof import('../src/views/attendance/attendanceCompanyZoneDisplay')>(),
  readDeviceTimezone: () => deviceZone,
}))
vi.mock('../src/composables/useAuth', () => ({ useAuth: () => ({
  buildAuthHeaders: () => ({}), getCurrentUserId: async () => actor,
  getAccessSnapshot: () => ({ isAdmin: false, permissions }),
  hasPermission: (p: string) => platformOnly && p === 'approvals:read',
}) }))
vi.mock('../src/composables/useSessionOrg', () => ({ useSessionOrg: () => ({
  orgs: ref(['组织甲', '组织乙']), selectedOrgId: ref(''), loading: ref(false), switching: ref(false),
  errorMessage: ref(''), loadSessionOrgs: vi.fn(), switchSessionOrg: select,
}) }))
const send = vi.mocked(apiFetch)
let app: App
let root: HTMLElement
const reply = (data: object, status = 200) => new Response(JSON.stringify(
  status === 200 ? { ok: true, data } : { ok: false, error: data },
), { status })
const first = { id: 'a', user_id: 'employee-a', user_name: '林宁', request_type: 'schedule_dispatch', work_date: '2026-12-09', status: 'pending' }
const second = { ...first, id: 'b', user_id: 'employee-b', delegate_id: 'scheduler', delegate_name: '沈舟' }
function mount() {
  root = document.createElement('div')
  app = createApp(Workspace)
  app.provide(attendanceSessionGuardKey, createAttendanceSessionGuard('', () => actor))
  app.component('RouterLink', defineComponent({ setup: (_, { slots }) => () => h('a', slots.default?.()) }))
  app.mount(root)
}
async function rendered() {
  await vi.waitFor(() => expect(root.textContent).not.toContain('加载中…'))
  await nextTick()
}
const button = (label: string) => [...root.querySelectorAll('button')].find(b => b.textContent === label)
beforeEach(() => {
  actor = 'scheduler'
  platformOnly = false
  permissions = []
  route.query = {}
  zh.value = true
  deviceZone = 'Asia/Shanghai'
  vi.clearAllMocks()
  vi.spyOn(window, 'confirm').mockReturnValue(true)
})
afterEach(() => { app?.unmount(); vi.restoreAllMocks() })

it.each([
  ['list', 'FORBIDDEN', 'Authenticated organization not found'],
  ['detail', 'FORBIDDEN', 'Authenticated organization not found'],
  ['list', 'SESSION_ORG_REQUIRED', 'An authenticated session organization is required'],
  ['detail', 'SESSION_ORG_REQUIRED', 'An authenticated session organization is required'],
])('guides a session without a signed organization to the selector on %s (%s)', async (view, code, message) => {
  if (view === 'detail') route.query = { requestId: 'b' }
  send.mockImplementation(async () => reply({ code, message }, 403))
  mount()
  await rendered()
  expect(root.textContent).toContain('请选择会话组织以查看考勤审批')
  expect(root.textContent).toContain('若没有可选组织，请联系管理员添加组织成员资格')
  const chooser = root.querySelector('select')!
  chooser.value = '组织乙'
  chooser.dispatchEvent(new Event('change'))
  expect(select).toHaveBeenCalledWith('组织乙')
})

it.each(['list', 'detail'])('reports another 403 on the attendance reads without the organization selector on %s', async view => {
  if (view === 'detail') route.query = { requestId: 'b' }
  send.mockImplementation(async () => reply({ code: 'FORBIDDEN', message: 'Insufficient permissions' }, 403))
  mount()
  await rendered()
  expect(root.textContent).toContain('当前无法读取考勤审批')
  expect(root.querySelector('select')).toBeNull()
})

it('guides a platform-list viewer without a signed organization to the selector', async () => {
  platformOnly = true
  vi.mocked(listApprovals).mockRejectedValue(new ApprovalApiError('Session organization required', 403, 'SESSION_ORG_REQUIRED'))
  mount()
  await rendered()
  expect(listApprovals).toHaveBeenCalledWith(expect.objectContaining({ workflowKey: 'attendance.request', tab: 'pending' }))
  expect(root.textContent).toContain('请选择会话组织以查看考勤审批')
  expect(root.querySelector('select')).toBeTruthy()
  expect(root.textContent).not.toContain('当前无法读取考勤审批')
})

it('reports other platform-list failures without the organization selector', async () => {
  platformOnly = true
  vi.mocked(listApprovals).mockRejectedValue(new ApprovalApiError('Forbidden', 403, 'FORBIDDEN'))
  mount()
  await rendered()
  expect(root.textContent).toContain('当前无法读取考勤审批')
  expect(root.querySelector('select')).toBeNull()
})

describe('delegated employee identity', () => {
  it('shows only the filer id when the filer name is not available in this organization', async () => {
    send.mockImplementation(async path => reply(String(path).includes('approval-inbox')
      ? { items: [{ ...second, delegate_name: null }], total: 1 } : { request: { ...second, delegate_name: null } }))
    mount()
    await rendered()
    expect(root.querySelector('li')?.textContent).toContain('代办人：用户 scheduler')
    expect(root.textContent).not.toContain('沈舟')
    route.query = { requestId: 'b' }
    await nextTick()
    await rendered()
    expect(root.querySelector('article')?.textContent).toContain('代办人：用户 scheduler')
  })

  it('distinguishes same-name employees on the same day and identifies only the delegated row and detail', async () => {
    send.mockImplementation(async path => reply(String(path).includes('approval-inbox')
      ? { items: [first, second], total: 2 } : { request: second }))
    mount()
    await rendered()
    const rows = [...root.querySelectorAll('li')]
    expect(rows[0].textContent).toContain('林宁 (employee-a)')
    expect(rows[0].textContent).not.toContain('代办人')
    expect(rows[1].textContent).toContain('林宁 (employee-b)')
    expect(rows[1].textContent).toContain('代办人：沈舟 (scheduler)')
    route.query = { requestId: 'b' }
    await nextTick()
    await rendered()
    expect(root.querySelector('article')?.textContent).toContain('员工 · 林宁 (employee-b)')
    expect(root.querySelector('article')?.textContent).toContain('代办人：沈舟 (scheduler)')
  })

  it('uses scoped subject names even when both requester snapshots pair an employee ID with the filing label', async () => {
    platformOnly = true
    const items = [first, { ...second, user_name: null }].map(r => ({
      id: r.id, title: '调度 · ' + r.work_date, formSnapshot: { attendanceRequestId: r.id, userId: r.user_id },
      requester: { id: r.user_id, name: '沈舟' },
      subject: { userId: r.user_id, userName: r.user_name, delegateId: 'delegate_id' in r ? r.delegate_id : null,
        delegateName: 'delegate_name' in r ? r.delegate_name : null },
    }))
    vi.mocked(listApprovals).mockResolvedValue({ data: items as Awaited<ReturnType<typeof listApprovals>>['data'], total: 2 })
    mount()
    await rendered()
    expect([...root.querySelectorAll('li strong')].map(el => el.textContent)).toEqual(['林宁 (employee-a)', '用户 employee-b'])
    expect(root.querySelectorAll('li')[1].textContent).toContain('代办人：沈舟 (scheduler)')
  })
})

it.each(['attendance:approve', 'attendance:admin'])('shows an own pending request without a decision form for %s', async permission => {
  actor = first.user_id
  permissions = [permission]
  route.query = { requestId: first.id }
  send.mockImplementation(async () => reply({ request: first }))
  mount()
  await rendered()
  expect(root.querySelector('article')?.textContent).toContain('不能办理与本人有关的考勤单')
  expect(root.querySelector('article form')).toBeNull()
  expect(button('批准')).toBeUndefined()
  expect(button('驳回')).toBeUndefined()
})

it('does not show the involvement notice to an employee who cannot decide attendance requests', async () => {
  actor = first.user_id
  route.query = { requestId: first.id }
  send.mockImplementation(async () => reply({ request: first }))
  mount()
  await rendered()
  expect(root.querySelector('article')?.textContent).toContain('员工 · 林宁 (employee-a)')
  expect(root.querySelector('article')?.textContent).not.toContain('不能办理与本人有关的考勤单')
  expect(root.querySelector('article form')).toBeNull()
})

it('shows the involvement notice instead of a decision form to the approver who filed the request', async () => {
  permissions = ['attendance:approve']
  route.query = { requestId: second.id }
  send.mockImplementation(async () => reply({ request: second }))
  mount()
  await rendered()
  expect(root.querySelector('article')?.textContent).toContain('代办人：沈舟 (scheduler)')
  expect(root.querySelector('article')?.textContent).toContain('不能办理与本人有关的考勤单')
  expect(root.querySelector('article form')).toBeNull()
  expect(button('批准')).toBeUndefined()
})

it.each([false, true])('offers dispatch withdrawal according to server scope (%s)', async allowed => {
  actor = allowed ? 'scheduler' : second.user_id
  route.query = { requestId: 'b' }
  let cancelled = false
  send.mockImplementation(async (path, options) => {
    if (options?.method === 'POST') {
      expect(path).toBe('/api/attendance/schedule-dispatch-requests/b/cancel')
      cancelled = true
    }
    return reply({ request: { ...second, status: cancelled ? 'cancelled' : 'pending' }, canWithdrawDispatch: allowed })
  })
  mount()
  await rendered()
  const withdraw = button('撤回申请')
  expect(Boolean(withdraw)).toBe(allowed)
  if (allowed) {
    withdraw!.click()
    await vi.waitFor(() => expect(root.textContent).toContain('申请已撤回'))
    expect(cancelled).toBe(true)
  }
})

it.each([200, 409])('sends the detail cursor with a W4 operation and handles HTTP %i', async status => {
  actor = 'approver-c'
  route.query = { requestId: 'b' }
  const writes: Record<string, unknown>[] = []
  send.mockImplementation(async (_path, options) => {
    if (options?.method === 'POST') {
      writes.push(JSON.parse(String(options.body)))
      return writes.length === 1 ? reply({ code: 'W4C0_OPERATION_ID_REQUIRED' }, 422) : reply({}, status)
    }
    return reply({ request: { ...second, status: writes.length === 2 && status === 200 ? 'approved' : 'pending' },
      approvalCursor: { node: 'attendance_request_step_1', version: 3 } })
  })
  mount()
  await rendered()
  button('批准')!.click()
  await vi.waitFor(() => expect(root.textContent).toContain(status === 200 ? '办理意见已提交' : '单据状态已变更'))
  expect(writes).toEqual([{}, { expectedApprovalVersion: 3, expectedApprovalNode: 'attendance_request_step_1',
    operationId: expect.stringMatching(/^[0-9a-f-]{36}$/) }])
})

it('blocks decisions while the authoritative swap detail is unavailable', async () => {
  actor = 'approver-c'
  route.query = { requestId: 'b' }
  send.mockImplementation(async path => String(path).includes('shift-swap-requests')
    ? reply({ code: 'FORBIDDEN' }, 403) : reply({ request: { ...second, request_type: 'shift_swap' } }))
  mount()
  await vi.waitFor(() => expect(root.textContent).toContain('最新详情不可用'))
  expect(button('批准')?.disabled).toBe(true)
})

it('requires a fresh review before a second approval step', async () => {
  actor = 'approver-c'
  route.query = { requestId: 'b' }
  let step = 1
  send.mockImplementation(async (_path, options) => {
    if (options?.method === 'POST') step++
    return reply({ request: second, approvalStep: step, approvalCursor: { node: 'step-' + step, version: step } })
  })
  mount()
  await rendered()
  expect(root.textContent).toContain('当前步骤 · 1')
  button('批准')!.click()
  await vi.waitFor(() => expect(root.textContent).toContain('当前步骤 · 2'))
  expect(button('批准')).toBeUndefined()
  button('核对并办理当前步骤')!.click()
  await nextTick()
  expect(button('批准')?.disabled).toBe(false)
})

describe('company-zone request times (owner ruling 2026-12-17)', () => {
  const timed = { ...first, id: 'b', request_type: 'time_correction', org_id: 'org-a',
    requested_in_at: '2026-12-13T01:00:00.000Z', requested_out_at: '2026-12-13T10:00:00.000Z' }
  function context(zone: string) {
    return { resolvedForInstant: '2026-12-13T01:00:00.000Z', effectiveTimezone: zone, timezoneSource: 'system_default',
      mode: 'default_only', policyVersion: 1, referenceId: 'rule-a', version: 1, nextEffectiveBoundary: null,
      currentLocalDate: new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date('2026-12-13T01:00:00.000Z')) }
  }
  function serve(request: object, rulesMe: () => Response) {
    send.mockImplementation(async path => String(path).startsWith('/api/attendance/rules/me') ? rulesMe() : reply({ request }))
  }
  const text = (selector: string) => root.querySelector(selector)?.textContent?.trim() ?? null
  async function open(request: object, rulesMe: () => Response) {
    route.query = { requestId: 'b' }
    serve(request, rulesMe)
    mount()
    await rendered()
    await vi.waitFor(() => expect(root.querySelector('[data-attendance-request-time]')).not.toBeNull())
    await nextTick()
  }

  it('never prints the raw server instant', async () => {
    route.query = { requestId: 'b' }
    serve(timed, () => reply({ orgId: 'org-a', attendanceTimeContext: context('Asia/Shanghai') }))
    mount()
    await rendered()
    await vi.waitFor(() => expect(root.querySelector('article')).not.toBeNull())
    expect(root.querySelector('article')!.textContent).not.toContain('2026-12-13T01:00:00.000Z')
  })

  it('shows the company zone with a page hint and the differing request zone as a labeled secondary line', async () => {
    await open({ ...timed, metadata: { timezoneContextV1: { timezone: 'Asia/Tokyo' } } },
      () => reply({ orgId: 'org-a', attendanceTimeContext: context('Asia/Shanghai') }))
    expect(send).toHaveBeenCalledWith('/api/attendance/rules/me', expect.objectContaining({ omitHeaders: expect.arrayContaining(['x-tenant-id']) }))
    expect(root.querySelector('article')!.textContent).not.toContain('T01:00:00.000Z')
    expect(text('[data-attendance-request-time-hint]')).toBe('以下时间为公司时区 +08:00 · 北京')
    expect(text('[data-attendance-request-time]')).toBe('申请时间 · 2026/12/13 09:00:00 (+08:00 · 北京) – 2026/12/13 18:00:00 (+08:00 · 北京)')
    expect(text('[data-attendance-request-zone]')).toBe('申请时区 2026/12/13 10:00:00 – 2026/12/13 19:00:00（+09:00 · 东京）')
    expect(root.querySelector('article')!.textContent).not.toMatch(/utc|gmt/i)
  })

  it('shows the same in English', async () => {
    zh.value = false
    await open({ ...timed, metadata: { timezoneContextV1: { timezone: 'Asia/Tokyo' } } },
      () => reply({ orgId: 'org-a', attendanceTimeContext: context('Asia/Shanghai') }))
    expect(text('[data-attendance-request-time-hint]')).toBe('Times below are in the company timezone: +08:00 · Asia/Shanghai')
    expect(text('[data-attendance-request-time]')).toBe('Requested time · 12/13/2026, 9:00:00 AM (+08:00 · Asia/Shanghai) – 12/13/2026, 6:00:00 PM (+08:00 · Asia/Shanghai)')
    expect(text('[data-attendance-request-zone]')).toBe('Request zone: 12/13/2026, 10:00:00 AM – 12/13/2026, 7:00:00 PM (+09:00 · Asia/Tokyo)')
  })

  it('hides the secondary line when the request zone has the company offset', async () => {
    await open({ ...timed, metadata: { timezoneContextV1: { timezone: 'Asia/Taipei' } } },
      () => reply({ orgId: 'org-a', attendanceTimeContext: context('Asia/Shanghai') }))
    expect(text('[data-attendance-request-time]')).toContain('09:00:00 (+08:00 · 北京)')
    expect(root.querySelector('[data-attendance-request-zone]')).toBeNull()
  })

  it.each([
    ['refused', () => reply({ code: 'FORBIDDEN' }, 403)],
    ['for another organization', () => reply({ orgId: 'org-b', attendanceTimeContext: context('Asia/Shanghai') })],
  ])('falls back to the labeled request zone when the company zone is %s', async (_name, rulesMe) => {
    await open({ ...timed, metadata: { timezoneContextV1: { timezone: 'Asia/Tokyo' } } }, rulesMe)
    expect(text('[data-attendance-request-time-hint]')).toBe('公司时区未能读取，以下时间按各记录的考勤时区显示')
    expect(text('[data-attendance-request-time]')).toBe('申请时间 · 2026/12/13 10:00:00 (+09:00 · 东京) – 2026/12/13 19:00:00 (+09:00 · 东京)')
    expect(root.querySelector('[data-attendance-request-zone]')).toBeNull()
  })

  it.each([
    ['check-in only', { requested_in_at: '2026-12-13T01:00:00.000Z', requested_out_at: undefined },
      '开始／申请上班时间 · 2026/12/13 09:00:00 (+08:00 · 北京)', '申请时区 2026/12/13 10:00:00（+09:00 · 东京）'],
    ['check-out only', { requested_in_at: undefined, requested_out_at: '2026-12-13T10:00:00.000Z' },
      '结束／申请下班时间 · 2026/12/13 18:00:00 (+08:00 · 北京)', '申请时区 2026/12/13 19:00:00（+09:00 · 东京）'],
  ])('shows only the existing end of a %s request, with its own label', async (_name, ends, primary, zoneLine) => {
    await open({ ...timed, ...ends, metadata: { timezoneContextV1: { timezone: 'Asia/Tokyo' } } },
      () => reply({ orgId: 'org-a', attendanceTimeContext: context('Asia/Shanghai') }))
    expect(text('[data-attendance-request-time]')).toBe(primary)
    expect(text('[data-attendance-request-zone]')).toBe(zoneLine)
    expect(root.querySelector('article')!.textContent).not.toContain('--')
  })

  it('labels a single end in English too', async () => {
    zh.value = false
    await open({ ...timed, requested_out_at: undefined, metadata: { timezoneContextV1: { timezone: 'Asia/Tokyo' } } },
      () => reply({ orgId: 'org-a', attendanceTimeContext: context('Asia/Shanghai') }))
    expect(text('[data-attendance-request-time]')).toBe('Start / requested in · 12/13/2026, 9:00:00 AM (+08:00 · Asia/Shanghai)')
    expect(text('[data-attendance-request-zone]')).toBe('Request zone: 12/13/2026, 10:00:00 AM (+09:00 · Asia/Tokyo)')
  })

  it('keeps every line in place with a placeholder while the company zone is loading', async () => {
    deviceZone = 'America/New_York'
    route.query = { requestId: 'b' }
    let release!: (value: Response) => void
    const rulesMe = new Promise<Response>(resolve => { release = resolve })
    send.mockImplementation(async path => String(path).startsWith('/api/attendance/rules/me') ? rulesMe
      : reply({ request: { ...timed, metadata: { timezoneContextV1: { timezone: 'Asia/Shanghai' } } } }))
    mount()
    await rendered()
    await vi.waitFor(() => expect(root.querySelector('article')).not.toBeNull())
    const lines = () => Array.from(root.querySelector('article')!.children).map(node => node.tagName)
    const loading = lines()
    expect(text('[data-attendance-request-time-hint]')).toBe('…')
    expect(text('[data-attendance-request-time]')).toBe('申请时间 · … – …')
    expect(root.querySelector('article')!.textContent).not.toMatch(/北京|纽约/)

    release(reply({ orgId: 'org-a', attendanceTimeContext: context('Asia/Shanghai') }))
    await vi.waitFor(() => expect(text('[data-attendance-request-time-hint]')).toBe('以下时间为公司时区 +08:00 · 北京'))
    expect(text('[data-attendance-request-time]')).toBe('申请时间 · 2026/12/13 09:00:00 (+08:00 · 北京) – 2026/12/13 18:00:00 (+08:00 · 北京)')
    expect(lines()).toEqual(loading)
  })

  it('the punch time in the details waits for the company zone too', async () => {
    deviceZone = 'America/New_York'
    route.query = { requestId: 'b' }
    let release!: (value: Response) => void
    const rulesMe = new Promise<Response>(resolve => { release = resolve })
    const punch = { ...timed, request_type: 'outdoor_punch',
      metadata: { outdoorPunch: { eventType: 'check_in', occurredAt: '2026-12-13T01:00:00.000Z', timezone: 'Asia/Tokyo', detection: 'marker' } } }
    send.mockImplementation(async path => String(path).startsWith('/api/attendance/rules/me') ? rulesMe : reply({ request: punch }))
    mount()
    await rendered()
    await vi.waitFor(() => expect(text('[data-attendance-zone-primary]')).toBe('…'))
    release(reply({ orgId: 'org-a', attendanceTimeContext: context('Asia/Shanghai') }))
    await vi.waitFor(() => expect(text('[data-attendance-zone-primary]')).toBe('2026/12/13 09:00:00 (+08:00 · 北京)'))
  })

  it('a default rule saved as UTC is a company zone that is not set: labeled device times, and the page says so', async () => {
    deviceZone = 'America/New_York'
    await open({ ...timed, metadata: { timezoneContextV1: { timezone: 'UTC' } } },
      () => reply({ orgId: 'org-a', attendanceTimeContext: context('UTC') }))
    await vi.waitFor(() => expect(text('[data-attendance-request-time-hint]')).toBe('公司时区尚未设置，以下时间按本机时区显示'))
    expect(text('[data-attendance-request-time]')).toBe('申请时间 · 2026/12/12 20:00:00 (-05:00 · 纽约) – 2026/12/13 05:00:00 (-05:00 · 纽约)')
    expect(root.querySelector('[data-attendance-request-zone]')).toBeNull()
  })

  it('a company without a saved default rule: not set until an administrator saves one and the page is opened again', async () => {
    deviceZone = 'America/New_York'
    localStorage.setItem('auth_token', `x.${btoa(JSON.stringify({ sub: 'scheduler', tenantId: 'org-a' }))}.x`)
    try {
      await open({ ...timed, metadata: { timezoneContextV1: { timezone: 'UTC' } } },
        () => reply({ code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED' }, 422))
      await vi.waitFor(() => expect(text('[data-attendance-request-time-hint]')).toBe('公司时区尚未设置，以下时间按本机时区显示'))
      expect(text('[data-attendance-request-time]')).toBe('申请时间 · 2026/12/12 20:00:00 (-05:00 · 纽约) – 2026/12/13 05:00:00 (-05:00 · 纽约)')

      app.unmount()
      await open(timed, () => reply({ orgId: 'org-a', attendanceTimeContext: context('Asia/Shanghai') }))
      await vi.waitFor(() => expect(text('[data-attendance-request-time-hint]')).toBe('以下时间为公司时区 +08:00 · 北京'))
    } finally {
      localStorage.removeItem('auth_token')
    }
  })

  it.each([
    ['New York, spring', 'America/New_York', '2026-03-08T03:00:00.000Z', '2026-03-08T10:00:00.000Z', '以下时间为公司时区 纽约',
      '2026/3/7 22:00:00 (-05:00 · 纽约) – 2026/3/8 06:00:00 (-04:00 · 纽约)', '申请时区 2026/3/8 08:30:00 – 2026/3/8 15:30:00（+05:30 · 加尔各答）'],
    ['New York, autumn', 'America/New_York', '2026-11-01T02:00:00.000Z', '2026-11-01T11:00:00.000Z', '以下时间为公司时区 纽约',
      '2026/10/31 22:00:00 (-04:00 · 纽约) – 2026/11/1 06:00:00 (-05:00 · 纽约)', '申请时区 2026/11/1 07:30:00 – 2026/11/1 16:30:00（+05:30 · 加尔各答）'],
    ['London, spring', 'Europe/London', '2026-03-28T22:00:00.000Z', '2026-03-29T05:00:00.000Z', '以下时间为公司时区 伦敦',
      '2026/3/28 22:00:00 (+00:00 · 伦敦) – 2026/3/29 06:00:00 (+01:00 · 伦敦)', '申请时区 2026/3/29 03:30:00 – 2026/3/29 10:30:00（+05:30 · 加尔各答）'],
    ['London, autumn', 'Europe/London', '2026-10-24T21:00:00.000Z', '2026-10-25T06:00:00.000Z', '以下时间为公司时区 伦敦',
      '2026/10/24 22:00:00 (+01:00 · 伦敦) – 2026/10/25 06:00:00 (+00:00 · 伦敦)', '申请时区 2026/10/25 02:30:00 – 2026/10/25 11:30:00（+05:30 · 加尔各答）'],
    ['Kolkata, no change', 'Asia/Kolkata', '2026-10-24T21:00:00.000Z', '2026-10-25T06:00:00.000Z', '以下时间为公司时区 +05:30 · 加尔各答',
      '2026/10/25 02:30:00 (+05:30 · 加尔各答) – 2026/10/25 11:30:00 (+05:30 · 加尔各答)', null],
  ])('an overnight request across a clock change of the company zone: %s', async (_name, zone, from, to, sentence, primary, secondary) => {
    await open({ ...timed, requested_in_at: from, requested_out_at: to, metadata: { timezoneContextV1: { timezone: 'Asia/Kolkata' } } },
      () => reply({ orgId: 'org-a', attendanceTimeContext: context(zone) }))
    await vi.waitFor(() => expect(text('[data-attendance-request-time-hint]')).toBe(sentence))
    expect(text('[data-attendance-request-time]')).toBe(`申请时间 · ${primary}`)
    expect(text('[data-attendance-request-zone]')).toBe(secondary)
  })

  it('falls back to the labeled device zone, never GMT, when neither zone is known', async () => {
    deviceZone = 'Asia/Tokyo'
    await open(timed, () => reply({ code: 'FORBIDDEN' }, 403))
    expect(text('[data-attendance-request-time-hint]')).toBe('公司时区未能读取，以下时间按本机时区显示')
    expect(text('[data-attendance-request-time]')).toBe('申请时间 · 2026/12/13 10:00:00 (+09:00 · 东京) – 2026/12/13 19:00:00 (+09:00 · 东京)')
    expect(root.querySelector('article')!.textContent).not.toMatch(/utc|gmt|\.000Z/i)
  })

  describe('other display zones of the organization', () => {
    const plain = (selector: string) => root.querySelector(selector)?.textContent?.replace(/\s/g, ' ') ?? null
    const otherZones = () => plain('[data-attendance-other-zones]')
    const tokyoRequest = { ...timed, metadata: { timezoneContextV1: { timezone: 'Asia/Tokyo' } } }
    const inZone = (zone: string, displayTimezones?: string[], orgId = 'org-a') => () =>
      reply({ orgId, attendanceTimeContext: context(zone), ...(displayTimezones ? { displayTimezones } : {}) })

    it('without a list: no new element, and the same requests as with one', async () => {
      await open(tokyoRequest, inZone('Asia/Shanghai'))
      const lines = () => Array.from(root.querySelector('article')!.children).map(node => node.tagName)
      const without = lines()
      const reads = send.mock.calls.map(call => String(call[0]))
      expect(root.querySelector('[data-attendance-other-zones]')).toBeNull()
      app.unmount()
      send.mockClear()
      await open(tokyoRequest, inZone('Asia/Shanghai', ['Asia/Tokyo']))
      expect(otherZones()).not.toBeNull()
      expect(lines()).toHaveLength(without.length + 1)
      expect(send.mock.calls.map(call => String(call[0]))).toEqual(reads)
    })

    it.each([
      ['Asia/Shanghai', ['Asia/Tokyo', 'America/New_York', 'Europe/London'],
        '其他时区：东京 12/13 10:00 – 19:00 · 纽约 12/12 20:00 – 12/13 05:00 · 伦敦 12/13 01:00 – 10:00',
        'Other zones: Tokyo 12/13, 10:00 AM – 7:00 PM · New York 12/12, 8:00 PM – 12/13, 5:00 AM · London 12/13, 1:00 AM – 10:00 AM'],
      ['America/New_York', ['Europe/London', 'Asia/Kolkata'],
        '其他时区：伦敦 12/13 01:00 – 10:00 · 加尔各答 12/13 06:30 – 15:30',
        'Other zones: London 12/13, 1:00 AM – 10:00 AM · Kolkata 12/13, 6:30 AM – 3:30 PM'],
    ])('company %s: the line follows the request zone, in both languages', async (company, listed, inZh, inEn) => {
      await open(tokyoRequest, inZone(company, listed))
      expect(otherZones()).toBe(inZh)
      expect(root.querySelector('[data-attendance-request-zone]')?.nextElementSibling).toBe(root.querySelector('[data-attendance-other-zones]'))
      zh.value = false
      await nextTick()
      expect(otherZones()).toBe(inEn)
    })

    it.each([
      ['the company zone is refused', () => reply({ code: 'FORBIDDEN' }, 403)],
      ['another organization answered', inZone('Asia/Shanghai', ['Asia/Tokyo'], 'org-b')],
      ['the company zone is not set', inZone('UTC', ['Asia/Tokyo'])],
    ])('shows nothing when %s, because the main time is not the company time', async (_name, rulesMe) => {
      deviceZone = 'America/New_York'
      await open(timed, rulesMe)
      expect(text('[data-attendance-request-time]')).toContain('(-05:00 · 纽约)')
      expect(otherZones()).toBeNull()
    })

    it('shows nothing while the company zone is loading', async () => {
      route.query = { requestId: 'b' }
      let release!: (value: Response) => void
      const rulesMe = new Promise<Response>(resolve => { release = resolve })
      send.mockImplementation(async path => String(path).startsWith('/api/attendance/rules/me') ? rulesMe : reply({ request: timed }))
      mount()
      await rendered()
      await vi.waitFor(() => expect(text('[data-attendance-request-time]')).toBe('申请时间 · … – …'))
      expect(otherZones()).toBeNull()
      release(inZone('Asia/Shanghai', ['Asia/Tokyo'])())
      await vi.waitFor(() => expect(otherZones()).toBe('其他时区：东京 10:00 – 19:00'))
    })

    it('a trip keeps its destination block and shows the listed zones too', async () => {
      route.query = { requestId: 'b' }
      const trip = { destinationTimezone: 'Asia/Tokyo', userId: 'employee-a', startAt: timed.requested_in_at, endAt: timed.requested_out_at }
      send.mockImplementation(async path => {
        const url = String(path)
        if (url.startsWith('/api/attendance/rules/me')) return inZone('Asia/Shanghai', ['Asia/Tokyo'])()
        const request = { ...timed, request_type: 'business_trip' }
        if (url.includes('/business-trip-requests/')) return reply({ request, businessTrip: { requestId: 'b', orgId: 'org-a', ...trip } })
        return reply({ request })
      })
      mount()
      await rendered()
      await vi.waitFor(() => expect(root.querySelectorAll('[data-attendance-zone-secondary]')).toHaveLength(2))
      expect(text('[data-attendance-zone-secondary]')).toBe('目的地时间 2026/12/13 10:00:00（+09:00 · 东京）')
      expect(otherZones()).toBe('其他时区：东京 10:00 – 19:00')
      expect(root.querySelectorAll('[data-attendance-other-zones]')).toHaveLength(1)
    })
  })
})

describe('cancel-round stamps in the company zone (owner ruling 2026-12-17)', () => {
  function context(zone: string) {
    return { resolvedForInstant: '2026-09-29T02:00:00.000Z', effectiveTimezone: zone, timezoneSource: 'system_default',
      mode: 'default_only', policyVersion: 1, referenceId: 'rule-a', version: 1, currentLocalDate: '2026-09-29', nextEffectiveBoundary: null }
  }
  const pending = { requestId: 'req-1', roundId: 'round-1', engineInstanceId: 'cr_1', requesterUserId: 'emp_1', requesterName: '张三',
    requestType: 'leave', startAt: '2026-09-30T01:00:00.000Z', endAt: '2026-09-30T09:00:00.000Z', launchedAt: '2026-09-29T02:00:00.000Z' }
  const round = { roundId: 'round-1', engineInstanceId: 'cr_1', outcome: 'pending', status: 'cancellation_pending_approval',
    startedAt: '2026-09-29T01:00:00.000Z', endedAt: null, closeReason: null, blockCode: null, closedBySystem: false,
    canWithdraw: false, withdrawBlockedReason: 'APPROVAL_REVOKE_FORBIDDEN', cancellationOutcome: null,
    deliveries: [{ channelType: 'dingtalk_todo', status: 'delivered', attempts: 1, createdAt: '2026-09-29T01:00:00.000Z',
      lastAttemptAt: '2026-09-29T01:00:00.000Z', updatedAt: '2026-09-29T01:00:05.000Z' }] }
  const leave = { ...first, id: 'b', user_id: 'scheduler', request_type: 'leave', status: 'approved', org_id: 'org-a', work_date: '2026-09-30' }
  function serve(rulesMe: () => Response | Promise<Response>, total = 0) {
    send.mockImplementation(async path => {
      const url = String(path)
      if (url.startsWith('/api/attendance/rules/me')) return rulesMe()
      if (url.startsWith('/api/attendance/cancel-rounds/pending')) return reply({ items: [pending], total: 1 })
      if (/\/cancel-round$/.test(url)) return reply({ requestId: 'req-1', documentInstanceId: 'apv_1', entryEnabled: false, round })
      if (url.startsWith('/api/attendance/approval-inbox')) return reply({ items: total ? [first] : [], total })
      return reply({ request: leave })
    })
  }
  const stamp = (selector: string) => root.querySelector(selector)?.textContent?.trim() ?? null

  it('shows the approver panel stamps in the company zone on the pending list', async () => {
    deviceZone = 'America/New_York'
    permissions = ['attendance:approve']
    serve(() => reply({ orgId: 'org-a', attendanceTimeContext: context('Asia/Shanghai') }))
    mount()
    await rendered()
    await vi.waitFor(() => expect(root.querySelector('[data-cancel-round-pending-launched]')).not.toBeNull())
    await vi.waitFor(() => expect(stamp('[data-cancel-round-pending-launched]')).toContain('(+08:00 · 北京)'))
    expect(stamp('[data-cancel-round-pending-launched]')).toBe('撤销发起于: 2026/9/29 10:00:00 (+08:00 · 北京)')
    expect(stamp('[data-cancel-round-pending-period]')).toBe('单据时间: 2026/9/30 09:00:00 (+08:00 · 北京) – 2026/9/30 17:00:00 (+08:00 · 北京)')
  })

  it('labels the approver panel stamps with the device zone when the company zone cannot be read', async () => {
    deviceZone = 'America/New_York'
    permissions = ['attendance:approve']
    serve(() => reply({ code: 'FORBIDDEN' }, 403))
    mount()
    await rendered()
    await vi.waitFor(() => expect(stamp('[data-cancel-round-pending-launched]')).toContain('纽约'))
    expect(stamp('[data-cancel-round-pending-launched]')).toBe('撤销发起于: 2026/9/28 22:00:00 (-04:00 · 纽约)')
    expect(root.textContent).not.toMatch(/gmt|utc/i)
  })

  it('shows a placeholder for the stamps while the company zone is loading, never the device zone', async () => {
    deviceZone = 'America/New_York'
    permissions = ['attendance:approve']
    let release!: (value: Response) => void
    serve(() => new Promise<Response>(resolve => { release = resolve }))
    mount()
    await rendered()
    await vi.waitFor(() => expect(stamp('[data-cancel-round-pending-launched]')).toBe('撤销发起于: …'))
    release(reply({ orgId: 'org-a', attendanceTimeContext: context('Asia/Shanghai') }))
    await vi.waitFor(() => expect(stamp('[data-cancel-round-pending-launched]')).toBe('撤销发起于: 2026/9/29 10:00:00 (+08:00 · 北京)'))
  })

  it('a page change reads the zone again after a failed read, and stops once it is known', async () => {
    deviceZone = 'America/New_York'
    permissions = ['attendance:approve']
    const answers = [
      () => reply({ code: 'UNAVAILABLE' }, 503),
      () => reply({ code: 'UNAVAILABLE' }, 503),
      () => reply({ orgId: 'org-a', attendanceTimeContext: context('Asia/Shanghai') }),
    ]
    serve(() => answers.shift()!(), 60)
    const rulesMeCalls = () => send.mock.calls.filter(([path]) => String(path).startsWith('/api/attendance/rules/me')).length
    const turn = async (label: string) => {
      button(label)!.click()
      await nextTick()
      await rendered()
      for (let i = 0; i < 20; i++) await Promise.resolve()
      await nextTick()
    }
    mount()
    await rendered()
    await vi.waitFor(() => expect(stamp('[data-cancel-round-pending-launched]')).toContain('纽约'))
    expect(rulesMeCalls()).toBe(1)
    await turn('下一页')
    expect(rulesMeCalls()).toBe(2)
    expect(stamp('[data-cancel-round-pending-launched]')).toContain('纽约')
    await turn('下一页')
    expect(rulesMeCalls()).toBe(3)
    await vi.waitFor(() => expect(stamp('[data-cancel-round-pending-launched]')).toBe('撤销发起于: 2026/9/29 10:00:00 (+08:00 · 北京)'))
    await turn('上一页')
    expect(rulesMeCalls()).toBe(3)
  })

  it('shows the requester panel delivery stamps in the company zone', async () => {
    deviceZone = 'America/New_York'
    actor = 'scheduler'
    route.query = { requestId: 'b' }
    serve(() => reply({ orgId: 'org-a', attendanceTimeContext: context('Asia/Shanghai') }))
    mount()
    await rendered()
    await vi.waitFor(() => expect(root.querySelector('[data-cancel-round-delivery-created]')).not.toBeNull())
    await vi.waitFor(() => expect(stamp('[data-cancel-round-delivery-created]')).toContain('北京'))
    expect(stamp('[data-cancel-round-delivery-created]')).toBe('创建于 2026/9/29 09:00:00 (+08:00 · 北京)')
  })
})
