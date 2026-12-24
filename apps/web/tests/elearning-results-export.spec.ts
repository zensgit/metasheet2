import { setImmediate } from 'node:timers/promises'
import { createApp, h, nextTick } from 'vue'
import type { App } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLocale } from '../src/composables/useLocale'
import { getBusinessTimezone, resetBusinessTimezone, setBusinessTimezone } from '../src/multitable/utils/business-timezone'
import MultitableLearningResultsView from '../src/multitable/views/MultitableLearningResultsView.vue'
import { AppRouteNames } from '../src/router/types'
import ElearningAdminView from '../src/views/ElearningAdminView.vue'

const fetchMock = vi.hoisted(() => vi.fn())
vi.mock('../src/utils/api', async (original) => ({
  ...await original<typeof import('../src/utils/api')>(),
  apiFetch: fetchMock,
}))

const originToken = 'opaque-results-test-session-a'
const laterToken = 'opaque-results-test-session-b'
const listPath = '/api/elearning/assignment-results/cohorts'
const postPath = '/api/elearning/assignments/assignment-b/result-export'
const getPath = '/api/elearning/assignment-results/exports/synthetic-sheet'
const assignedAt = '2026-12-10T11:00:00.000Z'
const cohortA = { assignmentId: 'assignment-a', courseVersionId: 'course-version-a', courseVersionTitle: '课程甲', assignedAt, memberCount: 1 }
const cohortB = { assignmentId: 'assignment-b', courseVersionId: 'course-version-b', courseVersionTitle: '课程乙', assignedAt, memberCount: 3 }
const analysis = {
  courseVersionTitle: cohortB.courseVersionTitle,
  assignedAt,
  total: 3,
  fields: [
    { id: 'learner', name: '学员', type: 'string' },
    { id: 'department', name: '部门', type: 'string' },
    { id: 'score', name: '课程版本得分', type: 'number' },
    { id: 'completed', name: '指派时间', type: 'dateTime' },
  ],
  records: [
    { id: 'row-a', version: 1, createdAt: assignedAt, updatedAt: assignedAt, data: { learner: '方乙', department: '研发部', score: 12, completed: assignedAt } },
    { id: 'row-b', version: 1, createdAt: assignedAt, updatedAt: assignedAt, data: { learner: '张甲', department: '财务部', score: 0 } },
    { id: 'row-c', version: 1, createdAt: assignedAt, updatedAt: assignedAt, data: { learner: '张乙', department: '研发部', score: null } },
  ],
}
const receipt = { baseId: 'synthetic-base', sheetId: 'synthetic-sheet', total: 3, created: 2, updated: 0, unchanged: 1 }

const capabilityFlags = {
  content: false, assignment: false, assessment: false, incentive: false,
  analytics: false, media: false, enrollment: false,
}
const response = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status })
const capabilityResponse = (flag?: boolean): Response => response({
  enabled: true,
  capabilities: flag === undefined ? capabilityFlags : { ...capabilityFlags, assignmentResultsExport: flag },
})

let app: App<Element> | undefined
let root: HTMLDivElement

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('auth_token', originToken)
  useLocale().setLocale('zh-CN')
  fetchMock.mockReset()
  root = document.createElement('div')
  document.body.append(root)
})

afterEach(() => {
  app?.unmount()
  app = undefined
  root.remove()
  resetBusinessTimezone()
  localStorage.clear()
})

async function mount(path = '/admin/elearning') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/admin/elearning', name: 'elearning-admin', component: ElearningAdminView },
      { path: '/multitable/learning-results/:sheetId', name: AppRouteNames.MULTITABLE_LEARNING_RESULTS, props: true, component: MultitableLearningResultsView },
    ],
  })
  await router.push(path)
  app = createApp({ render: () => h(RouterView) })
  app.use(router)
  app.mount(root)
  await settle()
  return router
}

async function settle() {
  // Let the mocked Response bodies finish decoding and Vue render the follow-up state.
  await setImmediate()
  await nextTick()
}

function change(value: string, selector: string): void {
  const element = root.querySelector(selector) as HTMLSelectElement | HTMLInputElement
  element.value = value
  element.dispatchEvent(new Event('input', { bubbles: true }))
  element.dispatchEvent(new Event('change', { bubbles: true }))
}

function click(label: string): void {
  const button = Array.from(root.querySelectorAll('button')).find(item => item.textContent?.trim() === label)
  expect(button).toBeDefined()
  button!.click()
}

function switchInAnotherTab(): void {
  localStorage.setItem('auth_token', laterToken)
  window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token', oldValue: originToken, newValue: laterToken }))
}

function mockApi(handlers: Record<string, () => Response | Promise<Response>>) {
  fetchMock.mockImplementation((path: string) => {
    if (path === '/api/auth/session-orgs') return response({ success: true, data: { orgs: ['org-a'], currentOrgId: 'org-a' } })
    if (!handlers[path]) throw new Error('Unexpected API request: ' + path)
    return handlers[path]()
  })
}

function gridNames(): string[] {
  return Array.from(root.querySelectorAll('.meta-grid__row')).map(row =>
    row.querySelectorAll('td')[1]?.textContent?.trim() ?? '',
  )
}

describe('learning results export', () => {
  it.each([undefined, false])('keeps the export absent when its capability is %s', async (flag) => {
    mockApi({ '/api/elearning/capabilities': () => capabilityResponse(flag) })
    await mount()
    expect(root.querySelector('[data-testid=elearning-results-export]')).toBeNull()
    expect(fetchMock.mock.calls.some(([path]) => path === listPath)).toBe(false)
  })

  it('reloads new assignments from an empty list without leaving the admin page and clears prior selections', async () => {
    let cohorts: typeof cohortA[] = []
    mockApi({
      '/api/elearning/capabilities': () => capabilityResponse(true),
      [listPath]: () => response({ cohorts, nextCursor: null }),
    })
    await mount()
    expect(root.textContent).toContain('没有可导出的指派批次。')
    cohorts = [cohortA]
    click('重新加载批次')
    await settle()
    const selector = '[data-testid=elearning-results-export] select'
    change(cohortA.assignmentId, selector)
    await settle()
    expect(root.textContent).toContain('完整指派名单')
    cohorts = [cohortB]
    click('重新加载批次')
    await settle()
    const select = root.querySelector<HTMLSelectElement>(selector)!
    expect(Array.from(select.options, option => option.value)).toEqual(['', cohortB.assignmentId])
    expect(select.value).toBe('')
    expect(root.textContent).not.toContain('完整指派名单')
  })

  it('does not announce an empty list when eligible batches may be on the next page', async () => {
    mockApi({
      '/api/elearning/capabilities': () => capabilityResponse(true),
      [listPath]: () => response({ cohorts: [], nextCursor: 'more' }),
      [listPath + '?cursor=more']: () => response({ cohorts: [cohortB], nextCursor: null }),
    })
    await mount()
    expect(root.textContent).not.toContain('没有可导出的指派批次。')
    click('加载更多批次')
    await settle()
    expect(root.querySelector('[data-testid=elearning-results-export] select')?.textContent).toContain('课程乙')
    expect(root.textContent).not.toContain('加载更多批次')
  })

  it('loads additional batches and exports the confirmed full roster into the read-only analysis route', async () => {
    const businessTimezone = 'America/Los_Angeles'
    const displayedAssignmentTime = '2026-12-10 03:00'
    const displayedTimezone = 'America/Los_Angeles (UTC-08:00)'
    mockApi({
      '/api/elearning/capabilities': () => capabilityResponse(true),
      [listPath]: () => response({ cohorts: [cohortA], nextCursor: 'next+page', businessTimezone }),
      [listPath + '?cursor=next%2Bpage']: () => response({ cohorts: [cohortB], nextCursor: null, businessTimezone }),
      [postPath]: () => response(receipt),
      [getPath]: () => response({ ...analysis, businessTimezone }),
    })
    const router = await mount()
    click('加载更多批次')
    await settle()
    change(cohortB.assignmentId, '[data-testid=elearning-results-export] select')
    await settle()
    expect(root.textContent).toContain('本次指派名单的课程版本结果')
    expect(root.textContent).toContain('3 名学员')
    expect(root.querySelector('option:checked')?.textContent).toContain(displayedAssignmentTime)
    expect(root.querySelector('form')?.textContent).toContain(displayedAssignmentTime + ' · ' + displayedTimezone)
    click('创建或刷新分析表')
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/multitable/learning-results/synthetic-sheet'))
    await vi.waitFor(() => expect(gridNames()).toEqual(['方乙', '张甲', '张乙']))
    expect(root.querySelector('.learning-results__header')?.textContent).toContain(displayedAssignmentTime + ' · ' + displayedTimezone)
    expect(root.querySelector('tbody')?.textContent).toContain(displayedAssignmentTime)
    expect(fetchMock).toHaveBeenCalledWith(postPath, expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ expectedMemberCount: 3 }),
      assertSession: expect.any(Function),
    }))
    expect(fetchMock).toHaveBeenCalledWith(getPath, expect.objectContaining({ assertSession: expect.any(Function) }))
    expect(root.querySelector('.meta-grid__footer-add-btn, [data-test=grid-open-record], .meta-field-header__pin')).toBeNull()
    click('课程版本得分')
    await settle()
    expect(gridNames()).toEqual(['张甲', '方乙', '张乙'])
    expect(root.querySelector('th[aria-sort=ascending]')?.textContent).toContain('课程版本得分')
    change('张', 'input[type=search]')
    await settle()
    expect(gridNames()).toEqual(['张甲', '张乙'])
    change('department', '.learning-results__filters select')
    await settle()
    expect(Array.from(root.querySelectorAll('.meta-grid__group-label')).map(item => item.textContent)).toEqual(['财务部', '研发部'])

    switchInAnotherTab()
    await settle()
    expect(root.querySelector('.meta-grid')).toBeNull()
    expect(root.querySelector('[data-testid=elearning-session-org-stale]')).toBeTruthy()
    expect(root.textContent).not.toContain('张甲')
  })

  it('identifies a bookmarked snapshot and directs teachers to refresh the same batch', async () => {
    mockApi({ [getPath]: () => response(analysis) })
    await mount('/multitable/learning-results/synthetic-sheet')
    const header = root.querySelector('.learning-results__header')
    expect(header?.textContent).toContain('上次导出的快照')
    expect(header?.textContent).toContain('在「云课堂管理」中选择同一指派批次，点击「创建或刷新分析表」')
    expect(header?.querySelector('a')?.getAttribute('href')).toBe('/admin/elearning')
  })

  it('uses the configured timezone for a cold analysis bookmark', async () => {
    expect(getBusinessTimezone()).toBe('Asia/Shanghai')
    mockApi({ [getPath]: () => response({ ...analysis, businessTimezone: 'America/Los_Angeles' }) })
    await mount('/multitable/learning-results/synthetic-sheet')
    expect(root.querySelector('.learning-results__header')?.textContent)
      .toContain('2026-12-10 03:00 · America/Los_Angeles (UTC-08:00)')
    expect(root.querySelector('tbody')?.textContent).toContain('2026-12-10 03:00')
  })

  it('keeps the current bookmark timezone when an older sheet finishes loading', async () => {
    let resolveOld: (value: Response) => void = () => {}
    const pending = new Promise<Response>(resolve => { resolveOld = resolve })
    const nextPath = '/multitable/learning-results/newer-sheet'
    mockApi({
      [getPath]: () => pending,
      ['/api/elearning/assignment-results/exports/newer-sheet']: () =>
        response({ ...analysis, courseVersionTitle: '新指派批次', businessTimezone: 'Europe/London' }),
    })
    const router = await mount('/multitable/learning-results/synthetic-sheet')
    await router.push(nextPath)
    await settle()
    expect(getBusinessTimezone()).toBe('Europe/London')
    resolveOld(response({ ...analysis, businessTimezone: 'America/Los_Angeles' }))
    await settle()
    expect(getBusinessTimezone()).toBe('Europe/London')
    expect(root.querySelector('.learning-results__header')?.textContent).toContain('新指派批次')
  })

  it('updates searchable date text when the displayed grid timezone changes', async () => {
    setBusinessTimezone('America/Los_Angeles')
    mockApi({ [getPath]: () => response(analysis) })
    await mount('/multitable/learning-results/synthetic-sheet')
    change('2026-12-10 03:00', 'input[type=search]')
    await settle()
    expect(gridNames()).toEqual(['方乙'])
    setBusinessTimezone('Asia/Shanghai')
    await settle()
    expect(gridNames()).toEqual([])
    change('2026-12-10 19:00', 'input[type=search]')
    await settle()
    expect(gridNames()).toEqual(['方乙'])
  })

  it('searches the full exported roster beyond the first 100 rows', async () => {
    const records = Array.from({ length: 125 }, (_, index) => ({
      id: `full-roster-${index}`, version: 1, createdAt: assignedAt, updatedAt: assignedAt,
      data: { learner: `合成学员 ${index + 1}`, department: '研发部', score: null },
    }))
    mockApi({ [getPath]: () => response({ ...analysis, total: 125, records }) })
    await mount('/multitable/learning-results/synthetic-sheet')
    expect(root.textContent).toContain('125 名学员')
    change('合成学员 125', 'input[type=search]')
    await settle()
    expect(gridNames()).toEqual(['合成学员 125'])
  })

  it('requires the teacher to reload a changed roster before confirming again', async () => {
    mockApi({
      '/api/elearning/capabilities': () => capabilityResponse(true),
      [listPath]: () => response({ cohorts: [cohortB], nextCursor: null }),
      [postPath]: () => response({ error: 'ROSTER_CHANGED' }, 409),
    })
    const router = await mount()
    change(cohortB.assignmentId, '[data-testid=elearning-results-export] select')
    await settle()
    click('创建或刷新分析表')
    await settle()
    expect(root.textContent).toContain('指派名单已变化')
    expect(root.querySelector('[data-testid=elearning-results-export] select')).toBeNull()
    expect(router.currentRoute.value.name).toBe('elearning-admin')
    click('重新加载批次')
    await settle()
    expect(root.querySelector<HTMLSelectElement>('[data-testid=elearning-results-export] select')?.value).toBe('')
  })

  it('discards an export response that arrives after the session changed', async () => {
    let resolvePost: (value: Response) => void = () => {}
    const pending = new Promise<Response>(resolve => { resolvePost = resolve })
    mockApi({
      '/api/elearning/capabilities': () => capabilityResponse(true),
      [listPath]: () => response({ cohorts: [cohortB], nextCursor: null }),
      [postPath]: () => pending,
    })
    const router = await mount()
    const navigate = vi.spyOn(router, 'push')
    change(cohortB.assignmentId, '[data-testid=elearning-results-export] select')
    await settle()
    click('创建或刷新分析表')
    expect(fetchMock).toHaveBeenCalledWith(postPath, expect.any(Object))
    switchInAnotherTab()
    resolvePost(response(receipt))
    await settle()
    expect(root.querySelector('[data-testid=elearning-results-export]')).toBeNull()
    expect(navigate).not.toHaveBeenCalled()
    expect(router.currentRoute.value.name).toBe('elearning-admin')
    expect(fetchMock.mock.calls.some(([path]) => path === getPath)).toBe(false)
  })

  it.each([403, 404])('handles a denied saved link (%s) without exposing the response or identifiers', async (status) => {
    mockApi({ [getPath]: () => response({ error: 'sensitive-marker', orgId: 'foreign-org' }, status) })
    await mount('/multitable/learning-results/synthetic-sheet')
    expect(root.textContent).toContain('当前会话无法查看此学习结果表')
    expect(root.textContent).not.toMatch(/sensitive-marker|foreign-org|synthetic-sheet/)
    expect(root.querySelector('.meta-grid')).toBeNull()
  })

  it('discards a delayed picker timezone after the session changed', async () => {
    let resolveCohorts: (value: Response) => void = () => {}
    const pending = new Promise<Response>(resolve => { resolveCohorts = resolve })
    mockApi({
      '/api/elearning/capabilities': () => capabilityResponse(true),
      [listPath]: () => pending,
    })
    await mount()
    expect(fetchMock).toHaveBeenCalledWith(listPath, expect.any(Object))
    switchInAnotherTab()
    resolveCohorts(response({ cohorts: [cohortA], nextCursor: null, businessTimezone: 'America/Los_Angeles' }))
    await settle()
    expect(getBusinessTimezone()).toBe('Asia/Shanghai')
    expect(root.querySelector('[data-testid=elearning-results-export]')).toBeNull()
  })

  it('discards protected analysis rows and timezone returned for a stale session', async () => {
    let resolveRead: (value: Response) => void = () => {}
    const pending = new Promise<Response>(resolve => { resolveRead = resolve })
    mockApi({ [getPath]: () => pending })
    await mount('/multitable/learning-results/synthetic-sheet')
    switchInAnotherTab()
    resolveRead(response({ ...analysis, businessTimezone: 'America/Los_Angeles' }))
    await settle()
    expect(getBusinessTimezone()).toBe('Asia/Shanghai')
    expect(root.querySelector('[data-testid=elearning-session-org-stale]')).toBeTruthy()
    expect(root.querySelector('.meta-grid')).toBeNull()
    expect(root.textContent).not.toContain('张甲')
  })
})
