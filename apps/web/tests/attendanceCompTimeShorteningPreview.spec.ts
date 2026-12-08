import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, reactive, type App } from 'vue'
import Workspace from '../src/views/approval/AttendanceApprovalWorkspace.vue'
import { attendanceSessionGuardKey, createAttendanceSessionGuard } from '../src/composables/useAttendanceSessionGuard'
import { apiFetch } from '../src/utils/api'

const route = reactive({ query: { requestId: 'request-a', tab: 'mine' } })
const actor = 'employee-a'
const workDate = '2026-12-08'
let principal = actor
let root: HTMLDivElement
let app: App | undefined
const send = vi.mocked(apiFetch)
vi.mock('vue-router', () => ({ useRoute: () => route }))
vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))
vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ isZh: { value: true } }) }))
vi.mock('../src/composables/useAuth', () => ({ useAuth: () => ({
  buildAuthHeaders: () => ({}), getAccessSnapshot: () => ({ roles: [], permissions: [] }),
  hasPermission: () => false, getCurrentUserId: () => Promise.resolve(actor),
}) }))
vi.mock('../src/views/approval/AttendanceApprovalRequestDetails.vue', () => ({ default: { render: () => null } }))
vi.mock('../src/views/attendance/AttendanceCancelRoundPanel.vue', () => ({ default: { render: () => null } }))
vi.mock('../src/views/attendance/AttendanceCancelRoundApproverPanel.vue', () => ({ default: { render: () => null } }))

const detail = (id = 'request-a') => ({
  id, user_id: actor, work_date: workDate, status: 'approved', request_type: 'leave',
  metadata: { leaveType: { code: 'comp_time' }, minutes: 120 },
})
function reply(data: unknown, status = 200) {
  return new Response(JSON.stringify({ ok: status === 200, data }), { status })
}
function result(target = 60, range = false) {
  const start = range ? '2026-12-08T09:00:00.000Z' : null
  return {
    requestId: 'request-a', workDate, mode: range ? 'time_range' : 'minutes_only',
    original: { minutes: 120, requestedInAt: start, requestedOutAt: range ? '2026-12-08T11:00:00.000Z' : null },
    proposed: { minutes: target, requestedInAt: start, requestedOutAt: range ? '2026-12-08T10:00:00.000Z' : null },
    reductionMinutes: 120 - target, balanceEffect: 'not_calculated', readOnly: true, submittable: false,
  }
}
function delayed() {
  let resolve!: (value: Response) => void
  const promise = new Promise<Response>(finish => { resolve = finish })
  return { promise, resolve }
}
async function flush() {
  for (let i = 0; i < 15; i++) await Promise.resolve()
  await nextTick()
}
async function mount(options: { flag?: unknown, request?: ReturnType<typeof detail> } = {}) {
  const request = options.request ?? detail()
  send.mockResolvedValueOnce(reply({ request, compTimeShorteningPreviewEnabled: options.flag }))
  app = createApp(Workspace)
  app.component('RouterLink', { render: () => null })
  app.provide(attendanceSessionGuardKey, createAttendanceSessionGuard('org-a', () => principal))
  app.mount(root)
  await flush()
}
const section = () => root.querySelector<HTMLElement>('[data-comp-time-shortening-preview]')
function input(value: string) {
  const field = section()!.querySelector<HTMLInputElement>('input')!
  field.value = value
  field.dispatchEvent(new Event('input'))
}
function submit() {
  section()!.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
}
const previewPath = '/api/attendance/requests/request-a/comp-time-shortening-preview'
beforeEach(() => {
  send.mockReset()
  route.query.requestId = 'request-a'
  principal = actor
  root = document.createElement('div')
  document.body.appendChild(root)
})
afterEach(() => { app?.unmount(); app = undefined; root.remove() })

describe('shortening approved comp-time leave from the approval center', () => {
  it.each([undefined, false, 'true', 1])('keeps the original detail unchanged when capability is %s', async flag => {
    await mount({ flag })
    expect(section()).toBeNull()
    expect(root.textContent).toContain('已批准')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it.each([
    { user_id: 'other-user' }, { status: 'pending' }, { status: 'rejected' }, { request_type: 'overtime' },
    { metadata: { leaveType: { code: 'annual' }, minutes: 120 } },
  ])('hides the preview on an ineligible detail %j', async override => {
    await mount({ flag: true, request: { ...detail(), ...override } })
    expect(section()).toBeNull()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it.each(['minutes_only', 'time_range'])('previews %s without a submission or balance change', async mode => {
    await mount({ flag: true })
    expect(section()!.textContent).toContain('不提交变更，也不计算额度返还')
    expect(send).toHaveBeenCalledTimes(1)
    input('60')
    send.mockResolvedValueOnce(reply(result(60, mode === 'time_range')))
    submit()
    await flush()
    expect(send.mock.calls.slice(1)).toEqual([[previewPath, { method: 'POST', body: '{"minutes":60}' }]])
    const fields = [...section()!.querySelectorAll('dd')].map(el => el.textContent)
    expect(fields.slice(0, 3)).toEqual(['120 分钟', '60 分钟', '60 分钟'])
    expect(fields.length).toBe(mode === 'time_range' ? 5 : 3)
    if (mode === 'time_range') {
      expect(fields[3]).toContain('GMT')
      expect(fields[4]).toContain('GMT')
      expect(fields[3]).not.toBe(fields[4])
    }
    expect(section()!.querySelectorAll('button')).toHaveLength(1)
  })

  it.each(['', '0', '-1', '1.5'])('does not send an invalid duration %s', async value => {
    await mount({ flag: true })
    input(value); submit(); await flush()
    expect(section()!.querySelector('button')?.disabled).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it.each([403, 404, 409, 422, 500])('renders a refusal without retaining an earlier result (%s)', async status => {
    await mount({ flag: true })
    input('60'); send.mockResolvedValueOnce(reply(result())); submit(); await flush()
    expect(section()!.querySelector('dl')).not.toBeNull()
    input('30'); send.mockResolvedValueOnce(reply({ message: 'private-detail' }, status)); submit(); await flush()
    expect(section()!.querySelector('[role="alert"]')?.textContent).toBeTruthy()
    expect(section()!.querySelector('dl')).toBeNull()
    expect(root.textContent).not.toContain('private-detail')
  })

  it('discards a late response after the duration changes', async () => {
    await mount({ flag: true })
    const first = delayed()
    input('60'); send.mockReturnValueOnce(first.promise); submit()
    input('45'); send.mockResolvedValueOnce(reply(result(45))); submit(); await flush()
    first.resolve(reply(result())); await flush()
    expect([...section()!.querySelectorAll('dd')].map(el => el.textContent)).toEqual(['120 分钟', '45 分钟', '75 分钟'])
  })

  it('discards a late response after opening another request', async () => {
    await mount({ flag: true })
    const first = delayed()
    input('60'); send.mockReturnValueOnce(first.promise); submit()
    send.mockResolvedValueOnce(reply({ request: detail('request-b') }))
    route.query.requestId = 'request-b'; await flush()
    first.resolve(reply(result())); await flush()
    expect(section()).toBeNull()
    expect(root.textContent).not.toContain('预览时长')
  })

  it('discards a late response after the session changes', async () => {
    await mount({ flag: true })
    const first = delayed()
    input('60'); send.mockReturnValueOnce(first.promise); submit()
    principal = 'employee-b'; first.resolve(reply(result())); await flush()
    expect(section()).toBeNull()
    expect(root.textContent).toContain('会话已切换')
  })

  it.each([{ requestId: 'other' }, { workDate: '2026-12-09' }, { readOnly: false }, { submittable: true },
    { balanceEffect: 'refunded' }, { mode: 'other' }, { reductionMinutes: 30 },
  ])('discards an inconsistent response %j', async override => {
    await mount({ flag: true })
    input('60'); send.mockResolvedValueOnce(reply({ ...result(), ...override })); submit(); await flush()
    expect(section()!.querySelector('[role="alert"]')?.textContent).toContain('无法加载预览')
    expect(section()!.querySelector('dl')).toBeNull()
  })
})
