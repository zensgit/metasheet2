import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App } from 'vue'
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
function mount(id = ref('instance-1')) {
  host = document.createElement('div'); document.body.appendChild(host)
  app = createApp({ components: { StockPrepFlowContext }, setup: () => ({ id }), template: '<StockPrepFlowContext :instance-id="id" :is-zh="true" />' })
  app.mount(host)
}
beforeEach(() => { state.read.mockReset(); directory.resolve.mockReset(); directory.ensure.mockReset() })
afterEach(() => { app?.unmount(); host?.remove() })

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
})
