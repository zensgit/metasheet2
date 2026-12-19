import { createApp, h, nextTick, ref, type App } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLocale } from '../src/composables/useLocale'
import ElearningSharedGradeTable from '../src/views/ElearningSharedGradeTable.vue'

const send = vi.hoisted(() => vi.fn())
vi.mock('../src/utils/api', async original => ({
  ...await original<typeof import('../src/utils/api')>(),
  apiFetch: send,
}))
const enabled = ref(true)
vi.mock('../src/stores/featureFlags', () => ({
  useFeatureFlags: () => ({ hasFeature: (flag: string) => flag === 'elearningGradeSharing' && enabled.value }),
}))

const path = '/api/elearning/grade-tables'
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const courseVersionId = '11111111-1111-4111-8111-111111111111'
const attemptId = '22222222-2222-4222-8222-222222222222'
const note = '33333333-3333-4333-8333-333333333333'
const formula = '44444444-4444-4444-8444-444444444444'
const entry = { tableId: id, courseVersionId, title: '入职培训', version: 2, ownerName: '教师甲', role: 'editor' }
const table = {
  courseVersionId, revision: 5,
  columns: [{ id: note, name: '备注', type: 'text' }, { id: formula, name: '折算', type: 'formula', expression: '{earnedScore}*2' }],
  items: [{
    attemptId, learnerName: '学员甲', examTitle: '测验', attemptNo: 1, submittedAt: '2026-10-01T10:00:00.000Z',
    status: 'graded', autoScore: 3, manualScore: 4, earnedScore: 7, paperMaxScore: 10, passed: true,
    cells: { [note]: '已审核', [formula]: 14 },
  }],
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const listing = () => json({ items: [entry] })
const result = () => json({ role: 'editor', table })
const tableId = ref(id)
let root: HTMLElement
let app: App
const refresh = () => root.querySelector<HTMLButtonElement>('[data-testid="gradebook-shared-refresh"]')!
const grid = () => root.querySelector('[data-testid="gradebook-private-table"]')

async function flush() {
  await new Promise(resolve => setTimeout(resolve, 0))
  await nextTick()
}

async function mount() {
  app = createApp(() => h(ElearningSharedGradeTable, { tableId: tableId.value }))
  root = document.createElement('div')
  app.mount(root)
  await flush()
}

async function edit(index: number) {
  grid()!.querySelector(`[data-ri="0"][data-ci="${index}"]`)!.dispatchEvent(new MouseEvent('dblclick'))
  await nextTick()
  return grid()!.querySelector<HTMLInputElement>('.meta-cell-editor__input')
}

async function save() {
  const input = (await edit(3))!
  input.value = '待跟进'
  input.dispatchEvent(new Event('input'))
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await flush()
}

beforeEach(() => {
  send.mockReset()
  enabled.value = true
  tableId.value = id
  useLocale().setLocale('zh-CN')
})
afterEach(() => {
  app.unmount()
  localStorage.removeItem('auth_token')
  localStorage.removeItem('tenantId')
  useLocale().setLocale('en')
})

describe('invited grade table workspace', () => {
  it.each(['', 'not-an-id', 'off'])('does not request a disabled or invalid link (%s)', async key => {
    if (key === 'off') enabled.value = false
    else tableId.value = key
    await mount()
    expect(send).not.toHaveBeenCalled()
    expect(grid()).toBeNull()
    expect(root.querySelector('a')?.getAttribute('href')).toBe(import.meta.env.BASE_URL + 'multitable')
    expect(root.querySelector('[role="alert"]')).not.toBeNull()
  })

  it('never falls back to a different invitation or displays mismatched course versions', async () => {
    send.mockResolvedValueOnce(json({ items: [{ ...entry, tableId: other }] }))
    await mount()
    expect(send).toHaveBeenCalledTimes(1)
    expect(root.textContent).not.toContain(entry.title)
    send.mockResolvedValueOnce(listing()).mockResolvedValueOnce(json({ role: 'editor', table: { ...table, courseVersionId: other } }))
    refresh().click()
    await flush()
    expect(send).toHaveBeenCalledTimes(3)
    expect(grid()).toBeNull()
    expect(root.textContent).not.toContain(entry.ownerName)
  })

  it('honors a downgrade between listing and opening even if both tables use the same course version', async () => {
    send.mockResolvedValueOnce(json({ items: [{ ...entry, tableId: other, ownerName: '教师乙' }, entry] }))
      .mockResolvedValueOnce(json({ role: 'viewer', table }))
    await mount()
    expect(root.textContent).toContain('入职培训 · v2')
    expect(root.textContent).toContain('教师甲')
    expect(root.textContent).not.toContain('教师乙')
    expect(root.textContent).toContain('只读')
    expect(root.textContent).toContain('学员甲')
    expect(await edit(3)).toBeNull()
    expect(root.querySelector('[data-testid="gradebook-add-column"]')).toBeNull()
    expect(send.mock.calls.map(([url]) => url)).toEqual([path, path + '/' + id])
  })

  it('allows an editor to patch only a custom cell with the revision and session', async () => {
    send.mockResolvedValueOnce(listing()).mockResolvedValueOnce(result())
    await mount()
    expect(await edit(1)).toBeNull()
    expect(await edit(4)).toBeNull()
    expect(root.querySelector('[data-testid="gradebook-add-column"]')).toBeNull()
    send.mockResolvedValueOnce(json({ role: 'editor', table: {
      ...table, revision: 6, items: [{ ...table.items[0], cells: { [note]: '待跟进', [formula]: 14 } }],
    } }))
    await save()
    expect(send).toHaveBeenCalledTimes(3)
    const [url, options] = send.mock.calls[2]
    expect(url).toBe(path + '/' + id)
    expect(options).toMatchObject({ method: 'PATCH', cache: 'no-store', assertSession: expect.any(Function) })
    expect(JSON.parse(options.body)).toEqual({ op: 'setCell', attemptId, columnId: note, value: '待跟进', revision: 5 })
    expect(grid()?.textContent).toContain('待跟进')
  })

  it.each([403, 404, 409, 500])('clears grade data on failed save (%s) and reloads the invitation on retry', async status => {
    send.mockResolvedValueOnce(listing()).mockResolvedValueOnce(result()).mockResolvedValueOnce(json({ error: 'unsafe' }, status))
    await mount()
    await save()
    expect(grid()).toBeNull()
    expect(root.textContent).not.toContain(entry.title)
    expect(root.textContent).not.toContain('unsafe')
    const alert = root.querySelector('[role="alert"]')!.textContent
    if (status === 409) expect(alert).toContain('未保存')
    send.mockResolvedValueOnce(json({ items: [] }))
    refresh().click()
    await flush()
    expect(send.mock.calls.map(([url]) => url)).toEqual([path, path + '/' + id, path + '/' + id, path])
    expect(grid()).toBeNull()
  })

  it('retains only the newly opened table when the previous save resolves late', async () => {
    let finish!: (saved: Response) => void
    const second = { ...entry, tableId: other, ownerName: '教师乙', role: 'viewer' }
    send.mockResolvedValueOnce(listing()).mockResolvedValueOnce(result())
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce(json({ items: [second] }))
      .mockResolvedValueOnce(json({ role: 'viewer', table: { ...table, items: [] } }))
    await mount()
    await save()
    expect(refresh().disabled).toBe(true)
    tableId.value = other
    await flush()
    finish(json({ role: 'editor', table: { ...table, revision: 6 } }))
    await flush()
    expect(root.textContent).toContain('教师乙')
    expect(root.textContent).not.toContain(entry.ownerName)
    expect(root.textContent).not.toContain('学员甲')
    expect(send.mock.calls.map(([url]) => url)).toEqual([path, path + '/' + id, path + '/' + id, path, path + '/' + other])
  })

  it('discards visible grades on a network failure and on a cross-tab organization change', async () => {
    send.mockResolvedValueOnce(listing()).mockResolvedValueOnce(result())
      .mockRejectedValueOnce(new Error('unsafe'))
      .mockResolvedValueOnce(listing()).mockResolvedValueOnce(result())
    await mount()
    refresh().click()
    await flush()
    expect(root.textContent).not.toContain('unsafe')
    expect(root.querySelector('[role="alert"]')).not.toBeNull()
    expect(grid()).toBeNull()
    refresh().click()
    await flush()
    expect(grid()).not.toBeNull()
    localStorage.setItem('tenantId', 'other-org')
    window.dispatchEvent(new StorageEvent('storage', { key: 'tenantId' }))
    await flush()
    expect(grid()).toBeNull()
    expect(root.textContent).not.toContain(entry.ownerName)
    expect(send).toHaveBeenCalledTimes(5)
  })

  it.each(['switch', 'session', 'disabled'])('discards a late response when the scope changes (%s)', async kind => {
    let release!: (result: Response) => void
    send.mockResolvedValueOnce(listing()).mockResolvedValueOnce(result())
      .mockResolvedValueOnce(listing()).mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    await mount()
    expect(grid()).not.toBeNull()
    refresh().click()
    await flush()
    expect(grid()).toBeNull()
    if (kind === 'switch') {
      send.mockResolvedValueOnce(json({ items: [] }))
      tableId.value = other
    } else if (kind === 'session') {
      localStorage.setItem('auth_token', 'new-session')
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    } else enabled.value = false
    await flush()
    release(result())
    await flush()
    expect(grid()).toBeNull()
    expect(root.textContent).not.toContain(entry.ownerName)
    expect(send).toHaveBeenCalledTimes(kind === 'switch' ? 5 : 4)
  })
})
