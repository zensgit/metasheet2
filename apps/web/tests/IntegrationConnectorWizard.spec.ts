import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, type App as VueApp } from 'vue'
import { useLocale } from '../src/composables/useLocale'

const apiFetchMock = vi.fn()

vi.mock('../src/utils/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  apiGet: vi.fn(),
}))

const features = vi.hoisted(() => ({ on: new Set<string>() }))
vi.mock('../src/stores/featureFlags', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/stores/featureFlags')>()
  return { ...actual, useFeatureFlags: () => ({ ...actual.useFeatureFlags(), hasFeature: (key: string) => features.on.has(key) }) }
})

import IntegrationConnectorWizard from '../src/components/integration/IntegrationConnectorWizard.vue'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function nameConflictResponse(): Response {
  return new Response(JSON.stringify({
    ok: false,
    error: { code: 'EXTERNAL_SYSTEM_NAME_CONFLICT', message: 'duplicate name' },
  }), {
    status: 409,
    headers: { 'Content-Type': 'application/json' },
  })
}

function fillSqlForm(name = 'Plant Orders'): void {
  setInput('connector-wizard-sql-name', name)
  setInput('connector-wizard-sql-type', 'postgres')
  setInput('connector-wizard-sql-host', 'example.test')
  setInput('connector-wizard-sql-database', 'erp')
  setInput('connector-wizard-sql-username', 'reader')
  setInput('connector-wizard-sql-password', 'test-secret')
}

async function flushUi(cycles = 8): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await nextTick()
  }
}

function setInput(testId: string, value: string): void {
  const el = document.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement | HTMLSelectElement | null
  if (!el) throw new Error(`missing ${testId}`)
  el.value = value
  el.dispatchEvent(new Event('input'))
  el.dispatchEvent(new Event('change'))
}

describe('IntegrationConnectorWizard', () => {
  let app: VueApp | null = null
  let host: HTMLDivElement
  const saved = vi.fn()
  const persisted = vi.fn()
  const closed = vi.fn()

  beforeEach(() => {
    apiFetchMock.mockReset()
    saved.mockReset()
    persisted.mockReset()
    closed.mockReset()
    useLocale().setLocale('zh-CN')
    host = document.createElement('div')
    document.body.appendChild(host)
  })

  afterEach(() => {
    app?.unmount()
    app = null
    host.remove()
    features.on.clear()
  })

  function mountWizard(props: { open: boolean; initialKind?: 'sql' | 'http' | 'k3' | 'plm' | 'yida' | null }): void {
    app = createApp(IntegrationConnectorWizard, {
      ...props,
      onSaved: saved,
      onPersisted: persisted,
      onClose: closed,
    })
    app.mount(host)
  }

  function postedBodies(url: string): unknown[] {
    return apiFetchMock.mock.calls
      .filter(([calledUrl, init]) => calledUrl === url && (init as RequestInit | undefined)?.method === 'POST')
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)))
  }

  it('does not render the wizard root when open is false', async () => {
    mountWizard({ open: false, initialKind: 'sql' })
    await flushUi()
    expect(document.querySelector('[data-testid="connector-wizard"]')).toBeNull()
  })

  it('shows the kind picker when open and initialKind is null', async () => {
    mountWizard({ open: true, initialKind: null })
    await flushUi()
    const kinds = document.querySelector('[data-testid="connector-wizard-kinds"]')
    expect(kinds).not.toBeNull()
    expect(kinds?.textContent).toContain('SQL 数据库')
    expect(kinds?.textContent).toContain('HTTP 接口')
    expect(kinds?.textContent).toContain('K3 WISE')
    expect(kinds?.textContent).toContain('PLM')
    expect(kinds?.textContent).toContain('宜搭')
  })

  it('runs the SQL happy path without asking the user to type an id', async () => {
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (url === '/api/data-sources/test' && method === 'POST') {
        return jsonResponse({ ok: true, data: { success: true } })
      }
      if (url === '/api/data-sources' && method === 'POST') {
        return jsonResponse({ ok: true })
      }
      if (String(url).includes('/schema')) {
        return jsonResponse({ ok: true, data: { tables: [{ name: 'orders' }], views: [{ name: 'order_view' }] } })
      }
      if (url === '/api/integration/external-systems' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { name: string; kind: string }
        return jsonResponse({
          ok: true,
          data: {
            id: 'sys-sql-1',
            tenantId: 'default',
            workspaceId: null,
            name: body.name,
            kind: body.kind,
            role: 'source',
            status: 'active',
          },
        })
      }
      if (String(url).includes('/api/integration/external-systems/') && String(url).includes('/test')) {
        return jsonResponse({ ok: true, data: { ok: true } })
      }
      throw new Error(`unexpected apiFetch ${method} ${url}`)
    })

    mountWizard({ open: true, initialKind: 'sql' })
    await flushUi()

    expect(document.querySelector('[data-testid="connector-wizard"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="connector-wizard-kinds"]')).toBeNull()
    expect(document.querySelector('[data-testid="ds-field-id"]')).toBeNull()
    expect(host.textContent).not.toMatch(/connectionId|数据源 ID|data source id/i)

    setInput('connector-wizard-sql-name', 'Plant Orders')
    setInput('connector-wizard-sql-type', 'postgres')
    setInput('connector-wizard-sql-host', 'db.internal')
    setInput('connector-wizard-sql-port', '5432')
    setInput('connector-wizard-sql-database', 'erp')
    setInput('connector-wizard-sql-username', 'reader')
    setInput('connector-wizard-sql-password', 'db-secret')
    ;(document.querySelector('[data-testid="connector-wizard-sql-submit"]') as HTMLButtonElement).click()
    await flushUi(16)

    const draftBodies = postedBodies('/api/data-sources/test')
    const createBodies = postedBodies('/api/data-sources')
    expect(draftBodies).toHaveLength(1)
    expect(createBodies).toHaveLength(1)
    expect(draftBodies[0]).toEqual(createBodies[0])
    expect(createBodies[0]).toMatchObject({
      name: 'Plant Orders',
      type: 'postgres',
      options: { readOnly: true },
    })
    expect(String((createBodies[0] as { id?: string }).id)).toMatch(/^plant-orders-[a-z0-9]{6}$/)

    const objectSelect = document.querySelector('[data-testid="connector-wizard-object"]') as HTMLSelectElement
    expect(objectSelect).not.toBeNull()
    expect(objectSelect.textContent).toContain('orders')
    expect(objectSelect.textContent).toContain('order_view')
    setInput('connector-wizard-object', 'orders')
    ;(document.querySelector('[data-testid="connector-wizard-sql-submit"]') as HTMLButtonElement).click()
    await flushUi(16)

    const upserts = postedBodies('/api/integration/external-systems') as Array<{
      kind: string
      connectionId: string
      config: { object: string }
      role: string
    }>
    expect(upserts).toHaveLength(1)
    expect(upserts[0].kind).toBe('data-source:sql-readonly')
    expect(upserts[0].connectionId).toBe((createBodies[0] as { id: string }).id)
    expect(upserts[0].config).toEqual({ object: 'orders' })
    expect(upserts[0].role).toBe('source')
    expect(upserts[0].createOnly).toBe(true)
    expect(upserts[0]).not.toHaveProperty('id')
    expect(saved).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-testid="connector-wizard-connected"]')?.textContent).toContain('已连接')
  })

  it('does not test or create SQL when the password is blank', async () => {
    mountWizard({ open: true, initialKind: 'sql' })
    await flushUi()
    setInput('connector-wizard-sql-name', 'No Secret')
    setInput('connector-wizard-sql-host', 'db.internal')
    setInput('connector-wizard-sql-database', 'erp')
    setInput('connector-wizard-sql-username', 'reader')
    setInput('connector-wizard-sql-password', '')
    ;(document.querySelector('[data-testid="connector-wizard-sql-submit"]') as HTMLButtonElement).click()
    await flushUi()

    expect(document.querySelector('[data-testid="connector-wizard-error"]')?.textContent).toContain('请填写密码')
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it('does not test SQL when the database is blank or the port is not an integer', async () => {
    mountWizard({ open: true, initialKind: 'sql' })
    await flushUi()
    setInput('connector-wizard-sql-name', 'Plant Orders')
    setInput('connector-wizard-sql-host', 'db.internal')
    setInput('connector-wizard-sql-username', 'reader')
    setInput('connector-wizard-sql-password', 'db-secret')
    ;(document.querySelector('[data-testid="connector-wizard-sql-submit"]') as HTMLButtonElement).click()
    await flushUi()
    expect(document.querySelector('[data-testid="connector-wizard-error"]')?.textContent).toContain('请填写数据库')
    expect(apiFetchMock).not.toHaveBeenCalled()

    setInput('connector-wizard-sql-database', 'erp')
    setInput('connector-wizard-sql-port', 'abc')
    ;(document.querySelector('[data-testid="connector-wizard-sql-submit"]') as HTMLButtonElement).click()
    await flushUi()
    expect(document.querySelector('[data-testid="connector-wizard-error"]')?.textContent).toContain('端口须为正整数')
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it('upserts HTTP with config.baseUrl and omits blank credentials', async () => {
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (url === '/api/integration/external-systems' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { name: string; kind: string }
        return jsonResponse({
          ok: true,
          data: {
            id: 'sys-http-1',
            tenantId: 'default',
            workspaceId: null,
            name: body.name,
            kind: body.kind,
            role: 'source',
            status: 'active',
          },
        })
      }
      if (String(url).includes('/api/integration/external-systems/') && String(url).includes('/test')) {
        return jsonResponse({ ok: true, data: { ok: true } })
      }
      throw new Error(`unexpected apiFetch ${method} ${url}`)
    })

    mountWizard({ open: true, initialKind: 'http' })
    await flushUi()
    expect(document.querySelector('[data-testid="connector-wizard-http-objects-note"]')?.textContent).toContain('对象和路径由实施人员在实施设置中补充')
    expect(document.querySelector('[data-testid="connector-wizard-http-flow"]')?.textContent?.trim()).toBe('暂不可在流程中使用')

    setInput('connector-wizard-http-name', 'Vendor API')
    setInput('connector-wizard-http-base-url', 'https://api.example.test')
    setInput('connector-wizard-http-auth-mode', 'apiKey')
    setInput('connector-wizard-http-api-key', 'key-value')
    ;(document.querySelector('[data-testid="connector-wizard-http-submit"]') as HTMLButtonElement).click()
    await flushUi(16)

    const upserts = postedBodies('/api/integration/external-systems') as Array<Record<string, unknown>>
    expect(upserts).toHaveLength(1)
    expect(upserts[0].kind).toBe('http')
    expect(upserts[0].config).toEqual({ baseUrl: 'https://api.example.test' })
    expect(upserts[0].credentials).toEqual({ apiKey: 'key-value' })
    expect(upserts[0].createOnly).toBe(true)
    expect(upserts[0]).not.toHaveProperty('id')
    expect(saved).toHaveBeenCalledTimes(1)
  })

  it('does not save HTTP when the Base URL is not http or the API key is blank', async () => {
    mountWizard({ open: true, initialKind: 'http' })
    await flushUi()
    setInput('connector-wizard-http-name', 'Vendor API')
    setInput('connector-wizard-http-base-url', 'ftp://api.example.test')
    setInput('connector-wizard-http-api-key', 'key-value')
    ;(document.querySelector('[data-testid="connector-wizard-http-submit"]') as HTMLButtonElement).click()
    await flushUi()
    expect(document.querySelector('[data-testid="connector-wizard-error"]')?.textContent).toContain('Base URL 须为 http 或 https')
    expect(postedBodies('/api/integration/external-systems')).toHaveLength(0)

    setInput('connector-wizard-http-base-url', 'https://api.example.test')
    setInput('connector-wizard-http-api-key', '')
    ;(document.querySelector('[data-testid="connector-wizard-http-submit"]') as HTMLButtonElement).click()
    await flushUi()
    expect(document.querySelector('[data-testid="connector-wizard-error"]')?.textContent).toContain('请填写 API Key')
    expect(postedBodies('/api/integration/external-systems')).toHaveLength(0)

    setInput('connector-wizard-http-auth-mode', 'bearer')
    await flushUi()
    ;(document.querySelector('[data-testid="connector-wizard-http-submit"]') as HTMLButtonElement).click()
    await flushUi()
    expect(document.querySelector('[data-testid="connector-wizard-error"]')?.textContent).toContain('请填写 Bearer token')
    expect(postedBodies('/api/integration/external-systems')).toHaveLength(0)

    setInput('connector-wizard-http-auth-mode', 'basic')
    await flushUi()
    ;(document.querySelector('[data-testid="connector-wizard-http-submit"]') as HTMLButtonElement).click()
    await flushUi()
    expect(document.querySelector('[data-testid="connector-wizard-error"]')?.textContent).toContain('请填写用户名')
    expect(postedBodies('/api/integration/external-systems')).toHaveLength(0)
  })

  it('says the HTTP connection was saved when the later test fails, and can test again', async () => {
    let testCalls = 0
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (url === '/api/integration/external-systems' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { name: string; kind: string }
        return jsonResponse({
          ok: true,
          data: {
            id: 'sys-http-1',
            tenantId: 'default',
            workspaceId: null,
            name: body.name,
            kind: body.kind,
            role: 'source',
            status: 'active',
          },
        })
      }
      if (String(url).includes('/api/integration/external-systems/') && String(url).includes('/test')) {
        testCalls += 1
        if (testCalls === 1) {
          return jsonResponse({ ok: true, data: { ok: false, code: 'FETCH_FAILED', message: 'dial tcp 10.0.0.8' } })
        }
        return jsonResponse({ ok: true, data: { ok: true } })
      }
      throw new Error(`unexpected apiFetch ${method} ${url}`)
    })

    mountWizard({ open: true, initialKind: 'http' })
    await flushUi()
    setInput('connector-wizard-http-name', 'Vendor API')
    setInput('connector-wizard-http-base-url', 'https://api.example.test')
    setInput('connector-wizard-http-api-key', 'key-value')
    ;(document.querySelector('[data-testid="connector-wizard-http-submit"]') as HTMLButtonElement).click()
    await flushUi(16)

    const error = document.querySelector('[data-testid="connector-wizard-error"]')
    expect(error?.textContent).toContain('已保存，连接测试未通过')
    expect(error?.textContent).not.toContain('10.0.0.8')
    expect(saved).not.toHaveBeenCalled()
    expect(persisted).toHaveBeenCalledTimes(2)
    expect(document.querySelector('[data-testid="connector-wizard-http-submit"]')?.textContent).toContain('再测连接')

    ;(document.querySelector('[data-testid="connector-wizard-http-submit"]') as HTMLButtonElement).click()
    await flushUi(16)
    expect(postedBodies('/api/integration/external-systems')).toHaveLength(1)
    expect(testCalls).toBe(2)
    expect(saved).toHaveBeenCalledTimes(1)
  })

  it('says the SQL connection was saved when the later test fails, and can test again', async () => {
    let testCalls = 0
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (url === '/api/data-sources/test' && method === 'POST') {
        return jsonResponse({ ok: true, data: { success: true } })
      }
      if (url === '/api/data-sources' && method === 'POST') {
        return jsonResponse({ ok: true })
      }
      if (String(url).includes('/schema')) {
        return jsonResponse({ ok: true, data: { tables: [{ name: 'orders' }], views: [] } })
      }
      if (url === '/api/integration/external-systems' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { name: string; kind: string }
        return jsonResponse({
          ok: true,
          data: {
            id: 'sys-sql-1',
            tenantId: 'default',
            workspaceId: null,
            name: body.name,
            kind: body.kind,
            role: 'source',
            status: 'active',
          },
        })
      }
      if (String(url).includes('/api/integration/external-systems/') && String(url).includes('/test')) {
        testCalls += 1
        if (testCalls === 1) {
          return jsonResponse({ ok: true, data: { ok: false, code: 'FETCH_FAILED', message: 'dial tcp 10.0.0.8' } })
        }
        return jsonResponse({ ok: true, data: { ok: true } })
      }
      throw new Error(`unexpected apiFetch ${method} ${url}`)
    })

    mountWizard({ open: true, initialKind: 'sql' })
    await flushUi()
    setInput('connector-wizard-sql-name', 'Plant Orders')
    setInput('connector-wizard-sql-host', 'db.internal')
    setInput('connector-wizard-sql-database', 'erp')
    setInput('connector-wizard-sql-username', 'reader')
    setInput('connector-wizard-sql-password', 'db-secret')
    ;(document.querySelector('[data-testid="connector-wizard-sql-submit"]') as HTMLButtonElement).click()
    await flushUi(16)
    setInput('connector-wizard-object', 'orders')
    ;(document.querySelector('[data-testid="connector-wizard-sql-submit"]') as HTMLButtonElement).click()
    await flushUi(16)

    const error = document.querySelector('[data-testid="connector-wizard-error"]')
    expect(error?.textContent).toContain('已保存，连接测试未通过')
    expect(error?.textContent).not.toContain('10.0.0.8')
    expect(saved).not.toHaveBeenCalled()
    expect(persisted).toHaveBeenCalledTimes(2)
    expect(document.querySelector('[data-testid="connector-wizard-sql-submit"]')?.textContent).toContain('再测连接')

    ;(document.querySelector('[data-testid="connector-wizard-sql-submit"]') as HTMLButtonElement).click()
    await flushUi(16)
    expect(postedBodies('/api/integration/external-systems')).toHaveLength(1)
    expect(testCalls).toBe(2)
    expect(saved).toHaveBeenCalledTimes(1)
  })

  it('explains K3 and links to the K3 page without a form', async () => {
    mountWizard({ open: true, initialKind: 'k3' })
    await flushUi()
    const panel = document.querySelector('[data-testid="connector-wizard-k3"]')
    expect(panel).not.toBeNull()
    expect(panel?.querySelector('input, select, textarea, button')).toBeNull()
    expect(document.querySelector('[data-testid="connector-wizard-k3-submit"]')).toBeNull()
    expect(document.querySelector('[data-testid="connector-wizard-k3-preset-link"]')?.getAttribute('href')).toBe('/integrations/k3-wise')
    expect(panel?.textContent).toContain('这里不能填写')
    expect(panel?.textContent).not.toMatch(/授权码|autoSubmit|提交|审核/)
    expect(postedBodies('/api/integration/external-systems')).toHaveLength(0)
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it('shows a values-free error when SQL create fails', async () => {
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (url === '/api/data-sources/test' && method === 'POST') {
        return jsonResponse({ ok: true, data: { success: true } })
      }
      if (url === '/api/data-sources' && method === 'POST') {
        return new Response(JSON.stringify({
          ok: false,
          error: { code: 'CONFLICT', message: 'Data source with id demo-materials already exists' },
        }), { status: 409, headers: { 'Content-Type': 'application/json' } })
      }
      throw new Error(`unexpected apiFetch ${method} ${url}`)
    })

    mountWizard({ open: true, initialKind: 'sql' })
    await flushUi()
    setInput('connector-wizard-sql-name', 'Demo Materials')
    setInput('connector-wizard-sql-host', '127.0.0.1')
    setInput('connector-wizard-sql-database', 'connector_demo')
    setInput('connector-wizard-sql-username', 'reader')
    setInput('connector-wizard-sql-password', 'db-secret')
    ;(document.querySelector('[data-testid="connector-wizard-sql-submit"]') as HTMLButtonElement).click()
    await flushUi(16)

    const error = document.querySelector('[data-testid="connector-wizard-error"]')
    expect(error?.textContent).toContain('连接测试已通过，但创建数据源失败')
    expect(error?.textContent).not.toContain('demo-materials')
    expect(error?.textContent).not.toContain('already exists')
    expect(document.querySelector('[data-testid="connector-wizard-object"]')).toBeNull()
  })

  it('says the SQL draft test failed and did not save when the draft test fails', async () => {
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (url === '/api/data-sources/test' && method === 'POST') {
        return jsonResponse({ ok: true, data: { success: false, error: { message: 'password authentication failed for user reader' } } })
      }
      throw new Error(`unexpected apiFetch ${method} ${url}`)
    })

    mountWizard({ open: true, initialKind: 'sql' })
    await flushUi()
    setInput('connector-wizard-sql-name', 'Plant Orders')
    setInput('connector-wizard-sql-host', 'db.internal')
    setInput('connector-wizard-sql-database', 'erp')
    setInput('connector-wizard-sql-username', 'reader')
    setInput('connector-wizard-sql-password', 'wrong-secret')
    ;(document.querySelector('[data-testid="connector-wizard-sql-submit"]') as HTMLButtonElement).click()
    await flushUi(16)

    const error = document.querySelector('[data-testid="connector-wizard-error"]')
    expect(error?.textContent).toContain('连接测试未通过，尚未保存。请检查地址、端口、账号和密码。')
    expect(error?.textContent).not.toContain('password authentication')
    expect(postedBodies('/api/data-sources')).toHaveLength(0)
  })

  it.each([
    [403, '你没有新建数据库连接的权限，尚未保存。请联系管理员。', 'admin-only secret'],
    [503, '服务没能完成测试，尚未保存。请稍后再试。', 'internal stack trace'],
  ])('keeps a SQL draft unsent and explains HTTP %s without the server text', async (status, sentence, leaked) => {
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (url === '/api/data-sources/test' && method === 'POST') {
        return jsonResponse({ ok: false, error: { message: leaked } }, status)
      }
      throw new Error(`unexpected apiFetch ${method} ${url}`)
    })
    mountWizard({ open: true, initialKind: 'sql' })
    await flushUi()
    setInput('connector-wizard-sql-name', 'Plant Orders')
    setInput('connector-wizard-sql-host', 'db.internal')
    setInput('connector-wizard-sql-database', 'erp')
    setInput('connector-wizard-sql-username', 'reader')
    setInput('connector-wizard-sql-password', 'wrong-secret')
    ;(document.querySelector('[data-testid="connector-wizard-sql-submit"]') as HTMLButtonElement).click()
    await flushUi(16)

    const error = document.querySelector('[data-testid="connector-wizard-error"]')
    expect(error?.textContent).toContain(sentence)
    expect(error?.textContent).not.toContain(leaked)
    expect(error?.textContent).not.toContain('连接测试未通过')
    expect(postedBodies('/api/data-sources')).toHaveLength(0)
  })

  it('says the service did not respond when the SQL draft test never answers', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/data-sources/test') throw new TypeError('Failed to fetch')
      throw new Error(`unexpected apiFetch ${url}`)
    })
    mountWizard({ open: true, initialKind: 'sql' })
    await flushUi()
    setInput('connector-wizard-sql-name', 'Plant Orders')
    setInput('connector-wizard-sql-host', 'db.internal')
    setInput('connector-wizard-sql-database', 'erp')
    setInput('connector-wizard-sql-username', 'reader')
    setInput('connector-wizard-sql-password', 'wrong-secret')
    ;(document.querySelector('[data-testid="connector-wizard-sql-submit"]') as HTMLButtonElement).click()
    await flushUi(16)

    const error = document.querySelector('[data-testid="connector-wizard-error"]')
    expect(error?.textContent).toContain('服务没能完成测试，尚未保存。请稍后再试。')
    expect(error?.textContent).not.toContain('Failed to fetch')
    expect(postedBodies('/api/data-sources')).toHaveLength(0)
  })

  it('shows the name-conflict sentence for a new HTTP connection and does not turn it into an edit', async () => {
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (url === '/api/integration/external-systems' && method === 'POST') return nameConflictResponse()
      if (String(url).includes('/test')) return jsonResponse({ ok: true, data: { ok: true } })
      throw new Error(`unexpected apiFetch ${method} ${url}`)
    })
    mountWizard({ open: true, initialKind: 'http' })
    await flushUi()
    setInput('connector-wizard-http-name', 'Vendor API')
    setInput('connector-wizard-http-base-url', 'https://api.example.test')
    setInput('connector-wizard-http-api-key', 'test-secret')
    ;(document.querySelector('[data-testid="connector-wizard-http-submit"]') as HTMLButtonElement).click()
    await flushUi(16)

    const error = document.querySelector('[data-testid="connector-wizard-error"]')
    expect(error?.textContent?.trim()).toBe('已有同名连接，请换一个名称。')
    expect(error?.textContent).not.toContain('duplicate name')
    expect(document.querySelector('[data-testid="connector-wizard-connected"]')).toBeNull()
    expect(saved).not.toHaveBeenCalled()
    expect(persisted).not.toHaveBeenCalled()
    expect((document.querySelector('[data-testid="connector-wizard-http-name"]') as HTMLInputElement).value).toBe('Vendor API')
    expect(document.querySelector('[data-testid="connector-wizard-http-submit"]')?.textContent).toContain('连接')
    expect(document.querySelector('[data-testid="connector-wizard-http-submit"]')?.textContent).not.toContain('再测')

    const upserts = postedBodies('/api/integration/external-systems') as Array<Record<string, unknown>>
    expect(upserts).toHaveLength(1)
    expect(upserts[0].createOnly).toBe(true)
    expect(upserts[0].name).toBe('Vendor API')
    expect(upserts[0]).not.toHaveProperty('id')
  })

  it('shows the English name-conflict sentence', async () => {
    useLocale().setLocale('en')
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (url === '/api/integration/external-systems' && method === 'POST') return nameConflictResponse()
      throw new Error(`unexpected apiFetch ${method} ${url}`)
    })
    mountWizard({ open: true, initialKind: 'http' })
    await flushUi()
    setInput('connector-wizard-http-name', 'Vendor API')
    setInput('connector-wizard-http-base-url', 'https://api.example.test')
    setInput('connector-wizard-http-api-key', 'test-secret')
    ;(document.querySelector('[data-testid="connector-wizard-http-submit"]') as HTMLButtonElement).click()
    await flushUi(16)
    expect(document.querySelector('[data-testid="connector-wizard-error"]')?.textContent?.trim())
      .toBe('A connection with this name already exists. Choose another name.')
  })

  it('stops SQL before creating a data source when the same scope already has that name', async () => {
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (String(url).startsWith('/api/integration/external-systems') && method === 'GET') {
        return jsonResponse({
          ok: true,
          data: [{
            id: 'sys-existing',
            tenantId: 'default',
            workspaceId: null,
            name: '  Plant Orders  ',
            kind: 'http',
            role: 'source',
            status: 'active',
          }],
        })
      }
      if (url === '/api/data-sources/test' || url === '/api/data-sources') {
        return jsonResponse({ ok: true, data: { success: true } })
      }
      throw new Error(`unexpected apiFetch ${method} ${url}`)
    })
    mountWizard({ open: true, initialKind: 'sql' })
    await flushUi()
    fillSqlForm('Plant Orders')
    ;(document.querySelector('[data-testid="connector-wizard-sql-submit"]') as HTMLButtonElement).click()
    await flushUi(16)

    expect(document.querySelector('[data-testid="connector-wizard-error"]')?.textContent?.trim()).toBe('已有同名连接，请换一个名称。')
    expect(postedBodies('/api/data-sources')).toHaveLength(0)
    expect(postedBodies('/api/data-sources/test')).toHaveLength(0)
    expect(postedBodies('/api/integration/external-systems')).toHaveLength(0)
    expect((document.querySelector('[data-testid="connector-wizard-sql-name"]') as HTMLInputElement).value).toBe('Plant Orders')
    const listed = apiFetchMock.mock.calls.some(([url, init]) => (
      String(url).startsWith('/api/integration/external-systems') && ((init as RequestInit | undefined)?.method ?? 'GET') === 'GET'
    ))
    expect(listed).toBe(true)
  })

  it('does not treat the same name in another workspace as a conflict', async () => {
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (String(url).startsWith('/api/integration/external-systems') && method === 'GET') {
        return jsonResponse({
          ok: true,
          data: [{
            id: 'sys-other',
            tenantId: 'default',
            workspaceId: 'other-ws',
            name: 'Plant Orders',
            kind: 'http',
            role: 'source',
            status: 'active',
          }],
        })
      }
      if (url === '/api/data-sources/test' && method === 'POST') return jsonResponse({ ok: true, data: { success: true } })
      if (url === '/api/data-sources' && method === 'POST') return jsonResponse({ ok: true })
      if (String(url).includes('/schema')) return jsonResponse({ ok: true, data: { tables: [{ name: 'orders' }], views: [] } })
      throw new Error(`unexpected apiFetch ${method} ${url}`)
    })
    mountWizard({ open: true, initialKind: 'sql' })
    await flushUi()
    fillSqlForm('Plant Orders')
    ;(document.querySelector('[data-testid="connector-wizard-sql-submit"]') as HTMLButtonElement).click()
    await flushUi(16)
    expect(postedBodies('/api/data-sources')).toHaveLength(1)
    expect(document.querySelector('[data-testid="connector-wizard-error"]')?.textContent ?? '').not.toContain('已有同名连接')
    expect(document.querySelector('[data-testid="connector-wizard-object"]')).not.toBeNull()
  })

  it.each([['the one it asked for', undefined], ['the one the server gave it', 'ds-from-the-server']])(
    'registers the data source by %s, again after a failure', async (_which, given) => {
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (String(url).startsWith('/api/integration/external-systems') && method === 'GET') {
        return jsonResponse({ ok: true, data: [] })
      }
      if (url === '/api/data-sources/test' && method === 'POST') return jsonResponse({ ok: true, data: { success: true } })
      if (url === '/api/data-sources' && method === 'POST') return jsonResponse({ ok: true, ...(given ? { data: { id: given } } : {}) })
      if (String(url).includes('/schema')) return jsonResponse({ ok: true, data: { tables: [{ name: 'orders' }], views: [] } })
      if (url === '/api/integration/external-systems' && method === 'POST') return nameConflictResponse()
      throw new Error(`unexpected apiFetch ${method} ${url}`)
    })
    mountWizard({ open: true, initialKind: 'sql' })
    await flushUi()
    fillSqlForm('Plant Orders')
    ;(document.querySelector('[data-testid="connector-wizard-sql-submit"]') as HTMLButtonElement).click()
    await flushUi(16)
    setInput('connector-wizard-object', 'orders')
    ;(document.querySelector('[data-testid="connector-wizard-sql-submit"]') as HTMLButtonElement).click()
    await flushUi(16)
    ;(document.querySelector('[data-testid="connector-wizard-sql-submit"]') as HTMLButtonElement).click()
    await flushUi(16)

    expect(postedBodies('/api/data-sources')).toHaveLength(1)
    expect(postedBodies('/api/data-sources/test')).toHaveLength(1)
    const createdId = given ?? (postedBodies('/api/data-sources')[0] as { id: string }).id
    const upserts = postedBodies('/api/integration/external-systems') as Array<Record<string, unknown>>
    expect(upserts).toHaveLength(2)
    expect(upserts[0].connectionId).toBe(createdId)
    expect(upserts[1].connectionId).toBe(createdId)
    expect(upserts[0].createOnly).toBe(true)
    expect(upserts[1].createOnly).toBe(true)
    expect(upserts[0]).not.toHaveProperty('id')
    expect(upserts[1]).not.toHaveProperty('id')
    expect(document.querySelector('[data-testid="connector-wizard-error"]')?.textContent?.trim()).toBe('已有同名连接，请换一个名称。')
    expect(saved).not.toHaveBeenCalled()
    expect((document.querySelector('[data-testid="connector-wizard-sql-name"]') as HTMLInputElement).value).toBe('Plant Orders')
  })

  it.each([['names none', {}], ['names an empty one', { id: '' }]])(
    'binds nothing and creates no second data source in strict organization mode when the answer %s', async (_which, data) => {
    features.on.add('multiOrgStrict')
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (String(url).startsWith('/api/integration/external-systems') && method === 'GET') return jsonResponse({ ok: true, data: [] })
      if (url === '/api/data-sources/test' && method === 'POST') return jsonResponse({ ok: true, data: { success: true } })
      if (url === '/api/data-sources' && method === 'POST') return jsonResponse({ ok: true, data }, 201)
      return jsonResponse({ ok: true, data: { tables: [{ name: 'orders' }], views: [] } })
    })
    mountWizard({ open: true, initialKind: 'sql' })
    await flushUi()
    fillSqlForm('Plant Orders')
    const submit = () => document.querySelector('[data-testid="connector-wizard-sql-submit"]') as HTMLButtonElement
    submit().click()
    await flushUi(16)

    expect(document.querySelector('[data-testid="connector-wizard-error"]')?.textContent ?? 'nothing').toContain('数据源已创建，但没有拿到它的编号')
    expect(submit().disabled).toBe(true)
    submit().click()
    await flushUi(16)
    expect(postedBodies('/api/data-sources')).toHaveLength(1)
    expect(postedBodies('/api/integration/external-systems')).toHaveLength(0)
    expect(apiFetchMock.mock.calls.some(([url]) => String(url).includes('/schema'))).toBe(false)
  })

  it('shows that HTTP can be used in a flow only when that metadata says so', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse({
          ok: true,
          data: [
            { kind: 'data-source:sql-readonly', label: 'SQL', roles: ['source'], supports: ['read'], advanced: false, automationCallable: false },
            { kind: 'http', label: 'HTTP', roles: ['source'], supports: ['read'], advanced: false, automationCallable: true },
          ],
        })
      }
      throw new Error(`unexpected apiFetch GET ${url}`)
    })
    mountWizard({ open: true, initialKind: 'http' })
    await flushUi(12)
    expect(document.querySelector('[data-testid="connector-wizard-http-flow"]')?.textContent?.trim()).toBe('可在流程中使用')
  })

  it('shows that HTTP cannot be used in a flow when the metadata field is missing or the list fails', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse({
          ok: true,
          data: [
            { kind: 'http', label: 'HTTP', roles: ['source'], supports: ['read'], advanced: false },
            { kind: 'data-source:sql-readonly', label: 'SQL', roles: ['source'], supports: ['read'], advanced: false, automationCallable: true },
          ],
        })
      }
      throw new Error(`unexpected apiFetch GET ${url}`)
    })
    mountWizard({ open: true, initialKind: 'http' })
    await flushUi(12)
    expect(document.querySelector('[data-testid="connector-wizard-http-flow"]')?.textContent?.trim()).toBe('暂不可在流程中使用')

    app?.unmount()
    apiFetchMock.mockImplementation(async () => new Response(JSON.stringify({
      ok: false,
      error: { code: 'ADAPTER_LIST_FAILED', message: 'nope' },
    }), { status: 500, headers: { 'Content-Type': 'application/json' } }))
    mountWizard({ open: true, initialKind: 'http' })
    await flushUi(12)
    expect(document.querySelector('[data-testid="connector-wizard-http-flow"]')?.textContent?.trim()).toBe('暂不可在流程中使用')
  })

  function mountReopenable(initialKind: 'sql' | 'http'): { open: boolean; initialKind: 'sql' | 'http' } {
    const props = reactive({ open: true, initialKind })
    app = createApp({
      render: () => h(IntegrationConnectorWizard, { ...props, onSaved: saved, onPersisted: persisted, onClose: closed }),
    })
    app.mount(host)
    return props
  }

  async function reopen(props: { open: boolean }): Promise<void> {
    props.open = false
    await flushUi()
    props.open = true
    await flushUi()
  }

  const input = (testId: string) => document.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement
  const click = (testId: string) => (input(testId) as unknown as HTMLButtonElement).click()

  it('drops a SQL creation that finishes after the wizard was closed and opened again', async () => {
    let finishCreate = (): void => {}
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/data-sources/test') return jsonResponse({ ok: true, data: { success: true } })
      if (url === '/api/data-sources' && init?.method === 'POST') {
        await new Promise<void>((resolve) => { finishCreate = resolve })
        return jsonResponse({ ok: true })
      }
      return jsonResponse({ ok: true, data: { tables: [{ name: 'old_table' }], views: [] } })
    })
    const props = mountReopenable('sql')
    await flushUi()
    fillSqlForm('Old plant')
    click('connector-wizard-sql-submit')
    await flushUi()
    expect(postedBodies('/api/data-sources')).toHaveLength(1)
    expect(input('connector-wizard-sql-host').disabled, 'locked while the request is out').toBe(true)

    await reopen(props)
    fillSqlForm('New plant')
    finishCreate()
    await flushUi(16)
    expect(input('connector-wizard-object')).toBeNull()
    expect(host.textContent).not.toContain('old_table')
    expect(input('connector-wizard-sql-password').value).toBe('test-secret')
    expect(input('connector-wizard-sql-submit').textContent).toContain('测试并创建')
    expect(input('connector-wizard-sql-submit')).toHaveProperty('disabled', false)
  })

  it('does not close a newly opened wizard when an earlier HTTP test finishes', async () => {
    let finishTest = (): void => {}
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/sys-http-1/test')) {
        await new Promise<void>((resolve) => { finishTest = resolve })
        return jsonResponse({ ok: true, data: { ok: true } })
      }
      if (url === '/api/integration/external-systems' && init?.method === 'POST') {
        return jsonResponse({ ok: true, data: { id: 'sys-http-1', name: 'Old', kind: 'http', role: 'source', status: 'active' } })
      }
      return jsonResponse({ ok: true, data: [] })
    })
    const props = mountReopenable('http')
    await flushUi()
    setInput('connector-wizard-http-name', 'Old')
    setInput('connector-wizard-http-base-url', 'https://old.example.test')
    setInput('connector-wizard-http-api-key', 'test-secret')
    click('connector-wizard-http-submit')
    await flushUi(16)
    expect(saved, 'the test is still out').not.toHaveBeenCalled()
    expect(input('connector-wizard-http-base-url').disabled).toBe(true)
    expect(input('connector-wizard-http-locked').textContent).toContain('请关闭向导后重新连接')

    await reopen(props)
    persisted.mockReset()
    finishTest()
    await flushUi(16)
    expect(saved).not.toHaveBeenCalled()
    expect(persisted, 'the list behind the wizard still refreshes').toHaveBeenCalledTimes(1)
    expect(input('connector-wizard-connected')).toBeNull()
    expect(input('connector-wizard-http-base-url').disabled).toBe(false)
  })

  it('locks the SQL connection fields once the data source exists, and says how to use another address', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/data-sources/test') return jsonResponse({ ok: true, data: { success: true } })
      if (String(url).includes('/schema')) return jsonResponse({ ok: true, data: { tables: [{ name: 'orders' }], views: [] } })
      return jsonResponse({ ok: true, data: [] })
    })
    mountWizard({ open: true, initialKind: 'sql' })
    await flushUi()
    fillSqlForm()
    const target = ['type', 'host', 'port', 'database', 'username', 'password'].map((name) => `connector-wizard-sql-${name}`)
    expect(target.map((id) => input(id).disabled)).toEqual(target.map(() => false))
    click('connector-wizard-sql-submit')
    await flushUi(16)
    expect(input('connector-wizard-object').disabled).toBe(false)
    expect(target.map((id) => input(id).disabled)).toEqual(target.map(() => true))
    expect(input('connector-wizard-sql-name').disabled).toBe(false)
    expect(input('connector-wizard-sql-locked').textContent).toContain('请关闭向导后重新连接')
  })
})
