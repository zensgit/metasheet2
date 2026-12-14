import { createApp, nextTick, type App } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import EmployeeDirectoryView from '../src/views/EmployeeDirectoryView.vue'

const member = { id: 'sample', name: '测试成员', position: '质检', department: '装配', workEmail: null }
const card = (canPublish = false) => Response.json({
  ok: true, data: { canPublish, departments: ['装配'], items: [member], total: 1, pageSize: 30 },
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

it('returns to page one when the last member on page two is removed', async () => {
  const page = (items: typeof member[], total: number) => Response.json({
    ok: true, data: { canPublish: false, departments: ['装配'], items, total, pageSize: 1 },
  })
  request.mockResolvedValueOnce(page([member], 2)).mockResolvedValueOnce(page([], 1)).mockResolvedValueOnce(card())
  mount()
  await vi.waitFor(() => expect(root.querySelector('nav')).toBeTruthy())
  root.querySelector<HTMLButtonElement>('nav button:last-child')!.click()
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3))
  const pages = request.mock.calls.map(([url]) => new URL(String(url), window.location.href).searchParams.get('page'))
  expect(pages).toEqual(['1', '2', '1'])
  expect(root.querySelector('nav')).toBeNull()
  expect(root.querySelector('h2')?.textContent).toBe(member.name)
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
