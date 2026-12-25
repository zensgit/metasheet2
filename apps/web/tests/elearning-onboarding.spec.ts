import { setImmediate } from 'node:timers/promises'
import { createApp, nextTick, type App } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLocale } from '../src/composables/useLocale'
import ElearningAdminView from '../src/views/ElearningAdminView.vue'

const send = vi.hoisted(() => vi.fn())
vi.mock('../src/utils/api', async (original) => ({
  ...await original<typeof import('../src/utils/api')>(),
  apiFetch: send,
}))

const base = '/api/elearning/onboarding'
const today = '2026-12-01'
const id = '11111111-1111-4111-8111-111111111111'
const course = { courseVersionId: id, title: '入职第一课' }
const rule = { ...course, hireFrom: today, dueDays: 7, enabled: true, assignedCount: 0, lastRunAt: null, lastError: null }
const row = {
  learnerName: '学员甲', assignedAt: '2026-12-01T01:00:00.000Z', deadline: '2026-12-08T01:00:00.000Z',
  assignmentStatus: 'assigned', courseProgress: 'completed', examStatus: 'passed', score: 95, maxScore: 100,
  completedAt: '2026-12-01T03:30:00.000Z',
}
const overview = { today, courses: [course], rules: [] }
const initial = { ...overview, rules: [rule] }
const counts = { eligibleCount: 12, missingHireDateCount: 3 }
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status })
const api = vi.fn()
let app: App
let root: HTMLElement

async function flush() {
  await setImmediate()
  await nextTick()
}

async function mount(disabled = '') {
  send.mockImplementation((path: string, options: RequestInit) => {
    if (path === '/api/elearning/capabilities') return json({
      enabled: true,
      capabilities: {
        content: true, assignment: true, assessment: true, media: true, incentive: false, analytics: false, enrollment: false,
        ...(disabled ? { [disabled]: false } : {}),
      },
    })
    if (path.startsWith(base)) return api(path, options)
    return json({}, 404)
  })
  app = createApp(ElearningAdminView)
  app.mount(root)
  await flush()
}

function find(name: string) {
  return root.querySelector<HTMLInputElement>(`[data-testid="onboarding-${name}"]`)
}

async function change(name: string, value: string) {
  const element = find(name)!
  element.value = value
  element.dispatchEvent(new Event('input', { bubbles: true }))
  element.dispatchEvent(new Event('change', { bubbles: true }))
  await flush()
}

async function click(name: string) {
  find(name)!.click()
  await flush()
}

function lastPost(path: string, body: object) {
  expect(api).toHaveBeenLastCalledWith(path, expect.objectContaining({
    method: 'POST', body: JSON.stringify(body), assertSession: expect.any(Function),
  }))
}

beforeEach(() => {
  api.mockReset()
  localStorage.setItem('auth_token', 'test-onboarding-session')
  useLocale().setLocale('zh-CN')
  root = document.createElement('div')
  document.body.appendChild(root)
})

afterEach(() => {
  app.unmount()
  root.remove()
  localStorage.clear()
  useLocale().setLocale('en')
})

describe('new hire training in classroom administration', () => {
  it.each(['content', 'assignment', 'assessment', 'media'])('skips the entire section without %s', async flag => {
    await mount(flag)
    expect(api).not.toHaveBeenCalled()
    expect(find('toggle')).toBeNull()
  })

  it.each([403, 404])('keeps the video form available when onboarding returns %s', async status => {
    api.mockReturnValueOnce(json({ error: 'unavailable' }, status))
    await mount()
    expect(find('toggle')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-admin-video-form"]')).toBeTruthy()
    expect(root.querySelector('option[value="onboarding"]')).toBeNull()
  })

  it.each([true, false])('separates notification settings from actual delivery when DingTalk is %s', async dingTalk => {
    api.mockReturnValueOnce(json({ ...overview, notifications: { inbox: dingTalk, dingTalk } }))
    await mount()
    await click('toggle')
    const settings = find('notifications')!.textContent
    expect(settings).toContain(dingTalk ? '站内通知 已启用' : '站内通知 未启用')
    expect(settings).toContain(dingTalk ? '钉钉推送 已配置' : '钉钉推送 未启用')
    expect(settings).toContain(dingTalk ? '实际送达取决于个人绑定' : '仍可在学习中心查看培训任务')
  })

  it('uses server dates, invalidates an edited preview and requires explicit confirmation, even for zero hires', async () => {
    api.mockReturnValueOnce(json(overview))
    await mount()
    expect(api).toHaveBeenCalledWith(base, expect.objectContaining({ method: 'GET', assertSession: expect.any(Function) }))
    await click('toggle')
    expect(find('from')!.value).toBe(today)
    expect(find('from')!.min).toBe('2026-09-02')
    expect(find('from')!.max).toBe(today)
    expect(find('preview')!.disabled).toBe(true)
    await change('course', id)
    await change('days', '366')
    expect(find('preview')!.disabled).toBe(true)
    await change('days', '7')
    await change('from', '2026-12-02')
    expect(find('preview')!.disabled).toBe(true)
    await change('from', today)
    api.mockReturnValueOnce(json(counts))
    await click('preview')
    lastPost(base + '/preview', { courseVersionId: id, hireFrom: today, dueDays: 7 })
    expect(find('summary')!.textContent).toContain('当前可指派 12 人')
    expect(find('summary')!.textContent).toContain('3 人缺少入职日期')
    await change('days', '14')
    expect(find('enable')).toBeNull()
    api.mockReturnValueOnce(json({ ...counts, eligibleCount: 0 }))
    await click('preview')
    expect(find('summary')!.textContent).toContain('当前可指派 0 人')
    api.mockReturnValueOnce(json({ ok: true })).mockReturnValueOnce(json({ ...overview, rules: [{ ...rule, dueDays: 14 }] }))
    await click('enable')
    expect(api).toHaveBeenNthCalledWith(4, base, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ courseVersionId: id, hireFrom: today, dueDays: 14 }),
    }))
    expect(find('course')).toBeNull()
    expect(root.textContent).toContain('指派后 14 天内')
    expect(find('toggle')!.textContent).toContain('已启用 1 项')
  })

  it('can pause, resume, and assign a batch using the selected version', async () => {
    useLocale().setLocale('en')
    api.mockReturnValueOnce(json(initial))
    await mount()
    await click('toggle')
    expect(find('state')!.textContent).toContain('Pause')
    api.mockReturnValueOnce(json({ ok: true })).mockReturnValueOnce(json({ ...overview, rules: [{ ...rule, enabled: false }] }))
    await click('state')
    expect(api).toHaveBeenNthCalledWith(2, base + '/' + id + '/state', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ enabled: false }),
    }))
    expect(find('state')!.textContent).toContain('Resume')
    expect(find('run')).toBeNull()
    api.mockReturnValueOnce(json({ ok: true })).mockReturnValueOnce(json(initial))
    await click('state')
    expect(api).toHaveBeenNthCalledWith(4, base + '/' + id + '/state', expect.objectContaining({ body: '{"enabled":true}' }))
    api.mockReturnValueOnce(json({ assignedCount: 4 })).mockReturnValueOnce(json({ ...overview, rules: [{ ...rule, assignedCount: 4 }] }))
    await click('run')
    expect(api).toHaveBeenNthCalledWith(6, base + '/' + id + '/run', expect.objectContaining({ method: 'POST', body: '{}' }))
    expect(root.textContent).toContain('Assigned 4 learners.')
    expect(root.textContent).toContain('4 assigned')
  })

  it('shows records in Shanghai time, paginates, and never shows unpublished marks', async () => {
    api.mockReturnValueOnce(json(initial))
    await mount()
    await click('toggle')
    api.mockReturnValueOnce(json({ rows: [row], hasMore: true }))
    await click('records')
    expect(api).toHaveBeenLastCalledWith(base + '/' + id + '/records?offset=0', expect.objectContaining({ cache: 'no-store' }))
    const table = root.querySelector('[data-testid=onboarding] table')!
    expect(table.textContent).toContain('95 / 100')
    expect(table.textContent).toContain('2026-12-01 11:30')
    api.mockReturnValueOnce(json({ rows: [{ ...row, learnerName: '学员乙', assignmentStatus: 'revoked', examStatus: 'unpublished', score: 87 }], hasMore: false }))
    await click('more')
    expect(api).toHaveBeenLastCalledWith(base + '/' + id + '/records?offset=1', expect.anything())
    expect(table.querySelectorAll('tbody tr')).toHaveLength(2)
    expect(table.textContent).toContain('已撤销')
    expect(table.textContent).toContain('未公布')
    expect(table.textContent).not.toContain('87')
    expect(find('more')).toBeNull()
    await click('records')
    expect(root.textContent).not.toContain('学员甲')
  })

  it('keeps confirmation unavailable after a malformed preview or a conflicting create', async () => {
    api.mockReturnValueOnce(json(overview))
    await mount()
    await click('toggle')
    await change('course', id)
    api.mockReturnValueOnce(json({ eligibleCount: -1, missingHireDateCount: 0 }))
    await click('preview')
    expect(find('enable')).toBeNull()
    expect(root.textContent).toContain('新人培训暂不可用')
    api.mockReturnValueOnce(json(counts))
    await click('preview')
    api.mockReturnValueOnce(json({ error: 'conflict' }, 409))
    await click('enable')
    expect(find('enable')).toBeNull()
    expect(root.textContent).toContain('规则已变化')
  })

  it('drops the pending preview when the session changes', async () => {
    api.mockReturnValueOnce(json(overview))
    await mount()
    await click('toggle')
    await change('course', id)
    let resolve!: (response: Response) => void
    api.mockReturnValueOnce(new Promise<Response>(done => { resolve = done }))
    await click('preview')
    expect(find('preview')!.disabled).toBe(true)
    localStorage.setItem('auth_token', 'another-session')
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    resolve(json(counts))
    await flush()
    expect(find('toggle')).toBeNull()
    expect(api).toHaveBeenCalledTimes(2)
  })
})
