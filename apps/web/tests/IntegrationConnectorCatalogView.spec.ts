import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, nextTick, type App as VueApp } from 'vue'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import { useLocale } from '../src/composables/useLocale'

const apiFetchMock = vi.fn()

vi.mock('../src/utils/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  apiGet: vi.fn(),
}))

vi.mock('../src/components/integration/IntegrationConnectorWizard.vue', () => ({
  default: defineComponent({
    name: 'IntegrationConnectorWizard',
    props: ['open', 'initialKind'],
    emits: ['close', 'persisted', 'saved'],
    template: '<div v-if="open" data-testid="connector-wizard-stub" :data-kind="initialKind ?? \'\'"><button data-testid="connector-wizard-stub-close" @click="$emit(\'close\')">close</button><button data-testid="connector-wizard-stub-persisted" @click="$emit(\'persisted\')">persisted</button></div>',
  }),
}))

import IntegrationConnectorCatalogView from '../src/views/IntegrationConnectorCatalogView.vue'

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

function errorResponse(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ ok: false, error: { code, message } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

async function flushUi(cycles = 8): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await nextTick()
  }
}

function bilingual(zh: string, en: string) {
  return { zh, en }
}

function hubSystem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sys_1',
    name: 'PLM 只读桥',
    kind: 'data-source:sql-readonly',
    kindLabel: bilingual('只读数据库桥接', 'Read-only database bridge'),
    kindRegistered: true,
    role: 'source',
    status: 'active',
    lastTestedAt: '2026-08-30T02:00:00.000Z',
    hasLastError: false,
    connection: {
      model: 'data-source',
      bound: true,
      dataSourceId: 'ds_plm',
      resolved: true,
      name: 'PLM 生产库(只读)',
      type: 'sqlserver',
      status: 'connected',
      unresolvedReason: null,
    },
    writeCapability: {
      reads: 'real',
      writes: 'none',
      fenced: false,
      notice: bilingual('只读', 'Read-only'),
    },
    consumers: [],
    technical: {
      systemId: 'sys_1',
      kind: 'data-source:sql-readonly',
      role: 'source',
      status: 'active',
      dataSourceId: 'ds_plm',
      workspaceId: null,
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-30T02:00:00.000Z',
    },
    ...overrides,
  }
}

function overviewPayload(systems: unknown[]) {
  return { systemCount: systems.length, systems, dataSourceDirectory: { available: true } }
}

function approvedConfig(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cfg_1',
    systemId: 'sys_1',
    object: '物料',
    mode: 'snapshot',
    version: 1,
    status: 'approved',
    contentKey: 'secret-content-key',
    createdBy: 'consultant',
    updatedAt: '2026-08-30T02:00:00.000Z',
    ...overrides,
  }
}

function defaultFetch(options: {
  systems?: unknown[]
  configs?: unknown[]
  configsFail?: boolean
} = {}) {
  const systems = options.systems ?? [hubSystem()]
  const configs = options.configs ?? [approvedConfig()]
  apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (String(url).startsWith('/api/integration/hub/overview')) {
      return jsonResponse(overviewPayload(systems))
    }
    if (String(url).startsWith('/api/integration/read-source-configs')) {
      if (options.configsFail) return errorResponse(500, 'READ_SOURCE_REQUEST_FAILED', 'failed')
      return jsonResponse(configs)
    }
    if (String(url).includes('/api/integration/external-systems/') && String(url).includes('/test')) {
      expect(init?.method).toBe('POST')
      return jsonResponse({ ok: true, connected: true })
    }
    throw new Error(`unexpected URL ${url}`)
  })
}

describe('IntegrationConnectorCatalogView', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null
  let router: Router | null = null

  beforeEach(() => {
    apiFetchMock.mockReset()
    if (typeof localStorage?.clear === 'function') localStorage.clear()
    useLocale().setLocale('zh-CN')
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    router = null
  })

  async function mount(path = '/integrations/workbench'): Promise<HTMLDivElement> {
    container = document.createElement('div')
    document.body.appendChild(container)
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/integrations/workbench', component: IntegrationConnectorCatalogView },
        { path: '/integrations/workbench/advanced', component: { template: '<div />' } },
        { path: '/help/integration', component: { template: '<div />' } },
        { path: '/plm', component: { template: '<div />' } },
        { path: '/stock-prep', component: { template: '<div />' } },
      ],
    })
    await router.push(path)
    await router.isReady()
    app = createApp(IntegrationConnectorCatalogView)
    app.use(router)
    app.mount(container)
    await flushUi()
    return container
  }

  it('renders cards from hub overview', async () => {
    defaultFetch()
    const root = await mount()
    expect(root.querySelector('[data-testid="connector-catalog"]')).toBeTruthy()
    expect(root.querySelector('[data-testid="connector-catalog-cards"]')).toBeTruthy()
    expect(root.querySelector('[data-testid="connector-card-sys_1"]')).toBeTruthy()
    expect(root.textContent).toContain('PLM 只读桥')
    expect(root.textContent).toContain('可用')
  })

  it('renders the empty state when no systems are connected', async () => {
    defaultFetch({ systems: [], configs: [] })
    const root = await mount()
    expect(root.querySelector('[data-testid="connector-catalog-empty"]')?.textContent)
      .toContain('尚未连接任何系统。点「新增连接」开始。')
    expect(root.querySelector('[data-testid="connector-catalog-cards"]')).toBeNull()
  })

  it('shows kindLabel and hides the raw kind', async () => {
    defaultFetch()
    const root = await mount()
    const rendered = root.textContent ?? ''
    expect(rendered).toContain('只读数据库桥接')
    expect(rendered).not.toContain('data-source:sql-readonly')
  })

  it('test button calls POST /api/integration/external-systems/:id/test', async () => {
    defaultFetch()
    const root = await mount()
    ;(root.querySelector('[data-testid="connector-card-test-sys_1"]') as HTMLElement).click()
    await flushUi()
    const testCall = apiFetchMock.mock.calls.find((call) => String(call[0]).includes('/api/integration/external-systems/sys_1/test'))
    expect(testCall).toBeTruthy()
    expect((testCall?.[1] as RequestInit | undefined)?.method).toBe('POST')
    expect(root.textContent).toContain('连接可用')
  })

  it('does not say the connection succeeded when the test result is not ok', async () => {
    defaultFetch()
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).startsWith('/api/integration/hub/overview')) {
        return jsonResponse(overviewPayload([hubSystem({ status: 'error', hasLastError: true })]))
      }
      if (String(url).startsWith('/api/integration/read-source-configs')) {
        return jsonResponse([approvedConfig()])
      }
      if (String(url).includes('/api/integration/external-systems/') && String(url).includes('/test')) {
        expect(init?.method).toBe('POST')
        return jsonResponse({ ok: false, code: 'FETCH_FAILED', message: 'dial tcp 10.0.0.8' })
      }
      throw new Error(`unexpected URL ${url}`)
    })
    const root = await mount()
    ;(root.querySelector('[data-testid="connector-card-test-sys_1"]') as HTMLElement).click()
    await flushUi()
    expect(root.textContent).toContain('连接测试未通过')
    expect(root.textContent).not.toContain('连接可用')
    expect(root.textContent).not.toContain('10.0.0.8')
  })

  it('reloads connected systems when the wizard reports a saved system or closes', async () => {
    let overviewCalls = 0
    apiFetchMock.mockImplementation(async (url: string) => {
      if (String(url).startsWith('/api/integration/hub/overview')) {
        overviewCalls += 1
        const systems = overviewCalls === 1
          ? []
          : [hubSystem({ id: 'sys_http_1', name: 'Wizard Validate HTTP', kind: 'http', kindLabel: bilingual('通用 HTTP 接口', 'Generic HTTP endpoint') })]
        return jsonResponse(overviewPayload(systems))
      }
      if (String(url).startsWith('/api/integration/read-source-configs')) {
        return jsonResponse([])
      }
      throw new Error(`unexpected URL ${url}`)
    })
    const root = await mount()
    expect(root.querySelector('[data-testid="connector-catalog-empty"]')).toBeTruthy()
    ;(root.querySelector('[data-testid="connector-catalog-add"]') as HTMLElement).click()
    await flushUi(2)
    ;(root.querySelector('[data-testid="connector-wizard-stub-persisted"]') as HTMLElement).click()
    await flushUi()
    expect(root.querySelector('[data-testid="connector-card-sys_http_1"]')).toBeTruthy()
    expect(root.textContent).toContain('Wizard Validate HTTP')
    ;(root.querySelector('[data-testid="connector-wizard-stub-close"]') as HTMLElement).click()
    await flushUi()
    expect(overviewCalls).toBeGreaterThanOrEqual(3)
  })

  it('lists approved operations by object and mode', async () => {
    defaultFetch({
      configs: [
        approvedConfig(),
        approvedConfig({ id: 'cfg_draft', object: '草稿对象', status: 'draft', mode: 'list_page' }),
      ],
    })
    const root = await mount()
    const ops = root.querySelector('[data-testid="connector-card-ops-sys_1"]')?.textContent ?? ''
    expect(ops).toContain('读取 物料（snapshot）')
    expect(ops).not.toContain('草稿对象')
    expect(ops).not.toContain('secret-content-key')
    expect(ops).not.toContain('sys_1')
  })

  it('points the advanced link at /integrations/workbench/advanced', async () => {
    defaultFetch()
    const root = await mount()
    const link = root.querySelector('[data-testid="connector-catalog-advanced"]') as HTMLAnchorElement | null
    expect(link?.getAttribute('href')).toBe('/integrations/workbench/advanced')
  })

  it('opens the wizard when ?connect=sql is present', async () => {
    defaultFetch({ systems: [], configs: [] })
    const root = await mount('/integrations/workbench?connect=sql')
    const stub = root.querySelector('[data-testid="connector-wizard-stub"]')
    expect(stub).toBeTruthy()
    expect(stub?.getAttribute('data-kind')).toBe('sql')
    ;(root.querySelector('[data-testid="connector-wizard-stub-close"]') as HTMLElement).click()
    await flushUi(4)
    expect(router?.currentRoute.value.query.connect).toBeUndefined()
    expect(root.querySelector('[data-testid="connector-wizard-stub"]')).toBeNull()
  })

  it('opens the kind picker from Add connection', async () => {
    defaultFetch({ systems: [], configs: [] })
    const root = await mount()
    expect(root.querySelector('[data-testid="connector-wizard-stub"]')).toBeNull()
    ;(root.querySelector('[data-testid="connector-catalog-add"]') as HTMLElement).click()
    await flushUi(2)
    const stub = root.querySelector('[data-testid="connector-wizard-stub"]')
    expect(stub).toBeTruthy()
    expect(stub?.getAttribute('data-kind')).toBe('')
  })

  it('still shows cards when approved operations fail to load', async () => {
    defaultFetch({ configsFail: true })
    const root = await mount()
    expect(root.querySelector('[data-testid="connector-card-sys_1"]')).toBeTruthy()
    expect(root.querySelector('[data-testid="connector-card-ops-sys_1"]')?.textContent?.trim()).toBe('')
  })

  it('disables an active connection without sending config', async () => {
    let overviewCalls = 0
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).startsWith('/api/integration/hub/overview')) {
        overviewCalls += 1
        return jsonResponse(overviewPayload([
          hubSystem({ status: overviewCalls === 1 ? 'active' : 'inactive' }),
        ]))
      }
      if (String(url).startsWith('/api/integration/read-source-configs')) {
        return jsonResponse([approvedConfig()])
      }
      if (url === '/api/integration/external-systems' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        expect(body).toMatchObject({
          id: 'sys_1',
          name: 'PLM 只读桥',
          kind: 'data-source:sql-readonly',
          role: 'source',
          status: 'inactive',
        })
        expect(body).not.toHaveProperty('config')
        expect(body).not.toHaveProperty('credentials')
        return jsonResponse({ id: 'sys_1', status: 'inactive' })
      }
      throw new Error(`unexpected URL ${url}`)
    })
    const root = await mount()
    ;(root.querySelector('[data-testid="connector-card-disable-sys_1"]') as HTMLElement).click()
    await flushUi()
    expect(root.textContent).toContain('已停用')
    expect(root.querySelector('[data-testid="connector-card-enable-sys_1"]')).toBeTruthy()
    expect(root.textContent).not.toContain('data-source:sql-readonly')
  })

  it('enables an inactive connection', async () => {
    let overviewCalls = 0
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).startsWith('/api/integration/hub/overview')) {
        overviewCalls += 1
        return jsonResponse(overviewPayload([
          hubSystem({ status: overviewCalls === 1 ? 'inactive' : 'active' }),
        ]))
      }
      if (String(url).startsWith('/api/integration/read-source-configs')) {
        return jsonResponse([])
      }
      if (url === '/api/integration/external-systems' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { status?: string }
        expect(body.status).toBe('active')
        return jsonResponse({ id: 'sys_1', status: 'active' })
      }
      throw new Error(`unexpected URL ${url}`)
    })
    const root = await mount()
    expect(root.textContent).toContain('已停用')
    ;(root.querySelector('[data-testid="connector-card-enable-sys_1"]') as HTMLElement).click()
    await flushUi()
    expect(root.textContent).toContain('可用')
    expect(root.querySelector('[data-testid="connector-card-disable-sys_1"]')).toBeTruthy()
  })

  it('deletes a connection after confirm and keeps the card when delete is refused as in use', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    let overviewCalls = 0
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).startsWith('/api/integration/hub/overview')) {
        overviewCalls += 1
        const systems = overviewCalls === 1 ? [hubSystem()] : []
        return jsonResponse(overviewPayload(systems))
      }
      if (String(url).startsWith('/api/integration/read-source-configs')) {
        return jsonResponse([])
      }
      if (String(url).includes('/api/integration/external-systems/sys_1') && init?.method === 'DELETE') {
        return jsonResponse({ deleted: true, system: { id: 'sys_1' } })
      }
      throw new Error(`unexpected URL ${url}`)
    })
    const root = await mount()
    ;(root.querySelector('[data-testid="connector-card-delete-sys_1"]') as HTMLElement).click()
    await flushUi()
    expect(confirmSpy).toHaveBeenCalled()
    expect(root.querySelector('[data-testid="connector-catalog-empty"]')).toBeTruthy()
    confirmSpy.mockRestore()
  })

  it('keeps the card and asks to clear references when delete returns 409', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).startsWith('/api/integration/hub/overview')) {
        return jsonResponse(overviewPayload([hubSystem()]))
      }
      if (String(url).startsWith('/api/integration/read-source-configs')) {
        return jsonResponse([])
      }
      if (String(url).includes('/api/integration/external-systems/sys_1') && init?.method === 'DELETE') {
        return errorResponse(409, 'ExternalSystemConflictError', 'external system is used by pipelines')
      }
      throw new Error(`unexpected URL ${url}`)
    })
    const root = await mount()
    ;(root.querySelector('[data-testid="connector-card-delete-sys_1"]') as HTMLElement).click()
    await flushUi()
    expect(root.querySelector('[data-testid="connector-card-sys_1"]')).toBeTruthy()
    expect(root.textContent).toContain('这个连接仍被使用，请先在实施设置里解除引用。')
    expect(root.textContent).not.toContain('external system is used by pipelines')
    confirmSpy.mockRestore()
  })

  it('does not delete when the confirm dialog is cancelled', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    defaultFetch()
    const root = await mount()
    ;(root.querySelector('[data-testid="connector-card-delete-sys_1"]') as HTMLElement).click()
    await flushUi()
    const deleteCall = apiFetchMock.mock.calls.find((call) => (call[1] as RequestInit | undefined)?.method === 'DELETE')
    expect(deleteCall).toBeUndefined()
    expect(root.querySelector('[data-testid="connector-card-sys_1"]')).toBeTruthy()
    confirmSpy.mockRestore()
  })

  it('SENTINEL: extra host/password/connection fields and forbidden phrases never render', async () => {
    const secrets = {
      connectionString: 'Server=10.20.30.40,1433;Database=PLMDB;User Id=svc_plm;Password=hunter2;',
      host: '10.20.30.40',
      password: 'hunter2',
    }
    defaultFetch({
      systems: [{
        ...hubSystem({ hasLastError: true }),
        config: secrets,
        lastError: 'connect ECONNREFUSED sqlserver://svc_plm@10.20.30.40:1433/PLMDB',
        credentials: { password: secrets.password },
        connectionId: 'int-sec-connection',
        connection: {
          model: 'data-source',
          bound: true,
          dataSourceId: 'ds_plm',
          resolved: true,
          name: 'PLM 生产库(只读)',
          type: 'sqlserver',
          status: 'connected',
          unresolvedReason: null,
          host: secrets.host,
          connectionString: secrets.connectionString,
        },
      }],
    })
    const root = await mount()
    const rendered = root.textContent ?? ''
    expect(rendered).not.toContain(secrets.connectionString)
    expect(rendered).not.toContain(secrets.host)
    expect(rendered).not.toContain(secrets.password)
    expect(rendered).not.toContain('connectionId')
    expect(rendered).not.toContain('int-sec-connection')
    expect(rendered).not.toContain('外接数据源')
    expect(rendered).not.toContain('连接草稿')
    expect(rendered).not.toContain('data-source:sql-readonly')
    expect(rendered).toContain('上次测试未通过')
  })
})
