import { createApp, nextTick } from 'vue'
import { expect, it, vi } from 'vitest'
import AttendanceRoster from '../src/views/attendance/AttendanceRoster.vue'
import { apiFetch } from '../src/utils/api'

vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))

it('opens on demand, searches employees and submits the original department before showing a conflict', async () => {
  const member = { id: 'sample', name: '示例员工', department: null, position: '质检', employeeNo: 'A01', editable: true }
  const read = () => Response.json({ ok: true, data: {
    items: [member], total: 1, pageSize: 30, groups: [{ department: null, count: 3 }],
  } })
  vi.mocked(apiFetch).mockImplementation(async (_url, options) => options?.method === 'PUT'
    ? Response.json({}, { status: 409 }) : read())
  const root = document.createElement('div')
  const app = createApp(AttendanceRoster)
  app.mount(root)
  try {
    expect(apiFetch).not.toHaveBeenCalled()
    const details = root.querySelector('details')!
    details.open = true
    details.dispatchEvent(new Event('toggle'))
    await vi.waitFor(() => expect(root.textContent).toContain('示例员工'))
    expect(root.querySelector('option[value="none"]')?.textContent).toBe('未分配部门（3）')
    const search = root.querySelector('input')!
    search.value = 'A01'
    search.dispatchEvent(new Event('input'))
    root.querySelector('form')!.dispatchEvent(new Event('submit'))
    await vi.waitFor(() => expect(apiFetch).toHaveBeenCalledWith(expect.stringContaining('q=A01'), { cache: 'no-store', assertSession: expect.any(Function) }))
    await vi.waitFor(() => expect(root.querySelector('td button')).toBeTruthy())
    root.querySelector<HTMLButtonElement>('td button')!.click()
    await nextTick()
    const input = root.querySelector<HTMLInputElement>('input[list]')!
    input.value = '生产'
    input.dispatchEvent(new Event('input'))
    input.form!.dispatchEvent(new Event('submit'))
    await vi.waitFor(() => expect(root.textContent).toContain('资料已变更'))
    expect(apiFetch).toHaveBeenCalledWith('/api/attendance-admin/roster/sample/department', {
      assertSession: expect.any(Function), method: 'PUT', body: JSON.stringify({ expected: null, department: '生产' }),
    })
  } finally { app.unmount() }
})

it.each(['switch', 'close', 'unmount'])('drops outstanding requests and skips the save readback after %s', async action => {
  const fetch = vi.mocked(apiFetch).mockReset()
  let finish!: (value: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  fetch.mockImplementation(async (_url, options) => options?.method === 'PUT' ? pending : Response.json({
    ok: true, data: { items: [{ id: 'sample', name: '示例员工', department: null, editable: true }], total: 1, pageSize: 30, groups: [] },
  }))
  localStorage.setItem('auth_token', 'first')
  const app = createApp(AttendanceRoster)
  const root = document.createElement('div')
  app.mount(root)
  try {
    const details = root.querySelector('details')!
    details.open = true
    await vi.waitFor(() => expect(root.querySelector('td button')).toBeTruthy())
    root.querySelector<HTMLButtonElement>('td button')!.click()
    await nextTick()
    root.querySelector<HTMLInputElement>('input[list]')!.form!.dispatchEvent(new Event('submit'))
    const checks = fetch.mock.calls.map(([, options]) => options?.assertSession)
    expect(checks).toEqual([expect.any(Function), expect.any(Function)])
    for (const check of checks) check!(new Headers())
    if (action === 'switch') {
      localStorage.setItem('auth_token', 'second')
      window.dispatchEvent(new Event('storage'))
    } else if (action === 'close') {
      details.open = false
      details.dispatchEvent(new Event('toggle'))
    } else app.unmount()
    for (const check of checks) expect(() => check!(new Headers())).toThrow('ROSTER_SESSION_CHANGED')
    finish(Response.json({ ok: true, data: { saved: true } }))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(fetch).toHaveBeenCalledTimes(action === 'switch' ? 3 : 2)
    expect(root.textContent).not.toContain('正式部门已更新')
  } finally {
    if (root.hasChildNodes()) app.unmount()
    localStorage.clear()
  }
})

it('clears a previous access error when the roster reopens with read access', async () => {
  vi.mocked(apiFetch).mockReset().mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ ok: true, data: { items: [], total: 0, pageSize: 30, groups: [] } }))
  const app = createApp(AttendanceRoster)
  const root = document.createElement('div')
  app.mount(root)
  try {
    const details = root.querySelector('details')!
    details.open = true
    await vi.waitFor(() => expect(root.textContent).toContain('没有查看本组织花名册的权限'))
    details.open = false
    await new Promise(resolve => setTimeout(resolve, 0))
    details.open = true
    await vi.waitFor(() => expect(root.textContent).toContain('符合条件 0 人'))
    expect(root.querySelector('[role="status"]')).toBeNull()
  } finally { app.unmount() }
})

it('keeps the original employee and draft locked until the department save returns', async () => {
  const fetch = vi.mocked(apiFetch).mockReset()
  let finish!: (value: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  const items = [
    { id: 'one', name: '甲', department: null, editable: true },
    { id: 'two', name: '乙', department: '质检', editable: true },
  ]
  fetch.mockImplementation(async (_url, options) => options?.method === 'PUT' ? pending
    : Response.json({ ok: true, data: { items, total: 3, pageSize: 2, groups: [] } }))
  const app = createApp(AttendanceRoster)
  const root = document.createElement('div')
  app.mount(root)
  try {
    root.querySelector('details')!.open = true
    const rows = () => root.querySelectorAll<HTMLButtonElement>('td > button')
    await vi.waitFor(() => expect(rows()).toHaveLength(2))
    rows()[0].click()
    await nextTick()
    const input = root.querySelector<HTMLInputElement>('input[list]')!
    input.value = '生产'
    input.dispatchEvent(new Event('input'))
    input.form!.dispatchEvent(new Event('submit'))
    await nextTick()
    expect(rows()).toHaveLength(2)
    rows()[1].click()
    await nextTick()
    expect(input.form!.textContent).toContain('甲的正式部门')
    expect(input.value).toBe('生产')
    expect(input.disabled).toBe(true)
    expect(root.querySelector('select')!.disabled).toBe(true)
    expect(root.querySelector('button:not(:disabled)')).toBeNull()
    input.form!.dispatchEvent(new Event('submit'))
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch).toHaveBeenLastCalledWith('/api/attendance-admin/roster/one/department', {
      assertSession: expect.any(Function), method: 'PUT', body: JSON.stringify({ expected: null, department: '生产' }),
    })
    finish(Response.json({ ok: true, data: { saved: true } }))
    await vi.waitFor(() => expect(rows()[1]?.disabled).toBe(false))
    rows()[1].click()
    await nextTick()
    expect(root.textContent).toContain('乙的正式部门')
    expect(root.querySelector<HTMLInputElement>('input[list]')!.value).toBe('质检')
  } finally { app.unmount() }
})

it('opens one editor immediately below the chosen row and returns focus to its button', async () => {
  const items = ['甲', '乙'].map(id => ({ id, name: '同名', department: id, editable: true }))
  vi.mocked(apiFetch).mockReset().mockImplementation(async () =>
    Response.json({ ok: true, data: { items, total: 2, pageSize: 30, groups: [] } }))
  const root = document.body.appendChild(document.createElement('div'))
  const app = createApp(AttendanceRoster)
  app.mount(root)
  try {
    root.querySelector('details')!.open = true
    await vi.waitFor(() => expect(root.querySelectorAll('td > button')).toHaveLength(2))
    const [first, second] = root.querySelectorAll<HTMLButtonElement>('td > button')
    first.click()
    second.click()
    await nextTick()
    expect(root.querySelectorAll('input[list]')).toHaveLength(1)
    const input = root.querySelector<HTMLInputElement>('input[list]')!
    expect(input.value).toBe('乙')
    expect(input.closest('tr')?.previousElementSibling === second.closest('tr')).toBe(true)
    expect(document.activeElement === input).toBe(true)
    input.value = '新部门'
    input.dispatchEvent(new Event('input'))
    second.focus()
    second.click()
    await nextTick()
    expect(input.value).toBe('新部门')
    expect(document.activeElement === input).toBe(true)
    expect(second.getAttribute('aria-expanded')).toBe('true')
    expect(second.getAttribute('aria-controls')).toBe(input.form!.id)
    expect(first.getAttribute('aria-expanded')).toBe('false')
    input.form!.querySelector<HTMLButtonElement>('button[type=button]')!.click()
    await nextTick()
    expect(root.querySelector('input[list]')).toBeNull()
    expect(document.activeElement === second).toBe(true)
    expect(second.getAttribute('aria-expanded')).toBe('false')
    expect(second.hasAttribute('aria-controls')).toBe(false)
    expect(apiFetch).toHaveBeenCalledTimes(1)
  } finally {
    app.unmount()
    root.remove()
  }
})
