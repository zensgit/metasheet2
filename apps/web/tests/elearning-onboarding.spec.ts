import { setImmediate } from 'node:timers/promises'
import { createApp, nextTick, type App } from 'vue'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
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

async function mount(disabled = '', router?: Router) {
  send.mockImplementation((path: string, options: RequestInit) => {
    if (path === '/api/elearning/capabilities') return json({
      enabled: true,
      capabilities: {
        content: true, assignment: true, assessment: true, media: true, incentive: false, analytics: false, enrollment: false,
        ...(disabled ? { [disabled]: false } : {}),
      },
    })
    if (path.startsWith(base) || path.startsWith('/api/elearning/admin/assignees?')) return api(path, options)
    return json({}, 404)
  })
  app = createApp(ElearningAdminView)
  if (router) app.use(router)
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

  it('drops the stale publishing option when the overview is disabled, but not on a missing rule', async () => {
    api.mockReturnValueOnce(json(initial))
    await mount()
    await click('toggle')
    api.mockReturnValueOnce(json({ error: 'not_found' }, 404))
    await click('records')
    expect(find('toggle')).not.toBeNull()
    expect(root.querySelector('option[value="onboarding"]')).not.toBeNull()
    api.mockReturnValueOnce(json({ error: 'not_found' }, 404))
    await click('refresh')
    expect(find('toggle')).toBeNull()
    expect(root.querySelector('option[value="onboarding"]')).toBeNull()
    expect(root.querySelector('[data-testid="elearning-admin-video-form"]')).not.toBeNull()
  })

  it.each([true, false])('separates notification settings from actual delivery when DingTalk is %s', async dingTalk => {
    api.mockReturnValueOnce(json({ ...overview, notifications: { inbox: dingTalk, dingTalk } }))
    await mount()
    await click('toggle')
    const settings = find('notifications')!.textContent
    expect(settings).toContain(dingTalk ? '站内通知 已启用' : '站内通知 未启用')
    expect(settings).toContain(dingTalk ? '钉钉推送 服务端已启用' : '钉钉推送 未启用')
    expect(settings).not.toContain('钉钉推送 已配置')
    expect(settings).toContain(dingTalk ? '还需配置本组织应用并绑定个人账号' : '仍可在学习中心查看培训任务')
    expect(settings).toContain(dingTalk ? '可在多维表工作台铃铛查看' : '请启用站内通知')
    if (dingTalk) expect(settings).toContain('在「云课堂安装」中勾选新人培训钉钉通知')
    expect(settings).not.toContain('仅推送任务指派和成绩公布')
  })

  it('opens the training panel from a workbench owner alert without reading a roster', async () => {
    const router = createRouter({
      history: createMemoryHistory(), routes: [{ path: '/admin/elearning', component: ElearningAdminView }],
    })
    await router.push('/admin/elearning#onboarding-title')
    api.mockReturnValueOnce(json(initial))
    await mount('', router)
    expect(find('toggle')!.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(find('toggle'))
    expect(find('records')).not.toBeNull()
    expect(api).toHaveBeenCalledTimes(1)
  })

  it('separates matching hires without learning access from assigned learners and validates the count', async () => {
    api.mockReturnValueOnce(json(overview))
    await mount()
    await click('toggle')
    await change('course', id)
    api.mockReturnValueOnce(json({ ...counts, missingLearningAccessCount: 4 }))
    await click('preview')
    expect(find('summary')!.textContent).toContain('当前可指派 12 人')
    expect(find('missing-access')!.textContent).toContain('另有 4 人符合条件但缺少学习权限')
    expect(find('missing-access')!.textContent).toContain('请先授权')
    for (const result of [{ ...counts, missingLearningAccessCount: 0 }, counts]) {
      api.mockReturnValueOnce(json(result))
      await click('preview')
      expect(find('missing-access')).toBeNull()
      expect(find('enable')).not.toBeNull()
    }
    for (const missingLearningAccessCount of [-1, 1.5, '2', null]) {
      api.mockReturnValueOnce(json({ ...counts, missingLearningAccessCount }))
      await click('preview')
      expect(find('enable')).toBeNull()
      expect(root.querySelector('[role=alert]')).not.toBeNull()
    }
  })

  it('blocks enabling, assigning and resuming without pass_exam, while keeping records and pause available', async () => {
    const next = { courseVersionId: '22222222-2222-4222-8222-222222222222', title: '另一门课' }
    const blocked = { ...initial, courses: [next], creditRuleMissing: true }
    api.mockReturnValueOnce(json(blocked))
    await mount()
    expect(find('credit-required')!.textContent).toContain('发布「考试通过」规则，再刷新新人培训')
    await click('toggle')
    await change('course', next.courseVersionId)
    api.mockReturnValueOnce(json(counts))
    await click('preview')
    expect(find('enable')!.disabled).toBe(true)
    expect(find('run')!.disabled).toBe(true)
    await click('enable')
    await click('run')
    expect(api).toHaveBeenCalledTimes(2)
    api.mockReturnValueOnce(json({ rows: [row], hasMore: false }))
    await click('records')
    expect(root.textContent).toContain('学员甲')
    const paused = { ...blocked, rules: [{ ...rule, enabled: false }] }
    api.mockReturnValueOnce(json({ ok: true })).mockReturnValueOnce(json(paused))
    await click('state')
    expect(find('state')!.textContent).toContain('恢复')
    expect(find('state')!.disabled).toBe(true)
    await click('state')
    expect(api).toHaveBeenCalledTimes(5)
    api.mockReturnValueOnce(json({ ...paused, creditRuleMissing: false }))
    await click('refresh')
    expect(find('credit-required')).toBeNull()
    expect(find('state')!.disabled).toBe(false)
  })

  it('blocks further assignment when a concurrent credit rule change invalidates creation', async () => {
    api.mockReturnValueOnce(json(overview))
    await mount()
    await click('toggle')
    await change('course', id)
    api.mockReturnValueOnce(json(counts))
    await click('preview')
    api.mockReturnValueOnce(json({ error: 'credit_rule_required' }, 409))
    await click('enable')
    expect(find('credit-required')!.textContent).toContain('缺少「考试通过」学分规则')
    expect(find('enable')).toBeNull()
    api.mockReturnValueOnce(json(counts))
    await click('preview')
    expect(find('enable')!.disabled).toBe(true)
    api.mockReturnValueOnce(json({ ...overview, creditRuleMissing: false }))
    await click('refresh')
    expect(find('enable')).toBeNull()
    api.mockReturnValueOnce(json(counts))
    await click('preview')
    expect(find('enable')!.disabled).toBe(false)
  })

  it('rejects an invalid credit rule indicator before offering training', async () => {
    api.mockReturnValueOnce(json({ ...overview, creditRuleMissing: 'false' }))
    await mount()
    expect(find('course')).toBeNull()
    expect(root.querySelector('option[value="onboarding"]')).toBeNull()
    expect(root.querySelector('[data-testid=onboarding] [role=alert]')).not.toBeNull()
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

  it('resumes only completion processing when the exam has ended, even without a pass credit rule', async () => {
    const closed = { ...rule, completionOnly: true }
    const paused = { ...initial, creditRuleMissing: true, rules: [{ ...closed, enabled: false }] }
    api.mockReturnValueOnce(json(paused))
    await mount()
    await click('toggle')
    expect(find('state')!.disabled).toBe(false)
    expect(find('state')!.textContent).toContain('恢复结业处理')
    expect(root.textContent).toContain('接管已指派学员')
    api.mockReturnValueOnce(json({ ok: true })).mockReturnValueOnce(json({ ...paused, rules: [closed] }))
    await click('state')
    expect(api).toHaveBeenNthCalledWith(2, base + '/' + id + '/state', expect.objectContaining({ body: '{"enabled":true}' }))
    expect(find('state')!.textContent).toContain('暂停规则')
    expect(find('run')).toBeNull()
    expect(find('records')).not.toBeNull()
    expect(root.textContent).toContain('不再指派或开放额外补考')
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
    expect(root.textContent).toContain('Resuming makes you the rule owner')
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

  it('distinguishes learners with the same name across record pages', async () => {
    api.mockReturnValueOnce(json(initial))
    await mount()
    await click('toggle')
    api.mockReturnValueOnce(json({ rows: [{ ...row, userId: 'worker-a' }], hasMore: true }))
    await click('records')
    api.mockReturnValueOnce(json({ rows: [{ ...row, userId: 'worker-b', examStatus: 'failed', score: 0 }], hasMore: false }))
    await click('more')
    const learners = root.querySelectorAll('[data-testid=onboarding] tbody th')
    expect(learners).toHaveLength(2)
    expect(learners[0]!.textContent).toMatch(/学员甲.*worker-a/)
    expect(learners[1]!.textContent).toMatch(/学员甲.*worker-b/)
  })

  it('shows earlier exam timeouts separately from the current result, only for positive counts', async () => {
    api.mockReturnValueOnce(json(initial))
    await mount()
    await click('toggle')
    api.mockReturnValueOnce(json({ rows: [
      { ...row, timedOutAttempts: 2 },
      { ...row, learnerName: '学员乙', timedOutAttempts: 0 },
      { ...row, learnerName: '学员丙' },
    ], hasMore: false }))
    await click('records')
    const records = root.querySelectorAll('[data-testid=onboarding] tbody tr')
    expect(records).toHaveLength(3)
    expect(records[0]!.querySelectorAll('td')[1]!.textContent).toContain('通过')
    expect(records[0]!.querySelectorAll('td')[1]!.textContent).toContain('超时 2 次')
    expect(records[0]!.querySelectorAll('td')[2]!.textContent).toBe('95 / 100')
    expect(root.querySelectorAll('[data-testid=onboarding-timeouts]')).toHaveLength(1)
    await click('records')
    for (const timedOutAttempts of [-1, 0.5, '2', null]) {
      api.mockReturnValueOnce(json({ rows: [{ ...row, timedOutAttempts }], hasMore: false }))
      await click('records')
      expect(root.querySelector('[data-testid=onboarding] table')).toBeNull()
      expect(root.querySelector('[data-testid=onboarding] [role=alert]')).not.toBeNull()
    }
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

describe('new hire training plans', () => {
  const second = { courseVersionId: '22222222-2222-4222-8222-222222222222', title: '安全操作' }
  const program = {
    ...overview,
    options: { departments: ['生产部'], positions: ['技术员'], workTypes: ['电工'] },
    certificates: [{ key: 'safety', name: '上岗证' }],
    courses: [course, second],
  }
  const saved = {
    ...rule, planTitle: '入职培训', planKey: 'saved-plan', department: '生产部', position: '技术员', workType: '电工',
    extraAttempts: 2, reminderDays: 3, certificateKey: 'safety',
  }
  const combined = { ...program, rules: [saved, { ...saved, ...second }] }

  it('previews and confirms exactly the configured courses, filters, follow-ups and certificate', async () => {
    api.mockReturnValueOnce(json(program))
    await mount()
    await click('toggle')
    await change('course', id)
    await change('add-course', second.courseVersionId)
    expect(find('preview')!.disabled).toBe(true)
    await change('plan-title', ' 入职培训 ')
    expect(find('department')?.getAttribute('maxlength')).toBe('100')
    expect(find('position')?.getAttribute('maxlength')).toBe('100')
    expect(find('workType')?.getAttribute('maxlength')).toBe('80')
    await change('department', '生产部')
    await change('position', '技术员')
    await change('workType', ' 电工 ')
    await change('reminder', '3')
    await change('attempts', '2')
    api.mockReturnValueOnce(json(counts))
    await click('preview')
    expect(find('summary')!.textContent).toContain('合并去重')
    expect(find('prior-assignments')).toBeNull()
    await change('certificate', 'safety')
    expect(find('enable')).toBeNull()
    api.mockReturnValueOnce(json({ ...counts, priorAssignmentCount: 2 }))
    await click('preview')
    expect(find('prior-assignments')!.textContent).toContain('其中 2 人已有部分课程的指派记录')
    expect(find('prior-assignments')!.textContent).toContain('额外补考')
    const input = {
      courseVersionId: id, hireFrom: today, dueDays: 7, reminderDays: 3, extraAttempts: 2,
      planTitle: '入职培训', department: '生产部', position: '技术员', workType: '电工',
      certificateKey: 'safety', additionalCourseVersionIds: [second.courseVersionId],
    }
    lastPost(base + '/preview', input)
    api.mockReturnValueOnce(json({ ok: true })).mockReturnValueOnce(json(combined))
    await click('enable')
    expect(api).toHaveBeenNthCalledWith(4, base, expect.objectContaining({ body: JSON.stringify(input) }))
    expect(root.querySelectorAll('[data-testid=onboarding-plan]')).toHaveLength(1)
    expect(find('plan')!.querySelectorAll('article')).toHaveLength(2)
    expect(find('plan')!.textContent).toContain('入职培训 · 2 门课')
    expect(find('plan')!.textContent).toContain('每 3 天催办')
    expect(find('plan')!.textContent).toContain('额外补考 2 次')
    expect(find('plan')!.textContent).toContain('上岗证')
  })

  it('guards timing bounds and preserves a zero retake limit without exposing unsupported certificate options', async () => {
    api.mockReturnValueOnce(json({ ...program, certificates: [] }))
    await mount()
    await click('toggle')
    await change('course', id)
    expect(find('certificate')!.disabled).toBe(true)
    await change('reminder', '31')
    expect(find('preview')!.disabled).toBe(true)
    await change('reminder', '30')
    await change('attempts', '4')
    expect(find('preview')!.disabled).toBe(true)
    await change('attempts', '0')
    api.mockReturnValueOnce(json(counts))
    await click('preview')
    lastPost(base + '/preview', { courseVersionId: id, hireFrom: today, dueDays: 7, reminderDays: 30, extraAttempts: 0 })
    await change('department', '研发部')
    expect(find('enable')).toBeNull()
  })

  it('clears an unavailable certificate and its preview so the plan can be corrected', async () => {
    api.mockReturnValueOnce(json(program)).mockReturnValueOnce(json(counts))
      .mockReturnValueOnce(json({ ...program, certificates: [] }))
    await mount()
    await click('toggle')
    await change('course', id)
    await change('certificate', 'safety')
    await click('preview')
    expect(find('enable')).not.toBeNull()
    await click('refresh')
    expect(find('enable')).toBeNull()
    expect(find('certificate')!.value).toBe('')
    expect(find('certificate')!.disabled).toBe(true)
    expect(find('preview')!.disabled).toBe(false)
    expect(root.textContent).toContain('原证书模板已不可用')
  })

  it('counts only distinct courses, capped at ten, even after replacing the first course', async () => {
    const additional = Array.from({ length: 10 }, (_, i) => ({
      courseVersionId: `cccccccc-cccc-4ccc-8ccc-ccccccccccc${i}`, title: `课程 ${i}`,
    }))
    api.mockReturnValueOnce(json({ ...program, courses: [course, ...additional] }))
    await mount()
    await click('toggle')
    await change('course', id)
    await change('plan-title', '全套课程')
    for (const item of additional.slice(0, 9)) await change('add-course', item.courseVersionId)
    expect(find('add-course')!.disabled).toBe(true)
    await change('course', additional[0].courseVersionId)
    expect(find('add-course')!.disabled).toBe(false)
    api.mockReturnValueOnce(json(counts))
    await click('preview')
    const submitted = JSON.parse(api.mock.calls[1][1].body)
    expect(submitted.additionalCourseVersionIds).toEqual(additional.slice(1, 9).map(item => item.courseVersionId))
  })

  it('reads a plan dashboard with distinct completion and pass denominators and no divide-by-zero result', async () => {
    const total = { department: null, assigned: 10, completed: 4, attempted: 5, passed: 4 }
    api.mockReturnValueOnce(json(combined)).mockReturnValueOnce(json({
      total,
      departments: [
        { ...total, department: '生产部', assigned: 8 },
        { department: null, assigned: 2, completed: 0, attempted: 0, passed: 0 },
      ],
    }))
    await mount()
    await click('toggle')
    await click('summary-toggle')
    expect(api).toHaveBeenLastCalledWith(base + '/' + id + '/summary', expect.objectContaining({ assertSession: expect.any(Function) }))
    const dashboard = find('metrics')!
    expect(dashboard.textContent).toContain('已通过 / 已公布成绩')
    expect(dashboard.textContent).toContain('40%')
    expect(dashboard.textContent).toContain('80%')
    expect(dashboard.textContent).toContain('50%')
    expect(dashboard.textContent).toContain('未填写部门')
    expect(dashboard.textContent).toContain('—')
    await click('summary-toggle')
    expect(find('metrics')).toBeNull()
    api.mockReturnValueOnce(json({ total: { ...total, passed: 7 }, departments: [] }))
    await click('summary-toggle')
    expect(find('metrics')).toBeNull()
    expect(root.textContent).toContain('新人培训暂不可用')
  })

  it('never changes a different employee’s trade by trimming a selected or pasted ID', async () => {
    api.mockReturnValueOnce(json(program)).mockReturnValueOnce(json({
      items: [{ id: '\u3000worker-a', name: '员工甲', email: null }],
    }))
    await mount()
    await click('toggle')
    await change('trade', ' 电工 ')
    await change('employee-search', '员工甲')
    find('employee-search')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flush()
    await click('employee-option-0')
    async function expectBlocked() {
      expect(find('invalid-employee')?.textContent).toContain('员工 ID 无效')
      expect(find('save-trade')!.disabled).toBe(true)
      expect(find('clear-trade')!.disabled).toBe(true)
      await click('clear-trade')
      await click('clear-trade')
      find('trade')!.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await flush()
      expect(api).toHaveBeenCalledTimes(2)
    }
    await expectBlocked()
    for (const value of ['worker-a\t', '\u00a0worker-a', ' worker-a ']) {
      await change('employee-id', value)
      await expectBlocked()
    }
    await change('employee-id', 'worker-a')
    await click('clear-trade')
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', { value: { getData: () => 'worker-a\r\n' } })
    find('employee-id')!.dispatchEvent(paste)
    await flush()
    expect(paste.defaultPrevented).toBe(true)
    await expectBlocked()
    await change('employee-id', 'worker-b')
    expect(find('invalid-employee')).toBeNull()
    expect(find('clear-trade')?.textContent).toContain('清空工种')
    api.mockReturnValueOnce(json({ ok: true })).mockReturnValueOnce(json(program))
    await click('save-trade')
    expect(api).toHaveBeenNthCalledWith(3, base + '/work-type', expect.objectContaining({
      body: JSON.stringify({ userId: 'worker-b', workType: '电工' }),
    }))
  })

  it('edits one employee’s trade, invalidates an earlier preview, and explicitly confirms removal', async () => {
    api.mockReturnValueOnce(json(program)).mockReturnValueOnce(json(counts))
    await mount()
    await click('toggle')
    await change('course', id)
    await click('preview')
    await change('employee-id', 'worker-a')
    await change('trade', ' 电工 ')
    api.mockReturnValueOnce(json({ ok: true })).mockReturnValueOnce(json(program))
    await click('save-trade')
    expect(api).toHaveBeenNthCalledWith(3, base + '/work-type', expect.objectContaining({
      body: JSON.stringify({ userId: 'worker-a', workType: '电工' }),
    }))
    expect(find('enable')).toBeNull()
    expect(find('employee-id')!.value).toBe('')
    await change('employee-id', 'worker-a')
    await click('clear-trade')
    expect(api).toHaveBeenCalledTimes(4)
    await change('employee-id', 'worker-b')
    await click('clear-trade')
    expect(api).toHaveBeenCalledTimes(4)
    api.mockReturnValueOnce(json({ ok: true })).mockReturnValueOnce(json(program))
    await click('clear-trade')
    expect(api).toHaveBeenNthCalledWith(5, base + '/work-type', expect.objectContaining({
      body: JSON.stringify({ userId: 'worker-b', workType: '' }),
    }))
  })
})
