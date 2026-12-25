import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, type App } from 'vue'
import TodoCenterView from '../src/todo/views/TodoCenterView.vue'

const { read, request } = vi.hoisted(() => ({ read: vi.fn(), request: vi.fn() }))
vi.mock('../src/todo/api', async importOriginal => ({
  ...await importOriginal<typeof import('../src/todo/api')>(),
  getTodoItems: read,
}))
vi.mock('../src/utils/api', () => ({ apiFetch: request }))
vi.mock('../src/todo/useTodoCountsRealtime', () => ({ useTodoCountsRealtime: () => ({}) }))
vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ isZh: ref(true) }) }))

const item = {
  id: 'a', href: '/approvals/a', source: 'approval', title: '申请', updatedAt: '2026-11-05T05:00:00Z',
  actionable: true, workflowKey: 'approval-product-template',
}
const expected = { version: 0, entryEpoch: 1, assignmentId: 'seat', nodeKey: 'review', definitionId: 'published' }
const preview = { title: '复核申请', expected, commentRequired: 'reject_only' }
const reply = (data: unknown, status = 200) => ({ status, ok: status === 200, json: async () => data })
const submitted = vi.fn()
const root = document.createElement('div')
let app: App
let page: { refresh(): Promise<void> }
let transport: () => Promise<unknown>

async function flushUi() {
  await new Promise(resolve => setTimeout(resolve, 0))
  await nextTick()
}
function button(name: string) {
  return root.querySelector<HTMLButtonElement>(`[data-testid="todo-approval-${name}"]`)!
}
async function fill(value: string) {
  const input = root.querySelector('textarea')!
  input.value = value
  input.dispatchEvent(new Event('input'))
  await flushUi()
}
async function mount() {
  app = createApp(TodoCenterView)
  app.component('RouterLink', defineComponent({
    props: { to: { type: String, required: true } },
    setup(props, { slots }) { return () => h('a', { href: props.to }, slots.default?.()) },
  }))
  page = app.mount(root) as unknown as typeof page
  await flushUi()
}
async function refreshWith(result: unknown) {
  read.mockResolvedValueOnce(result)
  await page.refresh()
  await flushUi()
}

async function mountApproval(mode: string) {
  request.mockResolvedValueOnce(reply({ ...preview, commentRequired: mode }))
  await mount()
  expect(request).not.toHaveBeenCalled()
  button('open').click()
  await flushUi()
  expect(request.mock.calls[0][0]).toBe('/api/approvals/a/inbox-decision')
  expect(root.textContent).toContain(preview.title)
  read.mockClear()
  return { button, fill, submitted, refresh: read, root }
}

beforeEach(() => {
  localStorage.setItem('auth_token', 'session-one')
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false },
  })
  document.body.appendChild(root)
  submitted.mockReset()
  transport = async () => reply({ ok: true })
  read.mockReset().mockResolvedValue({ items: [item], sources: { approval: 'ok' } })
  request.mockReset().mockImplementation(async (path, options) => {
    options.assertSession()
    if (options.method !== 'POST') return reply(preview)
    submitted(path, JSON.parse(options.body))
    return transport()
  })
})

afterEach(() => {
  app?.unmount()
  root.remove()
  localStorage.removeItem('auth_token')
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal')
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close')
})

describe('inbox decisions', () => {
  it.each([
    ['never', 'approve', false],
    ['never', 'reject', false],
    ['reject_only', 'approve', false],
    ['reject_only', 'reject', true],
    ['always', 'approve', true],
    ['always', 'reject', true],
  ] as const)('%s / %s：空白禁用=%s，填写后双击仅提交并刷新一次', async (mode, action, disabled) => {
    const { button, fill, submitted, refresh } = await mountApproval(mode)
    button(action).click()
    await flushUi()
    await fill('   ')
    expect(button('submit').disabled).toBe(disabled)
    await fill('处理意见')
    button('submit').click()
    button('submit').click()
    await flushUi()
    expect(submitted).toHaveBeenCalledTimes(1)
    expect(submitted).toHaveBeenCalledWith('/api/approvals/a/inbox-decision', { action, comment: '处理意见', expected })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('驳回显示明确终止警告，取消不提交也不刷新', async () => {
    const { button, submitted, refresh, root } = await mountApproval('reject_only')
    button('reject').click()
    await flushUi()
    expect(root.textContent).toMatch(/结束整张申请/)
    button('cancel').click()
    await flushUi()
    expect(submitted).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it.each([
    { actionable: false }, { actionable: undefined }, { workflowKey: 'approval.cancel-round' },
    { href: '/approvals/b' }, { workflowKey: 'external' }, { source: 'task' },
  ])('keeps the detail link alone for %j', async delta => {
    const row = { ...item, ...delta }
    read.mockResolvedValue({ items: [row], sources: { [row.source]: 'ok' } })
    await mount()
    expect(root.querySelector('a')?.getAttribute('href')).toBe(row.href)
    expect(button('open')).toBeNull()
    expect(request).not.toHaveBeenCalled()
  })

  it('sends a batch approval straight to its details page', async () => {
    read.mockResolvedValue({ items: [{ ...item, detailsOnly: true }], sources: { approval: 'ok' } })
    await mount()
    expect(button('open')).toBeNull()
    expect(button('review').getAttribute('href')).toBe('/approvals/a')
    expect(button('review').textContent).toBe('查看并审批')
    expect(request).not.toHaveBeenCalled()
  })

  it.each([
    [{ actionable: false }], [{ workflowKey: 'approval.cancel-round' }], [{ href: '/approvals/b' }],
  ])('offers no review entry on a batch approval the viewer cannot decide: %j', async delta => {
    read.mockResolvedValue({ items: [{ ...item, detailsOnly: true, ...delta }], sources: { approval: 'ok' } })
    await mount()
    expect(button('open')).toBeNull()
    expect(button('review')).toBeNull()
  })

  it('links to the details when a quick approval is refused, and only then', async () => {
    request.mockResolvedValueOnce(reply({}, 404))
    await mount()
    button('open').click()
    await flushUi()
    expect(button('details').getAttribute('href')).toBe('/approvals/a')
    button('cancel').click()
    await flushUi()
    button('open').click()
    await flushUi()
    expect(root.textContent).toContain(preview.title)
    expect(button('details')).toBeNull()
  })

  it.each([[409, true], [503, true], [200, false]] as const)('after a submit answered %s, details link shown: %s', async (status, shown) => {
    const { button, fill } = await mountApproval('never')
    transport = async () => reply({ ok: true }, status)
    button('approve').click()
    await fill('')
    button('submit').click()
    await flushUi()
    expect(button('notice')).not.toBeNull()
    expect(!!button('details')).toBe(shown)
  })

  it.each([
    reply({}, 404), reply({ ...preview, commentRequired: 'sometimes' }),
    reply({ ...preview, expected: { ...expected, entryEpoch: 0 } }),
  ])('preserves a detail-only path on an unsupported preview', async response => {
    request.mockResolvedValueOnce(response)
    await mount()
    button('open').click()
    await flushUi()
    expect(button('approve')).toBeNull()
    expect(root.textContent).toContain('打开详情')
    expect(root.querySelector('a')?.getAttribute('href')).toBe(item.href)
  })

  it.each(['conflict', 'offline', 'incomplete'])('refreshes once and retires the form on %s', async kind => {
    await mountApproval('never')
    transport = async () => {
      if (kind === 'offline') throw new Error('network')
      return reply({}, kind === 'conflict' ? 409 : 200)
    }
    button('approve').click()
    await flushUi()
    button('submit').click()
    await flushUi()
    expect(read).toHaveBeenCalledTimes(1)
    expect(button('submit')).toBeNull()
    expect(submitted).toHaveBeenCalledTimes(1)
    expect(root.textContent).toContain(kind === 'conflict' ? '已变化' : '结果尚未确认')
  })

  it.each([
    ['missing source', { items: [item], sources: {} }],
    ['unavailable', { items: [item], sources: { approval: 'unavailable' } }],
    ['removed row', { items: [], sources: { approval: 'ok' } }],
    ['failed read', null],
    ['read-only', { items: [{ ...item, actionable: false }], sources: { approval: 'ok' } }],
    ['other approval', { items: [{ ...item, id: 'b', href: '/approvals/b' }], sources: { approval: 'ok' } }],
    ['href mismatch', { items: [{ ...item, href: '/approvals/b' }], sources: { approval: 'ok' } }],
  ] as const)('retires the preview after a refresh with %s', async (_name, result) => {
    await mountApproval('never')
    button('approve').click()
    await fill('draft')
    await refreshWith(result)
    expect(root.querySelector('dialog')?.open).toBe(false)
    expect(root.textContent).not.toContain(preview.title)
    expect(root.querySelector('textarea')).toBeNull()
    await refreshWith({ items: [item], sources: { approval: 'ok' } })
    expect(button('submit')).toBeNull()
    button('open').click()
    await flushUi()
    expect(button('submit').disabled).toBe(true)
    expect(root.querySelector('textarea')?.value).toBe('')
    expect(submitted).not.toHaveBeenCalled()
  })

  it('preserves a valid preview during a task outage', async () => {
    await mountApproval('never')
    button('approve').click()
    await fill('draft')
    await refreshWith({ items: [item], sources: { approval: 'ok', task: 'unavailable' } })
    expect(button('submit').disabled).toBe(false)
    expect(root.querySelector('textarea')?.value).toBe('draft')
  })

  it('ignores a late preview even if the same approval returns', async () => {
    let finish!: (data: unknown) => void
    request.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    await mount()
    button('open').click()
    await refreshWith({ items: [], sources: {} })
    await refreshWith({ items: [item], sources: { approval: 'ok' } })
    finish(reply(preview))
    await flushUi()
    expect(root.querySelector('dialog')?.open).toBe(false)
    expect(root.textContent).not.toContain(preview.title)
    expect(submitted).not.toHaveBeenCalled()
  })

  it('hides a removed approval during submit and still reports its one outcome', async () => {
    let finish!: (data: unknown) => void
    await mountApproval('never')
    transport = () => new Promise(resolve => { finish = resolve })
    button('approve').click()
    await fill('draft')
    button('submit').click()
    await refreshWith({ items: [], sources: { approval: 'ok' } })
    expect(root.textContent).not.toContain(preview.title)
    expect(root.querySelector('textarea')).toBeNull()
    expect(button('submit')).toBeNull()
    read.mockResolvedValue({ items: [], sources: { approval: 'ok' } })
    finish(reply({ ok: true }))
    await flushUi()
    expect(read).toHaveBeenCalledTimes(2)
    expect(submitted).toHaveBeenCalledTimes(1)
    expect(root.textContent).toContain('已提交')
  })

  it('does not exchange an old preview for a new principal before the storage event', async () => {
    await mountApproval('never')
    button('approve').click()
    await flushUi()
    localStorage.setItem('auth_token', 'session-two')
    button('submit').click()
    await flushUi()
    expect(submitted).not.toHaveBeenCalled()
    expect(root.textContent).not.toContain(preview.title)
  })

  it('ignores an older preview after permission refresh and reopening', async () => {
    let finish!: (data: unknown) => void
    request.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    await mount()
    button('open').click()
    window.dispatchEvent(new StorageEvent('storage', { key: 'user_permissions' }))
    await flushUi()
    button('open').click()
    await flushUi()
    finish(reply({ ...preview, title: '旧预览' }))
    await flushUi()
    expect(root.textContent).toContain(preview.title)
    expect(root.textContent).not.toContain('旧预览')
  })

  it('does not refresh or show the old outcome in another session', async () => {
    let finish!: (data: unknown) => void
    await mountApproval('never')
    transport = () => new Promise(resolve => { finish = resolve })
    button('approve').click()
    await flushUi()
    button('submit').click()
    await flushUi()
    expect(submitted).toHaveBeenCalledTimes(1)
    localStorage.setItem('auth_token', 'session-two')
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    await flushUi()
    expect(read).toHaveBeenCalledTimes(1)
    finish(reply({ ok: true }))
    await flushUi()
    expect(read).toHaveBeenCalledTimes(1)
    expect(root.textContent).not.toContain('已提交')
    expect(root.textContent).not.toContain(preview.title)
  })
})
