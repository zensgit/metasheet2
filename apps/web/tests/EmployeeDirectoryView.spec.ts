import { createApp, nextTick, type App } from 'vue'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import EmployeeDirectoryView from '../src/views/EmployeeDirectoryView.vue'
import DirectoryQuickSearch from '../src/components/directory/DirectoryQuickSearch.vue'

const member = { id: 'sample', name: '测试成员', position: '质检', department: '装配', workEmail: null }
const card = (canPublish = false, items = [member]) => Response.json({
  ok: true, data: { canPublish, departments: ['装配'], items, total: items.length, pageSize: 30 },
})
const request = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()
let app: App
let root: HTMLElement

function mount(quickSearch = false) {
  app = createApp(EmployeeDirectoryView, { quickSearch })
  app.component('RouterLink', { template: '<a><slot /></a>' })
  app.mount(root)
}

beforeEach(() => {
  localStorage.setItem('auth_token', 'first')
  vi.stubGlobal('fetch', request)
  root = document.createElement('div')
})
afterEach(() => {
  app.unmount()
  vi.unstubAllGlobals()
  request.mockReset()
  localStorage.clear()
})

it('keeps quick search read only even for a publisher and removes a department that disappeared', async () => {
  request.mockResolvedValueOnce(card(true)).mockResolvedValueOnce(Response.json({
    ok: true, data: { canPublish: true, departments: ['财务'], items: [], total: 0, pageSize: 30 },
  })).mockResolvedValueOnce(card(true))
  mount(true)
  await vi.waitFor(() => expect(root.querySelector('li')).toBeTruthy())
  expect(root.querySelector('.link')).toBeNull()
  const filter = root.querySelector('select')!
  filter.value = '装配'
  filter.dispatchEvent(new Event('change'))
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3))
  const urls = request.mock.calls.map(([url]) => new URL(String(url), window.location.href))
  expect(urls.map(url => url.searchParams.get('department'))).toEqual(['', '装配', ''])
  expect(filter.value).toBe('')
})

it('reopens quick search after Escape with a fresh read-only listing for a publisher', async () => {
  const refreshed = { ...member, id: 'refreshed', name: '刷新成员' }
  request.mockResolvedValueOnce(card(true)).mockResolvedValueOnce(card(true, [refreshed]))
  document.body.appendChild(root)
  onTestFinished(() => root.remove())
  app = createApp(DirectoryQuickSearch, { isZh: true })
  app.component('RouterLink', { template: '<a><slot /></a>' })
  app.mount(root)
  const trigger = root.querySelector<HTMLButtonElement>('.trigger')!
  const dialog = document.body.querySelector('dialog')!
  const focusAtOpen: boolean[] = []
  dialog.showModal = vi.fn(() => {
    focusAtOpen.push(document.activeElement === trigger)
  })
  dialog.close = vi.fn(() => dialog.dispatchEvent(new Event('close')))

  trigger.click()
  await vi.waitFor(() => expect(dialog.querySelector('.members li')).toBeTruthy())
  expect(dialog.showModal).toHaveBeenCalledOnce()
  const search = dialog.querySelector<HTMLInputElement>('input[type="search"]')!
  search.focus()
  search.value = 'zhang'
  search.dispatchEvent(new Event('input', { bubbles: true }))
  for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...ime })
    search.dispatchEvent(escape)
    await nextTick()
    expect(escape.defaultPrevented).toBe(true)
    expect(dialog.close).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(search)
    expect(search.value).toBe('zhang')
    expect(request).toHaveBeenCalledOnce()
  }
  dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  await nextTick()
  expect(dialog.close).toHaveBeenCalledOnce()
  expect(dialog.querySelector('.members')).toBeNull()

  trigger.blur()
  trigger.click()
  await vi.waitFor(() => expect(dialog.querySelector('.members h2')?.textContent).toBe(refreshed.name))
  expect(request).toHaveBeenCalledTimes(2)
  expect(dialog.showModal).toHaveBeenCalledTimes(2)
  expect(focusAtOpen).toEqual([true, true])
  expect(dialog.querySelector('.link')).toBeNull()
  expect(dialog.querySelector('.editor')).toBeNull()

  const close = dialog.querySelector<HTMLButtonElement>('header button')!
  expect(dialog.querySelector('.results .members')).not.toBeNull()
  expect(close.closest('.results')).toBeNull()
  close.click()
  await nextTick()
  expect(dialog.close).toHaveBeenCalledTimes(2)
  expect(dialog.querySelector('.results')).toBeNull()
})

it.each(['page', 'quick', 'denied', 'search', 'switch'])('reserves space only during the active directory refresh (%s)', async action => {
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  let newer!: (response: Response) => void
  const replacement = new Promise<Response>(resolve => { newer = resolve })
  request.mockResolvedValueOnce(card()).mockReturnValueOnce(pending).mockReturnValueOnce(replacement)
  mount(action === 'quick')
  await vi.waitFor(() => expect(root.querySelector('li')).toBeTruthy())
  const panel = root.querySelector<HTMLElement>('.directory')!
  Object.defineProperty(panel, 'offsetHeight', { value: 2400 })
  expect(panel.style.minHeight).toBe('')
  window.dispatchEvent(new Event('focus'))
  await nextTick()
  expect(panel.style.minHeight).toBe('2400px')
  expect(root.querySelector('li')).toBeNull()
  expect(request.mock.calls[1][0]).toBe(request.mock.calls[0][0])
  const replaced = action === 'search' || action === 'switch'
  if (action === 'switch') {
    localStorage.setItem('auth_token', 'second')
    window.dispatchEvent(new Event('storage'))
  } else if (action === 'search') {
    root.querySelector('form')!.dispatchEvent(new Event('submit'))
  }
  if (replaced) {
    await nextTick()
    expect(panel.style.minHeight).toBe('')
    newer(card(false, []))
    await vi.waitFor(() => expect(panel.textContent).toContain('没有找到符合条件的成员'))
  }
  finish(action === 'denied' ? Response.json({ ok: false }, { status: 403 }) : card())
  if (replaced) await new Promise(resolve => setTimeout(resolve, 0))
  await vi.waitFor(() => expect(panel.querySelector('[role="status"]')).toBeNull())
  expect(panel.style.minHeight).toBe('')
  expect(panel.querySelector('li') !== null).toBe(!replaced && action !== 'denied')
  expect(panel.querySelector('[role="alert"]') !== null).toBe(action === 'denied')
  expect(request).toHaveBeenCalledTimes(replaced ? 3 : 2)
})


it.each([503, 403, 409])('shows an active department filter while retrying a failed page (%s)', async status => {
  const list = () => Response.json({
    ok: true, data: { departments: ['装配', '销售'], items: [member], total: 2, pageSize: 1 },
  })
  const failure = status === 409 ? new Response(null, { status }) : Response.json({ ok: false }, { status })
  request.mockResolvedValueOnce(list()).mockResolvedValueOnce(list())
    .mockResolvedValueOnce(failure).mockResolvedValueOnce(list())
  mount(status === 403)
  await vi.waitFor(() => expect(root.querySelector('li')).toBeTruthy())
  const filter = root.querySelector('select')!
  filter.value = '装配'
  filter.dispatchEvent(new Event('change'))
  await nextTick()
  await vi.waitFor(() => expect(root.querySelector('nav')).not.toBeNull())
  root.querySelector<HTMLButtonElement>('nav button:last-child')!.click()
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')).toBeTruthy())
  expect(root.querySelector('.members')).toBeNull()
  expect(filter.selectedOptions).toHaveLength(1)
  expect(filter.selectedIndex).toBeGreaterThan(0)
  expect(filter.options[0].value).toBe('')
  if (status === 503) {
    expect(filter.value).toBe('装配')
    expect(Array.from(filter.options, option => option.text)).toEqual(['全部部门', '装配', '销售'])
  } else {
    expect(filter.selectedOptions[0].text).toBe('已按部门筛选')
    expect(filter.outerHTML).not.toContain('装配')
    expect(filter.outerHTML).not.toContain('销售')
  }
  root.querySelector<HTMLButtonElement>('[role="alert"] button')!.click()
  await vi.waitFor(() => expect(root.querySelector('.count')?.textContent).toContain('第 2 页'))
  expect(filter.value).toBe('装配')
  expect(request).toHaveBeenCalledTimes(4)
  const query = new URL(String(request.mock.calls[2][0]), window.location.href).searchParams
  expect(Object.fromEntries(query)).toEqual({ q: '', department: '装配', page: '2' })
  expect(request.mock.calls[3][0]).toBe(request.mock.calls[2][0])
})

it.each(['storage', 'location'])('clears the prior filter when the organization changes via %s and the read fails', async source => {
  const previous = location.href
  onTestFinished(() => window.history.replaceState({}, '', previous))
  function changeOrg(id: string) {
    if (source === 'location') window.history.replaceState({}, '', '?tenantId=' + id)
    else {
      localStorage.setItem('tenantId', id)
      window.dispatchEvent(new Event('storage'))
    }
  }
  changeOrg('org-a')
  request.mockResolvedValueOnce(card()).mockResolvedValueOnce(card())
    .mockResolvedValueOnce(Response.json({ ok: false }, { status: 503 }))
  mount()
  await vi.waitFor(() => expect(root.querySelector('li')).toBeTruthy())
  const filter = root.querySelector('select')!
  filter.value = '装配'
  filter.dispatchEvent(new Event('change'))
  await nextTick()
  await vi.waitFor(() => expect(root.querySelector('li')).toBeTruthy())
  changeOrg('org-b')
  window.dispatchEvent(new Event('focus'))
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')).toBeTruthy())
  expect(filter.outerHTML).not.toContain('装配')
  expect(filter.selectedOptions[0].text).toBe('全部部门')
  expect(request).toHaveBeenCalledTimes(3)
  const [url, init] = request.mock.calls[2]
  expect(new Headers(init?.headers).get('x-tenant-id')).toBe('org-b')
  expect(new URL(String(url), window.location.href).searchParams.get('department')).toBe('')
})

it.each(['results', 'empty', 'offline', 'input'])('restores focus after a failed page and retry (%s)', async outcome => {
  const page = () => Response.json({
    ok: true, data: { items: [member], total: 2, pageSize: 1, departments: ['装配'] },
  })
  request.mockResolvedValueOnce(page()).mockResolvedValueOnce(Response.json({ ok: false }, { status: 503 }))
  document.body.appendChild(root)
  onTestFinished(() => root.remove())
  mount()
  await vi.waitFor(() => expect(root.querySelector('nav')).not.toBeNull())
  const next = root.querySelector<HTMLButtonElement>('nav button:last-child')!
  next.focus()
  next.click()
  const retry = () => root.querySelector<HTMLButtonElement>('[role="alert"] button')
  await vi.waitFor(() => expect(retry()).not.toBeNull())
  expect(document.activeElement).toBe(retry())

  if (outcome === 'offline') {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    request.mockRejectedValue(new TypeError('offline'))
  } else if (outcome === 'empty') request.mockResolvedValueOnce(card(false, [])).mockResolvedValueOnce(card(false, []))
  else request.mockResolvedValueOnce(page())
  retry()!.click()
  await nextTick()
  const input = root.querySelector<HTMLInputElement>('input[type="search"]')!
  if (outcome === 'input') input.focus()
  if (outcome === 'offline') await vi.runAllTimersAsync()
  await vi.waitFor(() => expect(root.querySelector('.loading')).toBeNull())
  if (outcome === 'offline') expect(document.activeElement).toBe(retry())
  else if (outcome === 'empty') expect(document.activeElement?.textContent).toBe('没有找到符合条件的成员。')
  else {
    expect(root.querySelector('.count')?.textContent).toContain('第 2 页')
    expect(document.activeElement).toBe(outcome === 'input' ? input : root.querySelector('.count'))
  }
  const pages = request.mock.calls.map(([url]) => new URL(String(url), location.href).searchParams.get('page'))
  if (outcome === 'offline') expect(pages).toEqual(['1', '2', '2', '2', '2'])
  else expect(pages).toEqual(outcome === 'empty' ? ['1', '2', '2', '1'] : ['1', '2', '2'])
})

it.each([false, true])('focuses the new page summary on next and previous (quick=%s)', async quick => {
  const page = (name: string) => Response.json({
    ok: true, data: { items: [{ ...member, name }], total: 2, pageSize: 1, departments: [] },
  })
  request.mockResolvedValueOnce(page('首位')).mockResolvedValueOnce(page('次位')).mockResolvedValueOnce(page('首位'))
  document.body.appendChild(root)
  onTestFinished(() => root.remove())
  mount(quick)
  await vi.waitFor(() => expect(root.querySelector('nav')).not.toBeNull())
  expect(document.activeElement).not.toBe(root.querySelector('.count'))
  for (const [which, number, name] of [['last', 2, '次位'], ['first', 1, '首位']] as const) {
    const control = root.querySelector<HTMLButtonElement>(`nav button:${which}-child`)!
    control.focus()
    control.click()
    await vi.waitFor(() => expect(root.querySelector('h2')?.textContent).toBe(name))
    const summary = root.querySelector('.count')!
    expect(summary.textContent).toContain(`第 ${number} 页`)
    expect(summary.getAttribute('tabindex')).toBe('-1')
    expect(document.activeElement).toBe(summary)
  }
  expect(request.mock.calls.map(([url]) => new URL(String(url), window.location.href).searchParams.get('page'))).toEqual(['1', '2', '1'])
})

it.each(['input', 'search'] as const)('leaves focus alone when a page request is overtaken by %s', async action => {
  let finish!: (response: Response) => void
  request.mockResolvedValueOnce(Response.json({
    ok: true, data: { items: [member], total: 2, pageSize: 1, departments: [] },
  })).mockReturnValueOnce(new Promise(resolve => { finish = resolve })).mockResolvedValueOnce(card())
  document.body.appendChild(root)
  onTestFinished(() => root.remove())
  mount()
  await vi.waitFor(() => expect(root.querySelector('nav')).not.toBeNull())
  root.querySelector<HTMLButtonElement>('nav button:last-child')!.click()
  await nextTick()
  const input = root.querySelector<HTMLInputElement>('input[type=search]')!
  input.focus()
  if (action === 'search') {
    root.querySelector('.filters')!.dispatchEvent(new Event('submit'))
    await vi.waitFor(() => expect(root.querySelector('h2')?.textContent).toBe(member.name))
    input.blur()
  }
  finish(card(false, [{ ...member, name: '次位' }]))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(document.activeElement).toBe(action === 'input' ? input : document.body)
  expect(root.querySelector('h2')?.textContent).toBe(action === 'input' ? '次位' : member.name)
})


it('returns to page one when the last member on page two is removed', async () => {
  const page = (items: typeof member[], total: number) => Response.json({
    ok: true, data: { canPublish: false, departments: ['装配'], items, total, pageSize: 1 },
  })
  request.mockResolvedValueOnce(page([member], 2)).mockResolvedValueOnce(page([], 1)).mockResolvedValueOnce(card())
  document.body.appendChild(root)
  onTestFinished(() => root.remove())
  mount()
  await vi.waitFor(() => expect(root.querySelector('nav')).toBeTruthy())
  root.querySelector<HTMLButtonElement>('nav button:last-child')!.click()
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3))
  const pages = request.mock.calls.map(([url]) => new URL(String(url), window.location.href).searchParams.get('page'))
  expect(pages).toEqual(['1', '2', '1'])
  expect(root.querySelector('nav')).toBeNull()
  expect(root.querySelector('h2')?.textContent).toBe(member.name)
  expect(document.activeElement).toBe(root.querySelector('.count'))
})

it.each(['cancel', 'elsewhere', 'retry', 'reload'])('keeps a lost save receipt with the edited member (%s)', async action => {
  const items = [member, { ...member, id: 'second' }]
  request.mockResolvedValueOnce(card(true, items)).mockRejectedValueOnce(new TypeError('offline'))
  const outside = document.createElement('button')
  document.body.append(root, outside)
  onTestFinished(() => { root.remove(); outside.remove() })
  mount()
  await vi.waitFor(() => expect(root.querySelectorAll('.members li')).toHaveLength(2))
  const second = root.querySelectorAll('.members li')[1]
  const edit = () => second.querySelector<HTMLButtonElement>('button.link')!.click()
  edit()
  await nextTick()
  const input = second.querySelector<HTMLInputElement>('input[type=email]')!
  input.value = 'test@example.invalid'
  input.dispatchEvent(new Event('input'))
  input.blur()
  const form = input.form!
  form.dispatchEvent(new Event('submit'))
  if (action === 'elsewhere') outside.focus()
  const text = '未取得保存回执，请刷新后核对。'
  await vi.waitFor(() => expect(root.textContent).toContain(text))
  const warning = form.querySelector<HTMLElement>('[role="alert"]')
  expect(warning?.textContent).toBe(text)
  expect(root.textContent?.split(text)).toHaveLength(2)
  expect(document.activeElement === (action === 'elsewhere' ? outside : warning)).toBe(true)
  expect(input.value).toBe('test@example.invalid')
  expect(form.querySelector('button')?.disabled).toBe(false)
  expect(request.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'PUT'])
  if (action === 'retry') {
    request.mockRejectedValueOnce(new TypeError('offline'))
    form.dispatchEvent(new Event('submit'))
    await nextTick()
    expect(root.textContent).not.toContain(text)
    await vi.waitFor(() => expect(form.querySelector('[role="alert"]')?.textContent).toBe(text))
    expect(document.activeElement === form.querySelector('[role="alert"]')).toBe(true)
    expect(request).toHaveBeenCalledTimes(3)
  } else if (action === 'reload') {
    request.mockResolvedValueOnce(card(true, items))
    localStorage.setItem('tenantId', 'next-org')
    window.dispatchEvent(new Event('storage'))
    await vi.waitFor(() => expect(root.querySelectorAll('.members button.link')).toHaveLength(2))
    expect(second.isConnected).toBe(false)
    root.querySelectorAll<HTMLButtonElement>('.members button.link')[1].click()
    await nextTick()
    expect(root.querySelector<HTMLInputElement>('.editor input')?.value).toBe('')
    expect(root.textContent).not.toContain(text)
    expect(request).toHaveBeenCalledTimes(3)
  } else {
    form.querySelector<HTMLButtonElement>('button[type=button]')!.click()
    await nextTick()
    expect(root.textContent).not.toContain(text)
    edit()
    await nextTick()
    expect(root.textContent).not.toContain(text)
    expect(request).toHaveBeenCalledTimes(2)
  }
})

it.each(['saved', 'conflict', 'denied', 'removed', 'revoked', 'retry', 'moved', 'switch'])(
  'places a confirmed email result only on the refreshed member or its fallback (%s)', async action => {
    const other = { ...member, id: 'other' }
    const conflict = action === 'conflict'
    const denied = action === 'denied'
    const text = conflict ? '工作邮箱已被修改，请核对最新值。' : denied ? '工作邮箱未保存。' : '工作邮箱已更新。'
    const latest = conflict ? 'changed@example.invalid' : 'saved@example.invalid'
    const refreshed = Response.json({
      ok: true,
      data: {
        canPublish: action !== 'revoked', departments: ['装配'], total: 2, pageSize: 30,
        items: [{ ...member, workEmail: denied ? null : latest }, other],
      },
    })
    let finish!: (response: Response) => void
    request.mockResolvedValueOnce(card(true, [other, member]))
      .mockResolvedValueOnce(Response.json({}, { status: conflict ? 409 : denied ? 403 : 200 }))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    document.body.appendChild(root)
    onTestFinished(() => root.remove())
    mount()
    const buttons = () => root.querySelectorAll<HTMLButtonElement>('.members button.link')
    await vi.waitFor(() => expect(buttons()).toHaveLength(2))
    buttons()[1].click()
    await nextTick()
    const input = root.querySelector<HTMLInputElement>('.editor input')!
    input.value = 'saved@example.invalid'
    input.dispatchEvent(new Event('input'))
    input.form!.dispatchEvent(new Event('submit'))
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3))
    const outside = document.body.appendChild(document.createElement('button'))
    onTestFinished(() => outside.remove())
    if (action === 'moved') outside.focus()
    if (action === 'switch') {
      request.mockResolvedValueOnce(card(true))
      localStorage.setItem('tenantId', 'next-org')
      window.dispatchEvent(new Event('storage'))
      await vi.waitFor(() => expect(buttons()).toHaveLength(1))
      finish(refreshed)
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(root.querySelectorAll('.members li')).toHaveLength(1)
      expect(root.textContent).not.toContain(text)
      expect(root.textContent).not.toContain(latest)
      return
    }
    finish(action === 'retry' ? new Response(null, { status: 503 }) : action === 'removed' ? card(true, [other]) : refreshed)
    await vi.waitFor(() => expect(root.querySelector('.loading')).toBeNull())
    const statuses = root.querySelectorAll('[role="status"]')
    expect(statuses).toHaveLength(1)
    expect(statuses[0].textContent).toBe(text)
    const retry = root.querySelector<HTMLButtonElement>('[role="alert"] button')
    expect(document.activeElement === (action === 'retry' ? retry : action === 'moved' ? outside : statuses[0])).toBe(true)
    expect(request.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'PUT', 'GET'])
    if (action === 'retry') {
      expect(statuses[0].closest('li')).toBeNull()
      request.mockResolvedValueOnce(card(true))
      retry!.click()
      await vi.waitFor(() => expect(buttons()).toHaveLength(1))
      expect(request.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'PUT', 'GET', 'GET'])
    } else if (action === 'removed' || action === 'revoked') {
      expect(statuses[0].closest('li')).toBeNull()
      expect(buttons()).toHaveLength(action === 'removed' ? 1 : 0)
      request.mockResolvedValueOnce(card())
      window.dispatchEvent(new Event('focus'))
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4))
    } else {
      const first = root.querySelector('.members li')!
      expect(statuses[0].closest('li') === first).toBe(true)
      expect(first.querySelector('a')?.textContent ?? null).toBe(denied ? null : latest)
      buttons()[0].click()
      await nextTick()
      expect(root.querySelector<HTMLInputElement>('.editor input')?.value).toBe(denied ? '' : latest)
    }
    expect(root.textContent).not.toContain(text)
  },
)

it('keeps the current draft when the previous email save finishes', async () => {
  let finish!: (response: Response) => void
  request.mockResolvedValueOnce(card(true)).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  mount()
  await vi.waitFor(() => expect(root.querySelector('.members .link')).toBeTruthy())
  root.querySelector<HTMLButtonElement>('.members .link')!.click()
  await nextTick()
  const input = root.querySelector<HTMLInputElement>('.editor input')!
  input.value = 'first@example.invalid'
  input.dispatchEvent(new Event('input'))
  input.form!.dispatchEvent(new Event('submit'))
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  const locked = input.disabled
  if (!locked) {
    input.value = 'second@example.invalid'
    input.dispatchEvent(new Event('input'))
  }
  if (locked) request.mockResolvedValueOnce(card(true))
  finish(Response.json({ ok: true, data: { saved: true } }))
  if (locked) {
    await vi.waitFor(() => expect(root.textContent).toContain('工作邮箱已更新。'))
    expect(root.querySelector('.editor')).toBeNull()
    expect(request).toHaveBeenCalledTimes(3)
  } else {
    await vi.waitFor(() => expect(input.form!.querySelector('button')!.disabled).toBe(false))
    expect(root.querySelector<HTMLInputElement>('.editor input')?.value).toBe('second@example.invalid')
    expect(root.textContent).not.toContain('工作邮箱已更新。')
    expect(request).toHaveBeenCalledTimes(2)
    request.mockResolvedValueOnce(Response.json({ ok: true, data: { saved: true } })).mockResolvedValueOnce(card(true))
    input.form!.dispatchEvent(new Event('submit'))
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4))
    expect(request.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'PUT', 'PUT', 'GET'])
    expect(JSON.parse(String(request.mock.calls[2][1]?.body))).toEqual({
      workEmail: 'second@example.invalid', expected: 'first@example.invalid',
    })
  }
})

it('keeps a later email save locked after switching organizations and back', async () => {
  let first!: (response: Response) => void
  let last!: (response: Response) => void
  request.mockResolvedValueOnce(card(true)).mockReturnValueOnce(new Promise(resolve => { first = resolve }))
    .mockResolvedValueOnce(card()).mockResolvedValueOnce(card(true))
    .mockReturnValueOnce(new Promise(resolve => { last = resolve })).mockResolvedValueOnce(card(true))
  mount()
  async function submit() {
    await vi.waitFor(() => expect(root.querySelector('.members .link')).toBeTruthy())
    root.querySelector<HTMLButtonElement>('.members .link')!.click()
    await nextTick()
    root.querySelector('.editor')!.dispatchEvent(new Event('submit'))
    await nextTick()
    expect(root.querySelector<HTMLButtonElement>('.editor button')?.disabled).toBe(true)
  }
  await submit()
  for (const tenant of ['other', '']) {
    if (tenant) localStorage.setItem('tenantId', tenant)
    else localStorage.removeItem('tenantId')
    window.dispatchEvent(new Event('storage'))
    await nextTick()
  }
  await submit()
  first(Response.json({ ok: true }))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(root.querySelector<HTMLButtonElement>('.editor button')?.disabled).toBe(true)
  last(Response.json({ ok: true }))
  await vi.waitFor(() => expect(root.textContent).toContain('工作邮箱已更新。'))
  expect(request.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'PUT', 'GET', 'GET', 'PUT', 'GET'])
})

it.each(['GET', 'PUT'])('ignores late %s authentication failures after a session switch', async method => {
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  if (method === 'PUT') request.mockResolvedValueOnce(card(true))
  request.mockReturnValueOnce(pending).mockResolvedValueOnce(card())
  mount()
  if (method === 'PUT') {
    await vi.waitFor(() => expect(root.querySelector('.link')).toBeTruthy())
    root.querySelector<HTMLButtonElement>('.link')!.click()
    await nextTick()
    root.querySelector('.editor')!.dispatchEvent(new Event('submit'))
    expect(request.mock.calls[1][1]?.method).toBe('PUT')
  }
  localStorage.setItem('auth_token', 'second')
  window.dispatchEvent(new Event('storage'))
  await vi.waitFor(() => expect(root.querySelector('li')).toBeTruthy())
  finish(new Response(null, { status: 401 }))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(localStorage.getItem('auth_token')).toBe('second')
  expect(root.querySelector('h2')?.textContent).toBe(member.name)
  expect(root.querySelector('.link')).toBeNull()
  expect(root.querySelector('[role="status"]')).toBeNull()
})

it('focuses the selected email editor and returns to that member even with identical names', async () => {
  const items = [member, { ...member, id: 'second', workEmail: 'two@example.test' }]
  request.mockResolvedValueOnce(Response.json({ ok: true, data: {
    items, total: 2, pageSize: 30, departments: [], canPublish: true,
  } }))
  document.body.appendChild(root)
  onTestFinished(() => root.remove())
  mount()
  await vi.waitFor(() => expect(root.querySelectorAll('.members li')).toHaveLength(2))
  const [first, second] = root.querySelectorAll('.members li')
  first.querySelector<HTMLButtonElement>('button.link')!.click()
  second.querySelector<HTMLButtonElement>('button.link')!.click()
  await nextTick()
  expect(root.querySelectorAll('input[type=email]')).toHaveLength(1)
  const input = second.querySelector<HTMLInputElement>('input[type=email]')!
  expect(input.value).toBe('two@example.test')
  expect(document.activeElement === input).toBe(true)
  input.form!.querySelector<HTMLButtonElement>('button[type=button]')!.click()
  await nextTick()
  const trigger = second.querySelector<HTMLButtonElement>('button.link')!
  expect(trigger.textContent).toBe('编辑工作邮箱')
  expect(document.activeElement === trigger).toBe(true)
  expect(request).toHaveBeenCalledTimes(1)
})
