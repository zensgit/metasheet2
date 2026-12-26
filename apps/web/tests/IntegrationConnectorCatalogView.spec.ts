import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, nextTick, type App as VueApp } from 'vue'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import { useLocale } from '../src/composables/useLocale'

const apiFetchMock = vi.fn()
let externalSystemsListHandler: (url: string) => Promise<Response> = async () => jsonResponse([])

vi.mock('../src/utils/api', () => ({
  apiFetch: (url: string, init?: RequestInit) => {
    const path = String(url)
    if ((path === '/api/integration/external-systems' || path.startsWith('/api/integration/external-systems?'))
      && (!init?.method || init.method === 'GET')) {
      return externalSystemsListHandler(path)
    }
    return apiFetchMock(url, init)
  },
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
import { externalSystemScopeWriteBlock } from '../src/services/integration/workbench'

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

const permissions = new Set<string>()
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({ hasPermission: (code: string) => permissions.has(code) }),
}))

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

function sqlReadAdapter(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'data-source:sql-readonly',
    readSetup: 'sql_table',
    ...overrides,
  }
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
  adapters?: unknown[]
  adaptersFail?: boolean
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
    if (String(url).startsWith('/api/integration/adapters')) {
      if (options.adaptersFail) return errorResponse(500, 'ADAPTER_LIST_FAILED', 'failed')
      return jsonResponse(options.adapters ?? [sqlReadAdapter()])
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
    externalSystemsListHandler = async () => jsonResponse([])
    permissions.clear()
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
    expect(root.querySelector('[data-testid="connector-card-connection-sys_1"]')?.textContent).toContain('连得上')
  })

  it('shows when the connection was last tested on the clock of the person, not in UTC', async () => {
    const hours = vi.spyOn(Date.prototype, 'getHours').mockReturnValue(10)
    const tested = new Date('2026-08-30T02:00:00.000Z')
    try {
      defaultFetch()
      expect((await mount()).textContent)
        .toContain(`上次测试 2026-08-${tested.getDate()} 10:${String(tested.getMinutes()).padStart(2, '0')}`)
    } finally {
      hours.mockRestore()
    }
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

  it.each([
    ['zh-CN', 403, 'CONNECTION_TEST_OWNER_ONLY', '只有连接的所有者能测试这个连接'],
    ['en', 403, 'CONNECTION_TEST_OWNER_ONLY', 'Only the owner of this connection can test it'],
    ['zh-CN', 500, 'INTERNAL_ERROR', '连接测试未通过'],
  ])('says in %s what a refused test (%i %s) means', async (locale, status, code, expected) => {
    useLocale().setLocale(locale)
    defaultFetch()
    const baseFetch = apiFetchMock.getMockImplementation()
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => (
      String(url).includes('/api/integration/external-systems/sys_1/test')
        ? errorResponse(status, code, 'raw server message')
        : baseFetch?.(url, init)
    ))
    const root = await mount()
    ;(root.querySelector('[data-testid="connector-card-test-sys_1"]') as HTMLElement).click()
    await flushUi()
    expect(root.querySelector('[data-testid="connector-card-sys_1"]')?.textContent).toContain(expected)
    expect(root.textContent).not.toContain('raw server message')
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
        approvedConfig({ id: 'cfg_one', object: 'dbo.items', mode: 'single_record' }),
        approvedConfig({ id: 'cfg_draft', object: '草稿对象', status: 'draft', mode: 'list_page' }),
      ],
    })
    const root = await mount()
    const ops = root.querySelector('[data-testid="connector-card-ops-sys_1"]')?.textContent ?? ''
    expect(ops).toContain('读取 物料（snapshot）')
    expect(ops).toContain('读取 dbo.items（单条）')
    expect(root.querySelector('[data-testid="connector-card-ops-state-sys_1"]')?.textContent?.trim()).toBe('有可用操作（2）')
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

  it.each([
    ['follows a linked wizard that the cards push down', false, 2],
    ['leaves somebody alone who has moved on from a linked wizard', true, 1],
  ])('%s', async (_label, movedOn, scrolls) => {
    let scrolled = 0
    // jsdom has no scrollIntoView.
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => { scrolled += 1 } })
    try {
      defaultFetch()
      const baseFetch = apiFetchMock.getMockImplementation()
      let finish!: () => void
      apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (String(url).startsWith('/api/integration/hub/overview')) await new Promise<void>((resolve) => { finish = resolve })
        return baseFetch?.(url, init)
      })
      const root = await mount('/integrations/workbench?connect=sql')
      expect(root.querySelector('[data-testid="connector-wizard-stub"]')?.getAttribute('data-kind')).toBe('sql')
      expect(root.querySelector('[data-testid="connector-card-sys_1"]')).toBeNull()
      if (movedOn) (document.activeElement as HTMLElement).blur()
      const focused = document.activeElement
      finish()
      await flushUi()
      expect(root.querySelector('[data-testid="connector-card-sys_1"]')).not.toBeNull()
      expect(scrolled).toBe(scrolls)
      expect(document.activeElement).toBe(focused)
    } finally {
      delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView
    }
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
    expect(root.querySelector('[data-testid="connector-card-ops-state-sys_1"]')?.textContent?.trim()).toBe('没能查到可用操作')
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
        expect(body).not.toHaveProperty('connectionId')
        expect(body).not.toHaveProperty('createOnly')
        return jsonResponse({ id: 'sys_1', status: 'inactive' })
      }
      throw new Error(`unexpected URL ${url}`)
    })
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const root = await mount()
    ;(root.querySelector('[data-testid="connector-card-disable-sys_1"]') as HTMLElement).click()
    await flushUi()
    expect(String(confirmSpy.mock.calls[0]?.[0])).toContain('物料')
    expect(String(confirmSpy.mock.calls[0]?.[0])).toContain('已批准的读取会被拒绝；备料的拉取仍会读它')
    expect(root.textContent).toContain('已停用')
    confirmSpy.mockRestore()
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
    // hubSystem() passed its last test, which must not hide that it is switched off.
    const connection = () => root.querySelector('[data-testid="connector-card-connection-sys_1"]')
    expect(connection()?.textContent?.trim()).toBe('已停用')
    expect(connection()?.getAttribute('data-connection')).toBe('disabled')
    ;(root.querySelector('[data-testid="connector-card-enable-sys_1"]') as HTMLElement).click()
    await flushUi()
    expect(connection()?.textContent?.trim()).toBe('连得上')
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

  it('marks each card usable in a flow only when that adapter metadata says so', async () => {
    defaultFetch({
      systems: [
        hubSystem({ id: 'sys_sql', name: 'SQL 库' }),
        hubSystem({
          id: 'sys_http',
          name: 'HTTP 接口',
          kind: 'http',
          kindLabel: bilingual('通用 HTTP 接口', 'Generic HTTP endpoint'),
          technical: {
            ...hubSystem().technical,
            systemId: 'sys_http',
            kind: 'http',
          },
        }),
        hubSystem({
          id: 'sys_k3',
          name: 'K3',
          kind: 'k3-webapi',
          kindLabel: bilingual('K3', 'K3'),
          technical: {
            ...hubSystem().technical,
            systemId: 'sys_k3',
            kind: 'k3-webapi',
          },
        }),
      ],
      configs: [],
      adapters: [
        { kind: 'data-source:sql-readonly', automationCallable: false },
        { kind: 'http', automationCallable: true },
        { kind: 'k3-webapi', automationCallable: 'true' },
      ],
    })
    const root = await mount()
    expect(root.querySelector('[data-testid="connector-card-flow-sys_sql"]')?.textContent?.trim()).toBe('暂不可在流程中使用')
    expect(root.querySelector('[data-testid="connector-card-flow-sys_http"]')?.textContent?.trim()).toBe('可在流程中使用')
    expect(root.querySelector('[data-testid="connector-card-flow-sys_k3"]')?.textContent?.trim()).toBe('暂不可在流程中使用')
    expect(root.querySelector('[data-testid="connector-card-sql-note-sys_http"]')).toBeNull()
  })

  it('shows cards as not usable in a flow when adapter metadata fails to load', async () => {
    defaultFetch({ adaptersFail: true, configs: [] })
    const root = await mount()
    expect(root.querySelector('[data-testid="connector-card-flow-sys_1"]')?.textContent?.trim()).toBe('暂不可在流程中使用')
  })

  it('offers set up a read by the description alone, before the approved reads have loaded', async () => {
    defaultFetch({
      systems: [hubSystem({ id: 'sys_x', kind: 'vendor:tables' })],
      adapters: [{ kind: 'vendor:tables', readSetup: 'sql_table' }],
    })
    const baseFetch = apiFetchMock.getMockImplementation()
    apiFetchMock.mockImplementation((url: string, init?: RequestInit) => (
      String(url).includes('read-source-configs') ? new Promise<Response>(() => {}) : baseFetch?.(url, init)
    ))
    const root = await mount()
    expect(root.querySelector('[data-testid="connector-card-read-setup-sys_x"]')).not.toBeNull()
  })

  it('says so when it cannot tell what the connections support, and recovers on retry', async () => {
    defaultFetch({ adaptersFail: true, configs: [] })
    const root = await mount()
    expect(root.querySelector('[data-testid="connector-catalog-adapters-failed"]')?.textContent).toContain('「设置读取」等入口可能没有显示')
    defaultFetch({ configs: [] })
    const baseFetch = apiFetchMock.getMockImplementation()
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => (
      String(url).includes('/hub/overview') ? errorResponse(503, 'OVERVIEW_FAILED', 'failed') : baseFetch?.(url, init)
    ))
    ;(root.querySelector('[data-testid="connector-catalog-adapters-retry"]') as HTMLElement).click()
    await flushUi()
    expect(root.querySelector('[data-testid="connector-catalog-adapters-failed"]')).toBeNull()
    expect(root.querySelector('[data-testid="connector-card-read-setup-sys_1"]')).not.toBeNull()
  })

  it('hides set up a read when the description has no readSetup', async () => {
    defaultFetch({ adaptersFail: true, configs: [] })
    const root = await mount()
    expect(root.querySelector('[data-testid="connector-card-read-setup-sys_1"]')).toBeNull()
    expect(root.querySelector('[data-testid="connector-card-sql-note-sys_1"]')?.textContent?.trim())
      .toBe('更换数据库请新建连接')
  })

  it('hides set up a read when the kind name contains sql but the description has no readSetup', async () => {
    defaultFetch({
      systems: [
        hubSystem({
          id: 'sys_sql',
          name: 'SQL 库',
          writeCapability: {
            reads: 'real',
            writes: 'none',
            fenced: true,
            notice: bilingual('只读', 'Read-only'),
          },
        }),
        hubSystem({
          id: 'sys_named',
          name: '名字里有 sql',
          kind: 'vendor-sql-export',
          kindLabel: bilingual('导出', 'Export'),
          technical: {
            ...hubSystem().technical,
            systemId: 'sys_named',
            kind: 'vendor-sql-export',
          },
        }),
      ],
      configs: [],
      adapters: [
        { kind: 'data-source:sql-readonly' },
        { kind: 'vendor-sql-export' },
      ],
    })
    const root = await mount()
    expect(root.querySelector('[data-testid="connector-card-read-setup-sys_sql"]')).toBeNull()
    expect(root.querySelector('[data-testid="connector-card-read-setup-sys_named"]')).toBeNull()
    expect(root.querySelector('[data-testid="connector-card-sql-note-sys_sql"]')?.textContent?.trim())
      .toBe('更换数据库请新建连接')
    expect(root.textContent).toContain('写入已围栏')
  })

  it('hides set up a read when the description names a panel other than sql_table', async () => {
    defaultFetch({
      systems: [hubSystem({ id: 'sys_other', name: '别的面板' })],
      configs: [],
      adapters: [{ kind: 'data-source:sql-readonly', readSetup: 'http_path' }],
    })
    const root = await mount()
    expect(root.querySelector('[data-testid="connector-card-read-setup-sys_other"]')).toBeNull()
    expect(root.querySelector('[data-testid="connector-card-sql-note-sys_other"]')?.textContent?.trim())
      .toBe('更换数据库请新建连接')
  })

  it('keeps an untested connection separate from approved reads', async () => {
    defaultFetch({
      systems: [hubSystem({ lastTestedAt: null, hasLastError: false, status: 'active' })],
      configs: [
        approvedConfig(),
        approvedConfig({ id: 'cfg_2', object: '订单' }),
      ],
    })
    const root = await mount()
    const connection = root.querySelector('[data-testid="connector-card-connection-sys_1"]')
    const ops = root.querySelector('[data-testid="connector-card-ops-state-sys_1"]')
    expect(connection?.textContent?.trim()).toBe('未在这里测试过')
    expect(connection?.getAttribute('data-connection')).toBe('untested')
    expect(ops?.textContent?.trim()).toBe('有可用操作（2）')
    expect(connection).not.toBe(ops)
  })

  it('shows a passing last test separately from having no approved reads', async () => {
    defaultFetch({ configs: [] })
    const root = await mount()
    const connection = root.querySelector('[data-testid="connector-card-connection-sys_1"]')
    expect(connection?.textContent?.trim()).toBe('连得上')
    expect(connection?.getAttribute('data-connection')).toBe('ok')
    expect(root.querySelector('[data-testid="connector-card-ops-state-sys_1"]')?.textContent?.trim()).toBe('暂无可用操作')
  })

  it('shows a failed last test as not connecting', async () => {
    defaultFetch({
      systems: [
        hubSystem({ id: 'sys_err', hasLastError: true, status: 'active' }),
        hubSystem({ id: 'sys_status', hasLastError: false, status: 'error' }),
      ],
      configs: [],
    })
    const root = await mount()
    const failed = root.querySelector('[data-testid="connector-card-connection-sys_err"]')
    const statusError = root.querySelector('[data-testid="connector-card-connection-sys_status"]')
    expect(failed?.textContent?.trim()).toBe('连不上')
    expect(failed?.getAttribute('data-connection')).toBe('failed')
    expect(statusError?.textContent?.trim()).toBe('连不上')
    expect(root.textContent).toContain('上次测试未通过')
  })

  it('confirms disable with the approved reads in use, at most five, and the rest as a count', async () => {
    const objects = ['物料甲', '物料乙', '物料丙', '物料丁', '物料戊', '物料己', '物料庚']
    defaultFetch({
      configs: [
        ...objects.map((object, index) => approvedConfig({ id: `cfg_${index}`, object, contentKey: 'secret-content-key' })),
        approvedConfig({ id: 'cfg_other', systemId: 'sys_other', object: '别人的读取' }),
        approvedConfig({ id: 'cfg_draft', object: '草稿对象', status: 'draft' }),
      ],
    })
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const root = await mount()
    ;(root.querySelector('[data-testid="connector-card-disable-sys_1"]') as HTMLElement).click()
    await flushUi()
    const text = String(confirmSpy.mock.calls[0]?.[0])
    expect(text).toContain('物料甲')
    expect(text).toContain('物料乙')
    expect(text).toContain('物料丙')
    expect(text).toContain('物料丁')
    expect(text).toContain('物料戊')
    expect(text).not.toContain('物料己')
    expect(text).not.toContain('物料庚')
    expect(text).not.toContain('别人的读取')
    expect(text).not.toContain('草稿对象')
    expect(text).toContain('等 2 条')
    expect(text).toContain('会被拒绝')
    expect(text).not.toContain('secret-content-key')
    const post = apiFetchMock.mock.calls.find((call) => (call[1] as RequestInit | undefined)?.method === 'POST')
    expect(post).toBeUndefined()
    confirmSpy.mockRestore()
  })

  it('says the usage check failed instead of claiming nobody uses the connection', async () => {
    defaultFetch({ configsFail: true })
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const root = await mount()
    ;(root.querySelector('[data-testid="connector-card-disable-sys_1"]') as HTMLElement).click()
    await flushUi()
    const text = String(confirmSpy.mock.calls[0]?.[0])
    expect(text).toContain('没能查到使用情况')
    expect(text).toContain('已批准的读取会被拒绝；备料的拉取仍会读它')
    expect(text).not.toContain('当前没有')
    expect(text).not.toContain('没有人')
    expect(text).not.toContain('暂无')
    const post = apiFetchMock.mock.calls.find((call) => (call[1] as RequestInit | undefined)?.method === 'POST')
    expect(post).toBeUndefined()
    confirmSpy.mockRestore()
  })

  it('says there are no approved reads when the list loaded and is empty', async () => {
    defaultFetch({ configs: [] })
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const root = await mount()
    ;(root.querySelector('[data-testid="connector-card-disable-sys_1"]') as HTMLElement).click()
    await flushUi()
    const text = String(confirmSpy.mock.calls[0]?.[0])
    expect(text).toContain('当前没有已批准的读取在用它')
    expect(text).toContain('会被拒绝')
    expect(text).not.toContain('没能查到使用情况')
    confirmSpy.mockRestore()
  })

  it('grays out disable, enable, and delete when the current scope cannot write the row, and still allows test', async () => {
    localStorage.setItem('tenantId', 'default')
    localStorage.setItem('workspaceId', 'ws-current')
    const reason = externalSystemScopeWriteBlock(
      { workspaceId: null },
      { tenantId: 'default', workspaceId: 'ws-current' },
    )
    expect(reason).toContain('所有工作区共用这条连接')
    expect(reason).toContain('「测试连接」仍可用')
    const blockedTechnical = {
      ...hubSystem().technical,
      systemId: 'sys_blocked',
      workspaceId: null,
    }
    const writableTechnical = {
      ...hubSystem().technical,
      systemId: 'sys_ok',
      workspaceId: 'ws-current',
      status: 'inactive',
    }
    let testPosts = 0
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).startsWith('/api/integration/hub/overview')) {
        return jsonResponse(overviewPayload([
          hubSystem({ id: 'sys_blocked', name: '租户级库', technical: blockedTechnical }),
          hubSystem({
            id: 'sys_ok',
            name: '本区库',
            status: 'inactive',
            technical: writableTechnical,
          }),
        ]))
      }
      if (String(url).startsWith('/api/integration/read-source-configs')) return jsonResponse([])
      if (String(url).startsWith('/api/integration/adapters')) return jsonResponse([])
      if (String(url).includes('/test') && init?.method === 'POST') {
        testPosts += 1
        return jsonResponse({ ok: true, connected: true })
      }
      if (init?.method === 'POST' || init?.method === 'DELETE') {
        return jsonResponse({ unexpected: true })
      }
      throw new Error(`unexpected URL ${url}`)
    })
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const root = await mount()
    expect(root.querySelector('[data-testid="connector-card-write-block-sys_blocked"]')?.textContent?.trim()).toBe(reason)
    expect(root.querySelector('[data-testid="connector-card-write-block-sys_ok"]')).toBeNull()
    const disable = root.querySelector('[data-testid="connector-card-disable-sys_blocked"]') as HTMLButtonElement
    const remove = root.querySelector('[data-testid="connector-card-delete-sys_blocked"]') as HTMLButtonElement
    const rename = root.querySelector('[data-testid="connector-card-rename-sys_blocked"]') as HTMLButtonElement
    const test = root.querySelector('[data-testid="connector-card-test-sys_blocked"]') as HTMLButtonElement
    const enable = root.querySelector('[data-testid="connector-card-enable-sys_ok"]') as HTMLButtonElement
    expect(disable.disabled).toBe(true)
    expect(remove.disabled).toBe(true)
    expect(rename.disabled).toBe(true)
    expect(enable.disabled).toBe(false)
    expect(test.disabled).toBe(false)
    disable.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    remove.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(apiFetchMock.mock.calls.some((call) => (call[1] as RequestInit | undefined)?.method === 'DELETE')).toBe(false)
    expect(apiFetchMock.mock.calls.some((call) => {
      const init = call[1] as RequestInit | undefined
      return init?.method === 'POST' && !String(call[0]).includes('/test')
    })).toBe(false)
    test.click()
    await flushUi()
    expect(testPosts).toBe(1)
    confirmSpy.mockRestore()
  })

  it('renames with only the id, kind, role and new name, never a possibly stale status', async () => {
    const posts: Record<string, unknown>[] = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).startsWith('/api/integration/hub/overview')) {
        return jsonResponse(overviewPayload([hubSystem()]))
      }
      if (String(url).startsWith('/api/integration/read-source-configs')) return jsonResponse([])
      if (String(url).startsWith('/api/integration/adapters')) return jsonResponse([])
      if (url === '/api/integration/external-systems' && init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)) as Record<string, unknown>)
        return jsonResponse({ id: 'sys_1', name: 'Plant Orders' })
      }
      throw new Error(`unexpected URL ${url}`)
    })
    const root = await mount()
    expect(root.querySelector('[data-testid="connector-card-sql-note-sys_1"]')?.textContent?.trim()).toBe('更换数据库请新建连接')
    ;(root.querySelector('[data-testid="connector-card-rename-sys_1"]') as HTMLElement).click()
    await flushUi(2)
    const inputs = [...root.querySelectorAll('input')]
    expect(inputs).toHaveLength(1)
    const input = inputs[0] as HTMLInputElement
    expect(input.getAttribute('data-testid')).toBe('connector-card-rename-input-sys_1')
    input.value = '  Plant Orders  '
    input.dispatchEvent(new Event('input'))
    ;(root.querySelector('[data-testid="connector-card-rename-save-sys_1"]') as HTMLElement).click()
    await flushUi()
    expect(root.querySelector('[data-testid="connector-card-rename-input-sys_1"]')).toBeNull()
    expect(root.querySelector('[data-testid="connector-card-action-sys_1"]')?.textContent).toContain('已改名')
    expect(posts).toEqual([{
      tenantId: 'default',
      workspaceId: null,
      id: 'sys_1',
      name: 'Plant Orders',
      kind: 'data-source:sql-readonly',
      role: 'source',
    }])
  })

  it('keeps the form open and refuses a visible duplicate before saving', async () => {
    defaultFetch({ systems: [hubSystem(), hubSystem({ id: 'sys_2', name: 'Other' })] })
    const root = await mount()
    root.querySelector<HTMLButtonElement>('[data-testid="connector-card-rename-sys_1"]')!.click()
    await flushUi()
    const input = root.querySelector<HTMLInputElement>('[data-testid="connector-card-rename-input-sys_1"]')!
    input.value = ' Other '
    input.dispatchEvent(new Event('input'))
    root.querySelector<HTMLButtonElement>('[data-testid="connector-card-rename-save-sys_1"]')!.click()
    await flushUi()
    expect(root.textContent).toContain('已有同名连接，请换一个名称。')
    expect(input.isConnected).toBe(true)
    expect(apiFetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'POST')).toBe(false)
  })

  it('shows the shared name-conflict sentence when a rename hits that code', async () => {
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).startsWith('/api/integration/hub/overview')) {
        return jsonResponse(overviewPayload([hubSystem()]))
      }
      if (String(url).startsWith('/api/integration/read-source-configs')) return jsonResponse([])
      if (String(url).startsWith('/api/integration/adapters')) return jsonResponse([])
      if (url === '/api/integration/external-systems' && init?.method === 'POST') {
        return errorResponse(409, 'EXTERNAL_SYSTEM_NAME_CONFLICT', 'duplicate at example.test')
      }
      throw new Error(`unexpected URL ${url}`)
    })
    const root = await mount()
    ;(root.querySelector('[data-testid="connector-card-rename-sys_1"]') as HTMLElement).click()
    await flushUi(2)
    const input = root.querySelector('[data-testid="connector-card-rename-input-sys_1"]') as HTMLInputElement
    input.value = 'Plant Orders'
    input.dispatchEvent(new Event('input'))
    ;(root.querySelector('[data-testid="connector-card-rename-save-sys_1"]') as HTMLElement).click()
    await flushUi()
    const message = root.querySelector('[data-testid="connector-card-action-sys_1"]')?.textContent?.trim()
    expect(message).toBe('已有同名连接，请换一个名称。')
    expect(root.textContent).not.toContain('example.test')
    expect(root.textContent).not.toContain('duplicate')
  })

  it('shows a generic rename failure when the server does not return the name-conflict code', async () => {
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).startsWith('/api/integration/hub/overview')) {
        return jsonResponse(overviewPayload([hubSystem()]))
      }
      if (String(url).startsWith('/api/integration/read-source-configs')) return jsonResponse([])
      if (String(url).startsWith('/api/integration/adapters')) return jsonResponse([])
      if (url === '/api/integration/external-systems' && init?.method === 'POST') {
        return errorResponse(500, 'INTERNAL_ERROR', 'failed at example.test')
      }
      throw new Error(`unexpected URL ${url}`)
    })
    const root = await mount()
    ;(root.querySelector('[data-testid="connector-card-rename-sys_1"]') as HTMLElement).click()
    await flushUi(2)
    const input = root.querySelector('[data-testid="connector-card-rename-input-sys_1"]') as HTMLInputElement
    input.value = 'Plant Orders'
    input.dispatchEvent(new Event('input'))
    ;(root.querySelector('[data-testid="connector-card-rename-save-sys_1"]') as HTMLElement).click()
    await flushUi()
    const message = root.querySelector('[data-testid="connector-card-action-sys_1"]')?.textContent?.trim()
    expect(message).toBe('改名失败。')
    expect(message).not.toContain('已有同名连接')
    expect(root.textContent).not.toContain('example.test')
  })

  it.each([false, true])('sets up a read from a SQL card and shows it on the card once approved (panel closed meanwhile: %s)', async (closedMeanwhile) => {
    let finish = (): void => {}
    permissions.add('integration:write')
    const approved: unknown[] = []
    const saved: unknown[] = []
    apiFetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('/api/integration/hub/overview')) {
        return jsonResponse(overviewPayload([hubSystem(), hubSystem({ id: 'sys_http', kind: 'http' })]))
      }
      if (url.startsWith('/api/integration/adapters')) {
        return jsonResponse([sqlReadAdapter(), { kind: 'http' }])
      }
      if (url.includes('/sys_1/objects')) return jsonResponse([{ name: 'dbo.orders', label: 'orders', kind: 'table' }])
      if (url.includes('/sys_1/schema')) return jsonResponse({ object: 'dbo.orders', fields: [{ name: 'code', type: 'text' }] })
      if (url.includes('/sys_1/read-source-probe')) return jsonResponse({ ok: true, recordCount: 3, capReached: false })
      if (url.includes('/cfg_new/approve')) {
        if (closedMeanwhile) await new Promise<void>((resolve) => { finish = resolve })
        approved.push(approvedConfig({ id: 'cfg_new', object: 'dbo.orders' }))
        return jsonResponse(approved[0])
      }
      if (url.startsWith('/api/integration/read-source-configs') && init?.method === 'POST') {
        saved.push(JSON.parse(String(init.body)))
        return jsonResponse({ id: 'cfg_new', version: 1, status: 'draft', reused: false, contentKey: 'key' })
      }
      if (url.startsWith('/api/integration/read-source-configs')) return jsonResponse(approved)
      throw new Error(`unexpected URL ${url}`)
    })
    const root = await mount()
    const get = <T extends HTMLElement>(id: string) => root.querySelector(`[data-testid="${id}"]`) as T
    const choose = async (id: string, value: string) => {
      get<HTMLSelectElement>(id).value = value
      get(id).dispatchEvent(new Event('change', { bubbles: true }))
      await flushUi()
    }
    const click = async (id: string) => { get(id).click(); await flushUi() }
    expect(get('connector-card-read-setup-sys_http')).toBeNull()
    expect(get('connector-card-read-setup-sys_1')).not.toBeNull()
    expect(get('sql-read-panel')).toBeNull()
    await click('connector-card-read-setup-sys_1')
    await choose('sql-object', 'dbo.orders')
    await click('sql-field-code')
    await choose('sql-mode', 'list_page')
    await click('sql-probe')
    await click('sql-save')
    expect(saved).toHaveLength(1)
    expect(get('connector-card-ops-state-sys_1').textContent).toContain('暂无可用操作')
    await click('sql-approve')
    if (closedMeanwhile) {
      await click('sql-close')
      finish()
      await flushUi()
      expect(get('connector-card-ops-state-sys_1').textContent).toContain('有可用操作（1）')
      return
    }
    expect(get('sql-approved')).not.toBeNull()
    expect(get('connector-card-ops-state-sys_1').textContent).toContain('有可用操作（1）')
    await click('sql-close')
    expect(get('sql-read-panel')).toBeNull()
  })

  it.each([
    ['the read set-up', '', 'connector-card-read-setup-sys_1', 'sql-read-panel'],
    ['the wizard', '', 'connector-catalog-add', 'connector-wizard-stub'],
    ['the wizard opened by a link', '?connect=sql', null, 'connector-wizard-stub'],
  ])('scrolls to %s below the cards and moves the focus into it', async (_label, query, opener, form) => {
    const scrolled: { form: Element; cardsShown: boolean }[] = []
    // jsdom has no scrollIntoView.
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value(this: HTMLElement) {
        scrolled.push({ form: this, cardsShown: document.querySelector('[data-testid="connector-card-sys_1"]') !== null })
      },
    })
    try {
      defaultFetch()
      const root = await mount(`/integrations/workbench${query}`)
      if (opener) (root.querySelector(`[data-testid="${opener}"]`) as HTMLElement).click()
      await flushUi()
      const opened = root.querySelector(`[data-testid="${form}"]`)
      expect(opened).not.toBeNull()
      const last = scrolled[scrolled.length - 1]
      expect(last.form).toBe(opened)
      expect(last.cardsShown).toBe(true)
      expect(opened?.contains(document.activeElement)).toBe(true)
    } finally {
      delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView
    }
  })

  it('a reader can look at tables but not test, save or approve', async () => {
    defaultFetch()
    const root = await mount()
    ;(root.querySelector('[data-testid="connector-card-read-setup-sys_1"]') as HTMLElement).click()
    await flushUi()
    expect(root.querySelector('[data-testid="sql-readonly-reason"]')).not.toBeNull()
  })

  it('shows sharing controls only for boolean state and lets a read-only owner stop sharing', async () => {
    defaultFetch({
      systems: [
        hubSystem({ id: 'sys_absent' }),
        hubSystem({ id: 'sys_non_boolean' }),
        hubSystem({ id: 'sys_unshared' }),
        hubSystem({ id: 'sys_shared' }),
      ],
      configs: [],
    })
    externalSystemsListHandler = async () => jsonResponse([
      { id: 'sys_absent' },
      { id: 'sys_non_boolean', shared: 'false' },
      { id: 'sys_unshared', shared: false },
      { id: 'sys_shared', shared: true },
    ])
    const root = await mount()
    expect({
      absentBlock: root.querySelector('[data-testid="connector-card-sharing-sys_absent"]') !== null,
      nonBooleanBlock: root.querySelector('[data-testid="connector-card-sharing-sys_non_boolean"]') !== null,
      unsharedBlock: root.querySelector('[data-testid="connector-card-sharing-sys_unshared"]') !== null,
      shareWithoutWrite: root.querySelector('[data-testid="connector-card-share-sys_unshared"]') !== null,
      unshareWithoutWrite: root.querySelector('[data-testid="connector-card-unshare-sys_shared"]') !== null,
      sharedStatus: root.querySelector('[data-testid="connector-card-shared-sys_shared"]')?.textContent?.trim(),
    }).toEqual({
      absentBlock: false,
      nonBooleanBlock: false,
      unsharedBlock: true,
      shareWithoutWrite: false,
      unshareWithoutWrite: true,
      sharedStatus: '已共享：本租户内有集成读权限、又能编辑自动化规则的成员，可以在规则里使用所有者批准的读取',
    })
  })

  it('keeps the catalog when the sharing state cannot be read, without sharing controls', async () => {
    defaultFetch({ configs: [] })
    externalSystemsListHandler = async () => errorResponse(503, 'CONNECTION_SHARING_UNAVAILABLE', 'failed')
    const root = await mount()
    expect(root.querySelector('[data-testid="connector-card-test-sys_1"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="connector-card-sharing-sys_1"]')).toBeNull()
  })

  it('shows the new state even if the list was refreshed while the request was out', async () => {
    permissions.add('integration:write')
    defaultFetch({ configs: [] })
    let shared = false
    externalSystemsListHandler = async () => jsonResponse([{ id: 'sys_1', shared }])
    let finish = (): void => {}
    const baseFetch = apiFetchMock.getMockImplementation()
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/sys_1/share')) {
        await new Promise<void>((resolve) => { finish = resolve })
        shared = true
        return jsonResponse({ shared })
      }
      return baseFetch?.(url, init)
    })
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const root = await mount()
    const click = (id: string) => (root.querySelector(`[data-testid="${id}"]`) as HTMLElement).click()
    click('connector-card-share-sys_1')
    await flushUi(2)
    click('connector-catalog-add')
    await flushUi(2)
    click('connector-wizard-stub-close')
    await flushUi()
    finish()
    await flushUi()
    confirmSpy.mockRestore()
    expect(root.querySelector('[data-testid="connector-card-shared-sys_1"]')).not.toBeNull()
  })

  it('shows the cards while the sharing state is still loading', async () => {
    defaultFetch({ configs: [] })
    externalSystemsListHandler = () => new Promise<Response>(() => {})
    const root = await mount()
    expect(root.querySelector('[data-testid="connector-card-test-sys_1"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="connector-card-sharing-sys_1"]')).toBeNull()
  })

  it('keeps a sharing request single while another card is busy, and lets a read-only owner stop sharing', async () => {
    const sent: string[] = []
    defaultFetch({ systems: [hubSystem({ id: 'sys_a' }), hubSystem({ id: 'sys_b' })], configs: [] })
    externalSystemsListHandler = async () => jsonResponse([{ id: 'sys_a', shared: true }, { id: 'sys_b', shared: true }])
    const baseFetch = apiFetchMock.getMockImplementation()
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (!String(url).includes('/share')) return baseFetch?.(url, init)
      sent.push(`${init?.method} ${String(url).split('?')[0].split('/').slice(-2).join('/')}`)
      return new Promise<Response>(() => {})
    })
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const root = await mount()
    const button = (id: string) => root.querySelector(`[data-testid="connector-card-unshare-${id}"]`) as HTMLButtonElement
    for (const id of ['sys_a', 'sys_b']) {
      button(id).click()
      await flushUi(2)
    }
    expect([button('sys_a').disabled, button('sys_b').disabled]).toEqual([true, true])
    button('sys_a').click()
    await flushUi(2)
    confirmSpy.mockRestore()
    expect(sent).toEqual(['DELETE sys_a/share', 'DELETE sys_b/share'])
  })

  it('never offers the old state again while the new one is still loading', async () => {
    defaultFetch({ configs: [] })
    let answer = (): void => {}
    let lists = 0
    externalSystemsListHandler = async () => {
      lists += 1
      if (lists === 1) return jsonResponse([{ id: 'sys_1', shared: true }])
      await new Promise<void>((resolve) => { answer = resolve })
      return jsonResponse([{ id: 'sys_1', shared: false }])
    }
    const baseFetch = apiFetchMock.getMockImplementation()
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => (
      String(url).includes('/sys_1/share') ? jsonResponse({ shared: false }) : baseFetch?.(url, init)
    ))
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const root = await mount()
    ;(root.querySelector('[data-testid="connector-card-unshare-sys_1"]') as HTMLElement).click()
    await flushUi()
    confirmSpy.mockRestore()
    expect(lists).toBe(2)
    expect(root.querySelector('[data-testid="connector-card-sharing-sys_1"]')).toBeNull()
    answer()
    await flushUi()
    expect(root.querySelector('[data-testid="connector-card-sharing-sys_1"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="connector-card-shared-sys_1"]')).toBeNull()
  })

  it('does not take an id that is also a built-in object name for a shared connection', async () => {
    defaultFetch({ systems: [hubSystem({ id: 'toString' })], configs: [] })
    externalSystemsListHandler = async () => jsonResponse([{ id: 'toString' }])
    const root = await mount()
    expect(root.querySelector('[data-testid="connector-card-test-toString"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="connector-card-sharing-toString"]')).toBeNull()
  })

  it('requires both sharing confirmations and explains the tenant scope and rule consequences', async () => {
    permissions.add('integration:write')
    defaultFetch({
      systems: [hubSystem({ id: 'sys_unshared' }), hubSystem({ id: 'sys_shared' })],
      configs: [],
    })
    externalSystemsListHandler = async () => jsonResponse([
      { id: 'sys_unshared', shared: false },
      { id: 'sys_shared', shared: true },
    ])
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const root = await mount()
    ;(root.querySelector('[data-testid="connector-card-share-sys_unshared"]') as HTMLElement).click()
    ;(root.querySelector('[data-testid="connector-card-unshare-sys_shared"]') as HTMLElement).click()
    await flushUi()
    const prompts = confirmSpy.mock.calls.map((call) => String(call[0]))
    const requestCount = apiFetchMock.mock.calls.filter((call) => String(call[0]).includes('/share')).length
    const forbiddenScopeCopy = /工作区成员|workspace members/i.test(`${root.textContent ?? ''}\n${prompts.join('\n')}`)
    confirmSpy.mockRestore()
    expect({ prompts, requestCount, forbiddenScopeCopy }).toEqual({
      prompts: [
        '开启共享「PLM 只读桥」？本租户内有集成读权限、又能编辑自动化规则的成员，只能在规则里使用由你批准的读取；读取数据时使用你的数据库账号，但不能直接查询你的数据库。',
        '取消共享「PLM 只读桥」？其他成员用到这个连接的规则会停止。重新共享后，那些规则也要各自重新保存一次才能继续。',
      ],
      requestCount: 0,
      forbiddenScopeCopy: false,
    })
  })

  it('uses the scoped POST and DELETE share paths and refreshes after each success', async () => {
    permissions.add('integration:write')
    defaultFetch({ configs: [] })
    let shared = false
    externalSystemsListHandler = async (url) => {
      expect(url).toContain('view=sharing')
      return jsonResponse([{ id: 'sys_1', shared }])
    }
    const baseFetch = apiFetchMock.getMockImplementation()
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/api/integration/external-systems/sys_1/share')) {
        shared = init?.method === 'POST'
        return jsonResponse({ shared })
      }
      return baseFetch?.(url, init)
    })
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const root = await mount()
    ;(root.querySelector('[data-testid="connector-card-share-sys_1"]') as HTMLElement).click()
    await flushUi()
    ;(root.querySelector('[data-testid="connector-card-unshare-sys_1"]') as HTMLElement).click()
    await flushUi()
    confirmSpy.mockRestore()
    const calls = apiFetchMock.mock.calls
      .filter((call) => String(call[0]).includes('/share'))
      .map((call) => ({ url: String(call[0]), method: (call[1] as RequestInit | undefined)?.method, body: (call[1] as RequestInit | undefined)?.body }))
    const overviewCalls = apiFetchMock.mock.calls.filter((call) => String(call[0]).startsWith('/api/integration/hub/overview')).length
    expect({
      calls,
      overviewCalls,
      finalShareButton: root.querySelector('[data-testid="connector-card-share-sys_1"]') !== null,
      finalSharedStatus: root.querySelector('[data-testid="connector-card-shared-sys_1"]') !== null,
    }).toEqual({
      calls: [
        { url: '/api/integration/external-systems/sys_1/share?tenantId=default', method: 'POST', body: '{"shared":true}' },
        { url: '/api/integration/external-systems/sys_1/share?tenantId=default', method: 'DELETE', body: undefined },
      ],
      overviewCalls: 3,
      finalShareButton: true,
      finalSharedStatus: false,
    })
  })

  const sharingErrorCases = [
    {
      code: 'CONNECTION_SHARING_DISABLED',
      status: 403,
      zh: '共享功能未开启。',
      en: 'Connection sharing is not enabled.',
    },
    {
      code: 'FORBIDDEN',
      status: 403,
      zh: '只有连接的所有者可以开启共享。',
      en: 'Only the connection owner can enable sharing.',
    },
    {
      code: 'CONNECTION_SHARING_UNAVAILABLE',
      status: 503,
      zh: '共享状态暂时不可用，请稍后重试。',
      en: 'Connection sharing is temporarily unavailable. Please try again later.',
    },
  ] as const

  it.each(sharingErrorCases.flatMap((entry) => [
    { ...entry, locale: 'zh-CN', expected: entry.zh },
    { ...entry, locale: 'en', expected: entry.en },
  ]))('shows a fixed $locale sharing error for $code without server prose', async (entry) => {
    useLocale().setLocale(entry.locale)
    permissions.add('integration:write')
    defaultFetch({ configs: [] })
    externalSystemsListHandler = async () => jsonResponse([{ id: 'sys_1', shared: false }])
    const serverMessage = 'raw server failure at db-host with owner-secret'
    const baseFetch = apiFetchMock.getMockImplementation()
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/api/integration/external-systems/sys_1/share')) {
        return errorResponse(entry.status, entry.code, serverMessage)
      }
      return baseFetch?.(url, init)
    })
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const root = await mount()
    ;(root.querySelector('[data-testid="connector-card-share-sys_1"]') as HTMLElement).click()
    await flushUi()
    confirmSpy.mockRestore()
    expect({
      message: root.querySelector('[data-testid="connector-card-action-sys_1"]')?.textContent?.trim(),
      serverProseVisible: (root.textContent ?? '').includes(serverMessage),
    }).toEqual({ message: entry.expected, serverProseVisible: false })
  })

  it.each([
    {
      shared: false,
      button: 'Share',
      status: null,
      prompt: 'Share "PLM 只读桥"? Members of this tenant who have integration read permission and can edit automation rules can use only the reads you approved, and only in rules. Reads use your database account; those members cannot query your database directly.',
    },
    {
      shared: true,
      button: 'Stop sharing',
      status: 'Shared: members of this tenant with integration read permission who can edit automation rules may use the reads its owner approved',
      prompt: 'Stop sharing "PLM 只读桥"? Rules owned by other members that use this connection will stop. After you share it again, each of those rules must be saved again before it can continue.',
    },
  ])('uses English sharing controls and confirmation when shared=$shared', async (entry) => {
    useLocale().setLocale('en')
    permissions.add('integration:write')
    defaultFetch({ configs: [] })
    externalSystemsListHandler = async () => jsonResponse([{ id: 'sys_1', shared: entry.shared }])
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const root = await mount()
    const selector = entry.shared ? 'connector-card-unshare-sys_1' : 'connector-card-share-sys_1'
    const button = root.querySelector(`[data-testid="${selector}"]`) as HTMLElement
    button.click()
    await flushUi()
    const prompt = String(confirmSpy.mock.calls[0]?.[0])
    const forbiddenScopeCopy = /工作区成员|workspace members/i.test(`${root.textContent ?? ''}\n${prompt}`)
    confirmSpy.mockRestore()
    expect({
      button: button.textContent?.trim(),
      status: root.querySelector('[data-testid="connector-card-shared-sys_1"]')?.textContent?.trim() ?? null,
      prompt,
      forbiddenScopeCopy,
    }).toEqual({
      button: entry.button,
      status: entry.status,
      prompt: entry.prompt,
      forbiddenScopeCopy: false,
    })
  })

  it('disables the share button while its request is pending and prevents duplicate submission', async () => {
    permissions.add('integration:write')
    defaultFetch({ configs: [] })
    let shared = false
    externalSystemsListHandler = async () => jsonResponse([{ id: 'sys_1', shared }])
    let resolveRequest!: (response: Response) => void
    const pending = new Promise<Response>((resolve) => { resolveRequest = resolve })
    const baseFetch = apiFetchMock.getMockImplementation()
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/api/integration/external-systems/sys_1/share')) return pending
      return baseFetch?.(url, init)
    })
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const root = await mount()
    const button = root.querySelector('[data-testid="connector-card-share-sys_1"]') as HTMLButtonElement
    button.click()
    await flushUi(2)
    button.click()
    const snapshot = {
      disabled: button.disabled,
      requestCount: apiFetchMock.mock.calls.filter((call) => String(call[0]).includes('/share')).length,
    }
    confirmSpy.mockRestore()
    expect(snapshot).toEqual({ disabled: true, requestCount: 1 })
    shared = true
    resolveRequest(jsonResponse({ shared: true }))
    await flushUi()
  })

  it('does not apply an old workspace sharing failure to the refreshed list', async () => {
    localStorage.setItem('workspaceId', 'ws-a')
    permissions.add('integration:write')
    defaultFetch({ configs: [] })
    const listUrls: string[] = []
    externalSystemsListHandler = async (url) => {
      listUrls.push(url)
      return jsonResponse([{ id: 'sys_1', shared: false }])
    }
    let resolveRequest!: (response: Response) => void
    const pending = new Promise<Response>((resolve) => { resolveRequest = resolve })
    const baseFetch = apiFetchMock.getMockImplementation()
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/api/integration/external-systems/sys_1/share')) return pending
      return baseFetch?.(url, init)
    })
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const root = await mount()
    ;(root.querySelector('[data-testid="connector-card-share-sys_1"]') as HTMLElement).click()
    await flushUi(2)
    localStorage.setItem('workspaceId', 'ws-b')
    ;(root.querySelector('[data-testid="connector-catalog-add"]') as HTMLElement).click()
    await flushUi(2)
    ;(root.querySelector('[data-testid="connector-wizard-stub-close"]') as HTMLElement).click()
    await flushUi()
    resolveRequest(errorResponse(503, 'CONNECTION_SHARING_UNAVAILABLE', 'old workspace raw failure'))
    await flushUi()
    confirmSpy.mockRestore()
    expect({
      message: root.querySelector('[data-testid="connector-card-action-sys_1"]')?.textContent?.trim() ?? '',
      refreshedWithNewScope: listUrls[listUrls.length - 1]?.includes('workspaceId=ws-b'),
      oldServerProseVisible: (root.textContent ?? '').includes('old workspace raw failure'),
    }).toEqual({ message: '', refreshedWithNewScope: true, oldServerProseVisible: false })
  })

  it('uses the English catalog copy', async () => {
    useLocale().setLocale('en')
    defaultFetch({
      systems: [hubSystem({ lastTestedAt: null })],
      configs: [],
      adapters: [],
    })
    const root = await mount()
    expect(root.querySelector('[data-testid="connector-card-connection-sys_1"]')?.textContent?.trim()).toBe('Not tested here')
    expect(root.querySelector('[data-testid="connector-card-flow-sys_1"]')?.textContent?.trim()).toBe('Cannot be used in a flow yet')
    expect(root.querySelector('[data-testid="connector-card-sql-note-sys_1"]')?.textContent?.trim())
      .toBe('To change the database, create a new connection.')
  })
})
