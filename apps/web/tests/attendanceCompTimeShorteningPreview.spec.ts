import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, reactive, type App } from 'vue'
import Workspace from '../src/views/approval/AttendanceApprovalWorkspace.vue'
import { attendanceSessionGuardKey, createAttendanceSessionGuard } from '../src/composables/useAttendanceSessionGuard'
import { apiFetch } from '../src/utils/api'
import { formatApprovalInstant } from '../src/approvals/instantDisplay'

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
  return new Response(JSON.stringify({ ok: status >= 200 && status < 300, data }), { status })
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
  await new Promise<void>(resolve => setTimeout(resolve, 0))
  await nextTick()
}
type Detail = ReturnType<typeof detail> & { requested_in_at?: string, requested_out_at?: string }
async function mount(options: { flag?: unknown, writeFlag?: unknown, request?: Detail, summary?: Response } = {}) {
  const request = options.request ?? detail()
  send.mockResolvedValueOnce(reply({ request, compTimeShorteningPreviewEnabled: options.flag, compTimeShorteningEnabled: options.writeFlag }))
  if (options.summary) send.mockResolvedValueOnce(options.summary)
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

describe('comp-time shortening applications and decisions', () => {
  const path = '/api/attendance/requests/request-a/comp-time-shortening'
  const pendingRound = {
    id: 'round-a', fingerprint: 'server-fingerprint', status: 'pending', originalMinutes: 120, proposedMinutes: 60,
    comment: null, canDecide: false,
  }
  const workflow = () => root.querySelector<HTMLElement>('[data-comp-time-shortening-workflow]')
  const action = (name: string) => workflow()?.querySelector<HTMLButtonElement>('[data-shortening-' + name + ']') ?? null
  const empty = () => reply({ canSubmit: true, round: null })
  const foreign = () => ({ ...detail(), user_id: 'applicant', requested_in_at: '2026-12-08T09:00:00Z', requested_out_at: '2026-12-08T11:00:00Z' })
  function target(value: string) {
    const field = workflow()!.querySelector<HTMLInputElement>('input')!
    field.value = value
    field.dispatchEvent(new Event('input'))
  }
  function opinion(value: string) {
    const field = workflow()!.querySelector<HTMLTextAreaElement>('textarea')!
    field.value = value
    field.dispatchEvent(new Event('input'))
  }
  function refreshed(request: Detail, summary: Response) {
    send.mockResolvedValueOnce(reply({ request, compTimeShorteningEnabled: true })).mockResolvedValueOnce(summary)
  }
  function writes() {
    return send.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url, init]) => ({
      url, payload: JSON.parse(String(init?.body)),
    }))
  }

  it.each([undefined, false, 'true', 1])('does not load write permissions with an inactive write capability (%s)', async writeFlag => {
    await mount({ flag: true, writeFlag })
    expect(workflow()).toBeNull()
    expect(section()).not.toBeNull()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it.each([{ status: 'pending' }, { request_type: 'overtime' }, { metadata: { leaveType: { code: 'annual' }, minutes: 120 } }])('keeps write access off for an ineligible document %j', async patch => {
    await mount({ request: { ...detail(), ...patch }, writeFlag: true })
    expect(workflow()).toBeNull()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('shares a duration field between the independent preview and application actions', async () => {
    await mount({ flag: true, writeFlag: true, summary: empty() })
    expect(workflow()!.querySelectorAll('input')).toHaveLength(1)
    expect(section()).not.toBeNull()
    expect(action('submit')).not.toBeNull()
    target('60')
    send.mockResolvedValueOnce(reply(result()))
    submit(); await flush()
    expect(writes()).toEqual([{ url: previewPath, payload: { minutes: 60 } }])
    expect(workflow()!.textContent).toContain('此预览不计算额度返还')
  })

  it('submits once using the approved source duration, retries an uncertain result with the same operation, then reloads the original', async () => {
    await mount({ writeFlag: true, summary: empty() })
    expect(send.mock.calls[1]).toEqual([path])
    expect(section()).toBeNull()
    for (const value of ['0', '60.5', '120', '121']) {
      target(value); await nextTick()
      expect(action('submit')!.disabled).toBe(true)
    }
    target('60'); await nextTick()
    const first = delayed()
    send.mockReturnValueOnce(first.promise)
    action('submit')!.click(); action('submit')!.click()
    expect(writes()).toHaveLength(1)
    first.resolve(reply({}, 503)); await flush()
    expect(workflow()!.textContent).toContain('未能确认')
    const pending = { canSubmit: false, round: pendingRound }
    send.mockResolvedValueOnce(reply(pending, 201)); refreshed(detail(), reply(pending))
    action('submit')!.click(); await flush()
    const posts = writes()
    expect(posts).toHaveLength(2)
    expect(posts[0]).toEqual({ url: path, payload: { minutes: 60, expectedMinutes: 120, operationId: expect.stringMatching(/^[a-f0-9-]{36}$/i) } })
    expect(posts[1]).toEqual(posts[0])
    expect(send.mock.calls.slice(-2).map(([url]) => url)).toEqual(['/api/attendance/requests/request-a?orgId=org-a', path])
    expect(workflow()!.textContent).toContain('待审批')
    expect(action('submit')).toBeNull()
    expect(action('approve')).toBeNull()
    expect(root.textContent).toContain('已提交时长变更申请')
  })

  it('requires both ownership and canSubmit to display a launch command', async () => {
    await mount({ request: foreign(), writeFlag: true, summary: empty() })
    expect(action('submit')).toBeNull()
    expect(writes()).toEqual([])
  })

  it.each(['rejected', 'applied', 'pending'])('does not expose a decision without a current pending seat (%s)', async status => {
    await mount({ request: foreign(), writeFlag: true, summary: reply({
      canSubmit: false, round: { ...pendingRound, status, canDecide: status !== 'pending', comment: '需核对日期' },
    }) })
    expect(workflow()!.textContent).toContain('需核对日期')
    expect(action('approve')).toBeNull()
    expect(action('reject')).toBeNull()
  })

  it.each(['approve', 'reject'] as const)('reviews the original and requested ranges and sends the current seat decision (%s)', async decision => {
    const request = foreign()
    await mount({ request, writeFlag: true, summary: reply({ canSubmit: false, round: { ...pendingRound, canDecide: true } }) })
    const terms = [...workflow()!.querySelectorAll('dt')].map(el => el.textContent)
    expect(terms).toEqual(['原时长', '申请时长', '缩短时长', '开始时间', '原结束时间', '申请结束时间'])
    const displayedTimes = [...workflow()!.querySelectorAll('dd')].slice(3).map(el => el.textContent)
    expect(displayedTimes).toEqual([request.requested_in_at, request.requested_out_at, '2026-12-08T10:00:00Z']
      .map(value => formatApprovalInstant(value, 'zh-CN')))
    expect(action('submit')).toBeNull()
    expect(action('reject')!.disabled).toBe(true)
    if (decision === 'reject') { opinion(' 不同意 '); await nextTick() }
    const final = { canSubmit: false, round: { ...pendingRound, status: decision === 'reject' ? 'rejected' : 'applied', comment: decision === 'reject' ? '不同意' : null } }
    send.mockResolvedValueOnce(reply(final))
    refreshed(decision === 'approve' ? { ...request, metadata: { ...request.metadata, minutes: 60 }, requested_out_at: '2026-12-08T10:00:00Z' } : request, reply(final))
    action(decision)!.click(); await flush()
    expect(writes()).toEqual([{ url: path + '/round-a/decision', payload: {
      decision, fingerprint: pendingRound.fingerprint, operationId: expect.stringMatching(/^[a-f0-9-]{36}$/i),
      ...(decision === 'reject' ? { comment: '不同意' } : {}),
    } }])
    expect(workflow()!.textContent).toContain(decision === 'reject' ? '不同意' : '已生效')
    expect(action('approve')).toBeNull()
  })

  it.each([403, 409])('disables stale write actions, reloads the original on demand and picks up the revised source duration (%s)', async code => {
    await mount({ writeFlag: true, summary: empty() })
    target('60'); await nextTick(); send.mockResolvedValueOnce(reply({}, code))
    action('submit')!.click(); await flush()
    expect(action('submit')).toBeNull()
    const changed = { ...detail(), metadata: { ...detail().metadata, minutes: 45 } }
    refreshed(changed, empty())
    workflow()!.querySelector<HTMLButtonElement>('[role="alert"] button')!.click(); await flush()
    target('60'); await nextTick(); expect(action('submit')!.disabled).toBe(true)
    target('30'); await nextTick(); send.mockResolvedValueOnce(reply({}, 422))
    action('submit')!.click(); await flush()
    expect(writes().at(-1)?.payload).toMatchObject({ minutes: 30, expectedMinutes: 45 })
  })

  it('fails closed on a forbidden read or a malformed round', async () => {
    await mount({ writeFlag: true, summary: reply({}, 403) })
    expect(action('submit')).toBeNull()
    expect(workflow()!.textContent).toContain('无法读取')
    refreshed(detail(), reply({ canSubmit: true, round: { ...pendingRound, status: 'other', canDecide: true } }))
    workflow()!.querySelector<HTMLButtonElement>('[role="alert"] button')!.click(); await flush()
    expect(action('approve')).toBeNull()
    expect(action('submit')).toBeNull()
  })

  it.each([
    ['applied', { returnedMinutes: 45, expiredMinutes: 15 }, ['45 分钟', '15 分钟']],
    ['applied', { returnedMinutes: 60, expiredMinutes: 0 }, ['60 分钟', '0 分钟']],
    ['pending', { returnedMinutes: 60, expiredMinutes: 0 }, null],
    ['rejected', { returnedMinutes: 60, expiredMinutes: 0 }, null],
    ['applied', undefined, null],
    ['applied', { returnedMinutes: -1, expiredMinutes: 61 }, null],
  ] as const)('shows only confirmed balance adjustments for %s with %j', async (status, balanceAdjustment, expected) => {
    await mount({ writeFlag: true, summary: reply({ canSubmit: false, round: { ...pendingRound, status, balanceAdjustment } }) })
    const panel = workflow()!
    if (expected) {
      expect([...panel.querySelectorAll('dt')].slice(-2).map(el => el.textContent)).toEqual(['已返还额度', '已到期无法返还'])
      expect([...panel.querySelectorAll('dd')].slice(-2).map(el => el.textContent)).toEqual(expected)
    } else {
      expect(panel.textContent).not.toContain('已返还额度')
      expect(panel.textContent).not.toContain('已到期无法返还')
    }
  })

  it('does not acknowledge a response for a different candidate duration', async () => {
    await mount({ writeFlag: true, summary: empty() })
    target('60'); await nextTick()
    send.mockResolvedValueOnce(reply({ canSubmit: false, round: { ...pendingRound, proposedMinutes: 45 } }, 201))
    action('submit')!.click(); await flush()
    expect(workflow()!.textContent).toContain('未能确认')
    expect(root.textContent).not.toContain('已提交时长变更申请')
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('does not accept an oversized decision or a blank rejection', async () => {
    await mount({ request: foreign(), writeFlag: true, summary: reply({ canSubmit: false, round: { ...pendingRound, canDecide: true } }) })
    const field = workflow()!.querySelector('textarea')!
    expect(field.maxLength).toBe(500)
    opinion(' '.repeat(8)); await nextTick()
    expect(action('reject')!.disabled).toBe(true)
    opinion('x'.repeat(501)); await nextTick()
    action('approve')!.click()
    expect(writes()).toEqual([])
  })

  it('discards a pending write after the signed-in principal changes', async () => {
    await mount({ writeFlag: true, summary: empty() })
    const pending = delayed()
    target('60'); await nextTick()
    send.mockReturnValueOnce(pending.promise)
    action('submit')!.click()
    principal = 'employee-b'
    pending.resolve(reply({ canSubmit: false, round: pendingRound }, 201)); await flush()
    expect(root.textContent).toContain('会话已切换')
    expect(root.textContent).not.toContain('已提交时长变更申请')
    expect(writes()).toHaveLength(1)
  })

  it('does not publish the outcome of a write after opening a different document', async () => {
    await mount({ writeFlag: true, summary: empty() })
    const first = delayed()
    target('60'); await nextTick(); send.mockReturnValueOnce(first.promise); action('submit')!.click()
    send.mockResolvedValueOnce(reply({ request: detail('request-b') }))
    route.query.requestId = 'request-b'; await flush()
    first.resolve(reply({ canSubmit: false, round: pendingRound }, 201)); await flush()
    expect(workflow()).toBeNull()
    expect(root.textContent).not.toContain('已提交时长变更申请')
    expect(writes()).toHaveLength(1)
  })
})
