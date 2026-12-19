import { createApp, h, nextTick, ref } from 'vue'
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

it.each([
  { department: '质检', filter: 'dept:质检', param: 'department=质检', status: 503 },
  { department: null, filter: 'none', param: 'unassigned=true', status: 403 },
])('clears the hidden $filter filter and page after a $status read failure', async ({ department, filter, param, status }) => {
  const read = () => Response.json({ ok: true, data: {
    items: [{ id: 'one', name: '示例员工', department }], total: 2, pageSize: 1, groups: [{ department, count: 2 }],
  } })
  const fetch = vi.mocked(apiFetch).mockReset().mockResolvedValueOnce(read()).mockResolvedValueOnce(read())
    .mockResolvedValueOnce(new Response(null, { status })).mockResolvedValueOnce(read())
  const app = createApp(AttendanceRoster)
  const root = document.createElement('div')
  app.mount(root)
  try {
    const details = root.querySelector('details')!
    const select = root.querySelector('select')!
    details.open = true
    await vi.waitFor(() => expect(select.options).toHaveLength(2))
    select.value = filter
    select.dispatchEvent(new Event('change'))
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(root.querySelector('nav')).not.toBeNull())
    root.querySelector<HTMLButtonElement>('nav button:last-child')!.click()
    await vi.waitFor(() => expect(root.querySelector('[role="status"]')).not.toBeNull())
    expect(decodeURIComponent(String(fetch.mock.calls[2][0]))).toBe('/api/attendance-admin/roster?q=&page=2&' + param)
    expect(root.querySelector('table')).toBeNull()
    expect(select.options).toHaveLength(1)
    expect(select.value).toBe('all')
    expect(select.selectedOptions[0].textContent).toBe('全部部门（—）')
    details.open = false
    await new Promise(resolve => setTimeout(resolve, 0))
    details.open = true
    await vi.waitFor(() => expect(select.options).toHaveLength(2))
    expect(fetch.mock.calls.map(([url]) => url).slice(3)).toEqual(['/api/attendance-admin/roster?q=&page=1'])
    expect(select.selectedOptions[0].textContent).toBe('全部部门（2）')
  } finally { app.unmount() }
})

it.each(['next', 'emptyPage', 'failure', 'moved', 'newSearch'])('restores roster page focus only for the active turn: %s', async outcome => {
  const read = (id: string) => Response.json({ ok: true, data: {
    items: id ? [{ id, name: id, editable: true }] : [], total: id ? 2 : 0, pageSize: 1, groups: [],
  } })
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  const fetch = vi.mocked(apiFetch).mockReset().mockResolvedValueOnce(read('甲'))
    .mockReturnValueOnce(pending).mockResolvedValueOnce(read('丙'))
  const root = document.body.appendChild(document.createElement('div'))
  const app = createApp(AttendanceRoster)
  app.mount(root)
  try {
    root.querySelector('details')!.open = true
    await vi.waitFor(() => expect(root.querySelector('td')?.textContent).toBe('甲'))
    expect(document.activeElement).toBe(document.body)
    const next = root.querySelector<HTMLButtonElement>('nav button:last-child')!
    next.focus()
    next.click()
    await nextTick()
    expect(root.querySelector('nav')).toBeNull()
    const input = root.querySelector('input')!
    if (outcome === 'moved') input.focus()
    if (outcome === 'newSearch') {
      input.form!.dispatchEvent(new Event('submit'))
      await vi.waitFor(() => expect(root.querySelector('td')?.textContent).toBe('丙'))
    }
    finish(outcome === 'failure' ? new Response(null, { status: 503 }) : read(outcome === 'emptyPage' ? '' : '乙'))
    await pending
    await nextTick()
    await vi.waitFor(() => {
      if (outcome === 'failure') {
        expect(document.activeElement).toBe(root.querySelector('[role="status"]'))
        expect(document.activeElement?.textContent).toBe('读取失败，请重新查询。')
      } else {
        const fallback = outcome === 'emptyPage' || outcome === 'newSearch'
        expect(root.querySelector('td')?.textContent).toBe(fallback ? '丙' : '乙')
        if (outcome === 'moved') expect(document.activeElement).toBe(input)
        else if (outcome === 'newSearch') expect(document.activeElement).toBe(document.body)
        else expect(document.activeElement?.textContent).toBe(`第 ${fallback ? 1 : 2} 页 · 符合条件 2 人`)
      }
    })
    expect(fetch.mock.calls.map(([url]) => new URL(String(url), location.href).searchParams.get('page')))
      .toEqual(outcome === 'emptyPage' || outcome === 'newSearch' ? ['1', '2', '1'] : ['1', '2'])
  } finally { app.unmount(); root.remove() }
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

it.each([
  'saved', 'invalidated', 'close', 'unmount', 'switch', 'remount', 'newSession', 'newApp',
])('waits for a pending department save across reopens: %s', async action => {
  const fetch = vi.mocked(apiFetch).mockReset()
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  let finishSecond!: () => void
  const second = new Promise<void>(resolve => { finishSecond = resolve })
  let department = '生产'
  fetch.mockImplementation(async (_url, options) => {
    if (options?.method === 'PUT') {
      const other = localStorage.getItem('auth_token') === 'second'
      await (other ? second : pending)
      department = other ? '装配' : '质检'
      if (action === 'invalidated' || action === 'remount') options.assertSession!(new Headers())
      return Response.json({ ok: true, data: { saved: true } })
    }
    const name = localStorage.getItem('auth_token') === 'second' ? '乙' : '甲'
    return Response.json({ ok: true, data: {
      items: [{ id: name, name, department, editable: true }], total: 1, pageSize: 30, groups: [],
    } })
  })
  localStorage.setItem('auth_token', 'first')
  const visible = ref(true)
  let app = createApp({ render: () => visible.value ? h(AttendanceRoster) : null })
  const root = document.createElement('div')
  app.mount(root)
  try {
    let details = root.querySelector('details')!
    const toggle = async () => {
      const toggled = new Promise<void>(resolve => details.addEventListener('toggle', () => resolve(), { once: true }))
      details.querySelector('summary')!.click()
      await toggled
      await nextTick()
    }
    await toggle()
    await vi.waitFor(() => expect(root.querySelector('td')?.textContent).toBe('甲'))
    const submit = async (value: string) => {
      root.querySelector<HTMLButtonElement>('td button')!.click()
      await nextTick()
      const input = root.querySelector<HTMLInputElement>('input[list]')!
      input.value = value
      input.dispatchEvent(new Event('input'))
      input.form!.dispatchEvent(new Event('submit'))
      await nextTick()
    }
    await submit('质检')
    if (['remount', 'newSession', 'newApp'].includes(action)) {
      const old = details
      visible.value = false
      await nextTick()
      expect(root.querySelector('details')).toBeNull()
      if (action === 'newSession') localStorage.setItem('auth_token', 'second')
      if (action === 'newApp') {
        app.unmount()
        app = createApp(AttendanceRoster)
        app.mount(root)
      } else {
        visible.value = true
        await nextTick()
      }
      details = root.querySelector('details')!
      expect(details).not.toBe(old)
      await toggle()
      if (action !== 'remount') {
        await vi.waitFor(() => expect(root.querySelector('td')?.textContent).toBe(action === 'newSession' ? '乙' : '甲'))
        expect(root.querySelector('select')!.disabled).toBe(false)
        expect(fetch).toHaveBeenCalledTimes(3)
        return
      }
    } else {
      for (let i = 0; i < 4; i++) await toggle()
    }
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(details.open).toBe(true)
    expect(root.querySelector('.person')).toBeNull()
    expect(root.querySelector('select')!.disabled).toBe(true)
    if (action === 'close') await toggle()
    if (action === 'unmount') app.unmount()
    if (action === 'switch') {
      localStorage.setItem('auth_token', 'second')
      window.dispatchEvent(new Event('storage'))
      await vi.waitFor(() => expect(root.querySelector('td')?.textContent).toBe('乙'))
      await submit('装配')
      // Returning to either session must wait for its own outstanding write.
      for (const account of ['first', 'second']) {
        localStorage.setItem('auth_token', account)
        window.dispatchEvent(new Event('storage'))
        await nextTick()
        expect(fetch).toHaveBeenCalledTimes(4)
        expect(root.querySelector('select')!.disabled).toBe(true)
      }
    }
    finish()
    await new Promise(resolve => setTimeout(resolve, 0))
    if (action === 'switch') {
      // The first save must not clear the second account's pending request.
      await toggle()
      await toggle()
      expect(fetch).toHaveBeenCalledTimes(4)
      expect(root.querySelector('.person')).toBeNull()
      finishSecond()
      await vi.waitFor(() => expect(root.querySelector('td')?.textContent).toBe('乙'))
    }
    const inactive = action === 'close' || action === 'unmount'
    expect(fetch.mock.calls.map(([, options]) => options?.method ?? 'GET')).toEqual(
      action === 'switch' ? ['GET', 'PUT', 'GET', 'PUT', 'GET']
        : inactive ? ['GET', 'PUT'] : ['GET', 'PUT', 'GET'],
    )
    expect(root.querySelector('[role="status"]')).toBeNull()
    if (!inactive) {
      const switched = action === 'switch'
      expect(root.querySelector('td')?.textContent).toBe(switched ? '乙' : '甲')
      expect(root.querySelector('.person td:nth-child(4)')?.textContent).toContain(switched ? '装配' : '质检')
      expect(root.querySelector('select')!.disabled).toBe(false)
    }
  } finally {
    finish()
    finishSecond()
    if (root.hasChildNodes()) app.unmount()
    localStorage.clear()
  }
})
