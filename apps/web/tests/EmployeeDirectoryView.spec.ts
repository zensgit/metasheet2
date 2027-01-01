import { createApp, h, nextTick, ref, type App } from 'vue'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import EmployeeDirectoryView from '../src/views/EmployeeDirectoryView.vue'
import DirectoryQuickSearch from '../src/components/directory/DirectoryQuickSearch.vue'

const member = { id: 'sample', name: '测试成员', position: '质检', department: '装配', workEmail: null }
const card = (canPublish = false, items = [member]) => Response.json({
  ok: true, data: { canPublish, departments: ['装配'], items, total: items.length, pageSize: 30 },
})
const request = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()
let app: App
let root: HTMLElement

const linkStub = { template: '<a><slot /></a>' }
function mountDirectory(container: HTMLElement, quickSearch: boolean) {
  const directory = createApp(EmployeeDirectoryView, { quickSearch })
  directory.component('RouterLink', linkStub)
  directory.mount(container)
  return directory
}
function mount(quickSearch = false) {
  app = mountDirectory(root, quickSearch)
}

beforeEach(() => {
  localStorage.setItem('auth_token', 'first')
  vi.stubGlobal('fetch', request)
  root = document.createElement('div')
})
afterEach(() => {
  app.unmount()
  vi.unstubAllGlobals()
  if (!nativeDialog) Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal')
  request.mockReset()
  localStorage.clear()
})

it.each([false, true])('stops directory reads on sign-out and resumes for the next session (compact=%s)', async compact => {
  request.mockResolvedValueOnce(card(true)).mockResolvedValueOnce(card(false, [{ ...member, name: '新成员' }]))
  mount(compact)
  await vi.waitFor(() => expect(root.querySelector('h2')?.textContent).toBe(member.name))

  localStorage.removeItem('auth_token')
  notifyAuthPrincipalChange()
  await Promise.resolve()
  await nextTick()
  expect(request).toHaveBeenCalledTimes(1)
  expect(root.querySelector('.members')).toBeNull()
  expect(root.querySelector('.loading')).toBeNull()
  window.dispatchEvent(new Event('focus'))
  button('查询').click()
  expect(request).toHaveBeenCalledTimes(1)

  localStorage.setItem('auth_token', 'second')
  notifyAuthPrincipalChange()
  await vi.waitFor(() => expect(root.querySelector('h2')?.textContent).toBe('新成员'))
  expect(request).toHaveBeenCalledTimes(2)
  expect(new Headers(request.mock.calls[1][1]?.headers).get('Authorization')).toBe('Bearer second')
})

it('keeps quick search read only even for a publisher and removes a department that disappeared', async () => {
  request.mockResolvedValueOnce(card(true)).mockResolvedValueOnce(Response.json({
    ok: true, data: { canPublish: true, departments: ['财务'], items: [], total: 0, pageSize: 30 },
  })).mockResolvedValueOnce(card(true))
  mount(true)
  await vi.waitFor(() => expect(root.querySelector('li')).toBeTruthy())
  expect(root.querySelector('.link')).toBeNull()
  expect(root.textContent).not.toContain('成员 ID')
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

it.each(['saved', 'conflict', 'denied', 'removed', 'revoked', 'retry', 'moved', 'switch', 'refocus', 'quick'])(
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
    const returning = action === 'refocus' || action === 'quick'
    if (returning) {
      if (action === 'quick') request.mockResolvedValueOnce(card())
      const quick = action === 'quick' ? openQuickSearch() : null
      if (quick) await vi.waitFor(() => expect(quick.panel.querySelector('li')).toBeTruthy())
      request.mockResolvedValueOnce(refreshed)
      if (quick) quick.close()
      else window.dispatchEvent(new Event('focus'))
      await vi.waitFor(() => expect(root.querySelector('.email-result')).toBeTruthy())
      expect(button('查询').disabled).toBe(false)
      finish(card())
      await new Promise(resolve => setTimeout(resolve, 0))
    } else finish(action === 'retry' ? new Response(null, { status: 503 }) : action === 'removed' ? card(true, [other]) : refreshed)
    await vi.waitFor(() => expect(root.querySelector('.loading')).toBeNull())
    const statuses = root.querySelectorAll('[role="status"]')
    expect(statuses).toHaveLength(1)
    expect(statuses[0].textContent).toBe(text)
    const retry = root.querySelector<HTMLButtonElement>('[role="alert"] button')
    expect(document.activeElement === (action === 'retry' ? retry : action === 'moved' ? outside : statuses[0])).toBe(true)
    expect(request.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual([
      'GET', 'PUT', 'GET', ...(action === 'quick' ? ['GET'] : []), ...(returning ? ['GET'] : []),
    ])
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

const reply = (data: object) => Response.json({ ok: true, data })
const colleagues = [member, { ...member, id: 'viewer', name: '查看者' }]
const phoneList = () => reply({ items: colleagues, departments: [], canManagePhone: true, total: 2, pageSize: 30 })
const settings = { version: 3, published: false, rule: null, defaultLevel: 'hidden' }
const impact = { proof: 'a'.repeat(64), expanded: 1, reduced: 0, full: 1, hidden: 1, masked: 0 }
function button(label: string) {
  return Array.from(root.querySelectorAll('button')).find(node => node.textContent?.trim() === label)!
}
async function select(label: string, value: string) {
  const el = root.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!
  el.value = value
  el.dispatchEvent(new Event('change'))
  await nextTick()
}

it.each([true, false])('only links validated full numbers and never renders malformed masks (compact=%s)', async compact => {
  const phones = [
    { level: 'full', value: '+10000000000' },
    { level: 'masked', value: '*** **** 1234' },
    { level: 'masked', value: '10000000001' },
    { level: 'full', value: 'bad-number' },
    { level: 'unexpected', value: '10000000002' },
    undefined,
  ]
  request.mockResolvedValueOnce(reply({
    items: phones.map((phone, id) => ({ ...member, id: String(id), phone })),
    departments: [], canManagePhone: true, total: phones.length, pageSize: 30,
  }))
  mount(compact)
  await vi.waitFor(() => expect(root.querySelectorAll('li')).toHaveLength(6))
  expect(Array.from(root.querySelectorAll('a[href^="tel:"]')).map(a => a.getAttribute('href'))).toEqual(['tel:+10000000000'])
  expect(root.textContent).toContain('*** **** 1234')
  expect(root.innerHTML).not.toMatch(/10000000001|bad-number|10000000002/)
  expect(root.querySelectorAll('.contact')).toHaveLength(2)
  expect(root.textContent?.includes('成员 ID')).toBe(!compact)
  expect(!!button('管理手机号')).toBe(!compact)
  expect(!!button('企业手机号设置')).toBe(!compact)
  expect(!!button('部门与角色规则')).toBe(!compact)
})

const fullNumber = '+10000000000'
const listed = (level: 'full' | 'masked' | 'hidden', canPublish = false, pages = 1) => reply({
  items: [{ ...member, phone: level === 'hidden' ? undefined : { level, value: level === 'full' ? fullNumber : '*** **** 0000' } }],
  departments: ['装配'], total: pages, pageSize: 1, canPublish,
})

it.each([false, true])('rechecks an in-flight page on focus before rendering phone numbers (compact=%s)', async compact => {
  let finish!: (response: Response) => void
  request.mockResolvedValueOnce(listed('full', false, 2))
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce(listed('masked', false, 2))
  document.body.appendChild(root)
  onTestFinished(() => root.remove())
  mount(compact)
  await vi.waitFor(() => expect(button('下一页')).toBeTruthy())
  button('下一页').click()
  await vi.waitFor(() => expect(root.querySelector('.loading')).toBeTruthy())
  window.dispatchEvent(new Event('focus'))
  await vi.waitFor(() => expect(root.textContent).toContain('*** **** 0000'))
  expect(request).toHaveBeenCalledTimes(3)
  expect(request.mock.calls[2][0]).toBe(request.mock.calls[1][0])
  expect(document.activeElement === root.querySelector('.count')).toBe(true)
  finish(listed('full', false, 2))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(root.textContent).toContain('第 2 页')
  expect(root.textContent).toContain('*** **** 0000')
  expect(root.innerHTML).not.toContain(fullNumber)
  expect(root.querySelector('a[href^="tel:"]')).toBeNull()
})

it('keeps a superseded query off the page if the focus refresh fails', async () => {
  let finish!: (response: Response) => void
  let fail!: (response: Response) => void
  request.mockResolvedValueOnce(listed('full'))
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    .mockReturnValueOnce(new Promise(resolve => { fail = resolve }))
  mount()
  await vi.waitFor(() => expect(root.innerHTML).toContain(fullNumber))
  root.querySelector('.filters')!.dispatchEvent(new Event('submit'))
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  window.dispatchEvent(new Event('focus'))
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3))
  finish(listed('full'))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(root.querySelector('.loading')).toBeTruthy()
  expect(root.innerHTML).not.toContain(fullNumber)
  fail(new Response(null, { status: 503 }))
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')).toBeTruthy())
  expect(root.innerHTML).not.toContain(fullNumber)
})

function openQuickSearch() {
  const panel = document.createElement('div')
  const quick = mountDirectory(panel, true)
  let open = true
  function close() {
    if (open) quick.unmount()
    open = false
  }
  onTestFinished(close)
  return { panel, close }
}

it.each(['hidden', 'masked', 'full'] as const)('rechecks the original search after quick search returns %s', async level => {
  let finish!: (response: Response) => void
  request.mockResolvedValueOnce(listed('full', false, 2)).mockResolvedValueOnce(listed('full', false, 2))
    .mockResolvedValueOnce(listed('full', false, 2)).mockResolvedValueOnce(listed(level))
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  mount()
  await vi.waitFor(() => expect(root.querySelector('a[href^="tel:"]')).toBeTruthy())
  const search = root.querySelector<HTMLInputElement>('input[type=search]')!
  search.value = '质检'
  search.dispatchEvent(new Event('input'))
  await select('部门', '装配')
  await vi.waitFor(() => expect(button('下一页')).toBeTruthy())
  button('下一页').click()
  await vi.waitFor(() => expect(root.textContent).toContain('第 2 页'))
  const { panel, close } = openQuickSearch()
  await vi.waitFor(() => expect(panel.querySelector('li')).not.toBeNull())
  expect(root.innerHTML).not.toContain(fullNumber)
  close()
  await nextTick()
  expect(root.innerHTML).not.toContain(fullNumber)
  expect(request).toHaveBeenCalledTimes(5)
  expect(request.mock.calls[4][0]).toBe(request.mock.calls[2][0])
  finish(listed(level, false, 2))
  await vi.waitFor(() => expect(root.textContent).toContain('第 2 页'))
  expect(search.value).toBe('质检')
  expect(root.querySelector<HTMLSelectElement>('select')!.value).toBe('装配')
  expect(root.innerHTML.includes(fullNumber)).toBe(level === 'full')
  expect(root.textContent?.includes('*** **** 0000')).toBe(level === 'masked')
  expect(root.querySelector('a[href^="tel:"]')?.getAttribute('href') ?? null).toBe(level === 'full' ? 'tel:' + fullNumber : null)
})

it('keeps the page height if a focus refresh finishes under quick search', async () => {
  let finish!: (response: Response) => void
  request.mockResolvedValueOnce(listed('full'))
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce(listed('hidden')).mockResolvedValueOnce(listed('masked'))
  mount()
  await vi.waitFor(() => expect(root.querySelector('a[href^="tel:"]')).toBeTruthy())
  const page = root.querySelector<HTMLElement>('.directory')!
  Object.defineProperty(page, 'offsetHeight', { value: 2400 })
  window.dispatchEvent(new Event('focus'))
  await nextTick()
  expect(page.querySelector('li')).toBeNull()
  const { panel, close } = openQuickSearch()
  await vi.waitFor(() => expect(panel.querySelector('li')).toBeTruthy())
  finish(listed('full'))
  await vi.waitFor(() => expect(page.querySelector('li')).toBeTruthy())
  expect(page.innerHTML).not.toContain(fullNumber)
  expect(page.style.minHeight).toBe('2400px')
  close()
  await vi.waitFor(() => expect(page.textContent).toContain('*** **** 0000'))
  expect(page.style.minHeight).toBe('')
  expect(page.querySelector('a[href^="tel:"]')).toBeNull()
  expect(request).toHaveBeenCalledTimes(4)
})


it.each(['open', 'closed'])('ignores an earlier full list arriving with quick search %s', async timing => {
  let finish!: (response: Response) => void
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce(listed('hidden')).mockResolvedValueOnce(listed('hidden'))
  mount()
  const { panel, close } = openQuickSearch()
  await vi.waitFor(() => expect(panel.querySelector('li')).not.toBeNull())
  if (timing === 'closed') close()
  finish(listed('full'))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(root.innerHTML).not.toContain(fullNumber)
  close()
  await vi.waitFor(() => expect(root.querySelector('li')).not.toBeNull())
  expect(root.innerHTML).not.toContain(fullNumber)
  expect(request).toHaveBeenCalledTimes(3)
})

it.each(['cancel', 'save', 'refocus'])('retains the work email draft without showing an old number after quick search (%s)', async action => {
  const pending = action === 'save'
  let finish!: (response: Response) => void
  request.mockResolvedValueOnce(listed('full', true))
  if (pending) request.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  request.mockResolvedValueOnce(listed('hidden'))
  if (action === 'refocus') request.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  request.mockResolvedValueOnce(listed('masked', true))
  document.body.appendChild(root)
  onTestFinished(() => root.remove())
  mount()
  await vi.waitFor(() => expect(button('公布工作邮箱')).toBeTruthy())
  button('公布工作邮箱').click()
  await nextTick()
  const draft = root.querySelector<HTMLInputElement>('.editor input')!
  draft.value = 'draft@example.test'
  draft.dispatchEvent(new Event('input'))
  if (pending) draft.form!.dispatchEvent(new Event('submit'))
  const { panel, close } = openQuickSearch()
  await vi.waitFor(() => expect(panel.querySelector('li')).not.toBeNull())
  close()
  await nextTick()
  const methods = () => request.mock.calls.map(([, options]) => options?.method ?? 'GET')
  expect(methods()).toEqual(pending ? ['GET', 'PUT', 'GET'] : ['GET', 'GET'])
  expect(draft.disabled).toBe(pending)
  expect(root.querySelector('.editor input')).toBe(draft)
  expect(draft.value).toBe('draft@example.test')
  expect(root.innerHTML).not.toContain(fullNumber)
  if (pending) finish(reply({ saved: true }))
  else button('取消').click()
  if (action === 'refocus') {
    await nextTick()
    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(root.textContent).toContain('*** **** 0000'))
    finish(listed('full', true))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(root.innerHTML).not.toContain(fullNumber)
  }
  await vi.waitFor(() => expect(root.textContent).toContain('*** **** 0000'))
  expect(root.querySelector('.editor')).toBeNull()
  if (!pending) expect(document.activeElement === button('公布工作邮箱')).toBe(true)
  expect(methods()).toEqual([
    'GET', ...(pending ? ['PUT'] : []), 'GET', 'GET', ...(action === 'refocus' ? ['GET'] : []),
  ])
})

it('does not refresh a departing directory when the header and page unmount together', async () => {
  request.mockResolvedValueOnce(listed('full')).mockResolvedValueOnce(listed('hidden'))
  const opened = ref(false)
  const visible = ref(true)
  app = createApp(() => visible.value ? [
    opened.value ? h(EmployeeDirectoryView, { quickSearch: true }) : null,
    h(EmployeeDirectoryView),
  ] : [])
  app.component('RouterLink', linkStub)
  app.mount(root)
  await vi.waitFor(() => expect(root.innerHTML).toContain(fullNumber))
  opened.value = true
  await vi.waitFor(() => expect(root.querySelectorAll('li')).toHaveLength(2))
  visible.value = false
  await nextTick()
  expect(request).toHaveBeenCalledTimes(2)
})

it('keeps the old link removed if the return refresh fails, then retries on demand', async () => {
  request.mockResolvedValueOnce(listed('full')).mockResolvedValueOnce(listed('hidden'))
    .mockResolvedValueOnce(Response.json({ ok: false }, { status: 403 })).mockResolvedValueOnce(listed('masked'))
  mount()
  await vi.waitFor(() => expect(root.innerHTML).toContain(fullNumber))
  const { panel, close } = openQuickSearch()
  await vi.waitFor(() => expect(panel.querySelector('li')).not.toBeNull())
  expect(root.innerHTML).not.toContain(fullNumber)
  close()
  await vi.waitFor(() => expect(root.querySelector('[role=alert]')).not.toBeNull())
  expect(root.innerHTML).not.toContain(fullNumber)
  button('重试').click()
  await vi.waitFor(() => expect(root.textContent).toContain('*** **** 0000'))
  expect(root.innerHTML).not.toContain(fullNumber)
})

it('keeps the current publication locked when an older one finishes after returning to the organization', async () => {
  const previous = location.href
  onTestFinished(() => window.history.replaceState({}, '', previous))
  window.history.replaceState({}, '', '?tenantId=org-a')
  let first!: (response: Response) => void
  let second!: (response: Response) => void
  request.mockResolvedValueOnce(card(true)).mockReturnValueOnce(new Promise(resolve => { first = resolve }))
    .mockResolvedValueOnce(card()).mockResolvedValueOnce(card(true))
    .mockReturnValueOnce(new Promise(resolve => { second = resolve })).mockResolvedValueOnce(card(true))
  mount()
  async function publish(email: string) {
    await vi.waitFor(() => expect(button('公布工作邮箱')).toBeTruthy())
    button('公布工作邮箱').click()
    await nextTick()
    const draft = root.querySelector<HTMLInputElement>('.editor input')!
    draft.value = email
    draft.dispatchEvent(new Event('input'))
    draft.form!.dispatchEvent(new Event('submit'))
    await nextTick()
    expect(draft.disabled).toBe(true)
    return draft
  }
  await publish('old@example.test')
  history.pushState({}, '', '?tenantId=org-b')
  await vi.waitFor(() => expect(root.querySelector('li')).toBeTruthy())
  history.pushState({}, '', '?tenantId=org-a')
  const draft = await publish('new@example.test')
  first(reply({ saved: true }))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(root.querySelector('.editor input')).toBe(draft)
  expect(draft.value).toBe('new@example.test')
  expect(draft.disabled).toBe(true)
  expect(button('保存').disabled).toBe(true)
  expect(button('取消').disabled).toBe(true)
  second(Response.json({ ok: false }, { status: 409 }))
  await vi.waitFor(() => expect(root.textContent).toContain('工作邮箱已被修改'))
  expect(request.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'PUT', 'GET', 'GET', 'PUT', 'GET'])
})

const nativeDialog = HTMLDialogElement.prototype.showModal
function manage() {
  if (!nativeDialog) HTMLDialogElement.prototype.showModal = function () { this.open = true }
  mount()
}

it.each(['shrank', 'empty', 'unavailable'])('recovers a missing preview page without changing personal exceptions (%s)', async outcome => {
  const remaining = outcome === 'empty' ? 0 : 1
  request.mockResolvedValueOnce(phoneList()).mockResolvedValueOnce(reply(settings))
    .mockResolvedValueOnce(reply({ items: [colleagues[1]], total: 2, pageSize: 1 }))
    .mockResolvedValueOnce(reply({ items: [], total: remaining, pageSize: 1 }))
  if (outcome === 'unavailable') request.mockResolvedValueOnce(new Response(null, { status: 503 }))
  else if (remaining) request.mockResolvedValueOnce(reply({ items: [member], total: 1, pageSize: 1 }))
  document.body.appendChild(root)
  onTestFinished(() => root.remove())
  manage()
  await vi.waitFor(() => expect(button('管理手机号')).toBeTruthy())
  button('管理手机号').click()
  await vi.waitFor(() => expect(button('预览影响')).toBeTruthy())
  await select('可见范围', 'custom')
  const keyword = root.querySelector<HTMLInputElement>('dialog input[type=search]')!
  keyword.value = '装配'
  keyword.dispatchEvent(new Event('input'))
  await nextTick()
  button('查找').click()
  await vi.waitFor(() => expect(button('下一页')?.disabled).toBe(false))
  await select('预览对象', 'viewer')
  button('加入名单').click()
  await nextTick()
  button('下一页').click()
  await vi.waitFor(() => expect(button('下一页')).toBeUndefined())
  const pages = remaining ? ['1', '2', '1'] : ['1', '2']
  expect(request.mock.calls.slice(2).map(([url]) => Object.fromEntries(new URL(String(url), location.href).searchParams)))
    .toEqual(pages.map(page => ({ q: '装配', page })))
  const viewer = root.querySelector<HTMLSelectElement>('select[aria-label="预览对象"]')!
  expect(Array.from(viewer.options, option => option.value)).toEqual(outcome === 'shrank' ? ['', member.id] : [''])
  if (outcome === 'unavailable') expect(root.querySelector('dialog')?.textContent).toContain('未能查找同事')
  expect(viewer.value).toBe('')
  expect(root.querySelector('.entry')?.textContent).toContain('查看者')
  expect(keyword.value).toBe('装配')
})

it('keeps same-name members distinct across search pages, preview and personal grants', async () => {
  const other = { ...member, id: 'other' }
  const page = (person: typeof member) => reply({ items: [person], total: 2, pageSize: 1, departments: [], canManagePhone: true })
  request.mockResolvedValueOnce(page(member)).mockResolvedValueOnce(reply({ ...settings, published: true }))
    .mockResolvedValueOnce(page(member)).mockResolvedValueOnce(page(other))
    .mockResolvedValueOnce(reply({ ...impact, viewerLevel: 'full' }))
    .mockResolvedValueOnce(reply({ saved: true, version: 4 })).mockResolvedValueOnce(page(member))
  manage()
  await vi.waitFor(() => expect(button('管理手机号')).toBeTruthy())
  expect(root.querySelector('li')?.textContent).toContain('成员 ID sample')
  button('管理手机号').click()
  await vi.waitFor(() => expect(button('预览影响')).toBeTruthy())
  expect(root.querySelector('dialog header')?.textContent).toContain('成员 ID sample')
  await select('可见范围', 'custom')
  root.querySelector('dialog form')!.dispatchEvent(new Event('submit'))
  const options = () => root.querySelector<HTMLSelectElement>('select[aria-label="预览对象"]')!.options
  const nextPage = () => Array.from(root.querySelectorAll<HTMLButtonElement>('dialog button')).find(b => b.textContent === '下一页')
  await vi.waitFor(() => expect(nextPage()?.disabled).toBe(false))
  expect(options()[1].text).toContain('成员 ID sample')
  const selected = () => root.querySelector('dialog .viewer-summary')
  expect(selected()).toBeNull()
  await select('预览对象', member.id)
  expect(selected()?.textContent).toContain(options()[1].text)
  nextPage()!.click()
  await vi.waitFor(() => expect(options()[1].value).toBe(other.id))
  expect(selected()).toBeNull()
  expect(options()[1].text).toContain('成员 ID other')
  await select('预览对象', other.id)
  expect(selected()?.textContent).toContain(options()[1].text)
  expect(button('加入名单').getAttribute('aria-describedby')).toBe(selected()?.id)
  await select('预览对象', '')
  expect(selected()).toBeNull()
  expect(button('加入名单').hasAttribute('aria-describedby')).toBe(false)
  await select('预览对象', other.id)
  button('加入名单').click()
  await nextTick()
  await select('查看权限', 'full')
  expect(root.querySelector('.entry')?.textContent).toContain('成员 ID other')
  button('预览影响').click()
  await vi.waitFor(() => expect(root.querySelector('.preview')?.textContent).toContain('成员 ID other'))
  button('确认保存').click()
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(7))
  const edit = { version: 3, memberId: member.id, viewerId: other.id,
    rule: { other: 'hidden', viewers: [{ id: other.id, level: 'full' }] } }
  expect(request.mock.calls.slice(4, 6).map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    edit, { ...edit, proof: impact.proof },
  ])
})

it('drops the old selection and paging when a new lookup is typed without losing personal grants', async () => {
  const page = reply({ items: [colleagues[1]], total: 2, pageSize: 1 })
  request.mockResolvedValueOnce(phoneList()).mockResolvedValueOnce(reply(settings)).mockResolvedValueOnce(page)
    .mockResolvedValueOnce(reply({ ...impact, viewerLevel: 'masked' }))
    .mockResolvedValueOnce(reply({ items: [member], total: 1, pageSize: 1 }))
    .mockResolvedValueOnce(reply({ ...impact, viewerLevel: 'hidden' }))
    .mockResolvedValueOnce(reply({ saved: true, version: 4 })).mockResolvedValueOnce(phoneList())
  document.body.appendChild(root)
  onTestFinished(() => root.remove())
  manage()
  await vi.waitFor(() => expect(button('管理手机号')).toBeTruthy())
  button('管理手机号').click()
  await vi.waitFor(() => expect(button('预览影响')).toBeTruthy())
  await select('可见范围', 'custom')
  button('查找').click()
  await vi.waitFor(() => expect(button('下一页')?.disabled).toBe(false))
  await select('预览对象', 'viewer')
  button('加入名单').click()
  await nextTick()
  await select('查看权限', 'masked')
  button('预览影响').click()
  await vi.waitFor(() => expect(button('确认保存')).toBeTruthy())

  const keyword = root.querySelector<HTMLInputElement>('dialog input[type=search]')!
  keyword.value = '装配'
  keyword.dispatchEvent(new Event('input'))
  await nextTick()
  expect(button('下一页')).toBeUndefined()
  expect(root.querySelector('.viewer-summary')).toBeNull()
  expect(button('确认保存')).toBeUndefined()
  expect(button('加入名单').disabled).toBe(true)
  expect(root.querySelector('.entry')?.textContent).toContain('查看者')
  expect(request).toHaveBeenCalledTimes(4)
  button('查找').click()
  await vi.waitFor(() => expect(root.querySelector('option[value=sample]')).toBeTruthy())
  expect(Object.fromEntries(new URL(String(request.mock.calls[4][0]), location.href).searchParams)).toEqual({ q: '装配', page: '1' })
  await select('预览对象', member.id)
  button('预览影响').click()
  await vi.waitFor(() => expect(button('确认保存')).toBeTruthy())
  button('确认保存').click()
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(8))
  const body = { version: 3, memberId: member.id, viewerId: member.id,
    rule: { other: 'hidden', viewers: [{ id: 'viewer', level: 'masked' }] } }
  expect(request.mock.calls.slice(5, 7).map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    body, { ...body, proof: impact.proof },
  ])
})

it('removes stale colleagues after a failed page lookup and distinguishes a successful empty retry', async () => {
  request.mockResolvedValueOnce(phoneList()).mockResolvedValueOnce(reply(settings))
    .mockResolvedValueOnce(reply({ items: [member], total: 2, pageSize: 1 }))
    .mockResolvedValueOnce(Response.json({ ok: false }, { status: 503 }))
    .mockResolvedValueOnce(reply({ items: [], total: 0, pageSize: 1 }))
  document.body.appendChild(root)
  onTestFinished(() => root.remove())
  manage()
  await vi.waitFor(() => expect(button('管理手机号')).toBeTruthy())
  button('管理手机号').click()
  await vi.waitFor(() => expect(button('预览影响')).toBeTruthy())
  button('查找').click()
  await vi.waitFor(() => expect(button('下一页')?.disabled).toBe(false))
  await select('预览对象', member.id)
  button('下一页').click()
  await vi.waitFor(() => expect(root.querySelector('dialog [role=alert]')?.textContent).toContain('未能查找同事'))
  const viewer = root.querySelector<HTMLSelectElement>('select[aria-label="预览对象"]')!
  expect(Array.from(viewer.options, option => option.value)).toEqual([''])
  expect(viewer.textContent).not.toContain('未找到同事')
  const lookup = root.querySelector<HTMLInputElement>('dialog input[type=search]')!
  expect(lookup.matches(':disabled')).toBe(false)
  expect(document.activeElement).toBe(lookup)
  expect(root.querySelector('.viewer-summary')).toBeNull()
  expect(button('下一页')).toBeUndefined()
  button('查找').click()
  await vi.waitFor(() => expect(viewer.textContent).toContain('未找到同事'))
  expect(root.querySelector('dialog [role=alert]')).toBeNull()
  expect(request.mock.calls.slice(2).map(([url]) => new URL(String(url), location.href).searchParams.get('page'))).toEqual(['1', '2', '1'])
})

it('locks the email draft and competing editors while publishing a work email', async () => {
  let finish!: (r: Response) => void
  const list = () => reply({ items: colleagues, total: 3, pageSize: 2, departments: [], canPublish: true, canManagePhone: true })
  request.mockResolvedValueOnce(list()).mockReturnValueOnce(new Promise(resolve => { finish = resolve })).mockResolvedValueOnce(list())
  manage()
  await vi.waitFor(() => expect(button('公布工作邮箱')).toBeTruthy())
  button('公布工作邮箱').click()
  await nextTick()
  const draft = root.querySelector<HTMLInputElement>('.editor input')!
  draft.value = 'work@example.test'
  draft.dispatchEvent(new Event('input'))
  draft.form!.dispatchEvent(new Event('submit'))
  await nextTick()
  expect(request.mock.calls[1][1]?.method).toBe('PUT')
  expect(draft.disabled).toBe(true)
  for (const label of ['公布工作邮箱', '管理手机号', '企业手机号设置', '部门与角色规则', '下一页', '查询']) {
    expect(button(label).disabled).toBe(true)
    button(label).click()
  }
  await nextTick()
  expect(request).toHaveBeenCalledTimes(2)
  expect(root.querySelector('.editor input')).toBe(draft)
  finish(reply({ saved: true }))
  await vi.waitFor(() => expect(button('管理手机号')?.disabled).toBe(false))
  expect(root.querySelector('.editor')).toBeNull()
  expect(root.textContent).toContain('工作邮箱已更新')
})

it('returns to an invalid number before preview and clears its message when corrected', async () => {
  document.body.appendChild(root)
  onTestFinished(() => root.remove())
  request.mockResolvedValueOnce(phoneList()).mockResolvedValueOnce(reply(settings)).mockResolvedValueOnce(reply(impact))
  manage()
  await vi.waitFor(() => expect(button('管理手机号')).toBeTruthy())
  button('管理手机号').click()
  await vi.waitFor(() => expect(button('预览影响')).toBeTruthy())
  await select('号码操作', 'publish')
  const phone = root.querySelector<HTMLInputElement>('input[type=tel]')!
  phone.value = '123456'
  phone.dispatchEvent(new Event('input'))
  const preview = button('预览影响')
  preview.focus()
  preview.click()
  await nextTick()
  const alert = root.querySelector('dialog [role=alert]')!
  expect(alert.textContent).toBe('请输入 7 至 15 位数字，可在开头添加 + 号。')
  expect(request).toHaveBeenCalledTimes(2)
  expect(document.activeElement).toBe(phone)
  expect(phone.getAttribute('aria-invalid')).toBe('true')
  expect(document.getElementById(phone.getAttribute('aria-describedby')!)).toBe(alert)

  phone.value = '+10000000000'
  phone.dispatchEvent(new Event('input'))
  await nextTick()
  expect(root.querySelector('dialog [role=alert]')).toBeNull()
  expect(phone.hasAttribute('aria-invalid')).toBe(false)
  expect(phone.hasAttribute('aria-describedby')).toBe(false)
  preview.click()
  await vi.waitFor(() => expect(button('确认保存')).toBeTruthy())
  expect(document.activeElement).toBe(root.querySelector('.preview h3'))
  expect(request).toHaveBeenCalledTimes(3)
})

it('binds personal publishing to the preview and refetches the cards after saving', async () => {
  request.mockResolvedValueOnce(phoneList()).mockResolvedValueOnce(reply(settings))
    .mockResolvedValueOnce(reply({ ...impact, viewerLevel: 'full' }))
    .mockResolvedValueOnce(reply({ saved: true, version: 4 })).mockResolvedValueOnce(phoneList())
  manage()
  await vi.waitFor(() => expect(button('管理手机号')).toBeTruthy())
  button('管理手机号').click()
  await vi.waitFor(() => expect(button('预览影响')).toBeTruthy())
  expect(String(request.mock.calls[1][0])).toContain('/phone-settings?memberId=sample')
  await select('号码操作', 'publish')
  const phone = root.querySelector<HTMLInputElement>('input[type=tel]')!
  phone.value = '+10000000000'
  phone.dispatchEvent(new Event('input'))
  await select('可见范围', 'custom')
  await select('预览对象', 'viewer')
  button('加入名单').click()
  await nextTick()
  await select('查看权限', 'full')
  expect(button('确认保存')).toBeUndefined()
  button('预览影响').click()
  await vi.waitFor(() => expect(button('确认保存')).toBeTruthy())
  expect(root.querySelector('dialog')?.textContent).not.toContain(phone.value)
  button('确认保存').click()
  await vi.waitFor(() => expect(root.querySelector('dialog')).toBeNull())
  const body = { version: 3, memberId: 'sample', phone: '+10000000000', viewerId: 'viewer',
    rule: { other: 'hidden', viewers: [{ id: 'viewer', level: 'full' }] } }
  expect(request.mock.calls.slice(2, 4).map(([url, init]) => [
    new URL(String(url), location.href).pathname, init?.method, JSON.parse(String(init?.body)),
  ])).toEqual([
    ['/api/employee-directory/phone-settings/preview', 'POST', body],
    ['/api/employee-directory/phone-settings', 'PUT', { ...body, proof: impact.proof }],
  ])
  expect(request).toHaveBeenCalledTimes(5)
})

it('invalidates a preview on edit and refuses to retry a conflicting version', async () => {
  request.mockResolvedValueOnce(phoneList()).mockResolvedValueOnce(reply(settings))
    .mockResolvedValueOnce(reply(impact)).mockResolvedValueOnce(reply(impact))
    .mockResolvedValueOnce(Response.json({ ok: false }, { status: 409 }))
  manage()
  await vi.waitFor(() => expect(button('企业手机号设置')).toBeTruthy())
  button('企业手机号设置').click()
  await vi.waitFor(() => expect(button('预览影响')).toBeTruthy())
  await select('企业默认', 'full')
  button('预览影响').click()
  await vi.waitFor(() => expect(button('确认保存')).toBeTruthy())
  await select('企业默认', 'masked')
  expect(button('确认保存')).toBeUndefined()
  button('预览影响').click()
  await vi.waitFor(() => expect(button('确认保存')).toBeTruthy())
  button('确认保存').click()
  await vi.waitFor(() => expect(root.querySelector('[role=alert]')?.textContent).toContain('重新'))
  expect(button('确认保存')).toBeUndefined()
  expect(JSON.parse(String(request.mock.calls[4][1]?.body))).toEqual({ version: 3, defaultLevel: 'masked', proof: impact.proof })
})

it.each([
  [true, true], [true, false], [false, false],
])('guides review of unavailable viewers (confirmed=%s, published=%s)', async (confirmed, published) => {
  const rule = { other: 'hidden', viewers: [{ id: 'off-page', level: 'full' }] }
  request.mockResolvedValueOnce(phoneList())
    .mockResolvedValueOnce(reply({ ...settings, published, rule, ...(confirmed ? { allViewersUnavailable: true } : {}) }))
  manage()
  await vi.waitFor(() => expect(button('管理手机号')).toBeTruthy())
  button('管理手机号').click()
  await vi.waitFor(() => expect(button('预览影响')).toBeTruthy())
  const text = root.querySelector('dialog')?.textContent
  expect(text?.includes('请复核个人例外')).toBe(confirmed)
  expect(text?.includes('按原规则撤下号码')).toBe(confirmed && published)
  expect(text?.includes('重新公布前请')).toBe(confirmed && !published)
  expect(root.querySelector('.entry')?.textContent).toContain('off-page')
  expect(request).toHaveBeenCalledTimes(2)
})

it.each([
  ['withdraw', 404, 'MEMBER_NOT_FOUND', true],
  ['withdraw', 404, 'OTHER', false],
  ['withdraw', 403, 'FORBIDDEN', false],
  ['keep', 404, 'MEMBER_NOT_FOUND', false],
] as const)('handles %s with a selected preview viewer and %s %s', async (action, status, code, clear) => {
  const rule = { other: 'hidden', viewers: [{ id: 'viewer', level: 'full' }] }
  request.mockResolvedValueOnce(phoneList()).mockResolvedValueOnce(reply({ ...settings, published: true, rule }))
    .mockResolvedValueOnce(Response.json({ ok: false, error: { code } }, { status }))
  manage()
  await vi.waitFor(() => expect(button('管理手机号')).toBeTruthy())
  button('管理手机号').click()
  await vi.waitFor(() => expect(button('预览影响')).toBeTruthy())
  await select('号码操作', action)
  await select('预览对象', 'viewer')
  button('预览影响').click()
  await vi.waitFor(() => expect(root.querySelector('dialog [role=alert]')).toBeTruthy())
  expect(root.querySelector<HTMLSelectElement>('select[aria-label="预览对象"]')?.value).toBe(clear ? '' : 'viewer')
  expect(request).toHaveBeenCalledTimes(3)
  expect(button('确认保存')).toBeUndefined()
  if (!clear) return
  expect(root.querySelector('dialog [role=alert]')?.textContent).toContain('已清空预览对象')
  request.mockResolvedValueOnce(reply({ ...impact, expanded: 0, full: 0, hidden: 2 }))
  button('预览影响').click()
  await vi.waitFor(() => expect(button('确认保存')).toBeTruthy())
  expect(request.mock.calls[3][1]?.method).toBe('POST')
  expect(JSON.parse(String(request.mock.calls[3][1]?.body))).toEqual({ version: 3, memberId: member.id, rule, phone: null })
})

async function previewWithdrawal() {
  request.mockResolvedValueOnce(reply({
    items: [{ ...member, phone: { level: 'full', value: '+10000000000' } }],
    departments: [], canManagePhone: true, total: 1, pageSize: 30,
  })).mockResolvedValueOnce(reply({ ...settings, published: true }))
    .mockResolvedValueOnce(reply({ ...impact, expanded: 0, reduced: 1, full: 0 }))
  manage()
  await vi.waitFor(() => expect(button('管理手机号')).toBeTruthy())
  expect(root.querySelector('a[href^="tel:"]')).toBeTruthy()
  button('管理手机号').click()
  await vi.waitFor(() => expect(button('预览影响')).toBeTruthy())
  await select('号码操作', 'withdraw')
  button('预览影响').click()
  await vi.waitFor(() => expect(button('确认保存')).toBeTruthy())
}

it.each(['conflict', 'unreadable'])('refreshes the card after a withdrawal and a settings reread (%s)', async result => {
  await previewWithdrawal()
  request.mockResolvedValueOnce(result === 'conflict'
    ? Response.json({ ok: false }, { status: 409 })
    : new Response(null, { status: 200 }))
    .mockResolvedValueOnce(reply({ ...settings, version: 4 }))
    .mockResolvedValueOnce(phoneList())
  button('确认保存').click()
  await vi.waitFor(() => expect(button('重新读取')?.disabled).toBe(false))
  button('重新读取').click()
  await vi.waitFor(() => expect(root.querySelector('dialog')?.textContent).toContain('未公布'))
  button('取消').click()
  await vi.waitFor(() => expect(root.querySelector('dialog')).toBeNull())
  await vi.waitFor(() => expect(root.querySelectorAll('li')).toHaveLength(2))
  expect(root.querySelector('a[href^="tel:"]')).toBeNull()
  expect(root.textContent).not.toContain('手机号设置已更新')
  expect(request.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'GET', 'POST', 'PUT', 'GET', 'GET'])
})

it.each([{ saved: false, version: 4 }, { saved: true, version: 3 }])('rejects an inconsistent phone save receipt (%j)', async receipt => {
  await previewWithdrawal()
  request.mockResolvedValueOnce(reply(receipt)).mockResolvedValueOnce(phoneList())
  button('确认保存').click()
  await vi.waitFor(() => expect(button('重新读取')?.disabled).toBe(false))
  expect(root.textContent).not.toContain('手机号设置已更新')
  expect(button('确认保存')).toBeUndefined()
  root.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true }))
  await vi.waitFor(() => expect(root.querySelectorAll('li')).toHaveLength(2))
  expect(root.querySelector('a[href^="tel:"]')).toBeNull()
  expect(request.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'GET', 'POST', 'PUT', 'GET'])
})

it('clears a previous save notice before editing another phone rule', async () => {
  await previewWithdrawal()
  request.mockResolvedValueOnce(reply({ saved: true, version: 4 })).mockResolvedValueOnce(phoneList())
    .mockResolvedValueOnce(reply({ ...settings, version: 4 }))
  button('确认保存').click()
  await vi.waitFor(() => expect(root.textContent).toContain('手机号设置已更新'))
  await vi.waitFor(() => expect(button('企业手机号设置')).toBeTruthy())
  button('企业手机号设置').click()
  await vi.waitFor(() => expect(button('预览影响')).toBeTruthy())
  expect(root.textContent).not.toContain('手机号设置已更新')
})

it('sizes native phone setting selects explicitly, including nested rule editors', async () => {
  await previewWithdrawal()
  expect(root.querySelector('dialog .content select[aria-label="号码操作"]')).toBeTruthy()
  const source = (await import('../src/components/directory/EmployeePhoneSettings.vue?raw')).default
  const rule = source.match(/\.content\s+:deep\(select\)\s*\{([^}]*)\}/)?.[1]
  const declarations = (rule ?? '').split(';').map(value => value.trim())
  expect(declarations).toContain('height: max(40px, calc(1.5em + 18px))')
})

it.each(['POST', 'PUT'])('requires a settings reread on an unreadable 409 during %s', async method => {
  request.mockResolvedValueOnce(phoneList()).mockResolvedValueOnce(reply(settings))
  if (method === 'PUT') request.mockResolvedValueOnce(reply(impact))
  request.mockResolvedValueOnce(new Response(method === 'POST' ? null : '{', { status: 409 }))
    .mockResolvedValueOnce(reply({ ...settings, version: 4 })).mockResolvedValueOnce(card())
  manage()
  await vi.waitFor(() => expect(button('管理手机号')).toBeTruthy())
  button('管理手机号').click()
  await vi.waitFor(() => expect(button('预览影响')).toBeTruthy())
  await select('号码操作', 'publish')
  const phone = root.querySelector<HTMLInputElement>('input[type=tel]')!
  phone.value = '+10000000000'
  phone.dispatchEvent(new Event('input'))
  button('预览影响').click()
  if (method === 'PUT') {
    await vi.waitFor(() => expect(button('确认保存')).toBeTruthy())
    button('确认保存').click()
  }
  await vi.waitFor(() => expect(root.querySelector('dialog [role=alert]')).toBeTruthy())
  expect(root.querySelector('dialog [role=alert]')?.textContent).toBe('设置或成员已变化，请重新读取并预览。')
  expect(root.querySelector('input[type=tel]')).toBeNull()
  expect(button('预览影响')).toBeUndefined()
  expect(button('确认保存')).toBeUndefined()
  button('重新读取').click()
  await vi.waitFor(() => expect(button('预览影响')).toBeTruthy())
  expect(root.querySelector('input[type=tel]')).toBeNull()
  expect(button('确认保存')).toBeUndefined()
  button('取消').click()
  await vi.waitFor(() => expect(root.querySelectorAll('li')).toHaveLength(1))
  expect(request.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual([
    'GET', 'GET', 'POST', ...(method === 'PUT' ? ['PUT'] : []), 'GET', 'GET',
  ])
})

it.each([
  'cancel', 'saved', 'department', 'unpublished', 'changed', 'revoked', 'removed', 'search', 'parsing', 'session', 'refocus',
])('only restores the same work email draft after a phone reread: %s', async outcome => {
  const unpublished = outcome === 'unpublished'
  const original = { ...member, workEmail: unpublished ? null : 'old@example.test' }
  const label = unpublished ? '公布工作邮箱' : '编辑工作邮箱'
  const other = { ...original, id: 'other' }
  const fallback = outcome === 'department'
  const list = (items: object[], canPublish = true, departments: string[] = []) => reply({
    items, total: items.length, pageSize: 30, departments, canPublish, canManagePhone: true,
  })
  const saved = outcome === 'saved'
  let finish!: (r: Response) => void
  const reread = new Promise<Response>(resolve => { finish = resolve })
  if (fallback) request.mockResolvedValueOnce(list([other], true, ['装配']))
  request.mockResolvedValueOnce(list([{ ...original, phone: { level: 'full', value: '+10000000000' } }, other], true, ['装配']))
    .mockResolvedValueOnce(reply(settings))
    .mockResolvedValueOnce(saved ? reply(impact) : new Response(null, { status: 409 }))
  if (saved) request.mockResolvedValueOnce(reply({ saved: true, version: 4 }))
  const parsing = outcome === 'parsing'
  const response = reply({})
  if (parsing) {
    vi.spyOn(response, 'json').mockImplementation(async () => (await reread).json())
    request.mockResolvedValueOnce(response)
  } else request.mockReturnValueOnce(reread)
  document.body.appendChild(root)
  onTestFinished(() => root.remove())
  manage()
  await vi.waitFor(() => expect(button(label)).toBeTruthy())
  if (fallback) {
    await select('部门', '装配')
    await vi.waitFor(() => expect(root.querySelector('a[href^="tel:"]')).toBeTruthy())
  }
  button(label).click()
  await nextTick()
  const input = root.querySelector<HTMLInputElement>('.editor input')!
  input.value = 'draft@example.test'
  input.dispatchEvent(new Event('input'))
  button('管理手机号').click()
  await vi.waitFor(() => expect(button('预览影响')).toBeTruthy())
  button('预览影响').click()
  await vi.waitFor(() => expect(button(saved ? '确认保存' : '重新读取')).toBeTruthy())
  root.querySelector<HTMLButtonElement>(saved ? 'dialog footer button' : 'dialog header button')!.click()
  await vi.waitFor(() => expect(root.querySelector('dialog')).toBeNull())
  expect(root.querySelector('.editor, a[href^="tel:"]')).toBeNull()
  if (parsing) await vi.waitFor(() => expect(response.json).toHaveBeenCalledOnce())
  if (outcome === 'refocus') {
    request.mockResolvedValueOnce(list([other, original]))
    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(root.querySelectorAll('li')).toHaveLength(2))
  }
  const superseded = parsing || outcome === 'session' || outcome === 'search'
  if (superseded) {
    request.mockResolvedValueOnce(list([original]))
    if (outcome === 'session') {
      localStorage.setItem('auth_token', 'second')
      window.dispatchEvent(new Event('storage'))
    } else button('查询').click()
    await vi.waitFor(() => expect(root.querySelectorAll('li')).toHaveLength(1))
  }
  const refreshed = outcome === 'changed' ? { ...original, workEmail: 'new@example.test' } : original
  if (fallback) request.mockResolvedValueOnce(list([other, original]))
  finish(list(outcome === 'removed' ? [other] : [other, refreshed], outcome !== 'revoked'))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(root.querySelectorAll('li')).toHaveLength(superseded || outcome === 'removed' ? 1 : 2)
  expect(root.querySelector('a[href^="tel:"]')).toBeNull()
  if (saved || outcome === 'cancel' || fallback || unpublished || outcome === 'refocus') {
    expect(root.querySelector<HTMLInputElement>('li:last-child .editor input')?.value).toBe('draft@example.test')
    expect(root.querySelector('li:first-child .editor')).toBeNull()
  } else {
    expect(root.querySelector('.editor')).toBeNull()
    if (outcome === 'changed') expect(root.textContent).toContain('new@example.test')
  }
  if (outcome === 'revoked') {
    request.mockResolvedValueOnce(list([original]))
    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(root.querySelectorAll('li')).toHaveLength(1))
    expect(root.querySelector('.editor')).toBeNull()
  }
  expect(request.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual([
    ...(fallback ? ['GET'] : []), 'GET', 'GET', 'POST', ...(saved ? ['PUT'] : []), 'GET', ...(fallback || superseded || outcome === 'revoked' || outcome === 'refocus' ? ['GET'] : []),
  ])
})

it.each(['retry', 'focus', 'changed', 'revoked', 'forbidden', 'session', 'search'])('checks the email draft again after a phone refresh error (%s)', async mode => {
  const list = (workEmail = 'old@example.test', canPublish = true) => reply({
    items: [{ ...member, workEmail }], total: 1, pageSize: 30, departments: [], canPublish, canManagePhone: true,
  })
  request.mockResolvedValueOnce(list()).mockResolvedValueOnce(reply(settings))
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(new Response(null, { status: mode === 'forbidden' ? 403 : 503 }))
    .mockResolvedValueOnce(list(mode === 'changed' ? 'new@example.test' : 'old@example.test', mode !== 'revoked'))
  document.body.appendChild(root)
  onTestFinished(() => root.remove())
  manage()
  await vi.waitFor(() => expect(button('编辑工作邮箱')).toBeTruthy())
  button('编辑工作邮箱').click()
  await nextTick()
  const input = root.querySelector<HTMLInputElement>('.editor input')!
  input.value = 'draft@example.test'
  input.dispatchEvent(new Event('input'))
  button('管理手机号').click()
  await vi.waitFor(() => expect(button('预览影响')).toBeTruthy())
  button('预览影响').click()
  await vi.waitFor(() => expect(button('重新读取')).toBeTruthy())
  root.querySelector<HTMLButtonElement>('dialog header button')!.click()
  await vi.waitFor(() => expect(button('重试')).toBeTruthy())
  expect(root.querySelector('.editor')).toBeNull()
  if (mode === 'focus') window.dispatchEvent(new Event('focus'))
  else if (mode === 'search') button('查询').click()
  else if (mode === 'session') {
    localStorage.setItem('auth_token', 'second')
    window.dispatchEvent(new Event('storage'))
  } else button('重试').click()
  await vi.waitFor(() => expect(root.querySelectorAll('li')).toHaveLength(1))
  const editor = root.querySelector<HTMLInputElement>('.editor input')
  if (mode === 'retry' || mode === 'focus') expect(editor?.value).toBe('draft@example.test')
  else expect(editor).toBeNull()
  expect(request.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'GET', 'POST', 'GET', 'GET'])
})

it('refreshes after a conflict at preview without attempting to save', async () => {
  request.mockResolvedValueOnce(phoneList()).mockResolvedValueOnce(reply(settings))
    .mockResolvedValueOnce(Response.json({ ok: false }, { status: 409 })).mockResolvedValueOnce(card())
  manage()
  await vi.waitFor(() => expect(button('企业手机号设置')).toBeTruthy())
  button('企业手机号设置').click()
  await vi.waitFor(() => expect(button('预览影响')).toBeTruthy())
  button('预览影响').click()
  await vi.waitFor(() => expect(button('重新读取')?.disabled).toBe(false))
  button('取消').click()
  await vi.waitFor(() => expect(root.querySelectorAll('li')).toHaveLength(1))
  expect(request.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'GET', 'POST', 'GET'])
})

it.each(['member', 'company', 'moved', 'session'])('restores the phone settings opener only when appropriate (%s)', async mode => {
  const items = [member, { ...member, id: 'second' }]
  request.mockResolvedValueOnce(reply({ items, total: 2, pageSize: 30, departments: [], canManagePhone: true }))
    .mockResolvedValueOnce(reply(settings))
  document.body.appendChild(root)
  onTestFinished(() => root.remove())
  manage()
  await vi.waitFor(() => expect(root.querySelectorAll('.members li')).toHaveLength(2))
  const opener = mode === 'company' ? button('企业手机号设置')
    : root.querySelectorAll<HTMLButtonElement>('.members button.link')[1]
  opener.click()
  await vi.waitFor(() => expect(root.querySelector('dialog fieldset')).toBeTruthy())
  const cancel = button('取消')
  cancel.focus()
  if (mode === 'session') localStorage.setItem('auth_token', 'second')
  if (mode === 'company') root.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true }))
  else cancel.click()
  const search = root.querySelector<HTMLInputElement>('input[type=search]')!
  if (mode === 'moved') search.focus()
  await nextTick()
  expect(root.querySelector('dialog')).toBeNull()
  expect(document.activeElement === (mode === 'moved' ? search : mode === 'session' ? document.body : opener)).toBe(true)
  expect(request).toHaveBeenCalledTimes(2)
})

it('returns from department and role settings to the same control', async () => {
  request.mockResolvedValueOnce(phoneList()).mockResolvedValueOnce(reply(groupSettings))
  document.body.appendChild(root)
  onTestFinished(() => root.remove())
  await openGroups()
  const opener = button('部门与角色规则')
  button('取消').focus()
  button('取消').click()
  await nextTick()
  expect(document.activeElement === opener).toBe(true)
  expect(request).toHaveBeenCalledTimes(2)
})

it('keeps the current results when cancelling a preview without saving', async () => {
  await previewWithdrawal()
  button('取消').click()
  await nextTick()
  expect(root.querySelector('dialog')).toBeNull()
  expect(root.querySelector('a[href^="tel:"]')).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(3)
})

it('dismisses the preview and reloads the directory for a new organization in the address bar', async () => {
  const previous = location.href
  onTestFinished(() => window.history.replaceState({}, '', previous))
  window.history.replaceState({}, '', '?tenantId=org-a')
  await previewWithdrawal()
  request.mockResolvedValueOnce(card())
  window.history.pushState({}, '', '?tenantId=org-b')
  await vi.waitFor(() => expect(root.querySelector('dialog')).toBeNull())
  await vi.waitFor(() => expect(root.querySelector('li')).toBeTruthy())
  expect(root.querySelector('a[href^="tel:"]')).toBeNull()
  expect(button('确认保存')).toBeUndefined()
  expect(request.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'GET', 'POST', 'GET'])
  expect(new Headers(request.mock.calls[3][1]?.headers).get('x-tenant-id')).toBe('org-b')
})

it('discards late phone settings success while changing organizations', async () => {
  localStorage.setItem('tenantId', 'org-a')
  await previewWithdrawal()
  let finish!: (response: Response) => void
  request.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve })).mockResolvedValueOnce(card())
  button('确认保存').click()
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4))
  localStorage.setItem('tenantId', 'org-b')
  window.dispatchEvent(new Event('storage'))
  await vi.waitFor(() => expect(root.querySelector('dialog')).toBeNull())
  finish(reply({ saved: true, version: 4 }))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(root.textContent).not.toContain('手机号设置已更新')
  expect(button('管理手机号')).toBeUndefined()
  expect(root.querySelector('a[href^="tel:"]')).toBeNull()
  expect(request.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'GET', 'POST', 'PUT', 'GET'])
})

it('withdraws explicitly and drops a delayed preview on an ordinary organization switch', async () => {
  localStorage.setItem('tenantId', 'org-a')
  let finish!: (response: Response) => void
  request.mockResolvedValueOnce(phoneList()).mockResolvedValueOnce(reply({ ...settings, published: true }))
    .mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve })).mockResolvedValueOnce(card())
  manage()
  await vi.waitFor(() => expect(button('管理手机号')).toBeTruthy())
  button('管理手机号').click()
  await vi.waitFor(() => expect(button('预览影响')).toBeTruthy())
  await select('号码操作', 'withdraw')
  button('预览影响').click()
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3))
  expect(JSON.parse(String(request.mock.calls[2][1]?.body))).toEqual({ version: 3, memberId: 'sample', rule: null, phone: null })
  localStorage.setItem('tenantId', 'org-b')
  window.dispatchEvent(new Event('storage'))
  await vi.waitFor(() => expect(root.querySelector('dialog')).toBeNull())
  finish(new Response(null, { status: 401 }))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(localStorage.getItem('auth_token')).toBe('first')
  expect(button('管理手机号')).toBeUndefined()
  expect(button('确认保存')).toBeUndefined()
})

it('keeps an existing number private in the editor and warns before reverting to the company default', async () => {
  request.mockResolvedValueOnce(phoneList()).mockResolvedValueOnce(reply({
    version: 7, published: true, defaultLevel: 'full', rule: { other: 'hidden', viewers: [{ id: 'former', level: 'masked' }] },
  })).mockResolvedValueOnce(reply(impact))
  manage()
  await vi.waitFor(() => expect(button('管理手机号')).toBeTruthy())
  button('管理手机号').click()
  await vi.waitFor(() => expect(button('移除')).toBeTruthy())
  expect(root.querySelector('dialog')?.textContent).toContain('former')
  expect(root.querySelector('input[type=tel]')).toBeNull()
  await select('可见范围', 'inherit')
  expect(root.querySelector('dialog')?.textContent).toContain('删除个人例外')
  button('预览影响').click()
  await vi.waitFor(() => expect(button('确认保存')).toBeTruthy())
  expect(JSON.parse(String(request.mock.calls[2][1]?.body))).toEqual({ version: 7, memberId: 'sample', rule: null })
  button('取消').click()
  await nextTick()
  expect(request).toHaveBeenCalledTimes(3)
})

const deptId = '11111111-1111-4111-8111-111111111111'
const groupSettings = {
  version: 5, unresolved: 1, groups: [],
  departments: [{ id: deptId, name: '制造部' }, { id: '22222222-2222-4222-8222-222222222222', name: '制造部' }],
  roles: [
    { id: 'quality', name: '质检员', members: [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }] },
    { id: 'lead', name: '组长', members: [{ id: 'a', name: '甲' }] },
  ],
}
const groupImpact = { ...impact, conflicts: 2, empty: 1, unresolved: 3 }

async function openGroups() {
  manage()
  await vi.waitFor(() => expect(button('部门与角色规则')).toBeTruthy())
  button('部门与角色规则').click()
  await vi.waitFor(() => expect(button('添加规则')).toBeTruthy())
  expect(String(request.mock.calls[1][0])).toContain('/phone-settings?scope=groups')
  expect(root.querySelector('dialog input[type=tel]')).toBeNull()
}

it.each([
  ['删除规则', 1, 3, '名片范围', 1],
  ['删除规则', 2, 3, '名片范围', 1],
  ['移除此范围', 1, 3, '查看范围', 1],
  ['移除此范围', 2, 3, '查看范围', 1],
  ['移除此范围', 0, 2, '查看范围', 0],
  ['删除规则', 0, 1, '', 0],
  ['清空规则', 0, 3, '', 0],
] as const)('moves focus off %s at index %i of %i after removal', async (label, index, size, field, position) => {
  const groups = Array.from({ length: size }, () => ({
    owner: { kind: 'department', id: deptId },
    viewers: Array.from({ length: size }, () => ({ kind: 'manager', level: 'masked' })),
    other: 'hidden',
  }))
  request.mockResolvedValueOnce(phoneList()).mockResolvedValueOnce(reply({ ...groupSettings, groups }))
  document.body.appendChild(root)
  onTestFinished(() => root.remove())
  await openGroups()
  const container = label === '移除此范围' ? root.querySelectorAll('dialog article')[1] : root.querySelector('dialog')!
  const target = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
    .filter(el => el.textContent?.trim() === label)[index]
  target.focus()
  target.click()
  await nextTick()
  const remaining = container.querySelectorAll(field ? `select[aria-label="${field}"]` : 'article')
  expect(remaining).toHaveLength(field ? size - 1 : 0)
  const expected = field ? remaining[position] : container.querySelector('.groups > .toolbar b')
  expect(document.activeElement === expected).toBe(true)
  expect(request).toHaveBeenCalledTimes(2)
})

it('leaves focus alone when the user moves before the rule list refreshes', async () => {
  const group = { owner: { kind: 'all' }, viewers: [{ kind: 'manager', level: 'hidden' }], other: 'hidden' }
  request.mockResolvedValueOnce(phoneList()).mockResolvedValueOnce(reply({ ...groupSettings, groups: [group] }))
  document.body.appendChild(root)
  onTestFinished(() => root.remove())
  await openGroups()
  const remove = button('删除规则')
  remove.focus()
  remove.click()
  const cancel = button('取消')
  cancel.focus()
  await nextTick()
  expect(document.activeElement === cancel).toBe(true)
  expect(request).toHaveBeenCalledTimes(2)
})

it('keeps the selected scope identity readable for duplicate names after swaps and row removal', async () => {
  const second = groupSettings.departments[1].id
  request.mockResolvedValueOnce(phoneList()).mockResolvedValueOnce(reply({
    ...groupSettings,
    roles: groupSettings.roles.map(role => ({ ...role, name: '质检员' })),
    groups: [{
      owner: { kind: 'department', id: deptId },
      viewers: [{ kind: 'department', id: second, level: 'hidden' }, { kind: 'role', id: 'lead', members: ['a'], level: 'full' }],
      other: 'hidden',
    }],
  }))
  await openGroups()
  function descriptions() {
    return Array.from(root.querySelectorAll('.scope select[aria-describedby]')).map(el => {
      const id = el.getAttribute('aria-describedby')
      const nodes = root.querySelectorAll(`[id="${id}"]`)
      expect(nodes).toHaveLength(1)
      expect(nodes[0].closest('.scope')).toBe(el.closest('.scope'))
      return nodes[0].textContent?.trim()
    })
  }
  expect(descriptions()).toEqual([`制造部（${deptId}）`, `制造部（${second}）`, '质检员（lead）'])
  await select('名片部门', second)
  await select('查看部门', deptId)
  expect(descriptions()).toEqual([`制造部（${second}）`, `制造部（${deptId}）`, '质检员（lead）'])
  button('移除此范围').click()
  await nextTick()
  await select('查看角色', 'quality')
  expect(descriptions()).toEqual([`制造部（${second}）`, '质检员（quality）'])
  await select('查看范围', 'manager')
  expect(descriptions()).toEqual([`制造部（${second}）`])
  expect(root.querySelector('dialog')?.textContent).not.toContain('质检员（quality）')
  expect(request).toHaveBeenCalledTimes(2)
})

it('omits scope identity for missing or unique selections and describes unnamed departments', async () => {
  request.mockResolvedValueOnce(phoneList()).mockResolvedValueOnce(reply({
    ...groupSettings,
    departments: [{ id: deptId, name: null }],
    groups: [{
      owner: { kind: 'department', id: 'gone' },
      viewers: [{ kind: 'role', id: 'lead', members: ['a'], level: 'full' }],
      other: 'hidden',
    }],
  }))
  await openGroups()
  expect(button('预览影响').disabled).toBe(true)
  expect(root.querySelector('.scope [aria-describedby]')).toBeNull()
  await select('名片部门', deptId)
  expect(root.querySelector('.scope-identity')?.textContent?.trim()).toBe(`未填写名称（${deptId}）`)
  expect(button('预览影响').disabled).toBe(false)
  await select('名片范围', 'role')
  expect(root.querySelector('.scope-identity')).toBeNull()
  expect(root.querySelector('.scope [aria-describedby]')).toBeNull()
  expect(button('预览影响').disabled).toBe(true)
})

it('requires explicit role members, previews conflicts and only saves the previewed group rules', async () => {
  request.mockResolvedValueOnce(phoneList()).mockResolvedValueOnce(reply(groupSettings))
    .mockResolvedValueOnce(reply(groupImpact)).mockResolvedValueOnce(reply(groupImpact))
    .mockResolvedValueOnce(reply({ saved: true, version: 6 })).mockResolvedValueOnce(phoneList())
  await openGroups()
  expect(root.querySelector('dialog')?.textContent).toContain('关系失效')
  button('添加规则').click()
  await nextTick()
  expect(button('预览影响').disabled).toBe(true)
  const deptLabels = Array.from(root.querySelectorAll('select[aria-label="名片部门"] option')).map(o => o.textContent)
  expect(new Set(deptLabels).size).toBe(3)
  await select('名片部门', deptId)
  await select('查看范围', 'role')
  await select('查看角色', 'quality')
  const boxes = () => Array.from(root.querySelectorAll<HTMLInputElement>('dialog input[type=checkbox]'))
  expect(boxes().map(box => box.checked)).toEqual([false, false])
  expect(button('预览影响').disabled).toBe(true)
  boxes()[0].checked = true
  boxes()[0].dispatchEvent(new Event('change'))
  await nextTick()
  await select('查看角色', 'lead')
  expect(boxes().map(box => box.checked)).toEqual([false])
  boxes()[0].checked = true
  boxes()[0].dispatchEvent(new Event('change'))
  await select('显示方式', 'full')
  button('添加查看范围').click()
  await nextTick()
  expect(button('预览影响').disabled).toBe(false)
  button('预览影响').click()
  await vi.waitFor(() => expect(button('确认保存')).toBeTruthy())
  const dialog = root.querySelector('dialog')!
  expect(dialog.textContent).toContain('规则冲突 2')
  expect(dialog.textContent).toContain('空交集 1')
  expect(dialog.textContent).toContain('关系不明 3')
  await select('其他人', 'masked')
  expect(button('确认保存')).toBeUndefined()
  button('预览影响').click()
  await vi.waitFor(() => expect(button('确认保存')).toBeTruthy())
  button('确认保存').click()
  await vi.waitFor(() => expect(root.querySelector('dialog')).toBeNull())
  const body = {
    version: 5,
    groups: [{ owner: { kind: 'department', id: deptId }, viewers: [
      { kind: 'role', id: 'lead', members: ['a'], level: 'full' },
      { kind: 'sameDepartment', level: 'hidden' },
    ], other: 'masked' }],
  }
  expect(request.mock.calls.slice(3, 5).map(([, init]) => JSON.parse(String(init?.body))))
    .toEqual([body, { ...body, proof: impact.proof }])
})

it('blocks stale role members, previews clearing multiple groups and discards a stale proof', async () => {
  const group = { owner: { kind: 'role', id: 'lead', members: ['departed'] }, viewers: [{ kind: 'manager', level: 'full' }], other: 'hidden' }
  request.mockResolvedValueOnce(phoneList()).mockResolvedValueOnce(reply({
    ...groupSettings, groups: [group, { ...group, owner: { kind: 'all' } }],
  })).mockResolvedValueOnce(reply(groupImpact)).mockResolvedValueOnce(Response.json({ ok: false }, { status: 409 }))
  await openGroups()
  expect(button('预览影响').disabled).toBe(true)
  expect(root.querySelector('dialog')?.textContent).toContain('成员已失效')
  button('重新勾选').click()
  await nextTick()
  const box = root.querySelector<HTMLInputElement>('dialog input[type="checkbox"]')!
  expect(box.checked).toBe(false)
  expect(button('预览影响').disabled).toBe(true)
  box.checked = true
  box.dispatchEvent(new Event('change'))
  await nextTick()
  expect(button('预览影响').disabled).toBe(false)
  button('清空规则').click()
  await nextTick()
  expect(root.querySelector('dialog')?.textContent).toContain('恢复企业默认')
  button('预览影响').click()
  await vi.waitFor(() => expect(button('确认保存')).toBeTruthy())
  expect(JSON.parse(String(request.mock.calls[2][1]?.body))).toEqual({ version: 5, groups: [] })
  button('确认保存').click()
  await vi.waitFor(() => expect(button('重新读取')).toBeTruthy())
  expect(button('确认保存')).toBeUndefined()
})

it('requires reselecting a returning role member independently in every previously saved scope', async () => {
  const role = { kind: 'role', id: 'lead', members: ['a'] }
  request.mockResolvedValueOnce(phoneList()).mockResolvedValueOnce(reply({
    ...groupSettings,
    roles: [{ id: 'lead', name: '组长', members: [{ id: 'a', name: '甲', needsReview: true }] }],
    groups: [{ owner: role, viewers: [{ ...role, level: 'full' }], other: 'hidden' }],
  }))
  await openGroups()
  const resetButtons = () => Array.from(root.querySelectorAll('button')).filter(b => b.textContent === '重新勾选')
  const boxes = () => root.querySelectorAll<HTMLInputElement>('.checks input')
  expect(resetButtons()).toHaveLength(2)
  expect(button('预览影响').disabled).toBe(true)
  resetButtons()[0].click()
  await nextTick()
  expect(boxes()[0].checked).toBe(false)
  boxes()[0].checked = true
  boxes()[0].dispatchEvent(new Event('change'))
  await nextTick()
  expect(resetButtons()).toHaveLength(1)
  expect(button('预览影响').disabled).toBe(true)
  for (const value of [false, true]) {
    boxes()[1].checked = value
    boxes()[1].dispatchEvent(new Event('change'))
    await nextTick()
  }
  expect(resetButtons()).toHaveLength(0)
  expect(button('预览影响').disabled).toBe(false)
})

it('requires a separate confirmation for each preview that renews role access', async () => {
  document.body.appendChild(root)
  onTestFinished(() => root.remove())
  const group = { owner: { kind: 'all' }, viewers: [{ kind: 'role', id: 'lead', members: ['a'], level: 'full' }], other: 'hidden' }
  const preview = { ...groupImpact, reconfirm: 2 }
  request.mockResolvedValueOnce(phoneList()).mockResolvedValueOnce(reply({ ...groupSettings, groups: [group] }))
    .mockResolvedValueOnce(reply(preview)).mockResolvedValueOnce(reply(preview))
    .mockResolvedValueOnce(reply({ saved: true, version: 6 })).mockResolvedValueOnce(phoneList())
  await openGroups()
  for (const other of ['hidden', 'masked']) {
    await select('其他人', other)
    expect(button('确认保存')).toBeUndefined()
    button('预览影响').click()
    await vi.waitFor(() => expect(button('确认保存')).toBeTruthy())
    expect(root.querySelector('.preview')?.textContent).toContain('有 2 项角色授权需要重新确认')
    expect(document.activeElement).toBe(root.querySelector('.preview h3'))
    const acknowledge = root.querySelector<HTMLInputElement>('.preview input[type="checkbox"]')!
    expect(acknowledge.checked).toBe(false)
    expect(button('确认保存').disabled).toBe(true)
    button('确认保存').click()
    expect(request.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false)
    acknowledge.checked = true
    acknowledge.dispatchEvent(new Event('change'))
    await nextTick()
    expect(button('确认保存').disabled).toBe(false)
  }
  button('确认保存').click()
  await vi.waitFor(() => expect(root.querySelector('dialog')).toBeNull())
  expect(JSON.parse(String(request.mock.calls[4][1]?.body))).toEqual({
    version: 5, groups: [{ ...group, other: 'masked' }], proof: preview.proof,
  })
})

it('focuses the selected email editor and returns to that member even with identical names and phone controls', async () => {
  const items = [member, { ...member, id: 'second', workEmail: 'two@example.test' }]
  request.mockResolvedValueOnce(Response.json({ ok: true, data: {
    items, total: 2, pageSize: 30, departments: [], canPublish: true, canManagePhone: true,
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

it('leaves focus with the user when a directory refresh finishes after cancelling an email edit', async () => {
  let finish!: (response: Response) => void
  request.mockResolvedValueOnce(listed('hidden', true)).mockResolvedValueOnce(listed('hidden'))
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  document.body.appendChild(root)
  onTestFinished(() => root.remove())
  mount()
  await vi.waitFor(() => expect(button('公布工作邮箱')).toBeTruthy())
  button('公布工作邮箱').click()
  await nextTick()
  const { panel, close } = openQuickSearch()
  await vi.waitFor(() => expect(panel.querySelector('li')).not.toBeNull())
  close()
  button('取消').click()
  await nextTick()
  const search = root.querySelector<HTMLInputElement>('.filters input')!
  search.focus()
  finish(listed('masked', true))
  await vi.waitFor(() => expect(button('公布工作邮箱')).toBeTruthy())
  expect(document.activeElement === search).toBe(true)
  expect(request).toHaveBeenCalledTimes(3)
})
