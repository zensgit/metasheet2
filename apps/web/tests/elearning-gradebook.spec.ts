import { createApp, nextTick, type App } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLocale } from '../src/composables/useLocale'
import ElearningAdminView from '../src/views/ElearningAdminView.vue'

const hasFeature = vi.hoisted(() => vi.fn((_key: string) => false))
vi.mock('../src/stores/featureFlags', () => ({ useFeatureFlags: () => ({ hasFeature }) }))
const send = vi.hoisted(() => vi.fn())
vi.mock('../src/utils/api', async (original) => ({
  ...await original<typeof import('../src/utils/api')>(),
  apiFetch: send,
}))

const base = '/api/elearning/admin/gradebook'
const first = '11111111-1111-4111-8111-111111111111'
const second = '22222222-2222-4222-8222-222222222222'
const tableId = '33333333-3333-4333-8333-333333333333'
const courses = [
  { courseVersionId: first, title: 'Mixed', version: 2, attemptCount: 2, privateTableId: null },
  { courseVersionId: second, title: 'Mixed', version: 1, attemptCount: 1, privateTableId: tableId },
]
const graded = {
  learnerName: 'Example', examTitle: 'Final', attemptNo: 2,
  submittedAt: '2026-10-01T10:00:00.000Z', status: 'graded',
  autoScore: 3, manualScore: 4, earnedScore: 7, paperMaxScore: 10, passed: true,
}
const pending = {
  ...graded, learnerName: 'Pending', status: 'awaiting_manual',
  autoScore: 0, manualScore: null, earnedScore: null, paperMaxScore: null, passed: null,
}
const gradeFetch = vi.fn()
let app: App | undefined
let root: HTMLElement

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function workbook() {
  return new Response('workbook', {
    headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  })
}

async function flush() {
  await new Promise(resolve => setTimeout(resolve, 0))
  await nextTick()
}

async function mount(content = true, assessment = true) {
  send.mockImplementation((path, options) => {
    if (path === '/api/elearning/capabilities') return json({
      enabled: true,
      capabilities: {
        content, assessment, media: false, assignment: false,
        enrollment: false, analytics: false, incentive: false,
      },
    })
    if (path.startsWith(base)) return gradeFetch(path, options)
    return json({}, 404)
  })
  root = document.createElement('div')
  app = createApp(ElearningAdminView)
  app.mount(root)
  await flush()
}

function button(name: string) {
  return root.querySelector<HTMLButtonElement>(`[data-testid="gradebook-${name}"]`)!
}

async function choose(id: string) {
  const select = root.querySelector<HTMLSelectElement>('[data-testid="gradebook-course"]')!
  select.value = id
  select.dispatchEvent(new Event('change'))
  await flush()
}

async function open() {
  await mount()
  expect(gradeFetch).not.toHaveBeenCalled()
  gradeFetch.mockResolvedValueOnce(json({ items: courses }))
  button('toggle').click()
  await flush()
  expect(gradeFetch).toHaveBeenCalledWith(`${base}/courses`, expect.objectContaining({
    method: 'GET', assertSession: expect.any(Function),
  }))
}

beforeEach(() => {
  hasFeature.mockReturnValue(false)
  gradeFetch.mockReset()
  useLocale().setLocale('zh-CN')
})
afterEach(() => {
  app?.unmount()
  app = undefined
  localStorage.removeItem('auth_token')
  useLocale().setLocale('en')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('gradebook in classroom administration', () => {
  it.each([[false, true], [true, false]])('requires content and assessment (%s, %s)', async (content, assessment) => {
    await mount(content, assessment)
    expect(button('toggle')).toBeNull()
    expect(gradeFetch).not.toHaveBeenCalled()
  })

  it('opens on demand, distinguishes course versions and shows final grades only after grading', async () => {
    await open()
    gradeFetch.mockResolvedValueOnce(json({ items: [graded, pending] }))
    await choose(first)
    expect(gradeFetch).toHaveBeenLastCalledWith(`${base}/${first}`, expect.objectContaining({
      method: 'GET', assertSession: expect.any(Function),
    }))
    const rows = [...root.querySelectorAll('tbody tr')].map(tr =>
      [...tr.querySelectorAll('td')].map(cell => cell.textContent?.trim()))
    expect(rows).toEqual([
      ['Example', '7', '通过', '10', '3', '4', '2', 'Final', expect.any(String)],
      ['Pending', '—', '待阅卷', '—', '0', '—', '2', 'Final', expect.any(String)],
    ])
    gradeFetch.mockResolvedValueOnce(json({ items: [] }))
    await choose(second)
    expect(root.textContent).not.toContain('Example')
    expect(root.textContent).toContain('暂无交卷记录')
    expect(button('export').disabled).toBe(true)
  })

  it('paginates locally, ignores a late response and resets the page for the selected version', async () => {
    await open()
    let release!: (response: Response) => void
    gradeFetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    await choose(first)
    const items = Array.from({ length: 21 }, (_, i) => ({ ...graded, learnerName: `Row-${i}` }))
    gradeFetch.mockResolvedValueOnce(json({ items }))
    await choose(second)
    release(json({ items: [pending] }))
    await flush()
    expect(root.querySelectorAll('tbody tr')).toHaveLength(20)
    expect(root.textContent).not.toContain('Row-20')
    button('next').click()
    await nextTick()
    expect(root.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(root.textContent).toContain('Row-20')
    expect(gradeFetch).toHaveBeenCalledTimes(3)
    gradeFetch.mockResolvedValueOnce(json({ items: [pending] }))
    await choose(first)
    expect(root.textContent).toContain('Pending')
  })

  it.each([
    { status: 'other' },
    { answers: ['private'] },
    { earnedScore: 3 },
    { manualScore: null },
    { status: 'awaiting_manual' },
  ])('rejects unknown fields, invalid states and inconsistent grades %#', async invalid => {
    await open()
    gradeFetch.mockResolvedValueOnce(json({ items: [{ ...graded, ...invalid }] }))
    await choose(first)
    expect(root.textContent).toContain('无法获取成绩')
    expect(root.textContent).not.toContain('Example')
    expect(root.textContent).not.toContain('private')
  })

  it.each([
    [401, '登录状态'],
    [403, '管理权限'],
    [404, '核对课程版本'],
    [413, '5000'],
  ])('clears the previous result after HTTP %s and shows a safe error', async (status, message) => {
    await open()
    gradeFetch.mockResolvedValueOnce(json({ items: [graded] }))
    await choose(first)
    gradeFetch.mockResolvedValueOnce(json({ error: status === 413 ? 'too_many_rows' : 'private' }, Number(status)))
    button('export').click()
    await flush()
    expect(root.textContent).toContain(message)
    expect(root.textContent).not.toContain('private')
    expect(root.textContent).not.toContain('Example')
    expect(button('export').disabled).toBe(true)
  })

  it('posts without a body, downloads the whole workbook and revokes its URL', async () => {
    await open()
    useLocale().setLocale('en-US')
    gradeFetch.mockResolvedValueOnce(json({ items: [{ ...graded, passed: false }] }))
    await choose(first)
    expect(root.textContent).toContain('Failed')
    const create = vi.fn(() => 'blob:download')
    const revoke = vi.fn()
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = create
      static revokeObjectURL = revoke
    })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    gradeFetch.mockResolvedValueOnce(workbook())
    button('export').click()
    button('export').click()
    await flush()
    expect(gradeFetch).toHaveBeenLastCalledWith(`${base}/${first}/export`, {
      method: 'POST', cache: 'no-store', assertSession: expect.any(Function),
    })
    expect(gradeFetch).toHaveBeenCalledTimes(3)
    expect(create).toHaveBeenCalledTimes(1)
    expect(click).toHaveBeenCalledTimes(1)
    expect(click.mock.instances[0].download).toBe('course-grades.xlsx')
    expect(revoke).toHaveBeenCalledWith('blob:download')
    gradeFetch.mockResolvedValueOnce(json({ ok: true }))
    button('export').click()
    await flush()
    expect(click).toHaveBeenCalledTimes(1)
    expect(root.textContent).toContain('Unable to retrieve results')
  })

  it('clears grades and prevents download after a session change during export', async () => {
    await open()
    gradeFetch.mockResolvedValueOnce(json({ items: [graded] }))
    await choose(first)
    let release!: (response: Response) => void
    gradeFetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    button('export').click()
    localStorage.setItem('auth_token', 'new-test-session')
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    release(workbook())
    await flush()
    expect(button('toggle')).toBeNull()
    expect(root.textContent).not.toContain('Example')
    expect(click).not.toHaveBeenCalled()
  })

  it('drops course names after permission loss and does not re-use them on retry', async () => {
    await open()
    expect(button('export').disabled).toBe(true)
    gradeFetch.mockResolvedValueOnce(json({ items: [graded] }))
    await choose(first)
    gradeFetch.mockResolvedValueOnce(json({ error: 'forbidden' }, 403))
    await choose(second)
    expect(root.textContent).not.toContain('Mixed')
    expect(root.textContent).not.toContain('Example')
    gradeFetch.mockResolvedValueOnce(json({ items: [] }))
    button('refresh').click()
    await flush()
    expect(gradeFetch).toHaveBeenLastCalledWith(`${base}/courses`, expect.any(Object))
    expect(root.textContent).toContain('暂无交卷记录')
  })

  it('rejects a malformed version identifier before allowing any result request', async () => {
    await mount()
    gradeFetch.mockResolvedValueOnce(json({ items: [{ ...courses[0], courseVersionId: '../private' }] }))
    button('toggle').click()
    await flush()
    expect(root.textContent).toContain('无法获取成绩')
    expect(root.textContent).not.toContain('Mixed')
    expect(gradeFetch).toHaveBeenCalledTimes(1)
  })
})

describe('private grade table', () => {
  async function selectCourse(id = second) {
    await open()
    gradeFetch.mockResolvedValueOnce(json({ items: [graded] }))
    await choose(id)
  }

  const memo = { id: '44444444-4444-4444-8444-444444444444', type: 'text', name: '备注' }
  const bonus = { id: '55555555-5555-4555-8555-555555555555', type: 'number', name: '加分' }
  const percent = { id: '66666666-6666-4666-8666-666666666666', type: 'formula', name: '百分制', expression: '{earnedScore}/{paperMaxScore}*100' }
  const attemptId = (index: number) => '77777777-7777-4777-8777-' + String(index + 1).padStart(12, '0')
  function table(items: (typeof graded | typeof pending)[], columns: (typeof memo | typeof percent)[] = [], revision = 1) {
    return {
      courseVersionId: second, columns, revision,
      items: items.map((item, i) => ({
        ...item, attemptId: attemptId(i),
        cells: Object.fromEntries(columns.map(c => [c.id, c.type === 'formula' && item.earnedScore !== null ? 70 : null])) as Record<string, string | number | null>,
      })),
    }
  }
  function enter(id: string, value: string) {
    const field = root.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-testid="gradebook-${id}"]`)!
    field.value = value
    field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input'))
  }
  function submitColumn() {
    const submit = button('create-column')
    expect(submit.disabled).toBe(false)
    submit.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  }
  function expectPatch(change: Record<string, unknown>) {
    const [path, init] = gradeFetch.mock.calls.at(-1)!
    expect(path).toBe(`${base}/private-tables/${tableId}`)
    expect(init).toMatchObject({ method: 'PATCH', cache: 'no-store', assertSession: expect.any(Function) })
    expect(JSON.parse(init.body)).toEqual(change)
  }
  async function openPrivate(items: (typeof graded | typeof pending)[] = [graded], columns: (typeof memo | typeof percent)[] = []) {
    gradeFetch.mockResolvedValueOnce(json(table(items, columns)))
    button('private').click()
    await flush()
    await vi.dynamicImportSettled()
    await nextTick()
  }

  const grid = () => root.querySelector<HTMLElement>('[data-testid="gradebook-private-table"]')!
  const column = (i: number) => [...grid().querySelectorAll(`[role="gridcell"][data-ci="${i}"]`)]
    .map(cell => cell.textContent?.trim())

  async function openWorkspace(initialTableId?: string, versions = courses) {
    const { default: Workspace } = await import('../src/views/ElearningGradebookSection.vue')
    gradeFetch.mockResolvedValueOnce(json({ items: versions }))
    if (initialTableId === tableId) gradeFetch.mockResolvedValueOnce(json(table([graded])))
    send.mockImplementation(gradeFetch)
    root = document.createElement('div')
    app = createApp(Workspace, { workspace: true, initialTableId })
    app.mount(root)
    await flush()
    await vi.dynamicImportSettled()
    await nextTick()
  }

  const member = { userId: 'colleague', name: '同事甲', role: 'viewer' }
  const membersPath = `${base}/private-tables/${tableId}/members`
  function enableSharing() {
    hasFeature.mockImplementation(key => key === 'elearningGradeSharing')
  }
  async function manageMembers(members = [member]) {
    enableSharing()
    await openWorkspace(tableId)
    gradeFetch.mockResolvedValueOnce(json({ revision: 1, members }))
    button('members').click()
    await flush()
    await vi.dynamicImportSettled()
    expect(gradeFetch).toHaveBeenLastCalledWith(membersPath, { method: 'GET', cache: 'no-store', assertSession: expect.any(Function) })
  }

  const revocableEntry = { courseVersionId: second, title: '暂不可见', version: 1, privateTableId: tableId }

  it.each(['admin', 'link'])('allows revocation only and removes the empty table after the last grant (%s)', async origin => {
    enableSharing()
    const versions = { items: [courses[0]], revocable: [revocableEntry] }
    let router
    if (origin === 'admin') {
      await mount()
      gradeFetch.mockResolvedValueOnce(json(versions))
      button('toggle').click()
      await flush()
      await choose(second)
    } else {
      router = await openRoutedWorkspace('?tableId=' + tableId, versions)
    }
    expect(root.textContent).toContain('暂不可见 · v1 · 仅可撤销权限')
    expect(gradeFetch.mock.calls.map(([path]) => path)).toEqual([`${base}/courses`])
    expect(grid()).toBeNull()
    for (const name of ['export', 'private', 'private-back']) expect(button(name)).toBeNull()
    gradeFetch.mockResolvedValueOnce(json({ revision: 4, members: [member] }))
    button('members').click()
    await flush()
    await vi.dynamicImportSettled()
    expect(gradeFetch).toHaveBeenLastCalledWith(membersPath, expect.objectContaining({ method: 'GET' }))
    for (const name of ['member-search', 'invite', 'change-role']) expect(button(name)).toBeNull()
    gradeFetch.mockResolvedValueOnce(json({ revision: 5, members: [] }))
    button('revoke').click()
    await flush()
    expect(gradeFetch).toHaveBeenLastCalledWith(membersPath, expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ userId: member.userId, role: 'revoke', revision: 4 }),
    }))
    expect(root.textContent).not.toContain(member.name)
    expect(root.textContent).not.toContain(revocableEntry.title)
    expect(root.textContent).toContain('原表仍保留')
    expect(root.textContent).not.toContain('暂无私有表')
    if (router) expect(router.currentRoute.value.query).toEqual({})
    expect(button('members')).toBeNull()
    expect(gradeFetch).toHaveBeenCalledTimes(3)
    if (origin === 'admin') {
      gradeFetch.mockResolvedValueOnce(json({ items: [graded] }))
      await choose(first)
      expect(root.textContent).toContain(graded.learnerName)
      expect(root.textContent).not.toContain('原表仍保留')
    }
  })

  it('does not offer editing or inviting if the loaded table itself has no visible rows', async () => {
    enableSharing()
    await selectCourse()
    await openPrivate([])
    expect(grid()).toBeNull()
    expect(button('members')?.textContent).toContain('管理协作成员')
    gradeFetch.mockResolvedValueOnce(json({ revision: 3, members: [member] }))
    button('members').click()
    await flush()
    await vi.dynamicImportSettled()
    expect(button('invite')).toBeNull()
    expect(button('change-role')).toBeNull()
    expect(button('revoke')).not.toBeNull()
  })

  it('rechecks the original table on refresh when submissions disappear and return', async () => {
    enableSharing()
    await openWorkspace(tableId)
    expect(column(0)).toEqual([graded.learnerName])
    gradeFetch.mockResolvedValueOnce(json({ items: [], revocable: [revocableEntry] }))
    button('refresh').click()
    await flush()
    expect(gradeFetch.mock.calls.at(-1)?.[0]).toBe(`${base}/courses`)
    expect(grid()).toBeNull()
    expect(root.textContent).not.toContain(graded.learnerName)
    expect(button('members')?.textContent).toContain('管理协作成员')
    gradeFetch.mockResolvedValueOnce(json({ items: [courses[1]] }))
      .mockResolvedValueOnce(json(table([pending])))
    button('refresh').click()
    await flush()
    await vi.dynamicImportSettled()
    expect(column(0)).toEqual([pending.learnerName])
    expect(button('members')?.textContent).toContain('邀请协作')
  })

  it('ignores revoke-only entries when sharing is disabled and rejects malformed or conflicting ones', async () => {
    const { listGradebookCourses } = await import('../src/services/elearningGradebook')
    const request = vi.fn()
    request.mockResolvedValueOnce(json({ items: [courses[0]], revocable: [revocableEntry] }))
    expect(await listGradebookCourses(request)).toEqual([courses[0]])
    for (const response of [
      { items: [], revocable: [{ ...revocableEntry, privateTableId: null }] },
      { items: [], revocable: [{ ...revocableEntry, attemptCount: 0 }] },
      { items: [], revocable: [revocableEntry, revocableEntry] },
      { items: [courses[1]], revocable: [revocableEntry] },
      { items: [courses[1]], revocable: [{ ...revocableEntry, courseVersionId: first }] },
    ]) {
      request.mockResolvedValueOnce(json(response))
      await expect(listGradebookCourses(request, true)).rejects.toMatchObject({ code: 'invalid_response' })
    }
  })

  it('distinguishes names by department and revokes exactly the selected collaborator', async () => {
    const other = { ...member, userId: 'peer-2', department: '培训部' }
    const firstMember = { ...member, department: '销售部' }
    await manageMembers([firstMember, other, { ...member, userId: 'peer-3' }])
    const entries = root.querySelectorAll('.grade-members li')
    expect(entries).toHaveLength(3)
    expect(entries[0].textContent).toContain('销售部')
    expect(entries[1].textContent).toContain('培训部')
    expect(entries[2].textContent).toContain('同名')
    expect(entries[2].textContent).toContain('核实')
    expect(root.textContent).not.toContain('peer-3')
    gradeFetch.mockResolvedValueOnce(json({ revision: 2, members: [firstMember, { ...member, userId: 'peer-3' }] }))
    entries[1].querySelector<HTMLButtonElement>('[data-testid="gradebook-revoke"]')!.click()
    await flush()
    expect(gradeFetch).toHaveBeenLastCalledWith(membersPath, expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ userId: other.userId, role: 'revoke', revision: 1 }),
    }))
    expect(root.textContent).not.toContain(other.department)
    expect(root.textContent).toContain(firstMember.department)
  })

  it('warns only when names in the same department cannot be distinguished', async () => {
    const same = { ...member, department: '培训部' }
    await manageMembers([same, { ...same, userId: 'peer-2' }, { ...same, department: '销售部', userId: 'peer-3' }])
    const entries = root.querySelectorAll('.grade-members li')
    for (const entry of [entries[0], entries[1]]) {
      expect(entry.textContent).toContain('培训部')
      expect(entry.textContent).toContain('核实')
    }
    expect(entries[2].textContent).not.toContain('核实')
    expect(root.textContent).not.toContain('peer-2')
  })

  it.each(['', '  ', null])('rejects an invalid department (%s)', async department => {
    const { gradeTableMembers } = await import('../src/services/elearningGradebook')
    const request = vi.fn().mockResolvedValueOnce(json({ revision: 1, members: [{ ...member, department }] }))
    await expect(gradeTableMembers(tableId, request)).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('keeps member management hidden when disabled or outside an owned table', async () => {
    await selectCourse()
    expect(button('members')).toBeNull()
    await openPrivate()
    expect(button('members')).toBeNull()
    expect(grid().textContent).toContain('仅你可见，禁止分享')
    expect(gradeFetch).toHaveBeenCalledTimes(3)
  })

  it.each([413, 500])('allows only revocation with the members revision after table load fails (%s)', async status => {
    enableSharing()
    await openWorkspace()
    gradeFetch.mockResolvedValueOnce(json({ error: 'unavailable' }, status))
    await choose(second)
    expect(grid()).toBeNull()
    expect(button('members')?.textContent).toContain('管理协作成员')
    gradeFetch.mockResolvedValueOnce(json({ revision: 7, members: [member] }))
    button('members').click()
    await flush()
    await vi.dynamicImportSettled()
    expect(gradeFetch).toHaveBeenLastCalledWith(membersPath, expect.objectContaining({ method: 'GET' }))
    expect(root.textContent).toContain(member.name)
    expect(root.textContent).toContain(status === 413 ? '5000' : '无法获取成绩')
    expect(button('member-search')).toBeNull()
    expect(button('invite')).toBeNull()
    expect(button('change-role')).toBeNull()
    gradeFetch.mockResolvedValueOnce(json({ revision: 8, members: [] }))
    button('revoke').click()
    await flush()
    expect(gradeFetch).toHaveBeenLastCalledWith(membersPath, expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ userId: member.userId, role: 'revoke', revision: 7 }),
    }))
    expect(root.textContent).not.toContain(member.name)
    expect(root.textContent).toContain('当前仅你可见')
    expect(root.textContent).not.toContain('暂无交卷记录')
  })

  it('keeps the returned table ID on first open failure and rechecks access after a revocation conflict', async () => {
    enableSharing()
    await selectCourse(first)
    gradeFetch.mockResolvedValueOnce(json({ tableId: memo.id })).mockResolvedValueOnce(json({}, 413))
    button('private').click()
    await flush()
    for (const revision of [2, 4]) {
      gradeFetch.mockResolvedValueOnce(json({ revision, members: [member] }))
      button('members').click()
      await flush()
      await vi.dynamicImportSettled()
      expect(button('invite')).toBeNull()
      gradeFetch.mockResolvedValueOnce(revision === 2 ? json({}, 409) : json({ revision: 5, members: [] }))
      button('revoke').click()
      await flush()
      const [path, init] = gradeFetch.mock.calls.at(-1)!
      expect(path).toBe(`${base}/private-tables/${memo.id}/members`)
      expect(JSON.parse(init.body)).toEqual({ userId: member.userId, role: 'revoke', revision })
      expect(root.textContent).toContain(revision === 2 ? '成绩表已更新' : '当前仅你可见')
      expect(button('revoke')).toBeNull()
    }
  })

  it('ignores an old collaborator response after navigating to another unavailable table', async () => {
    enableSharing()
    await openWorkspace(undefined, [{ ...courses[0], privateTableId: memo.id }, courses[1]])
    gradeFetch.mockResolvedValueOnce(json({}, 413))
    await choose(second)
    let finish!: (response: Response) => void
    gradeFetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    button('members').click()
    gradeFetch.mockResolvedValueOnce(json({}, 413))
    await choose(first)
    gradeFetch.mockResolvedValueOnce(json({ revision: 3, members: [] }))
    button('members').click()
    await flush()
    await vi.dynamicImportSettled()
    finish(json({ revision: 7, members: [member] }))
    await flush()
    expect(gradeFetch).toHaveBeenLastCalledWith(`${base}/private-tables/${memo.id}/members`, expect.objectContaining({ method: 'GET' }))
    expect(root.textContent).not.toContain(member.name)
    expect(root.textContent).toContain('当前仅你可见')
    expect(button('revoke')).toBeNull()
  })

  it('selects an organization member, defaults to viewer, changes access and revokes with the current revision', async () => {
    await manageMembers([])
    expect(root.textContent).toContain('后续交卷')
    expect(root.textContent).not.toContain('仅你可见，禁止分享')
    expect(button('invite').disabled).toBe(true)
    gradeFetch.mockResolvedValueOnce(json({ items: [{ id: member.userId, name: member.name, email: null }] }))
    enter('member-search', '同事')
    button('member-search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await flush()
    expect(gradeFetch).toHaveBeenLastCalledWith(expect.stringContaining('/api/elearning/admin/assignees?'), {
      method: 'GET', assertSession: expect.any(Function),
    })
    button('member-option-0').click()
    await nextTick()
    let revision = 1
    for (const [action, role] of [['invite', 'viewer'], ['change-role', 'editor'], ['revoke', 'revoke']] as const) {
      gradeFetch.mockResolvedValueOnce(json({ revision: revision + 1, members: role === 'revoke' ? [] : [{ ...member, role }] }))
      button(action).click()
      button(action).click()
      await flush()
      const [path, init] = gradeFetch.mock.calls.at(-1)!
      expect(path).toBe(membersPath)
      expect(init).toMatchObject({ method: 'PATCH', cache: 'no-store', assertSession: expect.any(Function) })
      expect(JSON.parse(init.body)).toEqual({ userId: member.userId, role, revision })
      expect(root.textContent?.includes(member.name)).toBe(role !== 'revoke')
      revision++
    }
    expect(gradeFetch).toHaveBeenCalledTimes(7)
    button('add-column').click()
    await nextTick()
    enter('column-name', memo.name)
    await nextTick()
    gradeFetch.mockResolvedValueOnce(json(table([graded], [memo], revision + 1)))
    submitColumn()
    await flush()
    expectPatch({ revision, op: 'addColumn', type: 'text', name: memo.name })
  })

  it.each([401, 403, 404, 409, 422])('handles a rejected collaboration change without exposing server errors (%s)', async status => {
    await manageMembers()
    expect(root.textContent).toContain(member.name)
    gradeFetch.mockResolvedValueOnce(json({ error: 'secret-error' }, status))
    button('change-role').click()
    await flush()
    expect(root.textContent).not.toContain('secret-error')
    expect(root.querySelector('.gradebook [role="alert"]')).not.toBeNull()
    if (status === 422) {
      expect(root.textContent).toContain('同组织')
      expect(root.textContent).toContain(member.name)
    } else {
      expect(root.textContent).not.toContain(member.name)
      if (status === 409) expect(root.textContent).toContain('刷新')
      else expect(grid()).toBeNull()
    }
  })

  it('requires refreshed rows before managing members on an outdated table', async () => {
    enableSharing()
    await openWorkspace(tableId)
    gradeFetch.mockResolvedValueOnce(json({ revision: 2, members: [member] }))
    button('members').click()
    await flush()
    expect(root.textContent).not.toContain(member.name)
    expect(root.textContent).toContain('请刷新后再管理协作成员')
    expect(button('invite')).toBeNull()
    expect(gradeFetch).toHaveBeenCalledTimes(3)
  })

  it('rejects malformed sharing payloads, invalid roles and attempts to change the table structure', async () => {
    const { gradeTableMembers, listSharedGradeTables, readSharedGradeTable } = await import('../src/services/elearningGradebook')
    const request = vi.fn()
    const invalid = { code: 'invalid_response', status: 200 }
    const role = 'owner'
    const entry = { tableId, courseVersionId: second, version: 1, title: 'Course', ownerName: 'Owner', role: 'editor' }
    for (const members of [[{ ...member, role }], [member, member], [{ ...member, email: 'unexpected' }]]) {
      request.mockResolvedValueOnce(json({ revision: 1, members }))
      await expect(gradeTableMembers(tableId, request)).rejects.toMatchObject(invalid)
    }
    for (const items of [[{ ...entry, role }], [entry, entry], [{ ...entry, ownerId: 'unexpected' }]]) {
      request.mockResolvedValueOnce(json({ items }))
      await expect(listSharedGradeTables(request)).rejects.toMatchObject(invalid)
    }
    for (const body of [
      { role, table: table([graded]) },
      { role: 'editor', table: { ...table([graded]), answers: [] } },
      { role: 'viewer', table: { ...table([graded]), courseVersionId: '../invalid' } },
    ]) {
      request.mockResolvedValueOnce(json(body))
      await expect(readSharedGradeTable(tableId, request)).rejects.toMatchObject(invalid)
    }
    await expect(readSharedGradeTable(tableId, request, { revision: 1, op: 'removeColumn', columnId: memo.id }))
      .rejects.toMatchObject({ code: 'invalid_input', status: 400 })
    expect(request).toHaveBeenCalledTimes(9)
  })

  it('ignores pending membership changes when the session switches', async () => {
    await manageMembers()
    let finish!: (response: Response) => void
    gradeFetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    button('change-role').click()
    await nextTick()
    expect(button('refresh').disabled).toBe(true)
    expect(button('add-column').disabled).toBe(true)
    localStorage.setItem('auth_token', 'another-test-session')
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    finish(json({ revision: 2, members: [{ ...member, role: 'editor' }] }))
    await flush()
    expect(root.textContent).not.toContain(member.name)
    expect(grid()).toBeNull()
  })

  it.each(['viewer', 'editor'] as const)('restricts the grid for an invited %s', async role => {
    const { default: Grid } = await import('../src/views/ElearningPrivateGradeTable.vue')
    const onEdit = vi.fn()
    root = document.createElement('div')
    const props = {
      role, onEdit, table: table([graded], [memo, bonus, percent]), saving: false,
      headers: ['学员', '总分', '结果', '满分', '客观分', '人工分', '次数', '试卷', '交卷时间'],
    }
    app = createApp(Grid, props)
    app.mount(root)
    await flush()
    expect(button('members')).toBeNull()
    expect(button('add-column')).toBeNull()
    expect(button('remove-column')).toBeNull()
    expect(grid().textContent).not.toContain('仅你可见')
    expect(grid().querySelectorAll('.meta-grid__cell:not(.meta-grid__cell--readonly)')).toHaveLength(role === 'viewer' ? 0 : 2)
    for (const i of [1, 5, 3]) {
      grid().querySelector(`[data-ri="0"][data-ci="${i}"]`)!.dispatchEvent(new MouseEvent('dblclick'))
      await nextTick()
      const input = grid().querySelector<HTMLInputElement>('.meta-cell-editor__input')
      if (role === 'viewer' || i !== 3) expect(input).toBeNull()
      else {
        input!.value = '需复核'
        input!.dispatchEvent(new Event('input'))
        input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        await flush()
      }
    }
    expect(onEdit.mock.calls).toEqual(role === 'viewer' ? [] : [[{
      op: 'setCell', attemptId: attemptId(0), columnId: memo.id, value: '需复核',
    }]])
  })

  it('opens an existing private table in the online workspace and saves without creating another table', async () => {
    await openWorkspace(tableId)
    expect(gradeFetch.mock.calls.map(([path, init]) => [path, init.method])).toEqual([
      [`${base}/courses`, 'GET'], [`${base}/private-tables/${tableId}`, 'GET'],
    ])
    expect(column(0)).toEqual(['Example'])
    expect(button('private')).toBeNull()
    expect(button('export')).toBeNull()
    expect(button('private-back')).toBeNull()
    button('add-column').click()
    await nextTick()
    enter('column-name', memo.name)
    await nextTick()
    gradeFetch.mockResolvedValueOnce(json(table([graded], [memo], 2)))
    submitColumn()
    await flush()
    expectPatch({ revision: 1, op: 'addColumn', type: 'text', name: memo.name })
    expect(grid().textContent).toContain(memo.name)
  })

  it('lists only saved versions on entry, without opening a table on the teacher’s behalf', async () => {
    await openWorkspace()
    expect(gradeFetch).toHaveBeenCalledTimes(1)
    expect(grid()).toBeNull()
    const select = root.querySelector<HTMLSelectElement>('[data-testid="gradebook-course"]')!
    expect([...select.options].map(o => o.value)).toEqual(['', second])
    gradeFetch.mockResolvedValueOnce(json(table([graded])))
    await choose(second)
    await vi.dynamicImportSettled()
    expect(column(0)).toEqual(['Example'])
    expect(gradeFetch.mock.calls[1][0]).toBe(`${base}/private-tables/${tableId}`)
  })

  async function openRoutedWorkspace(query = '', response: { items: typeof courses; revocable?: (typeof revocableEntry)[] } = { items: courses }) {
    const { createMemoryHistory, createRouter, RouterView } = await import('vue-router')
    const { default: Workspace } = await import('../src/views/ElearningGradebookSection.vue')
    const router = createRouter({ history: createMemoryHistory(), routes: [{
      path: '/multitable/my-grades', component: Workspace,
      props: route => ({ workspace: true, initialTableId: route.query.tableId }),
    }] })
    await router.push('/multitable/my-grades' + query)
    gradeFetch.mockResolvedValueOnce(json(response))
    send.mockImplementation(gradeFetch)
    root = document.createElement('div')
    app = createApp(RouterView).use(router)
    app.mount(root)
    await flush()
    return router
  }

  it('keeps the chosen table in the URL and clears rows when navigating to a foreign table in place', async () => {
    const router = await openRoutedWorkspace()
    gradeFetch.mockResolvedValueOnce(json(table([graded])))
    await choose(second)
    await vi.dynamicImportSettled()
    await flush()
    expect(router.currentRoute.value.query).toEqual({ tableId })
    expect(column(0)).toEqual(['Example'])
    gradeFetch.mockResolvedValueOnce(json({ items: courses }))
    await router.replace({ query: { tableId: first } })
    await nextTick()
    expect(grid()).toBeNull()
    await flush()
    expect(root.textContent).not.toContain('Example')
    expect(root.querySelector('[role="alert"]')).not.toBeNull()
    expect(gradeFetch.mock.calls.filter(([path]) => path.includes('/private-tables/'))).toHaveLength(1)
  })

  it('rejects an unlisted workspace link without opening another private table', async () => {
    await openWorkspace(first)
    expect(gradeFetch).toHaveBeenCalledTimes(1)
    expect(grid()).toBeNull()
    expect(root.textContent).not.toContain('Mixed')
    expect(root.querySelector('[role="alert"]')).not.toBeNull()
  })

  it('explains how to export the first table when no saved versions are available', async () => {
    await openWorkspace(undefined, [courses[0]])
    expect(gradeFetch).toHaveBeenCalledTimes(1)
    expect(grid()).toBeNull()
    expect(root.textContent).toContain('暂无私有表')
    expect(root.textContent).not.toContain('Mixed')
  })

  it('creates once, loads current results through the private endpoint and returns to the course', async () => {
    await selectCourse(first)
    expect(button('private').textContent).toContain('导出到在线多维表')
    gradeFetch.mockResolvedValueOnce(json({ tableId }))
      .mockResolvedValueOnce(json({ ...table([graded, pending]), courseVersionId: first }))
    button('private').click()
    button('private').click()
    await flush()
    await vi.dynamicImportSettled()
    expect(gradeFetch.mock.calls.slice(2)).toEqual([
      [`${base}/${first}/private-table`, { method: 'POST', cache: 'no-store', assertSession: expect.any(Function) }],
      [`${base}/private-tables/${tableId}`, { method: 'GET', cache: 'no-store', assertSession: expect.any(Function) }],
    ])
    expect(column(1)).toEqual(['7', '—'])
    expect(column(2)).toEqual(['通过', '待阅卷'])
    expect(grid().querySelectorAll('.meta-grid__cell:not(.meta-grid__cell--readonly)')).toHaveLength(0)
    expect(grid().querySelector('a, .meta-grid__footer-add-btn, .meta-grid__comment-action, [contenteditable]')).toBeNull()
    gradeFetch.mockResolvedValueOnce(json({ items: [pending] }))
    button('private-back').click()
    await flush()
    expect(grid()).toBeNull()
    expect(button('private').textContent).toContain('打开我的多维表')
    expect(gradeFetch.mock.calls.at(-1)?.[0]).toBe(`${base}/${first}`)
  })

  it('opens without creating, sorts all pages, searches names or exams, and filters outcomes locally', async () => {
    await selectCourse()
    expect(button('private').textContent).toContain('打开我的多维表')
    const rows = Array.from({ length: 20 }, (_, i) => ({ ...graded, learnerName: 'A' + i }))
    await openPrivate([...rows, { ...graded, learnerName: 'Last', examTitle: 'Retry', autoScore: 0, earnedScore: 4, passed: false }])
    expect(gradeFetch).toHaveBeenCalledTimes(3)
    expect(column(0)).toHaveLength(20)
    grid().querySelectorAll<HTMLButtonElement>('.meta-grid__page-btn')[1].click()
    await nextTick()
    expect(column(0)).toEqual(['Last'])
    grid().querySelectorAll<HTMLElement>('.meta-field-header')[1].click()
    await nextTick()
    expect(column(0)[0]).toBe('Last')
    const search = grid().querySelector<HTMLInputElement>('[data-testid="gradebook-private-search"]')!
    const filter = grid().querySelector<HTMLSelectElement>('[data-testid="gradebook-private-filter"]')!
    for (const term of ['last', 'RETRY', '']) {
      search.value = term
      search.dispatchEvent(new Event('input'))
      await nextTick()
      expect(column(0)).toHaveLength(term ? 1 : 20)
    }
    filter.value = 'failed'
    filter.dispatchEvent(new Event('change'))
    await nextTick()
    expect(column(0)).toEqual(['Last'])
    expect(gradeFetch).toHaveBeenCalledTimes(3)
  })

  it('adds a numeric column, inserts friendly formula references and confirms before deleting a column', async () => {
    await selectCourse()
    await openPrivate()
    async function create(name: string, type: string) {
      button('add-column').click()
      await nextTick()
      enter('column-name', name)
      enter('column-type', type)
      await nextTick()
    }
    await create(bonus.name, 'number')
    gradeFetch.mockResolvedValueOnce(json(table([graded], [bonus], 2)))
    submitColumn()
    await flush()
    expectPatch({ revision: 1, op: 'addColumn', name: bonus.name, type: 'number' })
    await create(percent.name, 'formula')
    button('percent').click()
    await nextTick()
    const expression = grid().querySelector<HTMLInputElement>('[data-testid="gradebook-expression"]')!
    expect(expression.value).toContain('{总分}')
    expect(expression.value).toContain('{满分}')
    enter('expression', '({总分}+{加分})/{满分}*100')
    const saved = { ...percent, expression: `({earnedScore}+{${bonus.id}})/{paperMaxScore}*100` }
    gradeFetch.mockResolvedValueOnce(json(table([graded], [bonus, saved], 3)))
    submitColumn()
    await flush()
    expectPatch({ revision: 2, op: 'addColumn', name: saved.name, type: 'formula', expression: saved.expression })
    enter('remove-column', saved.id)
    await nextTick()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    button('delete-column').click()
    expect(confirm).toHaveBeenCalledOnce()
    expect(gradeFetch).toHaveBeenCalledTimes(5)
    gradeFetch.mockResolvedValueOnce(json(table([graded], [bonus], 4)))
    button('delete-column').click()
    await flush()
    expectPatch({ revision: 3, op: 'removeColumn', columnId: saved.id })
    expect(grid().querySelectorAll('.meta-field-header')).toHaveLength(10)
  })

  it('keeps raw and calculated cells read-only, never binds Yjs, and patches the sorted attempt using the latest revision', async () => {
    await selectCourse()
    const cols = [memo, bonus, percent]
    const items = [graded, { ...pending, learnerName: 'A' }]
    await openPrivate(items, cols)
    const textBinding = vi.spyOn(await import('../src/multitable/composables/useYjsCellBinding'), 'useYjsCellBinding')
    const numberBinding = vi.spyOn(await import('../src/multitable/composables/useYjsScalarCell'), 'useYjsScalarCell')
    expect(column(5)).toEqual(['70', '—'])
    grid().querySelector<HTMLElement>('.meta-field-header')!.click()
    await nextTick()
    expect(column(0)).toEqual(['A', 'Example'])
    const edit = async (index: number) => {
      grid().querySelector(`[data-ri="0"][data-ci="${index}"]`)!.dispatchEvent(new MouseEvent('dblclick'))
      await nextTick()
      return grid().querySelector<HTMLInputElement>('.meta-cell-editor__input')
    }
    expect(await edit(1)).toBeNull()
    expect(await edit(5)).toBeNull()
    const updated = table(items, cols, 2)
    for (const [index, col, value] of [[3, memo, '2026-12-15 复核'], [4, bonus, 0]] as const) {
      const input = (await edit(index))!
      input.value = String(value)
      input.dispatchEvent(new Event('input'))
      updated.items[1].cells[col.id] = value
      gradeFetch.mockResolvedValueOnce(json(updated))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await flush()
      expectPatch({ revision: updated.revision - 1, op: 'setCell', attemptId: attemptId(1), columnId: col.id, value })
      expect(column(index)[0]).toBe(String(value))
      updated.revision++
    }
    expect(textBinding).not.toHaveBeenCalled()
    expect(numberBinding).not.toHaveBeenCalled()
    const input = (await edit(3))!
    expect(input.type).toBe('text')
    expect(input.value).toBe('2026-12-15 复核')
    input.value = 'a'.repeat(501)
    input.dispatchEvent(new Event('input'))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flush()
    expect(grid().textContent).toContain('500')
    expect(gradeFetch).toHaveBeenCalledTimes(5)
  })

  it.each([
    [409, 'revision_conflict', '成绩表已更新，本次修改未保存。请刷新后重试。'],
    [422, 'invalid_column', '请检查列名、公式和列引用。最多可添加 20 列。'],
  ] as const)('preserves the last confirmed grid and the draft when saving returns %s', async (status, code, message) => {
    await selectCourse()
    await openPrivate()
    button('add-column').click()
    await nextTick()
    enter('column-name', '补充说明')
    await nextTick()
    gradeFetch.mockResolvedValueOnce(json({ error: code }, status))
    submitColumn()
    await flush()
    expectPatch({ revision: 1, op: 'addColumn', type: 'text', name: '补充说明' })
    expect(root.querySelector('.gradebook [role="alert"]')?.textContent?.trim()).toBe(message)
    expect(column(0)).toEqual(['Example'])
    expect(grid().querySelectorAll('.meta-field-header')).toHaveLength(9)
    expect(grid().querySelector<HTMLInputElement>('[data-testid="gradebook-column-name"]')?.value).toBe('补充说明')
  })

  it.each([401, 403, 404])('clears all private rows and drafts when saving returns %s', async status => {
    await selectCourse()
    await openPrivate()
    button('add-column').click()
    await nextTick()
    enter('column-name', '补充说明')
    await nextTick()
    gradeFetch.mockResolvedValueOnce(json({ error: 'denied' }, status))
    submitColumn()
    await flush()
    expectPatch({ revision: 1, op: 'addColumn', type: 'text', name: '补充说明' })
    expect(grid()).toBeNull()
    expect(root.textContent).not.toContain('Example')
    expect(root.textContent).not.toContain('Mixed')
    expect(root.querySelector('.gradebook [role="alert"]')).not.toBeNull()
  })

  it('keeps invalid column names and non-numeric references out of API requests', async () => {
    await selectCourse()
    await openPrivate([graded], [memo, bonus, percent])
    button('add-column').click()
    await nextTick()
    enter('column-name', memo.name)
    await nextTick()
    submitColumn()
    await nextTick()
    expect(grid().textContent).toContain('列名不能重复')
    enter('column-name', '权重')
    enter('column-type', 'formula')
    await nextTick()
    for (const formula of ['{备注}*5', '{百分制}+1', '1/2', '{总分}+0;alert()']) {
      enter('expression', formula)
      await nextTick()
      submitColumn()
      await nextTick()
      expect(grid().textContent).toContain('请使用数值列')
    }
    expect(gradeFetch).toHaveBeenCalledTimes(3)
  })

  it('aggregates all matching pages and skips pending scores without discarding zero', async () => {
    await selectCourse()
    const zero = { ...graded, learnerName: 'Zero', earnedScore: 0, autoScore: 0, manualScore: 0, passed: false }
    await openPrivate([...Array(20).fill(graded), zero, pending], [percent])
    const summary = () => grid().querySelector('[data-testid="gradebook-summary-value"]')!.textContent
    expect(summary()).toBe('6.67')
    enter('summary-column', 'autoScore')
    await nextTick()
    expect(summary()).toBe('2.73')
    enter('summary-column', 'earnedScore')
    enter('summary-op', 'sum')
    await nextTick()
    expect(summary()).toBe('140')
    enter('private-filter', 'pending')
    await nextTick()
    expect(summary()).toBe('—')
    enter('private-filter', 'failed')
    await nextTick()
    expect(summary()).toBe('0')
  })

  it.each([json({ ...table([graded]), courseVersionId: first }), json({ error: 'forbidden' }, 403)])(
    'discards visible rows when refresh returns a different version or loses permission %#', async response => {
      await selectCourse()
      await openPrivate()
      expect(column(0)).toEqual(['Example'])
      gradeFetch.mockResolvedValueOnce(response)
      button('refresh').click()
      await flush()
      expect(gradeFetch.mock.calls.at(-1)?.[0]).toBe(`${base}/private-tables/${tableId}`)
      expect(root.textContent).not.toContain('Example')
      expect(grid()).toBeNull()
      expect(root.querySelector('.gradebook [role="alert"]')).not.toBeNull()
    },
  )

  it('aborts opening after an account change while saving the definition', async () => {
    await selectCourse(first)
    let release!: (response: Response) => void
    gradeFetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    button('private').click()
    localStorage.setItem('auth_token', 'another-test-session')
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    release(json({ tableId }))
    await flush()
    expect(root.textContent).not.toContain('Example')
    expect(gradeFetch).toHaveBeenCalledTimes(3)
    expect(grid()).toBeNull()
  })
})
