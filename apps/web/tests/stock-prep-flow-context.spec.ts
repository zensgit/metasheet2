import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App } from 'vue'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import StockPrepFlowContext from '../src/views/approval/StockPrepFlowContext.vue'

const state = vi.hoisted(() => ({ read: vi.fn() }))
vi.mock('../src/multitable/api/client', () => ({ multitableClient: { getStockPrepFlowContext: state.read } }))
const directory = vi.hoisted(() => ({ resolve: vi.fn(), ensure: vi.fn() }))
vi.mock('../src/approvals/directoryResolve', () => ({ getResolvedUserName: directory.resolve, ensureUserNamesResolved: directory.ensure }))
const flush = async () => { await Promise.resolve(); await Promise.resolve(); await nextTick() }
const context = (projectNo = 'QA') => ({ batchId: 'batch', sheetId: 'sheet', viewId: 'view', projectNo,
  fields: [{ id: 'name', name: '物料', type: 'string' }], rows: [{ recordId: 'one', values: { name: '选中物料', secret: '不可见字段' } }] })
let app: App
let host: HTMLDivElement
const originalUrl = window.location.href
function mount(id = ref('instance-1')) {
  host = document.createElement('div'); document.body.appendChild(host)
  app = createApp({ components: { StockPrepFlowContext }, setup: () => ({ id }), template: '<StockPrepFlowContext :instance-id="id" :is-zh="true" />' })
  app.mount(host)
}
beforeEach(() => { state.read.mockReset(); directory.resolve.mockReset(); directory.ensure.mockReset() })
afterEach(() => {
  app?.unmount()
  host?.remove()
  localStorage.removeItem('auth_token')
  localStorage.removeItem('tenantId')
  localStorage.removeItem('workspaceId')
  window.history.replaceState(null, '', originalUrl)
})

describe('bound approval material context', () => {
  it('shows only server-authorized fields and no editing affordance', async () => {
    state.read.mockResolvedValue(context()); mount(); await flush()
    expect(host.textContent).toContain('选中物料')
    expect(host.textContent).not.toContain('不可见字段')
    expect(host.querySelectorAll('input,textarea,select,form')).toHaveLength(0)
    expect(state.read).toHaveBeenCalledWith('instance-1', expect.any(AbortSignal))
  })
  it('discards stale responses after changing approval and clears old material values on failure', async () => {
    let resolveOld!: (value: unknown) => void
    state.read.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve })).mockRejectedValueOnce(new Error('denied'))
    const id = ref('old'); mount(id); await flush(); id.value = 'new'; await flush()
    resolveOld(context('old-project')); await flush()
    expect(host.textContent).toContain('无法读取原始物料')
    expect(host.textContent).not.toContain('old-project')
    state.read.mockResolvedValueOnce(context('new-project'))
    host.querySelector('button')!.click(); await flush()
    expect(host.textContent).toContain('new-project')
  })

  it('resolves person fields through the directory and never displays unresolved member IDs', async () => {
    const data = { ...context(),
      fields: [{ id: 'owner', name: '经办人', type: 'person' }, { id: 'created', name: '创建人', type: 'createdBy' }],
      rows: [{ recordId: 'one', values: { owner: ['user-known', 'user-unknown'], created: 'user-creator' } }],
    }
    directory.resolve.mockImplementation((id: string) => id === 'user-known' ? '张工' : null)
    state.read.mockResolvedValue(data); mount(); await flush()
    expect(host.textContent).toContain('张工')
    expect(host.textContent).not.toContain('user-known')
    expect(host.textContent).not.toContain('user-unknown')
    expect(host.textContent).not.toContain('user-creator')
    expect(directory.ensure).toHaveBeenCalledWith(['user-known', 'user-unknown', 'user-creator'])
  })

  it.each(['same tab', 'storage', 'focus'])('withdraws displayed materials on %s session changes until an explicit reread', async (source) => {
    localStorage.setItem('auth_token', 'synthetic-session-a')
    state.read.mockResolvedValueOnce(context('project-A')).mockResolvedValueOnce(context('project-B'))
    mount()
    await flush()
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(host.textContent).toContain('project-A')

    if (source === 'same tab') notifyAuthPrincipalChange()
    localStorage.setItem('auth_token', 'synthetic-session-b')
    if (source !== 'same tab') window.dispatchEvent(new Event(source))
    await flush()
    expect(host.textContent).not.toContain('project-A')
    expect(host.querySelector('table')).toBeNull()
    expect(state.read).toHaveBeenCalledTimes(1)

    host.querySelector('button')!.click()
    await flush()
    expect(host.textContent).toContain('project-B')
    expect(state.read).toHaveBeenCalledTimes(2)
  })

  it('aborts a pending read on switch and ignores its late error while the new session loads', async () => {
    let rejectOld!: (reason: Error) => void
    let resolveNew!: (value: unknown) => void
    state.read.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveNew = resolve }))
    localStorage.setItem('auth_token', 'synthetic-session-a')
    mount()
    const signal = state.read.mock.calls[0][1] as AbortSignal
    localStorage.setItem('auth_token', 'synthetic-session-b')
    window.dispatchEvent(new Event('storage'))
    await flush()
    expect(signal.aborted).toBe(true)
    expect(state.read).toHaveBeenCalledTimes(1)

    host.querySelector('button')!.click()
    rejectOld(new Error('synthetic old failure'))
    await flush()
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(host.textContent).toContain('正在读取原始物料')
    resolveNew(context('project-B'))
    await flush()
    expect(host.textContent).toContain('project-B')
  })

  it.each(['storage', 'focus', 'popstate', 'same tab'])('withdraws materials on a %s scope change with the same token', async source => {
    localStorage.setItem('auth_token', 'synthetic-session-a')
    state.read.mockResolvedValueOnce(context('project-A')).mockResolvedValueOnce(context('project-B'))
    mount()
    await flush()
    expect(host.textContent).toContain('project-A')
    if (source === 'same tab') notifyAuthPrincipalChange()
    if (source === 'popstate') window.history.replaceState(null, '', '?tenantId=tenant-b')
    else localStorage.setItem('workspaceId', 'workspace-b')
    if (source !== 'same tab') window.dispatchEvent(new Event(source))
    await flush()
    expect(host.querySelector('table')).toBeNull()
    expect(state.read).toHaveBeenCalledTimes(1)
    host.querySelector('button')!.click()
    await flush()
    expect(host.textContent).toContain('project-B')
    expect(state.read).toHaveBeenCalledTimes(2)
  })

  it('drops a context from a previous URL tenant without resolving its users', async () => {
    let finish!: (value: unknown) => void
    state.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    mount()
    window.history.replaceState(null, '', '?tenantId=tenant-b')
    finish(context('project-A'))
    await flush()
    expect(host.querySelector('table')).toBeNull()
    expect(host.querySelector('button')).not.toBeNull()
    expect(directory.ensure).not.toHaveBeenCalled()
    expect(state.read).toHaveBeenCalledTimes(1)
  })

  it('withdraws the second account’s materials after a cross-tab switch and a same-tab return', async () => {
    localStorage.setItem('auth_token', 'synthetic-session-a')
    state.read.mockResolvedValueOnce(context('project-A')).mockResolvedValueOnce(context('project-B'))
    mount()
    await flush()
    localStorage.setItem('auth_token', 'synthetic-session-b')
    window.dispatchEvent(new Event('storage'))
    await flush()
    host.querySelector('button')!.click()
    await flush()
    expect(host.textContent).toContain('project-B')

    notifyAuthPrincipalChange()
    localStorage.setItem('auth_token', 'synthetic-session-a')
    await flush()
    expect(host.textContent).not.toContain('project-B')
    expect(host.querySelector('button')).not.toBeNull()
    expect(state.read).toHaveBeenCalledTimes(2)
  })

  it('discards a response arriving before the cross-tab event and offers an explicit reread', async () => {
    let resolveOld!: (value: unknown) => void
    state.read.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve }))
    localStorage.setItem('auth_token', 'synthetic-session-a')
    mount()
    localStorage.setItem('auth_token', 'synthetic-session-b')
    resolveOld(context('project-A'))
    await flush()
    expect(host.textContent).not.toContain('project-A')
    expect(directory.ensure).not.toHaveBeenCalled()
    expect(host.querySelector('button')).not.toBeNull()
    expect(state.read).toHaveBeenCalledTimes(1)
  })
})
