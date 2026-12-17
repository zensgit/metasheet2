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

it.each(['list', 'detail'])('guides a session without a signed organization to the selector on %s', async view => {
  if (view === 'detail') route.query = { requestId: 'b' }
  send.mockImplementation(async () => reply({ code: 'FORBIDDEN', message: 'Authenticated organization not found' }, 403))
  mount()
  await rendered()
  expect(root.textContent).toContain('请选择会话组织以查看考勤审批')
  expect(root.textContent).toContain('若没有可选组织，请联系管理员添加组织成员资格')
  const chooser = root.querySelector('select')!
  chooser.value = '组织乙'
  chooser.dispatchEvent(new Event('change'))
  expect(select).toHaveBeenCalledWith('组织乙')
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
      mode: 'default_only', policyVersion: 1, referenceId: 'rule-a', version: 1, currentLocalDate: '2026-12-13', nextEffectiveBoundary: null }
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
    expect(text('[data-attendance-request-zone]')).toBe('考勤时区 2026/12/13 10:00:00 – 2026/12/13 19:00:00（+09:00 · 东京）')
    expect(root.querySelector('article')!.textContent).not.toMatch(/utc|gmt/i)
  })

  it('shows the same in English', async () => {
    zh.value = false
    await open({ ...timed, metadata: { timezoneContextV1: { timezone: 'Asia/Tokyo' } } },
      () => reply({ orgId: 'org-a', attendanceTimeContext: context('Asia/Shanghai') }))
    expect(text('[data-attendance-request-time-hint]')).toBe('Times below are in the company timezone: +08:00 · Asia/Shanghai')
    expect(text('[data-attendance-request-time]')).toBe('Requested time · 12/13/2026, 9:00:00 AM (+08:00 · Asia/Shanghai) – 12/13/2026, 6:00:00 PM (+08:00 · Asia/Shanghai)')
    expect(text('[data-attendance-request-zone]')).toBe('Attendance timezone: 12/13/2026, 10:00:00 AM – 12/13/2026, 7:00:00 PM (+09:00 · Asia/Tokyo)')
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

  it('falls back to the labeled device zone, never GMT, when neither zone is known', async () => {
    deviceZone = 'Asia/Tokyo'
    await open(timed, () => reply({ code: 'FORBIDDEN' }, 403))
    expect(text('[data-attendance-request-time-hint]')).toBe('公司时区未能读取，以下时间按本机时区显示')
    expect(text('[data-attendance-request-time]')).toBe('申请时间 · 2026/12/13 10:00:00 (+09:00 · 东京) – 2026/12/13 19:00:00 (+09:00 · 东京)')
    expect(root.querySelector('article')!.textContent).not.toMatch(/utc|gmt|\.000Z/i)
  })
})
