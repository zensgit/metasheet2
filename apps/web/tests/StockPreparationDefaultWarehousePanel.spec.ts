import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h as vnode, nextTick, ref, type App as VueApp, type Component } from 'vue'

const h = vi.hoisted(() => ({
  locale: 'zh-CN' as string,
  permissions: ['stock-prep:admin'] as string[],
  roles: [] as string[],
  apiFetch: vi.fn(),
}))

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({ locale: ref(h.locale), isZh: ref(h.locale === 'zh-CN'), setLocale: vi.fn() }),
}))
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getAccessSnapshot: () => ({ isAdmin: h.roles.includes('admin'), roles: h.roles, permissions: h.permissions }),
  }),
}))
vi.mock('../src/utils/api', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/api')>('../src/utils/api')
  return { ...actual, apiFetch: h.apiFetch }
})

import StockPreparationDefaultWarehousePanel from '../src/components/integration/stockPreparation/StockPreparationDefaultWarehousePanel.vue'

const SCOPE = { tenantId: 'tenant-dw-web-syn', workspaceId: 'workspace-dw-web-syn' }
const URL = '/api/integration/stock-preparation/default-warehouse'
const SCOPED_URL = `${URL}?tenantId=tenant-dw-web-syn&workspaceId=workspace-dw-web-syn`
let apps: Array<{ app: VueApp; host: HTMLElement }> = []

function setting(warehouseCode: string | null = null, version = 0) {
  return { warehouseCode, version, updatedAt: version ? '2026-12-30T01:00:00.000Z' : null }
}
function ok(data: unknown): Response {
  return new Response(JSON.stringify({ ok: true, data }), { status: 200 })
}
function refused(status: number, code: string): Response {
  return new Response(JSON.stringify({ ok: false, error: { code, message: 'synthetic refusal' } }), { status })
}
function serve(getAnswer: () => Response, putAnswer?: () => Response): void {
  h.apiFetch.mockImplementation(async (_url: string, init?: RequestInit) => (init?.method === 'PUT' && putAnswer ? putAnswer() : getAnswer()))
}
function mount(): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(StockPreparationDefaultWarehousePanel as Component, { scope: SCOPE })
  app.mount(host)
  apps.push({ app, host })
  return host
}
function mountReactive(scope: { value: Record<string, string> }): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({ render: () => vnode(StockPreparationDefaultWarehousePanel as Component, { scope: scope.value }) })
  app.mount(host)
  apps.push({ app, host })
  return host
}
async function flush(): Promise<void> {
  for (let turn = 0; turn < 6; turn += 1) {
    await new Promise(done => setTimeout(done, 0))
    await nextTick()
  }
}
function testid(root: ParentNode, id: string): HTMLElement | null {
  return root.querySelector(`[data-testid="${id}"]`)
}
function input(root: ParentNode): HTMLInputElement {
  return testid(root, 'stock-prep-default-warehouse-input') as HTMLInputElement
}
function type(root: ParentNode, value: string): void {
  input(root).value = value
  input(root).dispatchEvent(new Event('input'))
}
function save(root: ParentNode): HTMLButtonElement {
  return testid(root, 'stock-prep-default-warehouse-save') as HTMLButtonElement
}
function requests(): Array<[string, string, unknown]> {
  return h.apiFetch.mock.calls.map(([url, init]) => {
    const request = init as RequestInit | undefined
    return [String(url), request?.method ?? 'GET', request?.body ? JSON.parse(String(request.body)) : null]
  })
}

beforeEach(() => {
  h.locale = 'zh-CN'
  h.permissions = ['stock-prep:admin']
  h.roles = []
  h.apiFetch.mockReset()
})
afterEach(() => {
  for (const { app, host } of apps) { app.unmount(); host.remove() }
  apps = []
  vi.clearAllMocks()
})

describe('StockPreparationDefaultWarehousePanel', () => {
  it('shows the K3-code and unset-row guidance in Chinese and English; empty is shown as unset', async () => {
    serve(() => ok(setting()))
    const host = mount()
    await flush()
    expect(host.textContent).toContain('K3 里的仓库编码，不是仓库名称')
    expect(host.textContent).toContain('没设置时，没有仓库的行会标为待核')
    expect(testid(host, 'stock-prep-default-warehouse-current')!.textContent).toContain('未设置')
    expect(input(host).value).toBe('')
    expect(save(host).disabled).toBe(true)
    expect(host.textContent).not.toContain('版本')
    const get = requests()[0]
    expect(get).toEqual([SCOPED_URL, 'GET', null])
    for (const { app, host: mounted } of apps) { app.unmount(); mounted.remove() }
    apps = []
    h.locale = 'en'
    const english = mount()
    await flush()
    expect(english.textContent).toContain('warehouse code in K3, not the warehouse name')
    expect(english.textContent).toContain('rows without a warehouse are marked for review')
  })

  it('saves a trimmed code with expectedVersion and refreshes the saved value', async () => {
    let current = setting()
    serve(
      () => ok(current),
      () => {
        current = setting('MiXeD-01', 1)
        return ok({ setting: current, written: true })
      },
    )
    const host = mount()
    await flush()
    type(host, '  MiXeD-01  ')
    await flush()
    expect(save(host).disabled).toBe(false)
    save(host).click()
    await flush()
    expect(requests().filter(([, method]) => method === 'PUT')).toEqual([[SCOPED_URL, 'PUT', { expectedVersion: 0, warehouseCode: 'MiXeD-01' }]])
    expect(input(host).value).toBe('MiXeD-01')
    expect(testid(host, 'stock-prep-default-warehouse-result')!.dataset.result).toBe('saved')
    expect(testid(host, 'stock-prep-default-warehouse-result')!.textContent).toContain('已保存')
    expect(requests().filter(([, method]) => method === 'GET')).toHaveLength(1)
  })

  it('a version conflict keeps the draft and shows the latest value from a re-read', async () => {
    serve(
      () => ok(setting('Latest-02', 2)),
      () => refused(409, 'STOCK_PREP_DEFAULT_WAREHOUSE_VERSION_CONFLICT'),
    )
    const host = mount()
    await flush()
    type(host, 'Draft-Input')
    await flush()
    save(host).click()
    await flush()
    expect(input(host).value).toBe('Draft-Input')
    const result = testid(host, 'stock-prep-default-warehouse-result')!
    expect(result.dataset.result).toBe('conflict')
    expect(result.textContent).toContain('版本冲突')
    expect(testid(host, 'stock-prep-default-warehouse-latest')!.textContent).toContain('Latest-02')
    expect(host.textContent).not.toMatch(/版本\s*\d|Version\s*\d/)
  })

  it('read-only callers see the value and an explicit admin-only hint but no save control', async () => {
    h.permissions = ['stock-prep:read']
    serve(() => ok(setting('Read-Only', 3)))
    const host = mount()
    await flush()
    expect(testid(host, 'stock-prep-default-warehouse-current')!.textContent).toContain('Read-Only')
    expect(testid(host, 'stock-prep-default-warehouse-save')).toBeNull()
    expect(testid(host, 'stock-prep-default-warehouse-readonly')!.textContent).toContain('备料管理员')
    expect(input(host).disabled).toBe(true)
  })

  it('a write permission refusal and a generic save failure both have explicit messages', async () => {
    serve(() => ok(setting()), () => refused(403, 'FORBIDDEN'))
    const host = mount()
    await flush()
    type(host, 'Code-A')
    await flush()
    save(host).click()
    await flush()
    expect(testid(host, 'stock-prep-default-warehouse-result')!.dataset.result).toBe('not_permitted')
    expect(testid(host, 'stock-prep-default-warehouse-result')!.textContent).toContain('没有权限')
    serve(() => ok(setting()), () => refused(503, 'STOCK_PREP_DEFAULT_WAREHOUSE_STORE_FAILED'))
    type(host, 'Code-B')
    await flush()
    save(host).click()
    await flush()
    expect(testid(host, 'stock-prep-default-warehouse-result')!.dataset.result).toBe('failed')
    expect(testid(host, 'stock-prep-default-warehouse-result')!.textContent).toContain('保存失败')
  })

  it('clearing an existing value sends an empty string and shows unset after success', async () => {
    let current = setting('Code-A', 4)
    serve(
      () => ok(current),
      () => {
        current = setting(null, 5)
        return ok({ setting: current, written: true })
      },
    )
    const host = mount()
    await flush()
    type(host, '   ')
    await flush()
    save(host).click()
    await flush()
    expect(requests().filter(([, method]) => method === 'PUT')).toEqual([[SCOPED_URL, 'PUT', { expectedVersion: 4, warehouseCode: '' }]])
    expect(input(host).value).toBe('')
    expect(testid(host, 'stock-prep-default-warehouse-current')!.textContent).toContain('未设置')
  })

  it('keeps the conflict and draft when the conflict re-read fails, and offers a working retry', async () => {
    let gets = 0
    h.apiFetch.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return refused(409, 'STOCK_PREP_DEFAULT_WAREHOUSE_VERSION_CONFLICT')
      gets += 1
      if (gets === 1) return ok(setting('Before-01', 1))
      if (gets === 2) return refused(503, 'STOCK_PREP_DEFAULT_WAREHOUSE_STORE_FAILED')
      return ok(setting('Latest-02', 2))
    })
    const host = mount()
    await flush()
    type(host, 'Draft-Input')
    await flush()
    save(host).click()
    await flush()
    expect(input(host).value).toBe('Draft-Input')
    expect(testid(host, 'stock-prep-default-warehouse-result')!.dataset.result).toBe('conflict')
    expect(testid(host, 'stock-prep-default-warehouse-result')!.textContent).toContain('版本冲突')
    expect(testid(host, 'stock-prep-default-warehouse-read-error')).not.toBeNull()
    const retry = testid(host, 'stock-prep-default-warehouse-retry') as HTMLButtonElement
    expect(retry).not.toBeNull()
    retry.click()
    await flush()
    expect(input(host).value).toBe('Draft-Input')
    expect(testid(host, 'stock-prep-default-warehouse-result')!.dataset.result).toBe('conflict')
    expect(testid(host, 'stock-prep-default-warehouse-latest')!.textContent).toContain('Latest-02')
  })

  it('keeps the draft on retry when a later save fails for another reason', async () => {
    let gets = 0
    let puts = 0
    h.apiFetch.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        puts += 1
        return puts === 1 ? refused(409, 'STOCK_PREP_DEFAULT_WAREHOUSE_VERSION_CONFLICT') : refused(503, 'STOCK_PREP_DEFAULT_WAREHOUSE_STORE_FAILED')
      }
      gets += 1
      if (gets === 1) return ok(setting('Before-01', 1))
      return gets === 2 ? refused(503, 'STOCK_PREP_DEFAULT_WAREHOUSE_STORE_FAILED') : ok(setting('Latest-02', 2))
    })
    const host = mount()
    await flush()
    type(host, 'Draft-Input')
    await flush()
    for (let i = 0; i < 2; i += 1) { save(host).click(); await flush() }
    expect(testid(host, 'stock-prep-default-warehouse-result')!.dataset.result).toBe('failed')
    ;(testid(host, 'stock-prep-default-warehouse-retry') as HTMLButtonElement).click()
    await flush()
    expect(input(host).value).toBe('Draft-Input')
    expect(testid(host, 'stock-prep-default-warehouse-current')!.textContent).toContain('Latest-02')
  })

  it('drops the saved message once the value is edited again', async () => {
    serve(() => ok(setting()), () => ok({ setting: setting('Code-A', 1), written: true }))
    const host = mount()
    await flush()
    type(host, 'Code-A')
    await flush()
    save(host).click()
    await flush()
    expect(testid(host, 'stock-prep-default-warehouse-result')!.dataset.result).toBe('saved')
    type(host, 'Code-B')
    await flush()
    expect(testid(host, 'stock-prep-default-warehouse-result')).toBeNull()
  })

  it('offers retry after the initial read fails', async () => {
    let failed = true
    serve(() => {
      if (failed) { failed = false; return refused(503, 'STOCK_PREP_DEFAULT_WAREHOUSE_STORE_FAILED') }
      return ok(setting('Recovered-01', 1))
    })
    const host = mount()
    await flush()
    expect(testid(host, 'stock-prep-default-warehouse-read-error')).not.toBeNull()
    ;(testid(host, 'stock-prep-default-warehouse-retry') as HTMLButtonElement).click()
    await flush()
    expect(testid(host, 'stock-prep-default-warehouse-current')!.textContent).toContain('Recovered-01')
  })

  it('ignores a save that finishes after the organization changes and is not left busy', async () => {
    const scope = ref({ tenantId: 'tenant-a-syn', workspaceId: 'workspace-a-syn' })
    let finishSave: (response: Response) => void = () => {}
    h.apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return new Promise<Response>((resolve) => { finishSave = resolve })
      return ok(url.includes('tenant-a-syn') ? setting('Tenant-A', 1) : setting('Tenant-B', 4))
    })
    const host = mountReactive(scope)
    await flush()
    type(host, 'Draft-A')
    await flush()
    save(host).click()
    await flush()
    scope.value = { tenantId: 'tenant-b-syn', workspaceId: 'workspace-b-syn' }
    await flush()
    expect(input(host).value).toBe('Tenant-B')
    finishSave(ok({ setting: setting('Saved-A', 2), written: true }))
    await flush()
    expect(input(host).value).toBe('Tenant-B')
    expect(testid(host, 'stock-prep-default-warehouse-current')!.textContent).toContain('Tenant-B')
    expect(testid(host, 'stock-prep-default-warehouse-result')).toBeNull()
    expect(save(host).disabled).toBe(true)
    expect(save(host).textContent).not.toContain('保存中')
  })

  it('ignores a read that finishes after the organization changes', async () => {
    const scope = ref({ tenantId: 'tenant-a-syn', workspaceId: 'workspace-a-syn' })
    let finishA: (response: Response) => void = () => {}
    h.apiFetch.mockImplementation(async (url: string) => {
      if (url.includes('tenant-a-syn')) return new Promise<Response>((resolve) => { finishA = resolve })
      return ok(setting('Tenant-B', 4))
    })
    const host = mountReactive(scope)
    await flush()
    scope.value = { tenantId: 'tenant-b-syn', workspaceId: 'workspace-b-syn' }
    await flush()
    expect(testid(host, 'stock-prep-default-warehouse-current')!.textContent).toContain('Tenant-B')
    finishA(ok(setting('Tenant-A', 1)))
    await flush()
    expect(testid(host, 'stock-prep-default-warehouse-current')!.textContent).toContain('Tenant-B')
    expect(testid(host, 'stock-prep-default-warehouse-current')!.textContent).not.toContain('Tenant-A')
  })

  it('explains over-long and control-character input instead of asking for a later retry', async () => {
    for (const value of ['x'.repeat(65), 'A\nB']) {
      serve(() => ok(setting()), () => refused(400, 'STOCK_PREP_DEFAULT_WAREHOUSE_INVALID'))
      const host = mount()
      await flush()
      type(host, value)
      await flush()
      save(host).click()
      await flush()
      expect(testid(host, 'stock-prep-default-warehouse-result')!.dataset.result).toBe('invalid')
      expect(testid(host, 'stock-prep-default-warehouse-result')!.textContent).toContain('编码最长 64 个字符，且不能含控制字符')
      expect(testid(host, 'stock-prep-default-warehouse-result')!.textContent).not.toContain('稍后重试')
      for (const { app, host: mounted } of apps) { app.unmount(); mounted.remove() }
      apps = []
      h.apiFetch.mockReset()
    }
  })
})
