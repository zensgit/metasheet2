import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App as VueApp, type Component } from 'vue'
import { useLocale } from '../src/composables/useLocale'
// integration-guard flake fix (sibling of the IntegrationWorkbenchView.spec.ts fix, same root cause):
// a dynamic `await import(...)` inside a test body charges the imported SFC's first-time
// resolve/transform cost against THAT test's own testTimeout. Hoisting to a static top-level import
// moves the one-time cost into the file's collect/transform phase instead (not testTimeout-bounded).
import View from '../src/views/IntegrationK3WiseSetupView.vue'

const apiFetchMock = vi.fn()

vi.mock('../src/utils/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

function mockIntegrationApi(): void {
  apiFetchMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/integration/external-systems?')) {
      return jsonResponse([])
    }
    if (url === '/api/integration/staging/descriptors') {
      return jsonResponse([
        {
          id: 'standard_materials',
          name: 'Standard materials',
          fields: ['code', 'name'],
          fieldDetails: [
            { id: 'code', name: 'Code', type: 'text' },
            { id: 'name', name: 'Name', type: 'text' },
          ],
        },
        {
          id: 'bom_cleanse',
          name: 'BOM cleanse',
          fields: ['parentCode', 'childCode'],
          fieldDetails: [
            { id: 'parentCode', name: 'Parent code', type: 'text' },
            { id: 'childCode', name: 'Child code', type: 'text' },
          ],
        },
      ])
    }
    if (url === '/api/integration/staging/install') {
      return jsonResponse({
        sheetIds: {
          plm_raw_items: 'sheet_plm_raw_items',
          standard_materials: 'sheet_standard_materials',
          bom_cleanse: 'sheet_bom_cleanse',
          integration_exceptions: 'sheet_integration_exceptions',
          integration_run_log: 'sheet_integration_run_log',
        },
        viewIds: {
          plm_raw_items: 'view_plm_raw_items',
          standard_materials: 'view_standard_materials',
          bom_cleanse: 'view_bom_cleanse',
          integration_exceptions: 'view_integration_exceptions',
          integration_run_log: 'view_integration_run_log',
        },
        openLinks: {
          plm_raw_items: '/multitable/sheet_plm_raw_items/view_plm_raw_items?baseId=base_k3',
          standard_materials: '/multitable/sheet_standard_materials/view_standard_materials?baseId=base_k3',
          bom_cleanse: '/multitable/sheet_bom_cleanse/view_bom_cleanse?baseId=base_k3',
          integration_exceptions: '/multitable/sheet_integration_exceptions/view_integration_exceptions?baseId=base_k3',
          integration_run_log: '/multitable/sheet_integration_run_log/view_integration_run_log?baseId=base_k3',
        },
        targets: [
          {
            id: 'standard_materials',
            name: 'Standard Materials',
            sheetId: 'sheet_standard_materials',
            viewId: 'view_standard_materials',
            baseId: 'base_k3',
            openLink: '/multitable/sheet_standard_materials/view_standard_materials?baseId=base_k3',
          },
          {
            id: 'bom_cleanse',
            name: 'BOM Cleanse',
            sheetId: 'sheet_bom_cleanse',
            viewId: 'view_bom_cleanse',
            baseId: 'base_k3',
            openLink: '/multitable/sheet_bom_cleanse/view_bom_cleanse?baseId=base_k3',
          },
        ],
        warnings: [],
      })
    }
    return jsonResponse({})
  })
}

async function flushUi(cycles = 4): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    // Macrotask hop: drain timer-scheduled continuations too. Microtask+nextTick alone is enough on
    // newer Node schedulers but NOT on Node 20 (the CI runtime) — these specs' first CI run exposed
    // that the fetch-mock chains need a timer turn before the view leaves its loading state.
    await new Promise((resolve) => setTimeout(resolve, 0))
    await nextTick()
  }
}

function registerRouterLinkStub(app: VueApp<Element>): void {
  app.component('router-link', {
    props: ['to'],
    template: '<a :href="to"><slot /></a>',
  })
}

function inputByLabel(container: HTMLElement, labelText: string): HTMLInputElement {
  const label = Array.from(container.querySelectorAll('label')).find((item) => item.textContent?.includes(labelText))
  const input = label?.querySelector('input')
  if (!(input instanceof HTMLInputElement)) throw new Error(`input not found for label: ${labelText}`)
  return input
}

describe('IntegrationK3WiseSetupView', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    apiFetchMock.mockReset()
    mockIntegrationApi()
    if (typeof localStorage?.clear === 'function') localStorage.clear()
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    // Lane F zh assertions flip the shared locale singleton — always restore the jsdom default.
    useLocale().setLocale('en')
  })

  it('keeps first-run K3 setup focused while folding expert controls', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    registerRouterLinkStub(app)
    app.mount(container)
    await flushUi()

    const workbenchLink = container.querySelector('[data-testid="generic-workbench-link"]') as HTMLAnchorElement
    expect(workbenchLink?.getAttribute('href')).toBe('/integrations/workbench')
    expect(workbenchLink?.textContent).toContain('进入数据工厂')
    expect(container.textContent).toContain('K3 WISE 是数据工厂里的物料 / BOM 预设模板')
    expect(container.textContent).toContain('1. 接通 K3')
    expect(container.textContent).toContain('2. 准备多维表')
    expect(container.textContent).toContain('基础连接')
    expect(container.textContent).toContain('K3 WebAPI 快速预设')
    expect(container.textContent).toContain('Tenant ID（高级上下文）')
    expect(container.textContent).toContain('普通单租户部署可留空或使用 default')
    expect(container.textContent).toContain('Workspace ID（高级，可选）')
    expect(container.textContent).toContain('endpoint path 在高级设置中维护')
    expect(container.textContent).toContain('WebAPI 状态')
    expect(container.textContent).toContain('not saved')
    expect(container.textContent).toContain('高级 SQL Server 通道')
    expect(container.textContent).toContain('allowlist 表/视图')
    expect(container.textContent).toContain('多维表清洗准备')
    expect(container.textContent).toContain('如果当前只有 MetaSheet staging 多维表')
    expect(container.textContent).toContain('K3 单据模板')
    expect(container.textContent).toContain('K3 WISE 物料')
    expect(container.textContent).toContain('FNumber')
    expect(container.textContent).toContain('"Data"')
    expect(container.textContent).not.toContain('authorityCode')

    const advancedSections = Array.from(container.querySelectorAll('details.k3-setup__details')) as HTMLDetailsElement[]
    expect(advancedSections).toHaveLength(3)
    expect(advancedSections.every((section) => section.open === false)).toBe(true)

    const sideRailSections = Array.from(container.querySelectorAll('details.k3-setup__collapsible-panel')) as HTMLDetailsElement[]
    expect(sideRailSections).toHaveLength(2)
    expect(sideRailSections.every((section) => section.open === false)).toBe(true)

    const baseUrlInput = Array.from(container.querySelectorAll('input')).find((input) => input.placeholder === 'http://k3-server:port') as HTMLInputElement
    baseUrlInput.value = 'http://k3.local/K3API/'
    baseUrlInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    expect(container.textContent).toContain('当前 Base URL 和 endpoint path 都含 /K3API')
  })

  it('sends tenant scope when testing the saved WebAPI system', async () => {
    const system = {
      id: 'k3_sys_1',
      tenantId: 'default',
      workspaceId: null,
      name: 'K3 WISE WebAPI',
      kind: 'erp:k3-wise-webapi',
      role: 'target',
      status: 'active',
      hasCredentials: true,
      config: {
        version: 'K3 WISE 15.x',
        baseUrl: 'http://k3.local',
      },
      capabilities: {},
    }
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/integration/external-systems?kind=erp%3Ak3-wise-webapi')) {
        return jsonResponse([system])
      }
      if (url.startsWith('/api/integration/external-systems?kind=erp%3Ak3-wise-sqlserver')) {
        return jsonResponse([])
      }
      if (url === '/api/integration/external-systems/k3_sys_1/test?tenantId=default') {
        const body = JSON.parse(String(init?.body || '{}'))
        expect(body).toMatchObject({
          tenantId: 'default',
          workspaceId: null,
          skipHealth: true,
        })
        return jsonResponse({
          ok: true,
          status: 200,
          authenticated: true,
          system: {
            ...system,
            lastTestedAt: '2026-05-12T10:00:00.000Z',
            lastError: null,
          },
        })
      }
      if (url === '/api/integration/staging/descriptors') {
        return jsonResponse([])
      }
      return jsonResponse({})
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    registerRouterLinkStub(app)
    app.mount(container)
    await flushUi()

    const button = Array.from(container.querySelectorAll('button')).find((item) => item.textContent?.includes('测试 WebAPI')) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    button.click()
    await flushUi(8)

    expect(container.textContent).toContain('connected')
    expect(container.textContent).toContain('WebAPI 连接测试完成')
  })

  it('saves a disabled K3 connection without enabling it, and says it is still disabled', async () => {
    const system = {
      id: 'k3_sys_1', tenantId: 'default', workspaceId: null, name: 'K3 WISE WebAPI', kind: 'erp:k3-wise-webapi',
      role: 'target', status: 'inactive', hasCredentials: true, capabilities: {},
      config: { version: 'K3 WISE 15.x', baseUrl: 'http://k3.local', authMode: 'authority-code', tokenPath: '/token' },
    }
    const saves: Record<string, unknown>[] = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url.startsWith('/api/integration/external-systems')) {
        saves.push(JSON.parse(String(init.body)))
        return jsonResponse(system)
      }
      if (url.startsWith('/api/integration/external-systems?kind=erp%3Ak3-wise-webapi')) return jsonResponse([system])
      if (url.startsWith('/api/integration/external-systems?kind=')) return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      return jsonResponse({})
    })
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    registerRouterLinkStub(app)
    app.mount(container)
    await flushUi()

    const button = Array.from(container.querySelectorAll('button')).find((item) => item.textContent?.trim().startsWith('保存')) as HTMLButtonElement
    button.click()
    await flushUi(8)

    expect(saves).toHaveLength(1)
    expect(saves[0]).toMatchObject({ id: 'k3_sys_1' })
    expect(saves[0]).not.toHaveProperty('status')
    expect(container.textContent).toContain('WebAPI 连接仍为停用')
  })

  it('keeps SQL executor diagnostics collapsed behind a concise operator summary', async () => {
    const longDiagnostic = 'x'.repeat(3200)
    const sqlSystem = {
      id: 'k3_sql_1',
      tenantId: 'default',
      workspaceId: null,
      name: 'K3 WISE SQL Server',
      kind: 'erp:k3-wise-sqlserver',
      role: 'source',
      status: 'error',
      hasCredentials: true,
      config: {
        mode: 'readonly',
        server: 'sql.local',
        database: 'AIS_TEST',
        allowedTables: ['dbo.t_ICItem'],
      },
    }
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/integration/external-systems?kind=erp%3Ak3-wise-webapi')) {
        return jsonResponse([])
      }
      if (url.startsWith('/api/integration/external-systems?kind=erp%3Ak3-wise-sqlserver')) {
        return jsonResponse([sqlSystem])
      }
      if (url === '/api/integration/external-systems/k3_sql_1/test?tenantId=default') {
        return jsonResponse({
          ok: false,
          code: 'SQLSERVER_EXECUTOR_MISSING',
          message: `SQLSERVER_EXECUTOR_MISSING: ${longDiagnostic}`,
          diagnostics: {
            server: 'sql.local',
            package: longDiagnostic,
          },
          system: {
            ...sqlSystem,
            lastError: 'SQLSERVER_EXECUTOR_MISSING: inject queryExecutor when creating K3WiseSqlServerChannel',
          },
        })
      }
      if (url === '/api/integration/staging/descriptors') {
        return jsonResponse([])
      }
      return jsonResponse({})
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    registerRouterLinkStub(app)
    app.mount(container)
    await flushUi()

    const button = Array.from(container.querySelectorAll('button')).find((item) => item.textContent?.includes('测试 SQL Server')) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    button.click()
    await flushUi(8)

    const summary = container.querySelector('[data-testid="connection-test-summary"]') as HTMLElement | null
    const diagnostics = container.querySelector('[data-testid="connection-test-diagnostics"]') as HTMLDetailsElement | null
    expect(summary).not.toBeNull()
    expect(summary!.textContent).toContain('SQLSERVER_EXECUTOR_MISSING')
    expect(summary!.textContent).toContain('当前部署未注入 SQL 执行器')
    expect(summary!.textContent).not.toContain(longDiagnostic.slice(0, 80))
    expect(diagnostics).not.toBeNull()
    expect(diagnostics!.open).toBe(false)
    expect(diagnostics!.textContent).toContain('展开原始诊断 JSON')
  })

  it('warns and normalizes a plain Project ID on the K3 setup page', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    registerRouterLinkStub(app)
    app.mount(container)
    await flushUi()

    const projectInput = inputByLabel(container, 'Project ID')
    const scopeStatus = container.querySelector('[data-testid="k3-setup-project-id-scope-status"]') as HTMLElement
    expect(container.querySelector('[data-testid="k3-setup-project-id-scope-warning"]')).toBeNull()
    expect(scopeStatus.textContent).toContain('default:integration-core')

    projectInput.value = 'project_default'
    projectInput.dispatchEvent(new Event('input', { bubbles: true }))
    projectInput.dispatchEvent(new Event('change', { bubbles: true }))
    projectInput.dispatchEvent(new Event('blur', { bubbles: true }))
    await flushUi()

    const warning = container.querySelector('[data-testid="k3-setup-project-id-scope-warning"]') as HTMLElement | null
    expect(warning).not.toBeNull()
    expect(warning!.textContent).toContain('不是 integration 作用域')
    expect(warning!.textContent).toContain('规范化为 integration 作用域')
    expect(scopeStatus.textContent).toContain('当前为非 integration 作用域：project_default')

    ;(container.querySelector('[data-testid="normalize-k3-setup-project-id"]') as HTMLButtonElement).click()
    await flushUi()

    expect(projectInput.value).toBe('project_default:integration-core')
    expect(container.querySelector('[data-testid="k3-setup-project-id-scope-warning"]')).toBeNull()
    expect(scopeStatus.textContent).toContain('project_default:integration-core')
    expect(container.textContent).toContain('Project ID 已规范化为 project_default:integration-core')
  })

  it('shows a dedicated SQL Server port field and splits pasted host-port input', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    registerRouterLinkStub(app)
    app.mount(container)
    await flushUi()

    const sqlSection = Array.from(container.querySelectorAll('details'))
      .find((item) => item.textContent?.includes('高级 SQL Server 通道')) as HTMLDetailsElement | undefined
    expect(sqlSection).toBeTruthy()
    const sqlToggle = sqlSection!.querySelector('input[type="checkbox"]') as HTMLInputElement
    sqlToggle.checked = true
    sqlToggle.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()

    const serverInput = inputByLabel(container, 'Server / Host')
    const portInput = inputByLabel(container, 'Port')
    expect(portInput.value).toBe('1433')
    expect(container.textContent).toContain('粘贴 10.0.0.8,1433')

    serverInput.value = '10.0.0.9,14330'
    serverInput.dispatchEvent(new Event('input', { bubbles: true }))
    serverInput.dispatchEvent(new Event('blur', { bubbles: true }))
    await flushUi()

    expect(serverInput.value).toBe('10.0.0.9')
    expect(portInput.value).toBe('14330')
  })

  it('opens installed staging multitable sheets from the setup page', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    registerRouterLinkStub(app)
    app.mount(container)
    await flushUi()

    const projectInput = inputByLabel(container, 'Project ID')
    projectInput.value = 'k3-poc'
    projectInput.dispatchEvent(new Event('input', { bubbles: true }))
    const baseInput = inputByLabel(container, 'Base ID')
    baseInput.value = 'base_k3'
    baseInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    const button = Array.from(container.querySelectorAll('button')).find((item) => item.textContent?.includes('安装 Staging 多维表')) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    button.click()
    await flushUi(8)

    expect(apiFetchMock).toHaveBeenCalledWith('/api/integration/staging/install', expect.objectContaining({
      method: 'POST',
      body: expect.stringContaining('"projectId":"k3-poc"'),
    }))
    expect(container.textContent).toContain('物料清洗')
    expect(container.textContent).toContain('BOM 清洗')
    expect(container.textContent).toContain('业务主要在这里修正物料编码')
    expect(container.textContent).not.toContain('sheet_standard_materials / view_standard_materials')

    const materialLink = container.querySelector('[data-testid="open-staging-standard_materials"]') as HTMLAnchorElement
    const bomLink = container.querySelector('[data-testid="open-staging-bom_cleanse"]') as HTMLAnchorElement
    expect(materialLink?.getAttribute('href')).toBe('/multitable/sheet_standard_materials/view_standard_materials?baseId=base_k3')
    expect(materialLink?.textContent).toContain('打开多维表')
    expect(bomLink?.getAttribute('href')).toBe('/multitable/sheet_bom_cleanse/view_bom_cleanse?baseId=base_k3')
  })

  it('IU-1: humanizes dead-letter errorCode in the K3 setup mini-list and NEVER renders the raw errorMessage (RATIFIED addendum)', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/integration/external-systems?')) return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url.startsWith('/api/integration/runs?') && url.includes('pipelineId=pipe_iu1')) return jsonResponse([])
      if (url.startsWith('/api/integration/dead-letters?') && url.includes('pipelineId=pipe_iu1')) {
        return jsonResponse([
          {
            id: 'dl_k3_known',
            tenantId: 'default',
            workspaceId: null,
            pipelineId: 'pipe_iu1',
            runId: 'run_iu1',
            idempotencyKey: 'K-1',
            errorCode: 'VALIDATION_FAILED',
            errorMessage: 'SENTINEL-RAW-MESSAGE-K3',
            retryCount: 0,
            status: 'open',
          },
          {
            id: 'dl_k3_unknown',
            tenantId: 'default',
            workspaceId: null,
            pipelineId: 'pipe_iu1',
            runId: 'run_iu1',
            idempotencyKey: 'K-2',
            errorCode: 'TOTALLY_UNKNOWN_CODE',
            errorMessage: 'ANOTHER-SENTINEL-K3',
            retryCount: 0,
            status: 'open',
          },
        ])
      }
      return jsonResponse({})
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    registerRouterLinkStub(app)
    app.mount(container)
    await flushUi()

    const materialPipelineInput = inputByLabel(container, '物料 Pipeline ID')
    materialPipelineInput.value = 'pipe_iu1'
    materialPipelineInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    const refreshButton = Array.from(container.querySelectorAll('button')).find((item) => item.textContent?.includes('刷新物料状态')) as HTMLButtonElement
    expect(refreshButton).toBeDefined()
    expect(refreshButton.disabled).toBe(false)
    refreshButton.click()
    await flushUi(8)

    // Test environment defaults useLocale() to 'en' (jsdom navigator.language, no localStorage override).
    const knownLabel = container.querySelector('[data-testid="k3-dead-letter-label-dl_k3_known"]') as HTMLElement
    expect(knownLabel).not.toBeNull()
    expect(knownLabel.textContent).toContain('Data validation failed.')
    expect(container.querySelector('[data-testid="k3-dead-letter-code-dl_k3_known"]')?.textContent).toContain('VALIDATION_FAILED')
    expect(container.textContent).not.toContain('SENTINEL-RAW-MESSAGE')
    expect(container.innerHTML).not.toContain('SENTINEL-RAW-MESSAGE')

    // Unregistered code falls back to the generic unknown label in the PROMINENT slot; raw code stays
    // in the secondary/collapsed spot (expert retention).
    const unknownLabel = container.querySelector('[data-testid="k3-dead-letter-label-dl_k3_unknown"]') as HTMLElement
    expect(unknownLabel).not.toBeNull()
    expect(unknownLabel.textContent).toContain('Unknown error')
    expect(unknownLabel.textContent).not.toContain('TOTALLY_UNKNOWN_CODE')
    expect(container.querySelector('[data-testid="k3-dead-letter-code-dl_k3_unknown"]')?.textContent).toContain('TOTALLY_UNKNOWN_CODE')
    expect(container.textContent).not.toContain('ANOTHER-SENTINEL-K3')
  })

  it('lane F: run.errorSummary never renders raw — registered errorCode label or fixed values-free fallback (zh+en)', async () => {
    const runBase = {
      tenantId: 'default',
      workspaceId: null,
      pipelineId: 'pipe_f',
      mode: 'manual',
      status: 'failed',
      rowsRead: 3,
      rowsCleaned: 2,
      rowsWritten: 0,
      rowsFailed: 3,
      startedAt: '2026-07-07T01:00:00.000Z',
    }
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/integration/external-systems?')) return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url.startsWith('/api/integration/runs?') && url.includes('pipelineId=pipe_f')) {
        return jsonResponse([
          // No errorCode anywhere → the FIXED values-free fallback copy must render.
          { ...runBase, id: 'run_f_fallback', errorSummary: 'SENTINEL-RAW-🙅 secret=hunter2' },
          // Paired REGISTERED errorCode → its humanized label must render instead.
          { ...runBase, id: 'run_f_coded', errorSummary: 'SENTINEL-RAW-🙅-COKED', errorCode: 'VALIDATION_FAILED' },
        ])
      }
      if (url.startsWith('/api/integration/dead-letters?') && url.includes('pipelineId=pipe_f')) return jsonResponse([])
      return jsonResponse({})
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    registerRouterLinkStub(app)
    app.mount(container)
    await flushUi()

    const materialPipelineInput = inputByLabel(container, '物料 Pipeline ID')
    materialPipelineInput.value = 'pipe_f'
    materialPipelineInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    const refreshButton = Array.from(container.querySelectorAll('button')).find((item) => item.textContent?.includes('刷新物料状态')) as HTMLButtonElement
    refreshButton.click()
    await flushUi(8)

    // Sentinel must be absent from the ENTIRE rendered DOM (text and markup alike).
    expect(container.textContent).not.toContain('SENTINEL-RAW-🙅')
    expect(container.innerHTML).not.toContain('SENTINEL-RAW-🙅')
    expect(container.textContent).not.toContain('hunter2')

    // jsdom defaults useLocale() to 'en'.
    const fallback = container.querySelector('[data-testid="k3-run-error-run_f_fallback"]') as HTMLElement
    expect(fallback).not.toBeNull()
    expect(fallback.textContent).toContain('Run failed — see server logs/diagnostics for details.')

    const coded = container.querySelector('[data-testid="k3-run-error-run_f_coded"]') as HTMLElement
    expect(coded).not.toBeNull()
    expect(coded.textContent).toContain('Data validation failed.')
    expect(coded.textContent).not.toContain('VALIDATION_FAILED')

    // zh: same closed layer, zh copy (fixed fallback + zh label).
    useLocale().setLocale('zh-CN')
    await flushUi()
    expect(fallback.textContent).toContain('运行失败，详情见服务端日志/诊断。')
    expect(coded.textContent).toContain('数据校验未通过')
    expect(container.textContent).not.toContain('SENTINEL-RAW-🙅')
    useLocale().setLocale('en')
  })

  it('lane F: saved-system lastError and the WebAPI status line render only fixed values-free copy', async () => {
    const sentinel = 'SENTINEL-RAW-🙅 Login failed for user sa'
    const webApiSystem = {
      id: 'k3_sys_leak',
      tenantId: 'default',
      workspaceId: null,
      name: 'K3 WISE WebAPI',
      kind: 'erp:k3-wise-webapi',
      role: 'target',
      status: 'error',
      hasCredentials: true,
      config: { version: 'K3 WISE 15.x', baseUrl: 'http://k3.local' },
      capabilities: {},
      lastError: sentinel,
    }
    const sqlSystem = {
      id: 'k3_sql_leak',
      tenantId: 'default',
      workspaceId: null,
      name: 'K3 WISE SQL Server',
      kind: 'erp:k3-wise-sqlserver',
      role: 'source',
      status: 'error',
      hasCredentials: true,
      config: { mode: 'readonly', server: 'sql.local', database: 'AIS', allowedTables: ['dbo.t_ICItem'] },
      lastError: 'SQLSERVER_EXECUTOR_MISSING: inject queryExecutor SENTINEL-RAW-🙅',
    }
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/integration/external-systems?kind=erp%3Ak3-wise-webapi')) return jsonResponse([webApiSystem])
      if (url.startsWith('/api/integration/external-systems?kind=erp%3Ak3-wise-sqlserver')) return jsonResponse([sqlSystem])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      return jsonResponse({})
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    registerRouterLinkStub(app)
    app.mount(container)
    await flushUi(8)

    expect(container.textContent).not.toContain('SENTINEL-RAW-🙅')
    expect(container.innerHTML).not.toContain('SENTINEL-RAW-🙅')
    expect(container.textContent).not.toContain('Login failed for user')

    // Generic backend lastError → fixed fallback copy (en default in jsdom).
    const savedError = container.querySelector('[data-testid="k3-saved-system-error-k3_sys_leak"]') as HTMLElement
    expect(savedError).not.toBeNull()
    expect(savedError.textContent).toContain('Last connection test failed — see server logs and the diagnostics JSON.')

    // Executor-missing lastError → the pre-existing fixed safe-reason copy (regex-mapped, not echoed).
    const sqlSavedError = container.querySelector('[data-testid="k3-saved-system-error-k3_sql_leak"]') as HTMLElement
    expect(sqlSavedError).not.toBeNull()
    expect(sqlSavedError.textContent).toContain('当前部署未注入 SQL 执行器')
    expect(sqlSavedError.textContent).not.toContain('inject queryExecutor')

    // The WebAPI status line (failed branch keyed off system.lastError) is fixed copy too.
    expect(container.textContent).toContain('Last connection test failed — see server logs and the diagnostics JSON.')
  })

  it('lane F: connection-test failure keeps the summary values-free and scrubs free-text keys from the diagnostics JSON', async () => {
    const sentinel = 'SENTINEL-RAW-🙅 TLS handshake to 10.0.0.8 failed'
    const system = {
      id: 'k3_sys_t',
      tenantId: 'default',
      workspaceId: null,
      name: 'K3 WISE WebAPI',
      kind: 'erp:k3-wise-webapi',
      role: 'target',
      status: 'active',
      hasCredentials: true,
      config: { version: 'K3 WISE 15.x', baseUrl: 'http://k3.local' },
      capabilities: {},
    }
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/integration/external-systems?kind=erp%3Ak3-wise-webapi')) return jsonResponse([system])
      if (url.startsWith('/api/integration/external-systems?kind=erp%3Ak3-wise-sqlserver')) return jsonResponse([])
      if (url === '/api/integration/external-systems/k3_sys_t/test?tenantId=default') {
        return jsonResponse({
          ok: false,
          code: 'K3_WISE_TEST_FAILED',
          message: sentinel,
          diagnostics: { server: 'k3.local' },
          system: { ...system, status: 'error', lastError: sentinel },
        })
      }
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      return jsonResponse({})
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    registerRouterLinkStub(app)
    app.mount(container)
    await flushUi()

    const button = Array.from(container.querySelectorAll('button')).find((item) => item.textContent?.includes('测试 WebAPI')) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    button.click()
    await flushUi(8)

    // Neither the prominent summary nor the collapsed diagnostics JSON may carry the raw message.
    expect(container.textContent).not.toContain('SENTINEL-RAW-🙅')
    expect(container.innerHTML).not.toContain('SENTINEL-RAW-🙅')
    expect(container.textContent).not.toContain('TLS handshake')

    const summary = container.querySelector('[data-testid="connection-test-summary"]') as HTMLElement
    expect(summary).not.toBeNull()
    expect(summary.textContent).toContain('WebAPI 测试失败：服务端错误详情已按 values-free 纪律收起')

    // The expert JSON panel is retained (structure, codes) — free-text keys are placeholder-scrubbed.
    const diagnostics = container.querySelector('[data-testid="connection-test-diagnostics"]') as HTMLDetailsElement
    expect(diagnostics).not.toBeNull()
    expect(diagnostics.textContent).toContain('K3_WISE_TEST_FAILED')
    expect(diagnostics.textContent).toContain('已按 values-free 纪律隐藏')
  })

  // G10 终审 F05 — this page led with "K3 目标永久只读、不写回" while still offering 执行物料 / 执行 BOM
  // and an 允许真实执行 checkbox three panels down. The copy and the controls now say one thing.
  it('G10: the K3 preset page offers no live-run control, only dry-run plus the read-only notice', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    registerRouterLinkStub(app)
    app.mount(container)
    await flushUi()

    const buttonText = Array.from(container.querySelectorAll('button')).map((button) => button.textContent?.trim() ?? '')
    expect(buttonText).not.toContain('执行物料')
    expect(buttonText).not.toContain('执行 BOM')

    // Dry-run is a READ the frozen ruling deliberately keeps (external-write-dry-run.cjs) — hiding it
    // would remove the only thing this page can still do, which is the E4-05 failure mode.
    expect(buttonText).toContain('Dry-run 物料')
    expect(buttonText).toContain('Dry-run BOM')

    // The consent toggle for a push that can never happen is gone with the buttons.
    const checkLabels = Array.from(container.querySelectorAll('label')).map((label) => label.textContent ?? '')
    expect(checkLabels.some((text) => text.includes('允许真实执行 Pipeline'))).toBe(false)

    const notice = container.querySelector('[data-testid="k3-live-run-fenced-notice"]')
    expect(notice).not.toBeNull()
    expect(notice?.textContent).toContain('只读')

    expect(container.textContent).toContain('仅 dry-run')
    expect(container.textContent).toContain('K3 目标只能 dry-run')
    // F09: the run-log blurb no longer advertises a Save-only push on a page that cannot do one.
    expect(container.textContent).not.toContain('Save-only 推送和回写结果')
  })

  // G10 终审 — this page shipped its own copy of parseIntegrationResponse that threw a bare Error, so the
  // view's catch could never humanize anything no matter what it called. One parser now, and the catch
  // binds the error instead of discarding it.
  it('G10: a dry-run failure carrying a registered code renders its label; an unregistered one keeps values-free copy', async () => {
    let detailsCode = 'VALIDATION_FAILED'
    const serverProse = 'SENTINEL-SERVER-PROSE row 42 rejected'
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/integration/external-systems?')) return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url.endsWith('/dry-run')) {
        // PipelineRunnerError shape: class name on top, product code in details (http-routes.cjs
        // inferErrorCode / inferHttpStatus).
        return new Response(
          JSON.stringify({ ok: false, error: { code: 'PipelineRunnerError', message: serverProse, details: { code: detailsCode } } }),
          { status: 422, headers: { 'Content-Type': 'application/json' } },
        )
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    registerRouterLinkStub(app)
    app.mount(container)
    await flushUi()

    const pipelineIdInput = inputByLabel(container, '物料 Pipeline ID')
    pipelineIdInput.value = 'pipe_material_1'
    pipelineIdInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    const dryRunButton = Array.from(container.querySelectorAll('button')).find((button) => button.textContent?.includes('Dry-run 物料')) as HTMLButtonElement
    expect(dryRunButton).toBeTruthy()
    expect(dryRunButton.disabled).toBe(false)
    dryRunButton.click()
    await flushUi(8)

    const status = container.querySelector('.k3-setup__status') as HTMLElement
    expect(status).not.toBeNull()
    expect(status.getAttribute('data-kind')).toBe('error')
    // Harness locale is 'en' (afterEach restores it), so this is the registered en label.
    expect(status.textContent).toContain('Data validation failed.')
    expect(status.textContent).not.toContain('提交 Pipeline 运行失败')
    // Values-free discipline holds either way: the server sentence never renders on this page.
    expect(container.textContent).not.toContain(serverProse)

    // An UNREGISTERED code must fall back to the page's FIXED copy — never to the server prose.
    if (app) app.unmount()
    container.remove()
    detailsCode = 'SOME_UNREGISTERED_RUNTIME_CODE'
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    registerRouterLinkStub(app)
    app.mount(container)
    await flushUi()

    const secondInput = inputByLabel(container, '物料 Pipeline ID')
    secondInput.value = 'pipe_material_1'
    secondInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    const secondButton = Array.from(container.querySelectorAll('button')).find((button) => button.textContent?.includes('Dry-run 物料')) as HTMLButtonElement
    secondButton.click()
    await flushUi(8)

    const fallbackStatus = container.querySelector('.k3-setup__status') as HTMLElement
    expect(fallbackStatus.textContent).toContain('提交 Pipeline 运行失败，详情见服务端日志。')
    expect(container.textContent).not.toContain(serverProse)
  })
})
