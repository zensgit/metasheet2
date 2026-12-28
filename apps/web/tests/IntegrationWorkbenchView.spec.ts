import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, type App as VueApp, type Component } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
// integration-guard flake fix (#4614 prerequisite): IntegrationWorkbenchView.vue is a ~5100-line SFC
// with ~20 imported subcomponents. A dynamic `await import(...)` INSIDE a test body pays that whole
// module graph's first-time resolve/transform cost against THAT test's own `testTimeout` (5000ms) —
// every other test in this file reuses the cached module for free once the first one has paid it.
// Under CI's default vitest thread-pool concurrency (47 spec files sharing a small runner's CPUs),
// that first-import cost was measured (locally, under induced CPU contention) to scale from
// ~600ms unloaded to 5000ms+ contended — reproducing the exact "Test timed out in 5000ms" failure
// on "wires the seven rail groups to real section anchors" (the first test in this file to import
// the view), while mount+flush measured 40-220ms regardless of contention (see PR body for the
// before/after evidence). A STATIC top-level import moves this same one-time cost into the file's
// collect/transform phase, which is NOT bounded by `testTimeout` — every test below now runs against
// an already-resolved module, at effectively 0ms.
import View from '../src/views/IntegrationWorkbenchView.vue'

// IU-2a: minimal ElCard stub — IntegrationWorkbenchView.vue now wraps each section in
// `<el-card shadow="never">` with the panel-head (title/description/action button) in the
// `#header` slot. Real Element Plus is not globally installed in this test's `createApp()`
// instances, so `<el-card>` needs a local stub registered as `ElCard` (Vue resolves the
// kebab-case template tag against the PascalCase component name) that renders both slots —
// dropping the header slot would silently delete every panel's title/description/action
// button from the test DOM.
const ElCard = defineComponent({
  name: 'ElCard',
  props: { shadow: { type: String, required: false, default: undefined } },
  setup(_props, { slots }) {
    return () => h('div', { class: 'el-card' }, [
      slots.header ? h('div', { class: 'el-card__header' }, slots.header()) : null,
      h('div', { class: 'el-card__body' }, slots.default?.()),
    ])
  },
})

const apiFetchMock = vi.fn()
const apiGetMock = vi.fn()

vi.mock('../src/utils/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  apiGet: (...args: unknown[]) => apiGetMock(...args),
}))

// 对接总览: the view's FIRST section fires GET /api/integration/hub/overview on mount, so every
// mock table in this file has to answer it. This is the empty answer — tests that care about the
// overview's CONTENT live in IntegrationHubOverviewSection.spec.ts, which drives the section
// directly; here it only has to not be an unexpected URL.
const EMPTY_HUB_OVERVIEW = {
  systemCount: 0,
  systems: [] as unknown[],
  dataSourceDirectory: { available: false },
}

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

function deferredResponse(): { promise: Promise<Response>; resolve: (data: unknown) => void } {
  let resolvePromise: (response: Response) => void = () => undefined
  const promise = new Promise<Response>((resolve) => {
    resolvePromise = resolve
  })
  return {
    promise,
    resolve: (data: unknown) => resolvePromise(jsonResponse(data)),
  }
}

function rawJsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

async function flushUi(cycles = 5): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    // Macrotask hop: drain timer-scheduled continuations too. Microtask+nextTick alone is enough on
    // newer Node schedulers but NOT on Node 20 (the CI runtime) — these specs' first CI run exposed
    // that the fetch-mock chains need a timer turn before the view leaves its loading state.
    await new Promise((resolve) => setTimeout(resolve, 0))
    await nextTick()
  }
}

async function readBlobText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') return blob.text()
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(blob)
  })
}

describe('IntegrationWorkbenchView', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null
  let originalCreateObjectURL: typeof URL.createObjectURL | undefined
  let originalRevokeObjectURL: typeof URL.revokeObjectURL | undefined
  let originalAnchorClick: typeof HTMLAnchorElement.prototype.click | undefined
  let originalConfirm: typeof window.confirm | undefined
  let createObjectURLMock: ReturnType<typeof vi.fn>
  let revokeObjectURLMock: ReturnType<typeof vi.fn>
  let anchorClickMock: ReturnType<typeof vi.fn>
  let confirmMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    // 整合切片 (2026-09-09): 连接管理 now embeds the folded-in 外接数据源 panel
    // (components/data-sources/DataSourcesPanel.vue), which owns a pinia store and lists sources
    // on mount. These mounts use bare createApp(View) with no plugins, so the store is given an
    // active pinia here instead of at all ~40 call sites; the list call gets a default empty
    // answer so every case that does not care about it renders a clean empty panel (cases that
    // DO care reset and re-implement apiGetMock themselves, exactly as before).
    setActivePinia(createPinia())
    apiGetMock.mockReset()
    apiGetMock.mockImplementation(async (url: string) => {
      if (url === '/api/data-sources') return { ok: true, data: { items: [] } }
      throw new Error(`unexpected apiGet ${url}`)
    })
    apiFetchMock.mockReset()
    if (typeof localStorage?.clear === 'function') localStorage.clear()
    originalCreateObjectURL = URL.createObjectURL
    originalRevokeObjectURL = URL.revokeObjectURL
    originalAnchorClick = HTMLAnchorElement.prototype.click
    originalConfirm = window.confirm
    createObjectURLMock = vi.fn(() => 'blob:data-factory-cleansed-export')
    revokeObjectURLMock = vi.fn()
    anchorClickMock = vi.fn()
    confirmMock = vi.fn(() => true)
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURLMock })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURLMock })
    Object.defineProperty(HTMLAnchorElement.prototype, 'click', { configurable: true, value: anchorClickMock })
    Object.defineProperty(window, 'confirm', { configurable: true, value: confirmMock })
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: originalCreateObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: originalRevokeObjectURL })
    Object.defineProperty(HTMLAnchorElement.prototype, 'click', { configurable: true, value: originalAnchorClick })
    Object.defineProperty(window, 'confirm', { configurable: true, value: originalConfirm })
    app = null
    container = null
  })

  // IU-2a quality gate: the rail↔view WIRING is pinned here (the rail component's own spec uses
  // fixture groups, so without this a dropped group — or the whole rail — in the view would pass
  // every existing test). Six IU-2a groups + the BA-UI-1 bridge-agent group (add-only extension,
  // docs/development/bridge-agent-admin-page-design-lock-20260707.md) + the 对接总览 group, each
  // anchoring an existing section id.
  it('wires the eight rail groups to real section anchors, overview FIRST', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:write']))
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/hub/overview?tenantId=default') return jsonResponse(EMPTY_HUB_OVERVIEW)
      throw new Error(`unexpected URL ${url}`)
    })
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', { props: ['to'], setup(_props, { slots }) { return () => h('a', slots.default?.()) } })
    app.mount(container)
    await flushUi(8)
    const root = container
    const expected: Array<[string, string]> = [
      // 对接总览: prepended, and ORDER is load-bearing here — this is the first screen.
      ['hub-overview', 'int-sec-hub-overview'],
      ['connection', 'int-sec-connection'],
      ['read-source', 'int-sec-read-source'],
      ['combination', 'int-sec-combination-config'],
      ['cleaning-mapping', 'int-sec-object-template'],
      ['run-push', 'int-sec-run-push'],
      ['monitoring', 'int-sec-monitoring'],
      // BA-UI-1: add-only — the six IU-2a pairs above are unchanged.
      ['bridge-agent', 'int-sec-bridge-agent'],
    ]
    for (const [groupId, sectionId] of expected) {
      const item = root.querySelector(`[data-testid="integration-rail-${groupId}"]`)
      expect(item, `rail group ${groupId} must render`).not.toBeNull()
      expect(root.querySelector(`#${sectionId}`), `section ${sectionId} must exist for ${groupId}`).not.toBeNull()
    }
    expect(root.querySelectorAll('[data-testid^="integration-rail-"]').length).toBe(8)
    // FIRST, not merely present: both in the rail and in the section column.
    const railIds = Array.from(root.querySelectorAll('[data-testid^="integration-rail-"]'))
      .map((el) => el.getAttribute('data-testid'))
    expect(railIds[0]).toBe('integration-rail-hub-overview')
    const sectionIds = Array.from(root.querySelectorAll('.integration-workbench__sections > section'))
      .map((el) => el.id)
    expect(sectionIds[0]).toBe('int-sec-hub-overview')
    expect(sectionIds[1]).toBe('int-sec-connection')
  })

  it('loads systems, object schemas, and previews a template payload', async () => {
    const previewBodies: Array<Record<string, unknown>> = []
    const pipelineBodies: Array<Record<string, unknown>> = []
    const runBodies: Array<{ url: string; body: Record<string, unknown> }> = []
    const externalSystemBodies: Array<Record<string, unknown>> = []
    let dryRunPreviewMode: 'record' | 'empty' = 'record'
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'http', label: 'HTTP API', roles: ['bidirectional'], supports: ['read', 'upsert'], advanced: false },
          { kind: 'erp:k3-wise-sqlserver', label: 'K3 WISE SQL Server Channel', roles: ['source', 'target'], supports: ['read'], advanced: true },
          { kind: 'metasheet:staging', label: 'MetaSheet staging multitable', roles: ['source'], supports: ['read'], advanced: false },
          { kind: 'metasheet:multitable', label: 'MetaSheet multitable', roles: ['target'], supports: ['testConnection', 'listObjects', 'getSchema', 'upsert'], advanced: false },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([
          { id: 'plm_1', tenantId: 'default', workspaceId: null, name: 'PLM Source', kind: 'http', role: 'source', status: 'active' },
          { id: 'k3_1', tenantId: 'default', workspaceId: null, name: 'K3 Target', kind: 'erp:k3-wise-webapi', role: 'target', status: 'active' },
          { id: 'crm_1', tenantId: 'default', workspaceId: null, name: 'CRM Bidirectional', kind: 'http', role: 'bidirectional', status: 'active' },
          {
            id: 'k3_sql',
            tenantId: 'default',
            workspaceId: null,
            name: 'K3 SQL Read Channel',
            kind: 'erp:k3-wise-sqlserver',
            role: 'source',
            status: 'error',
            lastError: 'SQLSERVER_EXECUTOR_MISSING: inject queryExecutor when creating K3WiseSqlServerChannel',
          },
        ])
      }
      if (url === '/api/integration/external-systems' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>
        externalSystemBodies.push(body)
        return jsonResponse({
          id: body.id,
          tenantId: body.tenantId,
          workspaceId: body.workspaceId ?? null,
          projectId: body.projectId,
          name: body.name,
          kind: body.kind,
          role: body.role,
          status: body.status,
          config: body.config,
          capabilities: body.capabilities,
        })
      }
      if (url === '/api/integration/staging/descriptors') {
        return jsonResponse([
          { id: 'standard_materials', name: 'Standard Materials', fields: ['code', 'name'] },
          { id: 'bom_cleanse', name: 'BOM Cleanse', fields: ['parentCode', 'childCode', 'quantity'] },
          { id: 'integration_exceptions', name: 'Integration Exceptions', fields: ['errorCode', 'errorMessage'] },
        ])
      }
      if (url === '/api/integration/staging/install') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        expect(body).toMatchObject({
          tenantId: 'default',
          workspaceId: null,
          projectId: 'project_1',
          baseId: null,
        })
        return jsonResponse({
          sheetIds: {
            standard_materials: 'sheet_materials',
            bom_cleanse: 'sheet_bom',
          },
          viewIds: {
            standard_materials: 'view_materials',
            bom_cleanse: 'view_bom',
          },
          openLinks: {
            standard_materials: '/multitable/sheet_materials/view_materials',
            bom_cleanse: '/multitable/sheet_bom/view_bom',
          },
          targets: [
            {
              id: 'standard_materials',
              name: '物料清洗',
              sheetId: 'sheet_materials',
              viewId: 'view_materials',
              openLink: '/multitable/sheet_materials/view_materials',
            },
            {
              id: 'bom_cleanse',
              name: 'BOM 清洗',
              sheetId: 'sheet_bom',
              viewId: 'view_bom',
              openLink: '/multitable/sheet_bom/view_bom',
            },
          ],
          warnings: [],
        })
      }
      if (url === '/api/integration/external-systems/plm_1/objects?tenantId=default') {
        return jsonResponse([{ name: 'materials', label: 'Materials', operations: ['read'] }])
      }
      if (url === '/api/integration/external-systems/plm_1/schema?tenantId=default&object=materials') {
        return jsonResponse({
          object: 'materials',
          fields: [
            { name: 'code', label: 'Code', type: 'string' },
            { name: 'name', label: 'Name', type: 'string' },
            { name: 'quantity', label: 'Quantity', type: 'number' },
          ],
        })
      }
      if (url === '/api/integration/external-systems/metasheet_staging_project_1/objects?tenantId=default') {
        return jsonResponse([
          {
            name: 'standard_materials',
            label: '物料清洗',
            operations: ['read'],
            source: 'metasheet:staging',
            schema: [
              { name: 'code', label: 'code', type: 'string' },
              { name: 'name', label: 'name', type: 'string' },
              { name: 'uom', label: 'uom', type: 'string' },
              { name: 'quantity', label: 'quantity', type: 'number' },
            ],
          },
        ])
      }
      if (url === '/api/integration/external-systems/metasheet_staging_project_1/schema?tenantId=default&object=standard_materials') {
        return jsonResponse({
          object: 'standard_materials',
          raw: {
            sheetId: 'sheet_materials',
            viewId: 'view_materials',
            openLink: '/multitable/sheet_materials/view_materials',
          },
          fields: [
            { name: 'code', label: 'code', type: 'string' },
            { name: 'name', label: 'name', type: 'string' },
            { name: 'uom', label: 'uom', type: 'string' },
            { name: 'quantity', label: 'quantity', type: 'number' },
          ],
        })
      }
      if (url === '/api/integration/external-systems/plm_1/test?tenantId=default') {
        return jsonResponse({
          ok: true,
          status: 200,
          system: {
            id: 'plm_1',
            tenantId: 'default',
            workspaceId: null,
            name: 'PLM Source',
            kind: 'http',
            role: 'source',
            status: 'active',
            lastTestedAt: '2026-05-12T00:00:00.000Z',
          },
        })
      }
      if (url === '/api/integration/external-systems/k3_1/objects?tenantId=default') {
        return jsonResponse([
          {
            name: 'material',
            label: 'K3 Material',
            source: 'documentTemplate',
            template: { id: 'k3wise.material.v1', bodyKey: 'Data', endpointPath: '/K3API/Material/Save' },
          },
        ])
      }
      if (url === '/api/integration/external-systems/k3_1/schema?tenantId=default&object=material') {
        return jsonResponse({
          object: 'material',
          template: { id: 'k3wise.material.v1', bodyKey: 'Data' },
          fields: [
            { name: 'FNumber', label: 'Material code', type: 'string', required: true },
            { name: 'FName', label: 'Material name', type: 'string', required: true },
            { name: 'FBaseUnitID', label: 'Base unit', type: 'string' },
            { name: 'FQty', label: 'Quantity', type: 'number', required: true },
          ],
        })
      }
      if (url === '/api/integration/external-systems/k3_1/test?tenantId=default') {
        return jsonResponse({
          ok: false,
          code: 'ERP_DOWN',
          message: 'ERP endpoint unavailable',
          system: {
            id: 'k3_1',
            tenantId: 'default',
            workspaceId: null,
            name: 'K3 Target',
            kind: 'erp:k3-wise-webapi',
            role: 'target',
            status: 'error',
            lastError: 'ERP endpoint unavailable',
          },
        })
      }
      if (url === '/api/integration/templates/preview') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        previewBodies.push(body)
        const baseResult = {
          valid: true,
          payload: { Data: { FNumber: 'MAT-001', FName: 'Bolt', FBaseUnitID: 'Pcs' } },
          targetRecord: { FNumber: 'MAT-001', FName: 'Bolt', FBaseUnitID: 'Pcs' },
          errors: [],
          transformErrors: [],
          validationErrors: [],
          schemaErrors: [],
        }
        // Faithful to the backend: targetPayloadPreview is returned ONLY when the request carried a
        // payloadTemplate (the DF-T1 no-write preview path); the legacy preview omits it.
        if (body.payloadTemplate) {
          return jsonResponse({
            ...baseResult,
            targetPayloadPreview: {
              eligibleForSaveOnly: true,
              unresolvedPlaceholders: [],
              unresolvedReferenceComponents: [],
              missingRequiredFields: [],
              fieldProvenance: { FNumber: 'staging', FName: 'staging', FUnitGroupID: 'template', FErpClsID: 'reference_table' },
              compositionSource: 'k3-save-body-composer',
              redactionSelfCheck: { applied: true, clean: true },
            },
          })
        }
        return jsonResponse(baseResult)
      }
      if (url === '/api/integration/pipelines') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        pipelineBodies.push(body)
        return jsonResponse({
          id: 'pipe_1',
          tenantId: 'default',
          workspaceId: null,
          name: body.name || 'Workbench pipeline',
          sourceSystemId: 'plm_1',
          sourceObject: 'materials',
          targetSystemId: 'k3_1',
          targetObject: 'material',
          mode: 'manual',
          idempotencyKeyFields: ['code'],
          options: body.options || {},
          status: 'active',
        })
      }
      if (url === '/api/integration/pipelines/pipe_1/dry-run' || url === '/api/integration/pipelines/pipe_1/run') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        runBodies.push({ url, body })
        return jsonResponse({
          pipelineId: 'pipe_1',
          dryRun: url.endsWith('/dry-run'),
          metrics: url.endsWith('/dry-run')
            ? dryRunPreviewMode === 'empty'
              ? { rowsRead: 0, rowsCleaned: 0, rowsWritten: 0 }
              : { rowsRead: 1, rowsCleaned: 1, rowsWritten: 0 }
            : { rowsRead: 1, rowsCleaned: 1, rowsWritten: 1 },
          preview: url.endsWith('/dry-run')
            ? dryRunPreviewMode === 'empty'
              ? { records: [], errors: [] }
              : {
                records: [
                  {
                    source: {
                      code: ' mat-001 ',
                      name: 'Bolt',
                      password: 'raw-source-secret',
                    },
                    transformed: {
                      FNumber: 'MAT-001',
                      FName: 'Bolt',
                      FQty: 2,
                    },
                    targetPayload: {
                      Data: {
                        FNumber: 'MAT-001',
                        FName: 'Bolt',
                      },
                    },
                    targetRequest: {
                      method: 'POST',
                      path: '/K3API/Material/Save',
                      query: {
                        access_token: 'raw-query-secret',
                      },
                    },
                  },
                ],
                }
            : null,
        })
      }
      if (url === '/api/integration/runs?tenantId=default&pipelineId=pipe_1&limit=5') {
        return jsonResponse([
          {
            id: 'run_1',
            tenantId: 'default',
            workspaceId: null,
            pipelineId: 'pipe_1',
            mode: 'manual',
            status: 'succeeded',
            rowsRead: 1,
            rowsCleaned: 1,
            rowsWritten: 0,
            rowsFailed: 0,
            startedAt: '2026-05-12T00:00:00.000Z',
          },
        ])
      }
      if (url === '/api/integration/dead-letters?tenantId=default&pipelineId=pipe_1&status=open&limit=5') {
        return jsonResponse([
          {
            id: 'dl_1',
            tenantId: 'default',
            workspaceId: null,
            pipelineId: 'pipe_1',
            runId: 'run_1',
            errorCode: 'VALIDATION_FAILED',
            errorMessage: 'missing required code',
            status: 'open',
            createdAt: '2026-05-12T00:00:01.000Z',
          },
        ])
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi()

    expect(container.textContent).toContain('实施设置')
    expect(container.textContent).toContain('返回连接器目录')
    expect(container.textContent).toContain('新增或管理连接')
    expect(container.textContent).toContain('使用 K3 WISE 预设')
    expect(container.textContent).toContain('已配置连接 4 个（可编辑 / 复制 / 停用 / 删除） · 4 个适配器 · 3 个 staging 表')
    expect(container.textContent).toContain('连接系统')
    expect(container.textContent).toContain('选择数据集')
    expect(container.textContent).toContain('多维表清洗')
    // G10: step 4 is 交付 (export / write into a Metasheet table), not 推送 — the K3 write-back it used
    // to promise has been permanently fenced in the runtime since 20260829.
    expect(container.textContent).toContain('Dry-run / 交付')
    expect(container.textContent).toContain('K3 目标只读不写回')
    expect(container.textContent).not.toContain('导出或 Save-only 写回')
    expect(container.querySelector('[data-testid="data-factory-quick-flow"]')?.textContent)
      .toContain('选来源系统 -> 2. 选来源数据集')
    expect(container.textContent).toContain('选择系统与数据集')
    expect(container.textContent).toContain('1. 来源对象选择')
    expect(container.textContent).toContain('2. 目标模板选择')
    expect(container.textContent).toContain('数据集与多维表清洗')
    expect(container.textContent).toContain('一行就是一条清洗内容')
    expect(container.textContent).toContain('新增自定义清洗项')
    expect(container.textContent).toContain('运行与推送')
    expect(container.querySelector('[data-testid="run-push-explainer"]')?.textContent).toContain('Dry-run 只读取来源数据')
    expect(container.querySelector('[data-testid="run-push-explainer"]')?.textContent).toContain('默认不 Submit、不 Audit')
    expect(container.querySelector('[data-testid="run-push-explainer"]')?.textContent).toContain('dead letter')
    expect(container.textContent).toContain('保存清洗流程')
    expect(container.textContent).not.toContain('Pipeline 执行')
    expect(container.textContent).toContain('发布 API 数据服务暂不开放')
    expect(container.textContent).toContain('物料清洗')
    expect(container.textContent).toContain('BOM 清洗')
    expect(container.textContent).toContain('回写区')
    expect(container.textContent).toContain('HTTP API')
    expect(container.textContent).toContain('MetaSheet multitable')
    expect(container.textContent).not.toContain('K3 WISE SQL Server Channel')
    expect(container.textContent).toContain('已隐藏 1 个高级连接')
    expect((container.querySelector('[data-testid="staging-sheet"]') as HTMLSelectElement).value).toBe('standard_materials')
    expect((container.querySelector('[data-testid="save-pipeline"]') as HTMLButtonElement).disabled).toBe(true)
    expect(container.querySelector('[data-testid="save-readiness-summary"]')?.textContent).toContain('选择来源数据集')
    expect(Array.from((container.querySelector('[data-testid="source-system"]') as HTMLSelectElement).options).map((option) => option.textContent))
      .not.toContain('K3 SQL Read Channel · erp:k3-wise-sqlserver')

    ;(container.querySelector('[data-testid="toggle-inventory-overview"]') as HTMLButtonElement).click()
    await flushUi()
    expect(container.textContent).toContain('已配置连接')
    expect(container.textContent).toContain('可用适配器')
    expect(container.textContent).toContain('SQL 连接已配置，但当前部署未注入 SQL 执行器')
    expect(container.textContent).toContain('SQLSERVER_EXECUTOR_MISSING · SQL 执行器未配置')
    expect(container.textContent).not.toContain('inject queryExecutor')

    ;(container.querySelector('[data-testid="show-advanced-connectors"]') as HTMLInputElement).click()
    await flushUi()
    expect(container.textContent).toContain('K3 WISE SQL Server Channel')
    expect(container.textContent).toContain('高级')
    expect(container.textContent).toContain('allowlist 表/视图读取或中间表写入')
    expect(Array.from((container.querySelector('[data-testid="source-system"]') as HTMLSelectElement).options).map((option) => option.textContent))
      .toContain('K3 SQL Read Channel · erp:k3-wise-sqlserver')

    const sourceSystemSelect = container.querySelector('[data-testid="source-system"]') as HTMLSelectElement
    const targetSystemSelect = container.querySelector('[data-testid="target-system"]') as HTMLSelectElement

    sourceSystemSelect.value = 'k3_sql'
    sourceSystemSelect.dispatchEvent(new Event('change'))
    await flushUi()
    expect(container.textContent).toContain('SQL read channel 作为来源，WebAPI Save channel 作为目标')
    expect(container.textContent).toContain('暂不能作为可读 source 执行 dry-run')

    sourceSystemSelect.value = 'crm_1'
    sourceSystemSelect.dispatchEvent(new Event('change'))
    targetSystemSelect.value = 'crm_1'
    targetSystemSelect.dispatchEvent(new Event('change'))
    await flushUi()
    expect(container.textContent).toContain('same system, different business object')

    sourceSystemSelect.value = 'plm_1'
    sourceSystemSelect.dispatchEvent(new Event('change'))
    targetSystemSelect.value = 'k3_1'
    targetSystemSelect.dispatchEvent(new Event('change'))
    await flushUi()

    expect(container.textContent).toContain('可用')
    ;(container.querySelector('[data-testid="test-source-system"]') as HTMLButtonElement).click()
    await flushUi(8)
    expect(container.textContent).toContain('数据源连接测试通过')
    expect(container.textContent).toContain('已连接')

    ;(container.querySelector('[data-testid="test-target-system"]') as HTMLButtonElement).click()
    await flushUi(8)
    expect(container.textContent).toContain('目标连接测试失败：ERP endpoint unavailable')
    expect(container.textContent).toContain('异常：ERP endpoint unavailable')
    // #2223: a stale `error` connection names the recovery action, so an operator retests it rather than
    // assuming the dry-run itself is broken.
    expect(container.textContent).toContain('点击"测试连接"重新激活')
    expect(container.textContent).toContain('不要手写 /grid 或 /spreadsheets/standard_materials')
    const refreshStagingLinkButton = container.querySelector('[data-testid="refresh-staging-link-standard_materials"]') as HTMLButtonElement
    expect(refreshStagingLinkButton.disabled).toBe(false)
    expect(refreshStagingLinkButton.textContent).toContain('生成打开链接')

    const projectId = container.querySelector('[data-testid="staging-project-id"]') as HTMLInputElement
    projectId.value = 'project_1'
    projectId.dispatchEvent(new Event('input'))
    ;(container.querySelector('[data-testid="install-staging"]') as HTMLButtonElement).click()
    await flushUi(20)
    expect(container.textContent).toContain('清洗表已创建，并已自动设置 staging 多维表为 Dry-run 来源')
    expect((container.querySelector('[data-testid="open-staging-standard_materials"]') as HTMLAnchorElement).getAttribute('href'))
      .toBe('/multitable/sheet_materials/view_materials')
    expect(container.textContent).toContain('使用此 /multitable 链接进入真正的多维表工具栏')

    const stagingSourceButton = container.querySelector('[data-testid="use-staging-source-standard_materials"]') as HTMLButtonElement
    expect(stagingSourceButton.disabled).toBe(false)
    expect(externalSystemBodies).toHaveLength(1)
    expect(externalSystemBodies[0]).toMatchObject({
      id: 'metasheet_staging_project_1',
      tenantId: 'default',
      workspaceId: null,
      projectId: 'project_1',
      name: 'MetaSheet staging 多维表',
      kind: 'metasheet:staging',
      role: 'source',
      status: 'active',
      capabilities: {
        read: true,
        stagingSource: true,
        dryRunFriendly: true,
      },
    })
    expect(externalSystemBodies[0].config).toMatchObject({
      projectId: 'project_1',
      objects: {
        standard_materials: {
          sheetId: 'sheet_materials',
          viewId: 'view_materials',
          openLink: '/multitable/sheet_materials/view_materials',
          fields: ['code', 'name'],
        },
      },
    })
    expect((container.querySelector('[data-testid="source-system"]') as HTMLSelectElement).value).toBe('metasheet_staging_project_1')
    expect((container.querySelector('[data-testid="source-object"]') as HTMLSelectElement).value).toBe('standard_materials')
    expect(container.textContent).toContain('清洗表已创建，并已自动设置 staging 多维表为 Dry-run 来源')

    ;(container.querySelector('[data-testid="load-source-objects"]') as HTMLButtonElement).click()
    await flushUi(8)
    ;(container.querySelector('[data-testid="load-target-objects"]') as HTMLButtonElement).click()
    await flushUi(8)

    ;(container.querySelector('[data-testid="use-staging-source-bom_cleanse"]') as HTMLButtonElement).click()
    await flushUi(12)
    expect((container.querySelector('[data-testid="source-object"]') as HTMLSelectElement).value).toBe('bom_cleanse')
    const mismatchNotice = container.querySelector('[data-testid="source-target-mismatch-notice"]') as HTMLElement | null
    expect(mismatchNotice).not.toBeNull()
    expect(mismatchNotice!.textContent).toContain('目标模板')
    expect(mismatchNotice!.textContent).toContain('物料清洗')
    expect(mismatchNotice!.textContent).toContain('BOM 清洗')
    expect((container.querySelector('[data-testid="save-pipeline"]') as HTMLButtonElement).disabled).toBe(true)
    expect(container.querySelector('[data-testid="save-readiness-summary"]')?.textContent).toContain('确认来源与目标匹配')

    ;(container.querySelector('[data-testid="use-recommended-staging-source"]') as HTMLButtonElement).click()
    await flushUi(12)
    expect((container.querySelector('[data-testid="source-object"]') as HTMLSelectElement).value).toBe('standard_materials')
    expect(container.querySelector('[data-testid="source-target-mismatch-notice"]')).toBeNull()
    expect(container.textContent).toContain('已按目标模板切换到 物料清洗')

    expect((container.querySelector('[data-testid="source-field-0"]') as HTMLInputElement).value).toBe('code')
    expect((container.querySelector('[data-testid="target-field-0"]') as HTMLInputElement).value).toBe('FNumber')
    expect((container.querySelector('[data-testid="transform-fn-0"]') as HTMLSelectElement).value).toBe('trim')
    expect((container.querySelector('[data-testid="transform-fn-3"]') as HTMLSelectElement).value).toBe('toNumber')
    expect(container.querySelector('[data-testid="mapping-rule-list"]')?.textContent).toContain('code -> FNumber')
    expect(container.querySelector('[data-testid="mapping-summary-0"]')?.textContent).toContain('trim')
    expect(container.textContent).toContain('Material code')
    expect((container.querySelector('[data-testid="save-pipeline"]') as HTMLButtonElement).disabled).toBe(false)
    expect(container.querySelector('[data-testid="save-readiness-summary"]')?.textContent).toContain('已满足保存条件')
    expect(container.querySelector('[data-testid="pipeline-name-hint"]')?.textContent).toContain('留空自动生成')
    expect(container.querySelector('[data-testid="pipeline-mode-help"]')?.textContent).toContain('manual 手工触发')
    expect(container.querySelector('[data-testid="idempotency-fields-help"]')?.textContent).toContain('避免重复写入')
    expect(container.querySelector('[data-testid="pipeline-id-help"]')?.textContent).toContain('保存成功后自动回填')

    ;(container.querySelector('[data-testid="use-generated-pipeline-name"]') as HTMLButtonElement).click()
    await flushUi()
    const generatedName = (container.querySelector('[data-testid="pipeline-name"]') as HTMLInputElement).value
    expect(generatedName).toContain('MetaSheet staging 多维表:standard_materials')
    expect(generatedName).toContain('K3 Target:material')

    const firstTransform = container.querySelector('[data-testid="transform-fn-0"]') as HTMLSelectElement
    firstTransform.value = 'upper'
    firstTransform.dispatchEvent(new Event('change'))

    const unitTransform = container.querySelector('[data-testid="transform-fn-2"]') as HTMLSelectElement
    unitTransform.value = 'dictMap'
    unitTransform.dispatchEvent(new Event('change'))
    await flushUi()
    const unitDict = container.querySelector('[data-testid="dict-map-2"]') as HTMLTextAreaElement
    unitDict.value = 'EA=Pcs\nKG=Kg'
    unitDict.dispatchEvent(new Event('input'))

    const quantityMin = container.querySelector('[data-testid="validation-min-3"]') as HTMLInputElement
    quantityMin.value = '0.000001'
    quantityMin.dispatchEvent(new Event('input'))
    await flushUi()

    ;(container.querySelector('[data-testid="preview-payload"]') as HTMLButtonElement).click()
    await flushUi()

    // DF-T1.5 reachability — Test 1 (legacy request unchanged): payloadTemplate was empty, so the
    // request stayed legacy and the provenance panel is ABSENT. The faithful mock returns
    // targetPayloadPreview only when the request carries payloadTemplate, so the panel cannot
    // render vacuously (this is the exact gap #1968's test had).
    expect(container.querySelector('[data-testid="preview-provenance"]')).toBeNull()

    expect(previewBodies).toHaveLength(1)
    expect(previewBodies[0]).toMatchObject({
      template: {
        id: 'k3wise.material.v1',
        bodyKey: 'Data',
      },
      fieldMappings: [
        { sourceField: 'code', targetField: 'FNumber', transform: { fn: 'upper' }, validation: [{ type: 'required' }] },
        { sourceField: 'name', targetField: 'FName', transform: { fn: 'trim' }, validation: [{ type: 'required' }] },
        { sourceField: 'uom', targetField: 'FBaseUnitID', transform: { fn: 'dictMap', map: { EA: 'Pcs', KG: 'Kg' } } },
        {
          sourceField: 'quantity',
          targetField: 'FQty',
          transform: { fn: 'toNumber' },
          validation: [{ type: 'required' }, { type: 'min', value: 0.000001 }],
        },
      ],
    })
    expect(container.textContent).toContain('"FNumber": "MAT-001"')
    expect(container.textContent).toContain('Payload 预览通过')
    // Test 1 (cont.): the legacy POST carried neither payloadTemplate nor fieldRules.
    expect(previewBodies[0]).not.toHaveProperty('payloadTemplate')
    expect(previewBodies[0]).not.toHaveProperty('fieldRules')

    // DF-T1.5 reachability — Test 2 (DF-T1 request is wired): fill the payloadTemplate JSON and
    // re-run preview → the POST carries payloadTemplate + fieldRules, the backend returns
    // targetPayloadPreview, and the provenance panel renders names + stats (never payload values).
    const payloadTemplateInput = container.querySelector('[data-testid="payload-template"]') as HTMLTextAreaElement
    payloadTemplateInput.value = JSON.stringify({ FNumber: '<code>', FName: '<name>', FUnitGroupID: { FNumber: '<n>', FName: '<u>' } })
    payloadTemplateInput.dispatchEvent(new Event('input'))
    await flushUi()
    ;(container.querySelector('[data-testid="preview-payload"]') as HTMLButtonElement).click()
    await flushUi()

    expect(previewBodies).toHaveLength(2)
    expect(previewBodies[1]).toHaveProperty('payloadTemplate')
    expect(previewBodies[1]).toHaveProperty('fieldRules')
    const wiredFieldRules = (previewBodies[1] as Record<string, unknown>).fieldRules as Array<Record<string, unknown>>
    expect(Array.isArray(wiredFieldRules)).toBe(true)
    expect(wiredFieldRules.length).toBeGreaterThan(0)
    expect(wiredFieldRules[0]).toMatchObject({ sourceType: 'from_staging', shape: 'scalar' })
    const wiredPanel = container.querySelector('[data-testid="preview-provenance"]') as HTMLElement | null
    expect(wiredPanel).not.toBeNull()
    const wiredText = wiredPanel?.textContent || ''
    expect(wiredText).toContain('FNumber')
    expect(wiredText).toContain('FUnitGroupID')
    expect(container.querySelector('[data-testid="preview-provenance-stats"]')?.textContent || '').toContain('暂存源: 2')
    // Secret hygiene: the provenance panel shows NO payload values.
    expect(wiredText).not.toContain('MAT-001')
    expect(wiredText).not.toContain('Bolt')
    expect(wiredText).not.toContain('Pcs')

    // (DF-T3b dual-binding picker has its own focused test below — it needs authored from_reference_table
    // rules, which this DF-T1 derive path does not produce.)

    // DF-T1.5 reachability — Test 3 (invalid payloadTemplate JSON blocks the request): no new POST
    // is made and an error is surfaced.
    payloadTemplateInput.value = '{ not valid json'
    payloadTemplateInput.dispatchEvent(new Event('input'))
    await flushUi()
    ;(container.querySelector('[data-testid="preview-payload"]') as HTMLButtonElement).click()
    await flushUi()
    expect(previewBodies).toHaveLength(2)
    expect(container.textContent).toContain('预览失败')

    // reset to legacy for the remainder of the test (pipeline save below is preview-independent)
    payloadTemplateInput.value = ''
    payloadTemplateInput.dispatchEvent(new Event('input'))
    await flushUi()

    ;(container.querySelector('[data-testid="save-pipeline"]') as HTMLButtonElement).click()
    await flushUi()

    expect(pipelineBodies).toHaveLength(1)
    expect(pipelineBodies[0]).toMatchObject({
      tenantId: 'default',
      name: generatedName,
      sourceSystemId: 'metasheet_staging_project_1',
      sourceObject: 'standard_materials',
      targetSystemId: 'k3_1',
      targetObject: 'material',
      stagingSheetId: 'standard_materials',
      mode: 'manual',
      status: 'active',
      idempotencyKeyFields: ['code'],
      options: {
        target: {
          autoSubmit: false,
          autoAudit: false,
        },
        k3Template: {
          id: 'k3wise.material.v1',
          documentType: 'material',
        },
      },
    })
    expect(pipelineBodies[0].options).not.toHaveProperty('watermark')
    expect((container.querySelector('[data-testid="pipeline-id"]') as HTMLInputElement).value).toBe('pipe_1')
    expect(container.textContent).toContain('Pipeline 已保存：pipe_1')
    expect(container.textContent).toContain('已满足 dry-run 前置条件')

    ;(container.querySelector('[data-testid="run-dry-run"]') as HTMLButtonElement).click()
    await flushUi(16)
    expect(runBodies[0]).toEqual({
      url: '/api/integration/pipelines/pipe_1/dry-run',
      body: {
        tenantId: 'default',
        workspaceId: null,
        mode: 'manual',
        sampleLimit: 20,
      },
    })
    expect(container.textContent).toContain('Dry-run 已提交')
    expect(container.textContent).toContain('succeeded')
    expect(container.textContent).toContain('VALIDATION_FAILED')
    expect(container.textContent).toContain('1 runs / 1 open dead letters')
    expect(container.textContent).toContain('可导出 1 条 dry-run 清洗记录')

    ;(container.querySelector('[data-testid="export-cleansed-result"]') as HTMLButtonElement).click()
    await flushUi()
    expect(createObjectURLMock).toHaveBeenCalledTimes(1)
    expect(anchorClickMock).toHaveBeenCalledTimes(1)
    const exportedBlob = createObjectURLMock.mock.calls[0]?.[0] as Blob
    const exportedCsv = await readBlobText(exportedBlob)
    expect(exportedCsv).toContain('cleaned.FNumber')
    expect(exportedCsv).toContain('payload.Data.FNumber')
    expect(exportedCsv).toContain('MAT-001')
    expect(exportedCsv).not.toContain('raw-source-secret')
    expect(exportedCsv).not.toContain('raw-query-secret')
    expect(exportedCsv).toContain('[redacted]')
    expect(container.textContent).toContain('已导出 1 条清洗结果')
    await new Promise((resolve) => window.setTimeout(resolve, 0))
    expect(revokeObjectURLMock).toHaveBeenCalledWith('blob:data-factory-cleansed-export')

    // G10: the selected target is `erp:k3-wise-webapi`, and K3 external write-back is permanently fenced
    // in the runtime (E4 / HG v1.2 §10.1, four refusal layers per kind). Before G10 this block ticked the
    // allow-toggle and POSTed /run — an action the server answers with 403
    // K3_WISE_PIPELINE_RUN_DISABLED / K3_WISE_EXTERNAL_WRITE_DISABLED. The affordance is now absent, not
    // disabled: "disabled" reads as "not yet", and this is "never".
    expect((container.querySelector('[data-testid="target-system"]') as HTMLSelectElement).value).toBe('k3_1')
    expect(container.querySelector('[data-testid="allow-save-only-run"]')).toBeNull()
    expect(container.querySelector('[data-testid="run-save-only"]')).toBeNull()
    expect(container.querySelector('[data-testid="save-only-fenced-notice"]')?.textContent).toContain('K3 目标永久只读')
    // Dry-run is a READ and must stay offered — a fence that killed preview would be the E4-05 failure.
    expect((container.querySelector('[data-testid="run-dry-run"]') as HTMLButtonElement).disabled).toBe(false)
    expect(runBodies.every((entry) => !entry.url.endsWith('/run'))).toBe(true)

    dryRunPreviewMode = 'empty'
    ;(container.querySelector('[data-testid="run-dry-run"]') as HTMLButtonElement).click()
    await flushUi(16)
    expect(runBodies[1]).toMatchObject({
      url: '/api/integration/pipelines/pipe_1/dry-run',
    })
    expect(container.textContent).toContain('Dry-run 成功，但本次没有可处理记录')
    expect(container.querySelector('[data-testid="dry-run-empty-preview-notice"]')?.textContent).toContain('来源数据集为空或过滤条件过严')
    expect(container.querySelector('[data-testid="cleansed-export-summary"]')?.textContent).toContain('没有可导出记录')

    ;(container.querySelector('[data-testid="use-multitable-target-standard_materials"]') as HTMLButtonElement).click()
    await flushUi(10)
    const multitableTargetBody = externalSystemBodies.find((body) => body.kind === 'metasheet:multitable')
    expect(multitableTargetBody).toMatchObject({
      id: 'metasheet_target_project_1',
      tenantId: 'default',
      workspaceId: null,
      projectId: 'project_1',
      name: 'MetaSheet 目标多维表',
      kind: 'metasheet:multitable',
      role: 'target',
      status: 'active',
      capabilities: {
        write: true,
        multitableTarget: true,
        append: true,
        upsert: true,
      },
    })
    expect(multitableTargetBody?.config).toMatchObject({
      projectId: 'project_1',
      objects: {
        standard_materials: {
          sheetId: 'sheet_materials',
          viewId: 'view_materials',
          openLink: '/multitable/sheet_materials/view_materials',
          fields: ['code', 'name'],
          keyFields: ['code'],
          mode: 'upsert',
        },
      },
    })
    expect((container.querySelector('[data-testid="target-system"]') as HTMLSelectElement).value).toBe('metasheet_target_project_1')
    expect((container.querySelector('[data-testid="target-object"]') as HTMLSelectElement).value).toBe('standard_materials')
    expect(container.textContent).toContain('已将 物料清洗 设为写回目标')
  })

  it('shows actionable source-empty and dry-run readiness guidance when no readable source exists', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'erp:k3-wise-webapi', label: 'K3 WISE WebAPI', roles: ['target'], supports: ['upsert'], advanced: false },
          { kind: 'erp:k3-wise-sqlserver', label: 'K3 WISE SQL Server Channel', roles: ['source'], supports: ['read'], advanced: true },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([
          { id: 'k3_target', tenantId: 'default', workspaceId: null, name: 'K3 Target', kind: 'erp:k3-wise-webapi', role: 'target', status: 'active' },
        ])
      }
      if (url === '/api/integration/staging/descriptors') {
        return jsonResponse([])
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi()

    expect(container.textContent).toContain('还没有可读取的数据源')
    expect(container.textContent).toContain('连接 PLM、HTTP API 或启用 SQL 只读通道')
    expect(container.textContent).toContain('还缺')
    expect(container.textContent).toContain('选择可读取的数据源')
    expect(container.querySelector('[data-testid="save-readiness-summary"]')?.textContent).toContain('选择数据源系统')
    expect(container.textContent).toContain('Payload 预览通过不等于 pipeline dry-run')
    expect((container.querySelector('[data-testid="save-pipeline"]') as HTMLButtonElement).disabled).toBe(true)
    expect((container.querySelector('[data-testid="run-dry-run"]') as HTMLButtonElement).disabled).toBe(true)

    ;(container.querySelector('[data-testid="show-sql-setup"]') as HTMLButtonElement).click()
    await flushUi()
    expect((container.querySelector('[data-testid="show-advanced-connectors"]') as HTMLInputElement).checked).toBe(true)
    expect(container.textContent).toContain('SQL source 需要部署 allowlist queryExecutor 后才能读取')
  })

  it('opens an empty form for a new connection after a save, and keeps a draft that was not saved', async () => {
    const upsertBodies: Array<Record<string, unknown>> = []
    let holdSave: Promise<void> | null = null
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'http', label: 'HTTP API', roles: ['source', 'target', 'bidirectional'], supports: ['read', 'upsert'], advanced: false },
        ])
      }
      if (url === '/api/integration/external-systems' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>
        if (body.name === 'Taken') {
          return new Response(JSON.stringify({ ok: false, error: { code: 'EXTERNAL_SYSTEM_NAME_CONFLICT', message: 'an external system with this name already exists in this scope' } }),
            { status: body.createOnly === true ? 409 : 200, headers: { 'Content-Type': 'application/json' } })
        }
        upsertBodies.push(body)
        if (holdSave) await holdSave
        return jsonResponse({ status: 'active', ...body, id: body.id || `sys_${upsertBodies.length}` })
      }
      return jsonResponse([])
    })
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('RouterLink', { setup: (_props, { slots }) => () => h('a', slots.default?.()) })
    app.mount(container)
    await flushUi(8)

    const element = <T extends HTMLElement>(id: string) => container!.querySelector(`[data-testid="${id}"]`) as T
    const fill = async (id: string, value: string, event = 'input') => {
      const field = element<HTMLInputElement>(id)
      field.value = value
      field.dispatchEvent(new Event(event, { bubbles: true }))
      await flushUi()
    }
    const click = async (id: string) => {
      element(id).click()
      await flushUi(8)
    }

    await fill('connection-draft-name', 'First')
    await fill('connection-draft-kind', 'http', 'change')
    await fill('connection-draft-config', '{"baseUrl":"https://first.example.test"}')
    await click('save-connection-draft')
    expect(container.textContent).toContain('连接已保存：First')

    await click('connect-new-system')
    expect(element<HTMLInputElement>('connection-draft-name').value).toBe('')
    expect(element<HTMLTextAreaElement>('connection-draft-config').value).toBe('{}')
    expect(container.textContent).toContain('已打开空白表单')
    expect(container.textContent).not.toContain('后续版本')

    await fill('connection-draft-name', 'Second')
    await click('connect-new-system')
    expect(element<HTMLInputElement>('connection-draft-name').value).toBe('Second')
    expect(container.textContent).toContain('还没保存的内容会保留')

    // A new connection never changes a saved one that has the same name.
    await fill('connection-draft-name', 'Taken')
    await click('save-connection-draft')
    expect(container.textContent).toContain('无法保存连接：已有同名连接，请换一个名称。')
    await fill('connection-draft-name', 'Second')

    await click('save-connection-draft')
    expect(upsertBodies).toHaveLength(2)
    expect(upsertBodies[1]).toMatchObject({ name: 'Second', config: {}, createOnly: true })
    expect(upsertBodies[1]).not.toHaveProperty('id')

    // Other settings put into the form while a save runs would end up under the saved id.
    let finishSave = () => {}
    holdSave = new Promise((resolve) => { finishSave = resolve })
    await fill('connection-draft-config', '{"baseUrl":"https://second.example.test"}')
    await click('save-connection-draft')
    for (const button of ['connect-new-system', 'reset-connection-draft', 'edit-connection-sys_1', 'copy-connection-sys_1']) {
      await click(button)
      expect(container.textContent, button).toContain('正在保存表单里的连接')
      expect(element<HTMLTextAreaElement>('connection-draft-config').value, button).toContain('second.example.test')
    }
    // Nor can anything be typed meanwhile: the answer is written back into the fields.
    expect(element<HTMLInputElement>('connection-draft-name').matches(':disabled')).toBe(true)
    finishSave()
    await flushUi(8)
    expect(element<HTMLInputElement>('connection-draft-name').matches(':disabled')).toBe(false)
    expect(upsertBodies[2]).toMatchObject({ id: 'sys_2', name: 'Second' })
    expect(upsertBodies[2]).not.toHaveProperty('createOnly')
    await click('edit-connection-sys_1')
    expect(element<HTMLTextAreaElement>('connection-draft-config').value).toContain('first.example.test')
  })

  it('explains source/target connector split and supports safe connection draft management', async () => {
    const upsertBodies: Array<Record<string, unknown>> = []
    let disabledMeanwhile = 'inactive'
    const deleteUrls: string[] = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'http', label: 'HTTP API', roles: ['source', 'target', 'bidirectional'], supports: ['read', 'upsert'], advanced: false },
          { kind: 'erp:k3-wise-webapi', label: 'K3 WISE WebAPI', roles: ['target'], supports: ['upsert'], advanced: false },
          { kind: 'erp:k3-wise-sqlserver', label: 'K3 WISE SQL Server Channel', roles: ['source'], supports: ['read'], advanced: true },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([
          {
            id: 'plm_source',
            tenantId: 'default',
            workspaceId: null,
            name: 'PLM Source',
            kind: 'http',
            role: 'source',
            status: 'active',
            config: { baseUrl: 'https://plm.example.test/api' },
            capabilities: { read: true },
          },
          {
            id: 'k3_target',
            tenantId: 'default',
            workspaceId: null,
            name: 'K3 Target',
            kind: 'erp:k3-wise-webapi',
            role: 'target',
            status: 'active',
            config: {
              baseUrl: 'http://k3.example.test/K3API/',
              objects: { material: { endpointPath: '/Material/Save' } },
            },
            capabilities: { write: true },
          },
          {
            id: 'k3_archived_target',
            tenantId: 'default',
            workspaceId: null,
            name: 'K3 Archived Target',
            kind: 'erp:k3-wise-webapi',
            role: 'target',
            status: 'inactive',
            config: { baseUrl: 'http://k3-archive.example.test/K3API/' },
            capabilities: { write: true },
          },
        ])
      }
      if (url === '/api/integration/external-systems' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>
        upsertBodies.push(body)
        return jsonResponse({
          id: body.id || 'k3_target_copy',
          tenantId: body.tenantId,
          workspaceId: body.workspaceId ?? null,
          name: body.name,
          kind: body.kind,
          role: body.role,
          // Disabled by somebody else meanwhile: a save that does not name the status answers `inactive`.
          status: body.status ?? disabledMeanwhile,
          config: body.config,
          capabilities: body.capabilities,
        })
      }
      if (url === '/api/integration/external-systems/k3_target?tenantId=default' && init?.method === 'DELETE') {
        deleteUrls.push(url)
        return jsonResponse({
          deleted: true,
          system: {
            id: 'k3_target',
            tenantId: 'default',
            workspaceId: null,
            name: 'K3 Target',
            kind: 'erp:k3-wise-webapi',
            role: 'target',
            status: 'active',
          },
        })
      }
      if (url === '/api/integration/staging/descriptors') {
        return jsonResponse([])
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    // eslint-disable-next-line vue/one-component-per-file
    app.component('RouterLink', {
      props: {
        to: {
          type: [String, Object],
          required: false,
          default: '',
        },
      },
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi()

    const sourceOptions = Array.from((container.querySelector('[data-testid="source-system"]') as HTMLSelectElement).options).map((option) => option.textContent)
    const targetOptions = Array.from((container.querySelector('[data-testid="target-system"]') as HTMLSelectElement).options).map((option) => option.textContent)
    expect(sourceOptions).toContain('PLM Source · http')
    expect(sourceOptions).not.toContain('K3 Target · erp:k3-wise-webapi')
    expect(targetOptions).toContain('K3 Target · erp:k3-wise-webapi')
    // G10: the explanation used to sell K3 as the write target ("仅作为目标写入连接"). It now states the
    // fence instead — same screen as the hub-overview 只读·永不写入 badge, same words.
    expect(container.querySelector('[data-testid="source-selector-explanation"]')?.textContent).toContain('K3 目标永久只读、不写回')
    expect(container.querySelector('[data-testid="source-selector-explanation"]')?.textContent).not.toContain('仅作为目标写入连接')
    expect(container.querySelector('[data-testid="k3-webapi-read-gate-notice"]')?.textContent).toContain('来源侧请使用 staging 多维表、SQL 只读通道或其他可读连接')
    expect(container.querySelector('[data-testid="target-selector-explanation"]')?.textContent).toContain('K3 目标永久只读')
    expect(container.querySelector('[data-testid="target-selector-explanation"]')?.textContent).not.toContain('可写入')

    ;(container.querySelector('[data-testid="toggle-inventory-overview"]') as HTMLButtonElement).click()
    await flushUi()
    expect(container.textContent).toContain('在这里编辑、复制、停用 / 启用或删除连接')
    const deleteButton = container.querySelector('[data-testid="delete-connection-k3_target"]') as HTMLButtonElement
    expect(deleteButton.disabled).toBe(false)
    expect(deleteButton.textContent).toContain('删除')

    ;(container.querySelector('[data-testid="copy-connection-k3_target"]') as HTMLButtonElement).click()
    await flushUi()
    expect((container.querySelector('[data-testid="connection-draft-name"]') as HTMLInputElement).value).toBe('K3 Target copy')
    expect((container.querySelector('[data-testid="connection-draft-status"]') as HTMLSelectElement).value).toBe('inactive')
    expect(container.querySelector('[data-testid="connection-duplicate-warning"]')?.textContent).toContain('已有同类型同角色连接')

    ;(container.querySelector('[data-testid="save-connection-draft"]') as HTMLButtonElement).click()
    await flushUi(8)
    expect(upsertBodies[0]).toMatchObject({
      tenantId: 'default',
      workspaceId: null,
      name: 'K3 Target copy',
      kind: 'erp:k3-wise-webapi',
      role: 'target',
      status: 'inactive',
      config: {
        baseUrl: 'http://k3.example.test/K3API/',
      },
      capabilities: {
        write: true,
      },
    })
    expect(container.textContent).toContain('连接已保存：K3 Target copy')

    ;(container.querySelector('[data-testid="edit-connection-k3_target"]') as HTMLButtonElement).click()
    await flushUi()
    const draftName = container.querySelector('[data-testid="connection-draft-name"]') as HTMLInputElement
    draftName.value = 'K3 Target Edited'
    draftName.dispatchEvent(new Event('input', { bubbles: true }))
    ;(container.querySelector('[data-testid="save-connection-draft"]') as HTMLButtonElement).click()
    await flushUi(8)
    expect(upsertBodies[1]).toMatchObject({
      id: 'k3_target',
      name: 'K3 Target Edited',
      kind: 'erp:k3-wise-webapi',
      role: 'target',
    })
    // Not touched here, so not sent: somebody may have disabled the connection since the form was opened.
    expect(upsertBodies[1]).not.toHaveProperty('status')
    const draftStatus = container.querySelector('[data-testid="connection-draft-status"]') as HTMLSelectElement
    expect(draftStatus.value).toBe('inactive')

    // Changed here, so sent — and the form then starts from what the server answered.
    const saveWithStatus = async (value: string) => {
      draftStatus.value = value
      draftStatus.dispatchEvent(new Event('change', { bubbles: true }))
      ;(container!.querySelector('[data-testid="save-connection-draft"]') as HTMLButtonElement).click()
      await flushUi(8)
      return upsertBodies.pop()
    }
    expect(await saveWithStatus('active')).toMatchObject({ id: 'k3_target', status: 'active' })
    disabledMeanwhile = 'active'
    expect(await saveWithStatus('active')).not.toHaveProperty('status')

    ;(container.querySelector('[data-testid="deactivate-connection-plm_source"]') as HTMLButtonElement).click()
    await flushUi(8)
    expect(upsertBodies[2]).toMatchObject({
      id: 'plm_source',
      name: 'PLM Source',
      kind: 'http',
      role: 'source',
      status: 'inactive',
    })
    expect(container.textContent).toContain('连接已停用：PLM Source')

    ;(container.querySelector('[data-testid="activate-connection-k3_archived_target"]') as HTMLButtonElement).click()
    await flushUi(8)
    expect(upsertBodies[3]).toMatchObject({
      id: 'k3_archived_target',
      name: 'K3 Archived Target',
      kind: 'erp:k3-wise-webapi',
      role: 'target',
      status: 'active',
    })
    expect(container.textContent).toContain('连接已启用：K3 Archived Target')

    ;(container.querySelector('[data-testid="delete-connection-k3_target"]') as HTMLButtonElement).click()
    await flushUi(8)
    expect(confirmMock).toHaveBeenCalledWith(expect.stringContaining('删除连接'))
    expect(deleteUrls).toEqual(['/api/integration/external-systems/k3_target?tenantId=default'])
    expect(container.textContent).toContain('连接已删除：K3 Target Edited')
    expect(container.textContent).not.toContain('K3 Target · erp:k3-wise-webapi')
  })

  // 列表回退 x 带写按钮的清单 —— 工作台这一侧的接线。
  //
  // useAuth 把 localStorage.workspaceId 写成 tenantId,于是每个请求都带非 null 的 workspace hint;
  // 外接源按既有约定建在 workspace_id IS NULL 上。列表读为此回退一步(本 PR),upsert/delete 没有也不该
  // 跟着放宽:仍按 (tenant, workspace, id) 精确匹配。所以回退来的行在这块屏幕上编辑/停用/启用/删除
  // 全置灰:服务端会以 409 EXTERNAL_SYSTEM_SCOPE_MISMATCH / 404 拒掉它们(插件侧 L-10 钉着)。
  //
  // 而口径只到这四个为止:同一屏的「测试连接」**不**拦,因为服务端 persistExternalSystemTestResult
  // (#5534)按行自身的作用域落库,它是真的写得进去的。下面第二个 it 钉住这一半 ——
  // 两条合起来才是「置灰的量 = 实际写不动的量」。
  const mountWithTenantWideSource = async (
    onWrite?: (url: string, method: string) => Response | undefined,
  ) => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:write']))
    localStorage.setItem('workspaceId', 'default')
    const writeRequests: Array<{ url: string; method: string }> = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = String(init?.method || 'GET').toUpperCase()
      if (method !== 'GET') {
        writeRequests.push({ url, method })
        return onWrite?.(url, method) ?? jsonResponse({})
      }
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'http', label: 'HTTP API', roles: ['source', 'target'], supports: ['read', 'upsert'], advanced: false },
        ])
      }
      if (url.startsWith('/api/integration/external-systems')) {
        // 服务端(lib/external-systems.cjs 的 listExternalSystems)对非 null hint 的回退结果:行仍报自己的
        // 作用域(workspaceId: null)。没有任何额外字段 —— 屏幕侧的判据就靠这个 workspaceId 与当前 hint 比。
        return jsonResponse([
          {
            id: 'sys_tenant_wide',
            tenantId: 'default',
            workspaceId: null,
            name: '客户 PLM 只读库',
            kind: 'http',
            role: 'source',
            status: 'active',
          },
        ])
      }
      return jsonResponse([])
    })
    apiGetMock.mockReset()
    apiGetMock.mockImplementation(async () => EMPTY_HUB_OVERVIEW)

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi(8)
    return writeRequests
  }

  it('回退来的租户级连接:编辑/停用/删除置灰,且绕过按钮也发不出写请求', async () => {
    const writeRequests = await mountWithTenantWideSource()
    apiGetMock.mockReset()
    apiGetMock.mockImplementation(async () => EMPTY_HUB_OVERVIEW)

    // 列表本身确实带了 hint —— 这正是回退发生的条件,也是 upsert/delete 够不着这行的原因。
    expect(apiFetchMock.mock.calls.some(([url]) => String(url) === '/api/integration/external-systems?tenantId=default&workspaceId=default')).toBe(true)

    ;(container.querySelector('[data-testid="toggle-inventory-overview"]') as HTMLButtonElement).click()
    await flushUi()

    const deactivate = container.querySelector('[data-testid="deactivate-connection-sys_tenant_wide"]') as HTMLButtonElement
    const remove = container.querySelector('[data-testid="delete-connection-sys_tenant_wide"]') as HTMLButtonElement
    const notice = container.querySelector('[data-testid="connection-scope-write-block-sys_tenant_wide"]')?.textContent || ''
    expect(notice).toContain('All workspaces share this connection')
    // 文案列出的就是被拦的那四个,而且必须说清测试连接不在内 —— 否则就是在屏幕上撒谎。
    for (const action of ['edit', 'disable', 'enable', 'delete']) {
      expect(notice).toContain(action)
    }
    expect(notice).toContain('Test connection')
    expect(notice).not.toContain('只读')
    expect(deactivate.disabled).toBe(true)
    expect(remove.disabled).toBe(true)

    // 置灰只是外观。把 disabled 摘掉再点 —— 处理函数自己也得拒绝,并且一个写请求都不许发出去。
    // (服务端也会拒 —— 409 EXTERNAL_SYSTEM_SCOPE_MISMATCH,见插件侧 L-10;这里钉的是屏幕不再浪费一轮往返。)
    deactivate.disabled = false
    deactivate.click()
    await flushUi(8)
    expect(writeRequests).toEqual([])
    expect(container.textContent).toContain('无法停用')
    expect(container.textContent).not.toContain('连接已停用')

    remove.disabled = false
    remove.click()
    await flushUi(8)
    expect(writeRequests).toEqual([])
    expect(container.textContent).toContain('无法删除')
    expect(container.textContent).not.toContain('连接已删除')
    // 删除甚至没走到确认框:守卫在 confirm 之前。
    expect(confirmMock).not.toHaveBeenCalled()
    // 清单里仍然只有那一行。
    expect(container.querySelectorAll('[data-testid^="deactivate-connection-"]').length).toBe(1)
  })

  // 口径的另一半,也是第二轮评审的那条 blocker:同一屏的「测试连接」会真的改掉这行的
  // status / last_tested_at / last_error(服务端 persistExternalSystemTestResult 按行自身的作用域落库,
  // #5534,插件侧 L-11)。所以它**不**能跟着那四个一起被拦:拦了就是把本 PR 要治的
  // 「源不可用」换个按钮重现。拦不拦是一回事,说不说实话是另一回事 —— 测完要说出写到了哪一行。
  it('同一行的「测试连接」不被拦:请求照发,且状态条告知写入的是租户级那一行', async () => {
    const writeRequests = await mountWithTenantWideSource((url) => (
      url.startsWith('/api/integration/external-systems/sys_tenant_wide/test')
        ? jsonResponse({ ok: true, status: 200 })
        : undefined
    ))

    const sourceSystemSelect = container.querySelector('[data-testid="source-system"]') as HTMLSelectElement
    sourceSystemSelect.value = 'sys_tenant_wide'
    sourceSystemSelect.dispatchEvent(new Event('change'))
    await flushUi()

    ;(container.querySelector('[data-testid="test-source-system"]') as HTMLButtonElement).click()
    await flushUi(8)

    // 1) 它真的发出去了 —— 与上一条里 writeRequests 永远为空的停用/删除形成对照。
    expect(writeRequests).toEqual([
      { url: '/api/integration/external-systems/sys_tenant_wide/test?tenantId=default&workspaceId=default', method: 'POST' },
    ])
    // 2) 并且屏幕说出了它写到哪里。
    expect(container.textContent).toContain('连接测试通过')
    expect(container.textContent).toContain('测试结果已写入租户级的那一行')
  })

  // 同一道不对称的第五、第六个入口,不在「四动作」名单里:清洗表卡片的「作为 Dry-run 来源」/「作为目标多维表」。
  // 它们发的是带**确定性 id** 的 upsert(id 由 projectId 算出,不是新建的随机 id),所以这个项目的连接行
  // 若在租户级(workspace_id IS NULL)而当前工作区框非空,服务端会以 409 EXTERNAL_SYSTEM_SCOPE_MISMATCH 拒
  // (插件侧 L-10);那时 parseIntegrationResponse 只保留 message、丢掉 code,直出的是一句英文原文
  // (code 已透传之后,兜底见本文件下方「列表没带出这一行时」那条)。
  // 这里钉:① 撞上租户级行时不发那一枪、给中文人话;② 判据是「行自己的作用域 vs 当前 hint」,
  // 换一个没有租户级行的项目照发,而且请求仍带调用方自己的 hint —— 绝不为了写得进去而回退到 null 作用域。
  it('确定性 id 的 ensure 按钮撞上租户级行:不发请求并给中文人话;换个项目照发且不放宽作用域', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:write']))
    localStorage.setItem('workspaceId', 'default')
    const writeRequests: Array<{ url: string; method: string }> = []
    const externalSystemBodies: Array<Record<string, unknown>> = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = String(init?.method || 'GET').toUpperCase()
      if (method !== 'GET') {
        writeRequests.push({ url, method })
        if (url === '/api/integration/staging/install') {
          return jsonResponse({
            projectId: 'project_1',
            sheetIds: { standard_materials: 'sheet_materials' },
            viewIds: { standard_materials: 'view_materials' },
            openLinks: { standard_materials: '/multitable/sheet_materials/view_materials' },
            targets: [{
              id: 'standard_materials',
              name: '物料清洗',
              sheetId: 'sheet_materials',
              viewId: 'view_materials',
              openLink: '/multitable/sheet_materials/view_materials',
            }],
            warnings: [],
          })
        }
        if (url === '/api/integration/external-systems') {
          const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
          externalSystemBodies.push(body)
          return jsonResponse(body)
        }
        return jsonResponse({})
      }
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'metasheet:staging', label: 'MetaSheet staging multitable', roles: ['source'], supports: ['read'], advanced: false },
          { kind: 'metasheet:multitable', label: 'MetaSheet multitable', roles: ['target'], supports: ['upsert'], advanced: false },
        ])
      }
      if (url.startsWith('/api/integration/external-systems')) {
        // project_1 的两条连接都建在租户级,列表那一步的回退把它们带了出来(行仍报自己的作用域)。
        return jsonResponse([
          {
            id: 'metasheet_staging_project_1',
            tenantId: 'default',
            workspaceId: null,
            name: 'MetaSheet staging 多维表',
            kind: 'metasheet:staging',
            role: 'source',
            status: 'active',
          },
          {
            id: 'metasheet_target_project_1',
            tenantId: 'default',
            workspaceId: null,
            name: 'MetaSheet 目标多维表',
            kind: 'metasheet:multitable',
            role: 'target',
            status: 'active',
          },
        ])
      }
      if (url === '/api/integration/staging/descriptors') {
        return jsonResponse([
          { id: 'standard_materials', name: 'Standard Materials', fields: ['code', 'name'] },
        ])
      }
      return jsonResponse([])
    })
    apiGetMock.mockReset()
    apiGetMock.mockImplementation(async () => EMPTY_HUB_OVERVIEW)

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi(8)

    const projectIdInput = container.querySelector('[data-testid="staging-project-id"]') as HTMLInputElement
    projectIdInput.value = 'project_1'
    projectIdInput.dispatchEvent(new Event('input'))
    ;(container.querySelector('[data-testid="install-staging"]') as HTMLButtonElement).click()
    await flushUi(20)

    // 安装本身照做;它结尾自动「设为 Dry-run 来源」那一步撞上租户级行,被拦在发请求之前。
    expect(writeRequests.map((entry) => entry.url)).toEqual(['/api/integration/staging/install'])
    expect(externalSystemBodies).toEqual([])
    expect(container.textContent).toContain('无法把 staging 多维表设为 Dry-run 来源')
    expect(container.textContent).toContain('固定 id「metasheet_staging_project_1」')
    expect(container.textContent).toContain('All workspaces share this connection')
    expect(container.textContent).toContain('Ask an implementer to change it')
    // 服务端那句英文原文不许落到屏幕上(这里根本没发请求;发了也会被下面那条兜底翻成中文)。
    expect(container.textContent).not.toContain('belongs to the tenant-wide scope')

    ;(container.querySelector('[data-testid="use-multitable-target-standard_materials"]') as HTMLButtonElement).click()
    await flushUi(12)
    expect(writeRequests.map((entry) => entry.url)).toEqual(['/api/integration/staging/install'])
    expect(externalSystemBodies).toEqual([])
    expect(container.textContent).toContain('无法把多维表设为写回目标')
    expect(container.textContent).toContain('固定 id「metasheet_target_project_1」')

    // 判据只有「行自己的作用域 vs 这次写要带的 hint」:换一个列表里没有租户级行的项目,照发不误拦。
    projectIdInput.value = 'project_2'
    projectIdInput.dispatchEvent(new Event('input'))
    ;(container.querySelector('[data-testid="use-staging-source-standard_materials"]') as HTMLButtonElement).click()
    await flushUi(12)
    expect(writeRequests.map((entry) => entry.url)).toEqual([
      '/api/integration/staging/install',
      '/api/integration/external-systems',
    ])
    expect(externalSystemBodies).toHaveLength(1)
    expect(externalSystemBodies[0]).toMatchObject({
      id: 'metasheet_staging_project_2',
      tenantId: 'default',
      // 仍然是调用方自己的 hint。屏幕侧这道拦截只少发注定失败的请求,不会改写入作用域去够那行租户级的连接。
      workspaceId: 'default',
      projectId: 'project_2',
      kind: 'metasheet:staging',
    })
  })

  // 上一条钉的是「列表带出了那一行时，屏幕侧预检省掉一次注定失败的请求」。这一条钉它的**兜底**：
  // 列表里没有这一行（没加载 / 分页外 / 别处刚把它建到租户级），预检按约定不猜、照发，请求就真的
  // 撞上服务端那道 409 EXTERNAL_SYSTEM_SCOPE_MISMATCH。此前 parseIntegrationResponse 丢掉 code，
  // catch 只能直出英文原文；现在 code 透传到 Error 上，判据是稳定的 wire code 而不是英文散文。
  // 第二段是正控：换一个 code，照旧直出服务端 message —— 这次改动只认一个码，没有把别的错误吞成
  // 「作用域不匹配」。
  const mountWithEmptyInventory = async (
    onExternalSystemPost: (body: Record<string, unknown>) => Response,
  ) => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:write']))
    localStorage.setItem('workspaceId', 'default')
    const externalSystemBodies: Array<Record<string, unknown>> = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = String(init?.method || 'GET').toUpperCase()
      if (method !== 'GET') {
        if (url === '/api/integration/staging/install') {
          return jsonResponse({
            projectId: 'project_1',
            sheetIds: { standard_materials: 'sheet_materials' },
            viewIds: { standard_materials: 'view_materials' },
            openLinks: { standard_materials: '/multitable/sheet_materials/view_materials' },
            targets: [{
              id: 'standard_materials',
              name: '物料清洗',
              sheetId: 'sheet_materials',
              viewId: 'view_materials',
              openLink: '/multitable/sheet_materials/view_materials',
            }],
            warnings: [],
          })
        }
        if (url === '/api/integration/external-systems') {
          const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
          externalSystemBodies.push(body)
          return onExternalSystemPost(body)
        }
        return jsonResponse({})
      }
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'metasheet:staging', label: 'MetaSheet staging multitable', roles: ['source'], supports: ['read'], advanced: false },
          { kind: 'metasheet:multitable', label: 'MetaSheet multitable', roles: ['target'], supports: ['upsert'], advanced: false },
        ])
      }
      // 清单是空的 —— 屏幕侧预检查无可查，只能照发；兜底只剩服务端那道 409。
      if (url.startsWith('/api/integration/external-systems')) return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') {
        return jsonResponse([{ id: 'standard_materials', name: 'Standard Materials', fields: ['code', 'name'] }])
      }
      return jsonResponse([])
    })
    apiGetMock.mockReset()
    apiGetMock.mockImplementation(async () => EMPTY_HUB_OVERVIEW)

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi(8)

    const projectIdInput = container.querySelector('[data-testid="staging-project-id"]') as HTMLInputElement
    projectIdInput.value = 'project_1'
    projectIdInput.dispatchEvent(new Event('input'))
    ;(container.querySelector('[data-testid="install-staging"]') as HTMLButtonElement).click()
    await flushUi(20)
    return externalSystemBodies
  }

  it('列表没带出这一行时：ensure 请求照发，服务端 409 SCOPE_MISMATCH 被翻成中文人话，英文原文不上屏', async () => {
    const externalSystemBodies = await mountWithEmptyInventory(() => new Response(
      JSON.stringify({
        ok: false,
        error: {
          code: 'EXTERNAL_SYSTEM_SCOPE_MISMATCH',
          message: 'external system belongs to the tenant-wide scope',
          details: { id: 'metasheet_staging_project_1', requestedWorkspaceId: 'default', rowWorkspaceId: null },
        },
      }),
      { status: 409, headers: { 'Content-Type': 'application/json' } },
    ))

    // 请求确实发了（与上一条的 externalSystemBodies === [] 正相反），而且带的仍是调用方自己的 hint。
    expect(externalSystemBodies).toHaveLength(1)
    expect(externalSystemBodies[0]).toMatchObject({
      id: 'metasheet_staging_project_1',
      workspaceId: 'default',
    })
    expect(container.textContent).toContain('无法把 staging 多维表设为 Dry-run 来源')
    // 文案与预检那条同源（externalSystemScopeWriteBlock），不另起第二套口径。
    expect(container.textContent).toContain('All workspaces share this connection')
    expect(container.textContent).toContain('Ask an implementer to change it')
    expect(container.textContent).toContain('Test connection')
    expect(container.textContent).not.toContain('belongs to the tenant-wide scope')

    // 目标那一侧同理。
    ;(container.querySelector('[data-testid="use-multitable-target-standard_materials"]') as HTMLButtonElement).click()
    await flushUi(12)
    expect(externalSystemBodies).toHaveLength(2)
    expect(container.textContent).toContain('无法把多维表设为写回目标')
    expect(container.textContent).not.toContain('belongs to the tenant-wide scope')
  })

  it('换了站点而没有重填认证信息时，给出中文说明，不上英文原文', async () => {
    await mountWithEmptyInventory(() => new Response(
      JSON.stringify({
        ok: false,
        error: { code: 'EXTERNAL_SYSTEM_CREDENTIAL_REBIND_REQUIRED', message: 'the address moves to another origin' },
      }),
      { status: 409, headers: { 'Content-Type': 'application/json' } },
    ))
    expect(container.textContent).toContain('原来的认证信息不会跟过去')
    expect(container.textContent).not.toContain('the address moves to another origin')
  })

  it('正控：其它 error code 照旧直出服务端 message，不被当成作用域不匹配', async () => {
    await mountWithEmptyInventory(() => new Response(
      JSON.stringify({
        ok: false,
        error: { code: 'EXTERNAL_SYSTEM_KIND_UNSUPPORTED', message: 'adapter kind metasheet:staging is not registered' },
      }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    ))

    expect(container.textContent).toContain('adapter kind metasheet:staging is not registered')
    expect(container.textContent).not.toContain('Ask an implementer to change it')
  })

  it('does not mark error-state source or target systems as dry-run ready', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'http', label: 'HTTP API', roles: ['source', 'target'], supports: ['read', 'upsert'], advanced: false },
          { kind: 'erp:k3-wise-webapi', label: 'K3 WISE WebAPI', roles: ['target'], supports: ['upsert'], advanced: false },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([
          {
            id: 'plm_error',
            tenantId: 'default',
            workspaceId: null,
            name: 'PLM Source Error',
            kind: 'http',
            role: 'source',
            status: 'error',
            lastError: 'network timeout',
          },
          {
            id: 'k3_error',
            tenantId: 'default',
            workspaceId: null,
            name: 'K3 Target Error',
            kind: 'erp:k3-wise-webapi',
            role: 'target',
            status: 'error',
            lastError: 'ERP endpoint unavailable',
          },
        ])
      }
      if (url === '/api/integration/staging/descriptors') {
        return jsonResponse([])
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi()

    expect(container.textContent).toContain('异常：network timeout')
    expect(container.textContent).toContain('异常：ERP endpoint unavailable')
    expect(container.textContent).toContain('还缺')
    expect(container.textContent).not.toContain('已满足 dry-run 前置条件')
    expect((container.querySelector('[data-testid="run-dry-run"]') as HTMLButtonElement).disabled).toBe(true)
  })

  it('#2232: enables the run buttons for a pasted existing pipeline ID even when the build checklist is incomplete', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'http', label: 'HTTP API', roles: ['source', 'target'], supports: ['read', 'upsert'], advanced: false },
          { kind: 'erp:k3-wise-webapi', label: 'K3 WISE WebAPI', roles: ['target'], supports: ['upsert'], advanced: false },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([
          { id: 'plm_1', tenantId: 'default', workspaceId: null, name: 'PLM Source', kind: 'http', role: 'source', status: 'active' },
        ])
      }
      if (url === '/api/integration/staging/descriptors') {
        return jsonResponse([])
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi()

    // Mirror the #2205 re-run flow: a source is selected (mid-build, NOT a blank form), but the rest of the
    // build checklist (target system/object, mapping rules, idempotency fields) is intentionally left unset.
    const sourceSystemSelect = container.querySelector('[data-testid="source-system"]') as HTMLSelectElement
    sourceSystemSelect.value = 'plm_1'
    sourceSystemSelect.dispatchEvent(new Event('change'))
    await flushUi()

    const runDryRunButton = container.querySelector('[data-testid="run-dry-run"]') as HTMLButtonElement
    const pipelineIdInput = container.querySelector('[data-testid="pipeline-id"]') as HTMLInputElement

    // The BUILD checklist is genuinely incomplete (this is what makes the test discriminate against the old
    // full-checklist gate), yet without a pipeline ID the run buttons stay disabled.
    expect(container.querySelector('[data-testid="dry-run-readiness-summary"]')?.textContent).toContain('还缺')
    const unreadyBefore = Array.from(container.querySelectorAll('[data-testid="pipeline-readiness"] li[data-ready="false"]'))
    expect(unreadyBefore.length).toBeGreaterThan(0)
    expect(runDryRunButton.disabled).toBe(true)

    // Paste an existing pipeline ID (server already holds its target/mapping/idempotency) → run-dry-run enables
    // even though the build checklist is still incomplete.
    pipelineIdInput.value = '485b1a40-0000-0000-0000-000000002205'
    pipelineIdInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    expect(container.querySelector('[data-testid="dry-run-readiness-summary"]')?.textContent).toContain('还缺')
    expect(runDryRunButton.disabled).toBe(false)

    // The danger save-only run button gates additionally on the explicit allow-toggle, but the pipeline-ID gate
    // is likewise decoupled from the build checklist: ticking allow enables it.
    const runSaveOnlyButton = container.querySelector('[data-testid="run-save-only"]') as HTMLButtonElement
    expect(runSaveOnlyButton.disabled).toBe(true)
    ;(container.querySelector('[data-testid="allow-save-only-run"]') as HTMLInputElement).click()
    await flushUi()
    expect(runSaveOnlyButton.disabled).toBe(false)

    // Clearing the pipeline ID re-disables both run buttons (empty ID → no run target).
    pipelineIdInput.value = '   '
    pipelineIdInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    expect(runDryRunButton.disabled).toBe(true)
    expect(runSaveOnlyButton.disabled).toBe(true)
  })

  // G10: an integration API refusal carrying a REGISTERED code renders that code's humanized label + hint
  // in the status bar instead of the backend's English prose.
  //
  // This is the case the hidden Save-only button does NOT cover, which is why both exist: a pipeline can
  // be run from a PASTED id, and then the UI never saw the target kind — the refusal is the first time it
  // learns. Before G10 the operator got the server's accurate English sentence, which reads like an outage.
  it('G10: a run refused by the K3 fence renders the humanized label, never the English refusal prose', async () => {
    const englishRefusal = 'K3 WISE live writes are C6-only: use external-write dry-run + apply'
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'http', label: 'HTTP API', roles: ['source', 'target'], supports: ['read', 'upsert'], advanced: false },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([
          { id: 'plm_1', tenantId: 'default', workspaceId: null, name: 'PLM Source', kind: 'http', role: 'source', status: 'active' },
        ])
      }
      if (url === '/api/integration/staging/descriptors') {
        return jsonResponse([])
      }
      if (url.endsWith('/run')) {
        // The shape the SERVER actually emits, not a convenient one. `PipelineRunnerError` has no own
        // `.code`, so http-routes `inferErrorCode` reports its CLASS NAME at the top of the envelope and
        // the product code rides in `details.code`; `inferHttpStatus` maps /PipelineRunner/ to 422.
        // Pinned server-side by
        // plugins/plugin-integration-core/__tests__/http-routes-plm-k3wise-poc.test.cjs, which asserts
        // exactly statusCode 422 + error.code 'PipelineRunnerError' + error.details.code
        // 'K3_WISE_PIPELINE_RUN_DISABLED'.
        return new Response(
          JSON.stringify({
            ok: false,
            error: { code: 'PipelineRunnerError', message: englishRefusal, details: { code: 'K3_WISE_PIPELINE_RUN_DISABLED', pipelineId: 'pipe_pasted_k3' } },
          }),
          { status: 422, headers: { 'Content-Type': 'application/json' } },
        )
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi()

    const sourceSystemSelect = container.querySelector('[data-testid="source-system"]') as HTMLSelectElement
    sourceSystemSelect.value = 'plm_1'
    sourceSystemSelect.dispatchEvent(new Event('change'))
    await flushUi()

    // No target picked in the UI, so nothing is client-side fenced and the Save-only control renders —
    // exactly the pasted-id situation this test is about.
    const pipelineIdInput = container.querySelector('[data-testid="pipeline-id"]') as HTMLInputElement
    pipelineIdInput.value = 'pipe_pasted_k3'
    pipelineIdInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="allow-save-only-run"]') as HTMLInputElement).click()
    await flushUi()

    const saveOnlyButton = container.querySelector('[data-testid="run-save-only"]') as HTMLButtonElement
    expect(saveOnlyButton.disabled).toBe(false)
    saveOnlyButton.click()
    await flushUi(16)

    const status = container.querySelector('.integration-workbench__status') as HTMLElement
    expect(status).toBeTruthy()
    expect(status.getAttribute('data-kind')).toBe('error')
    // This harness runs at locale 'en' (useLocale seeds from navigator.language at import time and this
    // spec never overrides it), so the assertion is on the REGISTERED en label + hint. The zh side of the
    // same three entries — including that every hint says 只读 — is asserted in
    // tests/integrationErrorCodeLabels.spec.ts.
    expect(status.textContent).toContain('This pipeline cannot push to its K3 target.')
    expect(status.textContent).toContain('permanently read-only')
    expect(status.textContent).toContain('export the cleansed result')
    // The server's own refusal prose never reaches the operator, anywhere on the page. Drop the label
    // entry (or the code-carrying throw) and the fallback puts this exact sentence back on screen.
    expect(status.textContent).not.toContain('C6-only')
    expect(container.textContent).not.toContain(englishRefusal)
  })

  it('C6-4: runs external-write dry-run then apply without exposing token or client-owned write scope', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:write']))
    const dryRunBodies: Array<Record<string, unknown>> = []
    const applyBodies: Array<Record<string, unknown>> = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'data-source:sql-readonly', label: 'SQL readonly', roles: ['source'], supports: ['read'], advanced: false },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/pipelines/pipe_1/external-write/dry-run') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        dryRunBodies.push(body)
        return jsonResponse({
          pipelineId: 'pipe_1',
          status: 'ready',
          canApply: true,
          dryRunToken: 'dry-token-secret',
          revision: 'rev-c6',
          counts: { sourceRows: 2, planned: 2, add: 1, update: 1, skip: 0, held: 0, failed: 0 },
          evidence: {
            rowErrorTypes: [],
            errorTypes: [],
            sourceRead: { complete: true, pagesRead: 1, truncated: false },
            targetPayload: 'target-row-secret',
          },
        })
      }
      if (url === '/api/integration/pipelines/pipe_1/external-write/apply') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        applyBodies.push(body)
        return jsonResponse({
          pipelineId: 'pipe_1',
          status: 'succeeded',
          dryRunRevision: 'rev-c6',
          counts: { add: 1, update: 1, skip: 0, held: 0, failed: 0, written: 2 },
          deadLetters: { attempted: 0, persisted: 0, payload: 'dead-letter-secret' },
          evidence: { rowErrorTypes: [], dryRunTokenConsumed: true },
          run: { id: 'run_c6', status: 'succeeded', provenanceEventsPersisted: 2 },
        })
      }
      if (url.startsWith('/api/integration/runs?')) return jsonResponse([])
      if (url.startsWith('/api/integration/dead-letters?')) return jsonResponse([])
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi(8)

    const pipelineIdInput = container.querySelector('[data-testid="pipeline-id"]') as HTMLInputElement
    pipelineIdInput.value = 'pipe_1'
    pipelineIdInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    ;(container.querySelector('[data-testid="external-write-dry-run"]') as HTMLButtonElement).click()
    await flushUi(10)
    expect(dryRunBodies).toHaveLength(1)
    expect(dryRunBodies[0]).toEqual({
      tenantId: 'default',
      workspaceId: null,
    })
    expect(dryRunBodies[0]).not.toHaveProperty('source')
    expect(dryRunBodies[0]).not.toHaveProperty('target')
    expect(dryRunBodies[0]).not.toHaveProperty('plan')
    expect(dryRunBodies[0]).not.toHaveProperty('payload')
    expect(container.querySelector('[data-testid="external-write-review"]')?.textContent).toContain('add 1')
    expect(container.querySelector('[data-testid="external-write-review"]')?.textContent).toContain('update 1')
    expect(container.querySelector('[data-testid="external-write-token-state"]')?.textContent).toContain('token 已签发')
    expect(container.querySelector('[data-testid="external-write-panel"]')?.textContent).not.toContain('dry-token-secret')
    expect(container.querySelector('[data-testid="pipeline-result"]')?.textContent).not.toContain('dry-token-secret')
    expect(container.querySelector('[data-testid="external-write-panel"]')?.textContent).not.toContain('target-row-secret')
    expect(container.querySelector('[data-testid="pipeline-result"]')?.textContent).not.toContain('target-row-secret')

    const applyButton = container.querySelector('[data-testid="external-write-apply"]') as HTMLButtonElement
    expect(applyButton.disabled).toBe(true)
    ;(container.querySelector('[data-testid="external-write-accept-review"]') as HTMLInputElement).click()
    await flushUi()
    expect(applyButton.disabled).toBe(false)
    applyButton.click()
    await flushUi(10)

    expect(applyBodies).toHaveLength(1)
    expect(applyBodies[0]).toEqual({
      tenantId: 'default',
      workspaceId: null,
      confirm: {
        dryRunToken: 'dry-token-secret',
      },
    })
    expect(applyBodies[0]).not.toHaveProperty('source')
    expect(applyBodies[0]).not.toHaveProperty('target')
    expect(applyBodies[0]).not.toHaveProperty('plan')
    expect(applyBodies[0]).not.toHaveProperty('payload')
    expect(container.querySelector('[data-testid="external-write-apply-result"]')?.textContent).toContain('apply succeeded')
    expect(container.querySelector('[data-testid="external-write-apply-result"]')?.textContent).toContain('add 1')
    expect(container.querySelector('[data-testid="external-write-apply-result"]')?.textContent).toContain('update 1')
    expect(container.querySelector('[data-testid="external-write-apply-result"]')?.textContent).toContain('written 2')
    expect(container.querySelector('[data-testid="external-write-apply-result"]')?.textContent).toContain('run run_c6')
    expect(container.querySelector('[data-testid="external-write-panel"]')?.textContent).not.toContain('dry-token-secret')
    expect(container.querySelector('[data-testid="pipeline-result"]')?.textContent).not.toContain('dry-token-secret')
    expect(container.querySelector('[data-testid="external-write-panel"]')?.textContent).not.toContain('dead-letter-secret')
    expect(container.querySelector('[data-testid="pipeline-result"]')?.textContent).not.toContain('dead-letter-secret')
  })

  it('C6 fast track: requires exact-two acceptance and administrator cleanup acknowledgement', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:write']))
    const applyBodies: Array<Record<string, unknown>> = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/pipelines/pipe_fast/external-write/dry-run') {
        return jsonResponse({
          pipelineId: 'pipe_fast',
          status: 'ready',
          canApply: true,
          dryRunToken: 'fast-track-token-secret',
          revision: 'rev-fast-track',
          counts: { sourceRows: 2, planned: 2, add: 2, update: 0, skip: 0, held: 0, failed: 0 },
          evidence: {
            rowErrorTypes: [],
            sourceRead: { complete: true, pagesRead: 1, truncated: false },
            acceptancePolicy: {
              profile: 'k3-test-only-exact-two-add-v1',
              expectedRows: 2,
              operationMode: 'add-only',
              cleanupMode: 'k3-native-admin-required',
              ready: true,
              cleanupRequired: true,
              privateValue: 'must-not-render',
            },
          },
        })
      }
      if (url === '/api/integration/pipelines/pipe_fast/external-write/apply') {
        applyBodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>)
        return jsonResponse({
          pipelineId: 'pipe_fast',
          status: 'succeeded',
          dryRunRevision: 'rev-fast-track',
          counts: { add: 2, update: 0, skip: 0, held: 0, failed: 0, written: 2 },
          deadLetters: { attempted: 0, persisted: 0 },
          evidence: { rowErrorTypes: [], dryRunTokenConsumed: true },
          run: { id: 'run_fast', status: 'succeeded', provenanceEventsPersisted: 2 },
        })
      }
      if (url.startsWith('/api/integration/runs?')) return jsonResponse([])
      if (url.startsWith('/api/integration/dead-letters?')) return jsonResponse([])
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi(8)

    const pipelineIdInput = container.querySelector('[data-testid="pipeline-id"]') as HTMLInputElement
    pipelineIdInput.value = 'pipe_fast'
    pipelineIdInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="external-write-dry-run"]') as HTMLButtonElement).click()
    await flushUi(10)

    const acceptance = container.querySelector('[data-testid="external-write-acceptance-policy"]') as HTMLElement
    expect(acceptance.dataset.ready).toBe('true')
    expect(acceptance.textContent).toContain('精确 2 行')
    expect(acceptance.textContent).toContain('K3 管理员')
    expect(container.textContent).not.toContain('must-not-render')
    expect(container.textContent).not.toContain('fast-track-token-secret')

    const applyButton = container.querySelector('[data-testid="external-write-apply"]') as HTMLButtonElement
    ;(container.querySelector('[data-testid="external-write-accept-review"]') as HTMLInputElement).click()
    await flushUi()
    expect(applyButton.disabled).toBe(true)
    ;(container.querySelector('[data-testid="external-write-accept-cleanup"]') as HTMLInputElement).click()
    await flushUi()
    expect(applyButton.disabled).toBe(false)

    applyButton.click()
    await flushUi(10)
    expect(applyBodies).toHaveLength(1)
    expect(applyBodies[0]).toEqual({
      tenantId: 'default',
      workspaceId: null,
      confirm: { dryRunToken: 'fast-track-token-secret' },
    })
    expect(container.querySelector('[data-testid="external-write-apply-result"]')?.textContent).toContain('written 2')
  })

  it('C6-4: discards stale external-write dry-run results after pipeline id changes', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:write']))
    let releaseDryRun: (() => void) | null = null
    const dryRunGate = new Promise<void>((resolve) => {
      releaseDryRun = resolve
    })
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/pipelines/pipe_1/external-write/dry-run') {
        await dryRunGate
        return jsonResponse({
          pipelineId: 'pipe_1',
          status: 'ready',
          canApply: true,
          dryRunToken: 'stale-token-secret',
          revision: 'rev-stale',
          counts: { add: 1, update: 0, failed: 0 },
          evidence: { rowErrorTypes: [] },
        })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi(8)

    const pipelineIdInput = container.querySelector('[data-testid="pipeline-id"]') as HTMLInputElement
    pipelineIdInput.value = 'pipe_1'
    pipelineIdInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="external-write-dry-run"]') as HTMLButtonElement).click()
    await flushUi()

    pipelineIdInput.value = 'pipe_2'
    pipelineIdInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    releaseDryRun?.()
    await flushUi(10)

    expect(container.querySelector('[data-testid="external-write-review"]')).toBeNull()
    expect(container.querySelector('[data-testid="external-write-panel"]')?.textContent).not.toContain('stale-token-secret')
    expect(container.querySelector('[data-testid="pipeline-result"]')?.textContent).not.toContain('stale-token-secret')
    expect((container.querySelector('[data-testid="external-write-apply"]') as HTMLButtonElement).disabled).toBe(true)
    expect(container.textContent).toContain('结果已丢弃')
  })

  it('C6-4: keeps external-write apply disabled for read-only users after dry-run', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:read']))
    const applyBodies: Array<Record<string, unknown>> = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/pipelines/pipe_1/external-write/dry-run') {
        return jsonResponse({
          pipelineId: 'pipe_1',
          status: 'ready',
          canApply: true,
          dryRunToken: 'read-only-token-secret',
          revision: 'rev-read-only',
          counts: { add: 1, update: 0, failed: 0 },
          evidence: { rowErrorTypes: [] },
        })
      }
      if (url === '/api/integration/pipelines/pipe_1/external-write/apply') {
        applyBodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>)
        return jsonResponse({ status: 'succeeded' })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi(8)

    const pipelineIdInput = container.querySelector('[data-testid="pipeline-id"]') as HTMLInputElement
    pipelineIdInput.value = 'pipe_1'
    pipelineIdInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    ;(container.querySelector('[data-testid="external-write-dry-run"]') as HTMLButtonElement).click()
    await flushUi(10)
    expect(container.querySelector('[data-testid="external-write-review"]')?.textContent).toContain('add 1')
    expect(container.querySelector('[data-testid="external-write-panel"]')?.textContent).not.toContain('read-only-token-secret')

    ;(container.querySelector('[data-testid="external-write-accept-review"]') as HTMLInputElement).click()
    await flushUi()
    const applyButton = container.querySelector('[data-testid="external-write-apply"]') as HTMLButtonElement
    expect(applyButton.disabled).toBe(true)
    applyButton.click()
    await flushUi()
    expect(applyBodies).toHaveLength(0)
  })

  it('marks SQL Server source option as disabled when queryExecutor is missing', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'erp:k3-wise-sqlserver', label: 'K3 WISE SQL Server Channel', roles: ['source'], supports: ['read'], advanced: true },
          { kind: 'erp:k3-wise-webapi', label: 'K3 WISE WebAPI', roles: ['target'], supports: ['upsert'], advanced: false },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([
          {
            id: 'k3_sql',
            tenantId: 'default',
            workspaceId: null,
            name: 'K3 SQL Read Channel',
            kind: 'erp:k3-wise-sqlserver',
            role: 'source',
            status: 'error',
            lastError: 'K3 WISE SQL Server channel requires an injected queryExecutor',
          },
          { id: 'k3_target', tenantId: 'default', workspaceId: null, name: 'K3 Target', kind: 'erp:k3-wise-webapi', role: 'target', status: 'active' },
        ])
      }
      if (url === '/api/integration/staging/descriptors') {
        return jsonResponse([])
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi()

    ;(container.querySelector('[data-testid="show-advanced-connectors"]') as HTMLInputElement).click()
    await flushUi()

    const sqlOption = container.querySelector('[data-testid="source-system-option-k3_sql"]') as HTMLOptionElement | null
    expect(sqlOption).not.toBeNull()
    expect(sqlOption!.disabled).toBe(true)
    expect(sqlOption!.getAttribute('data-disabled')).toBe('true')
    expect((container.querySelector('[data-testid="source-system"]') as HTMLSelectElement).value).toBe('')
    expect(container.querySelector('[data-testid="source-empty-state"]')?.textContent).toContain('还没有可读取的数据源')
    expect(container.querySelector('[data-testid="show-staging-setup"]')).not.toBeNull()

    expect(container.textContent).toContain('高级 SQL 通道未启用 / SQLSERVER_EXECUTOR_MISSING / 需要部署侧注入 queryExecutor')
    expect(container.textContent).toContain('SQLSERVER_EXECUTOR_MISSING')
  })

  it('blocks full source readiness when SQL Server connection test failed but K3 target is active', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'erp:k3-wise-sqlserver', label: 'K3 WISE SQL Server Channel', roles: ['source'], supports: ['read', 'listObjects', 'getSchema'], advanced: true },
          { kind: 'erp:k3-wise-webapi', label: 'K3 WISE WebAPI', roles: ['target'], supports: ['upsert'], advanced: false },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([
          {
            id: 'plm_sql',
            tenantId: 'default',
            workspaceId: null,
            name: 'PLM SQL Source',
            kind: 'erp:k3-wise-sqlserver',
            role: 'source',
            status: 'error',
            lastError: 'SQLSERVER_TEST_FAILED: TLS/SSL unsupported protocol during SQL Server connection test',
          },
          {
            id: 'k3_target',
            tenantId: 'default',
            workspaceId: null,
            name: 'K3 Target',
            kind: 'erp:k3-wise-webapi',
            role: 'target',
            status: 'active',
            lastTestedAt: '2026-07-04T00:00:00Z',
          },
        ])
      }
      if (url === '/api/integration/staging/descriptors') {
        return jsonResponse([])
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi()

    ;(container.querySelector('[data-testid="show-advanced-connectors"]') as HTMLInputElement).click()
    await flushUi()

    const sourceSystemSelect = container.querySelector('[data-testid="source-system"]') as HTMLSelectElement
    const sqlOption = container.querySelector('[data-testid="source-system-option-plm_sql"]') as HTMLOptionElement | null
    expect(sqlOption).not.toBeNull()
    expect(sqlOption!.disabled).toBe(true)
    expect(sqlOption!.getAttribute('data-disabled')).toBe('true')
    expect(sourceSystemSelect.value).toBe('')
    expect(container.querySelector('[data-testid="source-empty-state"]')?.textContent).toContain('还没有可读取的数据源')
    expect(container.querySelector('[data-testid="dry-run-readiness-summary"]')?.textContent).toContain('选择可读取的数据源')

    expect(container.textContent).toContain('SQLSERVER_TEST_FAILED')
    expect(container.textContent).toContain('表内已有数据或对象元数据不等于 live source 已就绪')
    expect(container.textContent).not.toContain('TLS/SSL unsupported protocol')

    ;(container.querySelector('[data-testid="toggle-inventory-overview"]') as HTMLButtonElement).click()
    await flushUi()
    expect(container.querySelector('[data-testid="inventory-overview"]')?.textContent).toContain('SQLSERVER_TEST_FAILED · TLS/SSL/protocol compatibility')
    expect(container.querySelector('[data-testid="inventory-overview"]')?.textContent).not.toContain('TLS/SSL unsupported protocol')
    expect(container.querySelector('[data-testid="inventory-overview"]')?.textContent).not.toContain('during SQL Server connection test')
  })

  it('surfaces staging-creation CTA in source-empty and staging-empty when no readable source exists', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'metasheet:staging', label: 'MetaSheet staging multitable', roles: ['source'], supports: ['read'], advanced: false },
          { kind: 'erp:k3-wise-webapi', label: 'K3 WISE WebAPI', roles: ['target'], supports: ['upsert'], advanced: false },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([
          { id: 'k3_target', tenantId: 'default', workspaceId: null, name: 'K3 Target', kind: 'erp:k3-wise-webapi', role: 'target', status: 'active' },
        ])
      }
      if (url === '/api/integration/staging/descriptors') {
        return jsonResponse([])
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi()

    const stagingCtaInSourceEmpty = container.querySelector('[data-testid="show-staging-setup"]') as HTMLButtonElement | null
    expect(stagingCtaInSourceEmpty).not.toBeNull()
    expect(stagingCtaInSourceEmpty!.textContent).toContain('创建 staging 多维表作为来源')

    const stagingEmpty = container.querySelector('[data-testid="staging-empty"]') as HTMLElement | null
    expect(stagingEmpty).not.toBeNull()
    expect(stagingEmpty!.textContent).toContain('点击「创建清洗表」即可生成 staging 多维表')
    const stagingFocusButton = stagingEmpty!.querySelector('[data-testid="staging-empty-focus-install"]') as HTMLButtonElement | null
    expect(stagingFocusButton).not.toBeNull()

    stagingCtaInSourceEmpty!.click()
    await flushUi()
    expect(container.textContent).toContain('创建 staging 多维表后即可在 staging 卡片上')
    expect((container.querySelector('[data-testid="inventory-overview"]'))).not.toBeNull()
  })

  it('warns and one-click normalizes a non-integration-scoped staging project ID', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'metasheet:staging', label: 'MetaSheet staging multitable', roles: ['source'], supports: ['read'], advanced: false },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([])
      }
      if (url === '/api/integration/staging/descriptors') {
        return jsonResponse([])
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi()

    const projectIdInput = container.querySelector('[data-testid="staging-project-id"]') as HTMLInputElement
    const scopeStatus = container.querySelector('[data-testid="staging-project-id-scope-status"]') as HTMLElement
    expect(container.querySelector('[data-testid="staging-project-id-scope-warning"]')).toBeNull()
    expect(scopeStatus.textContent).toContain('default:integration-core')

    projectIdInput.value = 'project_default'
    projectIdInput.dispatchEvent(new Event('input', { bubbles: true }))
    projectIdInput.dispatchEvent(new Event('change', { bubbles: true }))
    projectIdInput.dispatchEvent(new Event('blur', { bubbles: true }))
    await flushUi()

    const warning = container.querySelector('[data-testid="staging-project-id-scope-warning"]') as HTMLElement | null
    expect(warning).not.toBeNull()
    expect(warning!.textContent).toContain('不是 integration 作用域')
    expect(scopeStatus.textContent).toContain('当前为非 integration 作用域：project_default')

    ;(container.querySelector('[data-testid="normalize-staging-project-id"]') as HTMLButtonElement).click()
    await flushUi()

    expect(projectIdInput.value).toBe('project_default:integration-core')
    expect(container.querySelector('[data-testid="staging-project-id-scope-warning"]')).toBeNull()
    expect(scopeStatus.textContent).toContain('project_default:integration-core')
    expect(container.textContent).toContain('Project ID 已规范化为 project_default:integration-core')

    projectIdInput.value = ''
    projectIdInput.dispatchEvent(new Event('input', { bubbles: true }))
    projectIdInput.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(container.querySelector('[data-testid="staging-project-id-scope-warning"]')).toBeNull()
    expect(scopeStatus.textContent).toContain('default:integration-core')
  })

  it('renders run monitoring with row-level results and confirm-gated dead-letter replay', async () => {
    const replayBodies: Array<Record<string, unknown>> = []
    let deadLetterFetches = 0
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      // onMounted bootstrap (refreshBootstrap)
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url.startsWith('/api/integration/external-systems')) return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      // monitoring reads
      if (url === '/api/integration/runs?tenantId=default&pipelineId=pipe_mon&limit=5') {
        return jsonResponse([
          {
            id: 'run_mon_1',
            tenantId: 'default',
            workspaceId: null,
            pipelineId: 'pipe_mon',
            mode: 'manual',
            triggeredBy: 'api',
            status: 'partial',
            rowsRead: 3,
            rowsCleaned: 3,
            rowsWritten: 2,
            rowsFailed: 1,
            durationMs: 1200,
            startedAt: '2026-05-26T01:00:00.000Z',
            finishedAt: '2026-05-26T01:00:01.200Z',
            errorSummary: '1 row failed validation',
            details: {
              watermarkAdvanced: false,
              targetWriteSummaries: [
                { code: 'MAT-001', result: 'ok', targetId: 'K3-9001' },
                { code: 'MAT-002', result: 'ok', targetId: 'K3-9002' },
              ],
            },
          },
        ])
      }
      if (url === '/api/integration/dead-letters?tenantId=default&pipelineId=pipe_mon&status=open&limit=5') {
        deadLetterFetches += 1
        // After replay, the letter leaves the open list.
        if (deadLetterFetches >= 2) return jsonResponse([])
        return jsonResponse([
          {
            id: 'dl_mon_1',
            tenantId: 'default',
            workspaceId: null,
            pipelineId: 'pipe_mon',
            runId: 'run_mon_1',
            idempotencyKey: 'MAT-003',
            errorCode: 'VALIDATION_FAILED',
            errorMessage: 'missing name',
            retryCount: 0,
            status: 'open',
          },
        ])
      }
      if (url === '/api/integration/dead-letters/dl_mon_1/replay') {
        expect(init?.method).toBe('POST')
        replayBodies.push(JSON.parse(String(init?.body)))
        return jsonResponse({
          deadLetter: { id: 'dl_mon_1', status: 'replayed' },
          replay: { run: { id: 'run_mon_2' }, metrics: { rowsWritten: 1, rowsFailed: 0 } },
        })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi()

    // Stage-5 term (renamed from 运行观察).
    expect(container.textContent).toContain('运行监控')

    // Point monitoring at an existing pipeline, then refresh.
    const pipelineIdInput = container.querySelector('[data-testid="pipeline-id"]') as HTMLInputElement
    pipelineIdInput.value = 'pipe_mon'
    pipelineIdInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="refresh-observation"]') as HTMLButtonElement).click()
    await flushUi()

    // Run row surfaces status + emphasized write/fail counts.
    const runRow = container.querySelector('[data-testid="pipeline-run-run_mon_1"]') as HTMLElement
    expect(runRow).not.toBeNull()
    expect(runRow.textContent).toContain('partial')
    expect(runRow.textContent).toContain('write 2')
    expect(runRow.textContent).toContain('fail 1')

    // Row-level results are collapsed by default, then expandable.
    expect(container.querySelector('[data-testid="run-row-summaries-run_mon_1"]')).toBeNull()
    ;(container.querySelector('[data-testid="toggle-run-summaries-run_mon_1"]') as HTMLButtonElement).click()
    await flushUi()
    const summaries = container.querySelector('[data-testid="run-row-summaries-run_mon_1"]') as HTMLElement
    expect(summaries).not.toBeNull()
    expect(summaries.textContent).toContain('K3-9001')
    expect(summaries.textContent).toContain('MAT-002')

    // Open dead-letter shows as retryable.
    expect(container.querySelector('[data-testid="dead-letter-dl_mon_1"]')).not.toBeNull()
    expect((container.querySelector('[data-testid="dead-letter-retryable-dl_mon_1"]') as HTMLElement).textContent).toContain('可重放')

    // Replay requires a two-step confirm: prepare click does NOT POST.
    const prepareBtn = container.querySelector('[data-testid="replay-dead-letter-dl_mon_1"]') as HTMLButtonElement
    expect(prepareBtn).not.toBeNull()
    expect(container.querySelector('[data-testid="confirm-replay-dead-letter-dl_mon_1"]')).toBeNull()
    prepareBtn.click()
    await flushUi()
    expect(replayBodies).toHaveLength(0)

    // Confirm click POSTs to the existing replay route with the scoped body.
    const confirmBtn = container.querySelector('[data-testid="confirm-replay-dead-letter-dl_mon_1"]') as HTMLButtonElement
    expect(confirmBtn).not.toBeNull()
    confirmBtn.click()
    // Replay → success status → finally awaits refreshPipelineObservation (two
    // parallel fetches + re-render); drain the full async chain.
    await flushUi(15)
    expect(replayBodies).toEqual([{ tenantId: 'default', workspaceId: null, mode: 'manual' }])

    // Observation reloaded after replay; the replayed letter left the open list.
    expect(deadLetterFetches).toBeGreaterThanOrEqual(2)
    expect(container.querySelector('[data-testid="dead-letter-dl_mon_1"]')).toBeNull()
    expect(container.textContent).toContain('Replay 成功')
  })

  it('IU-1: humanizes dead-letter errorCode and NEVER renders the raw errorMessage (RATIFIED addendum)', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url.startsWith('/api/integration/external-systems')) return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/runs?tenantId=default&pipelineId=pipe_iu1&limit=5') return jsonResponse([])
      if (url === '/api/integration/dead-letters?tenantId=default&pipelineId=pipe_iu1&status=open&limit=5') {
        return jsonResponse([
          {
            id: 'dl_iu1_known',
            tenantId: 'default',
            workspaceId: null,
            pipelineId: 'pipe_iu1',
            runId: 'run_iu1',
            idempotencyKey: 'K-1',
            errorCode: 'VALIDATION_FAILED',
            errorMessage: 'SENTINEL-RAW-MESSAGE-\u{1F645}',
            retryCount: 0,
            status: 'open',
          },
          {
            id: 'dl_iu1_unknown',
            tenantId: 'default',
            workspaceId: null,
            pipelineId: 'pipe_iu1',
            runId: 'run_iu1',
            idempotencyKey: 'K-2',
            errorCode: 'TOTALLY_UNKNOWN_CODE',
            errorMessage: 'ANOTHER-SENTINEL-RAW-MESSAGE',
            retryCount: 0,
            status: 'open',
          },
        ])
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi()

    const pipelineIdInput = container.querySelector('[data-testid="pipeline-id"]') as HTMLInputElement
    pipelineIdInput.value = 'pipe_iu1'
    pipelineIdInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="refresh-observation"]') as HTMLButtonElement).click()
    await flushUi()

    // Registered code humanizes; raw errorMessage never reaches the DOM anywhere.
    // Test environment defaults useLocale() to 'en' (jsdom navigator.language, no localStorage override).
    const knownLabel = container.querySelector('[data-testid="dead-letter-label-dl_iu1_known"]') as HTMLElement
    expect(knownLabel).not.toBeNull()
    expect(knownLabel.textContent).toContain('Data validation failed.')
    expect(container.querySelector('[data-testid="dead-letter-code-dl_iu1_known"]')?.textContent).toContain('VALIDATION_FAILED')
    expect(container.textContent).not.toContain('SENTINEL-RAW-MESSAGE')
    expect(container.innerHTML).not.toContain('SENTINEL-RAW-MESSAGE')

    // Unregistered code falls back to the generic unknown label in the PROMINENT slot; the raw code is
    // still present in the secondary/collapsed spot (expert retention).
    const unknownLabel = container.querySelector('[data-testid="dead-letter-label-dl_iu1_unknown"]') as HTMLElement
    expect(unknownLabel).not.toBeNull()
    expect(unknownLabel.textContent).toContain('Unknown error')
    expect(unknownLabel.textContent).not.toContain('TOTALLY_UNKNOWN_CODE')
    expect(container.querySelector('[data-testid="dead-letter-code-dl_iu1_unknown"]')?.textContent).toContain('TOTALLY_UNKNOWN_CODE')
    expect(container.textContent).not.toContain('ANOTHER-SENTINEL-RAW-MESSAGE')
  })

  it('expands a dead-letter into a read-only cross-run provenance timeline (fires by-rowId GET with rowId+pipelineId)', async () => {
    const provenanceCalls: Array<{ url: string; method?: string }> = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url.startsWith('/api/integration/external-systems')) return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/runs?tenantId=default&pipelineId=pipe_prov&limit=5') return jsonResponse([])
      if (url === '/api/integration/dead-letters?tenantId=default&pipelineId=pipe_prov&status=open&limit=5') {
        return jsonResponse([
          {
            id: 'dl_prov_1',
            tenantId: 'default',
            workspaceId: null,
            pipelineId: 'pipe_prov',
            runId: 'run_prov_2',
            idempotencyKey: 'MAT-777',
            errorCode: 'VALIDATION_FAILED',
            errorMessage: 'missing name',
            status: 'open',
          },
        ])
      }
      if (url.startsWith('/api/integration/provenance')) {
        provenanceCalls.push({ url, method: init?.method })
        // Cross-run: the same rowId failed across two runs (still open → no success arc yet).
        return jsonResponse([
          {
            runId: 'run_prov_1',
            pipelineId: 'pipe_prov',
            rowId: 'MAT-777',
            eventType: 'target_write_failed',
            at: '2026-05-27T02:00:00.000Z',
            attrs: { errorCode: 'VALIDATION_FAILED', step: 'write' },
            eventIndex: 0,
            runStatus: 'partial',
            runMode: 'manual',
            runCreatedAt: '2026-05-27T02:00:00.000Z',
          },
          {
            runId: 'run_prov_2',
            pipelineId: 'pipe_prov',
            rowId: 'MAT-777',
            eventType: 'target_write_failed',
            at: '2026-05-28T03:00:00.000Z',
            attrs: { errorCode: 'VALIDATION_FAILED', step: 'write' },
            eventIndex: 0,
            runStatus: 'partial',
            runMode: 'manual',
            runCreatedAt: '2026-05-28T03:00:00.000Z',
          },
        ])
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi()

    const pipelineIdInput = container.querySelector('[data-testid="pipeline-id"]') as HTMLInputElement
    pipelineIdInput.value = 'pipe_prov'
    pipelineIdInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="refresh-observation"]') as HTMLButtonElement).click()
    await flushUi()

    // Dead-letter present; timeline NOT fetched until the row is expanded.
    expect(container.querySelector('[data-testid="dead-letter-dl_prov_1"]')).not.toBeNull()
    expect(provenanceCalls).toHaveLength(0)
    expect(container.querySelector('[data-testid="dead-letter-provenance-dl_prov_1"]')).toBeNull()

    // KEYSTONE (real wire): expanding the row FIRES the by-rowId provenance GET,
    // and the query carries rowId + pipelineId — not a pre-mocked render.
    ;(container.querySelector('[data-testid="toggle-dead-letter-provenance-dl_prov_1"]') as HTMLButtonElement).click()
    await flushUi()
    expect(provenanceCalls).toHaveLength(1)
    expect(provenanceCalls[0].url).toContain('/api/integration/provenance')
    expect(provenanceCalls[0].url).toContain('rowId=MAT-777')
    expect(provenanceCalls[0].url).toContain('pipelineId=pipe_prov')
    // Read-only: the fetch is a GET, never a POST/write.
    expect(provenanceCalls[0].method ?? 'GET').toBe('GET')

    // Cross-run timeline rendered: both runs + the event type are visible.
    const timeline = container.querySelector('[data-testid="dead-letter-provenance-timeline-dl_prov_1"]') as HTMLElement
    expect(timeline).not.toBeNull()
    expect(timeline.textContent).toContain('target_write_failed')
    expect(timeline.textContent).toContain('run_prov_1')
    expect(timeline.textContent).toContain('run_prov_2')

    // Read-only: the timeline introduces no replay/confirm affordance.
    expect(container.querySelector('[data-testid="confirm-replay-dead-letter-dl_prov_1"]')).toBeNull()

    // Collapse hides the timeline; re-expanding reuses the cached fetch (no refetch).
    ;(container.querySelector('[data-testid="toggle-dead-letter-provenance-dl_prov_1"]') as HTMLButtonElement).click()
    await flushUi()
    expect(container.querySelector('[data-testid="dead-letter-provenance-timeline-dl_prov_1"]')).toBeNull()
    ;(container.querySelector('[data-testid="toggle-dead-letter-provenance-dl_prov_1"]') as HTMLButtonElement).click()
    await flushUi()
    expect(provenanceCalls).toHaveLength(1)
  })

  it('disables the provenance lookup for a dead-letter without an idempotency key (no rowId)', async () => {
    const provenanceCalls: string[] = []
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url.startsWith('/api/integration/external-systems')) return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/runs?tenantId=default&pipelineId=pipe_nokey&limit=5') return jsonResponse([])
      if (url === '/api/integration/dead-letters?tenantId=default&pipelineId=pipe_nokey&status=open&limit=5') {
        return jsonResponse([
          {
            id: 'dl_nokey_1',
            tenantId: 'default',
            workspaceId: null,
            pipelineId: 'pipe_nokey',
            runId: 'run_nokey_1',
            idempotencyKey: null,
            errorCode: 'WRITE_FAILED',
            errorMessage: 'no key',
            status: 'open',
          },
        ])
      }
      if (url.startsWith('/api/integration/provenance')) {
        provenanceCalls.push(url)
        return jsonResponse([])
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi()

    const pipelineIdInput = container.querySelector('[data-testid="pipeline-id"]') as HTMLInputElement
    pipelineIdInput.value = 'pipe_nokey'
    pipelineIdInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="refresh-observation"]') as HTMLButtonElement).click()
    await flushUi()

    // No rowId → the toggle is disabled, an explicit hint shows, and clicking fires no GET.
    const toggle = container.querySelector('[data-testid="toggle-dead-letter-provenance-dl_nokey_1"]') as HTMLButtonElement
    expect(toggle).not.toBeNull()
    expect(toggle.disabled).toBe(true)
    expect(container.querySelector('[data-testid="dead-letter-provenance-unavailable-dl_nokey_1"]')).not.toBeNull()
    toggle.click()
    await flushUi()
    expect(provenanceCalls).toHaveLength(0)
    expect(container.querySelector('[data-testid="dead-letter-provenance-dl_nokey_1"]')).toBeNull()
  })

  it('treats a successful replay carrying a markReplayed warning as success (no false retry prompt)', async () => {
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url.startsWith('/api/integration/external-systems')) return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/runs?tenantId=default&pipelineId=pipe_warn&limit=5') return jsonResponse([])
      if (url === '/api/integration/dead-letters?tenantId=default&pipelineId=pipe_warn&status=open&limit=5') {
        return jsonResponse([
          { id: 'dl_warn_1', tenantId: 'default', workspaceId: null, pipelineId: 'pipe_warn', runId: 'run_x', errorCode: 'TARGET_5XX', errorMessage: 'gateway timeout', status: 'open' },
        ])
      }
      if (url === '/api/integration/dead-letters/dl_warn_1/replay') {
        expect(init?.method).toBe('POST')
        // ERP write SUCCEEDED (rowsFailed 0), but markReplayed bookkeeping failed:
        // backend returns success + warning with the letter still 'open'
        // (pipeline-runner.cjs:732-756).
        return jsonResponse({
          deadLetter: { id: 'dl_warn_1', status: 'open' },
          replay: { run: { id: 'run_y' }, metrics: { rowsWritten: 1, rowsFailed: 0 } },
          warning: { code: 'MARK_REPLAYED_FAILED', message: 'bookkeeping failed' },
        })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi()

    const pipelineIdInput = container.querySelector('[data-testid="pipeline-id"]') as HTMLInputElement
    pipelineIdInput.value = 'pipe_warn'
    pipelineIdInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="refresh-observation"]') as HTMLButtonElement).click()
    await flushUi()
    ;(container.querySelector('[data-testid="replay-dead-letter-dl_warn_1"]') as HTMLButtonElement).click()
    await flushUi()
    ;(container.querySelector('[data-testid="confirm-replay-dead-letter-dl_warn_1"]') as HTMLButtonElement).click()
    await flushUi(15)

    // A successful write must read as success even though the letter stayed
    // 'open' and a warning came back — and must NOT show the retry prompt
    // (which would invite a duplicate ERP write). The warning is surfaced.
    expect(container.textContent).toContain('Replay 成功')
    expect(container.textContent).toContain('bookkeeping failed')
    expect(container.textContent).not.toContain('未完全成功')
  })

  it('does not offer replay for a non-open (replayed/discarded) dead-letter', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url.startsWith('/api/integration/external-systems')) return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/runs?tenantId=default&pipelineId=pipe_np&limit=5') return jsonResponse([])
      if (url === '/api/integration/dead-letters?tenantId=default&pipelineId=pipe_np&status=open&limit=5') {
        // A letter already 'replayed' must NOT be replayable again (a second
        // live ERP write); the only-open guard must hide the replay button.
        return jsonResponse([
          { id: 'dl_np_1', tenantId: 'default', workspaceId: null, pipelineId: 'pipe_np', runId: 'run_z', errorCode: 'VALIDATION_FAILED', errorMessage: 'missing code', status: 'replayed' },
        ])
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi()

    const pipelineIdInput = container.querySelector('[data-testid="pipeline-id"]') as HTMLInputElement
    pipelineIdInput.value = 'pipe_np'
    pipelineIdInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="refresh-observation"]') as HTMLButtonElement).click()
    await flushUi()

    expect(container.querySelector('[data-testid="dead-letter-dl_np_1"]')).not.toBeNull()
    expect((container.querySelector('[data-testid="dead-letter-retryable-dl_np_1"]') as HTMLElement).textContent).toContain('不可重放')
    expect(container.querySelector('[data-testid="replay-dead-letter-dl_np_1"]')).toBeNull()
  })

  it('surfaces a 403 permission error on replay without removing the dead-letter', async () => {
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url.startsWith('/api/integration/external-systems')) return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/runs?tenantId=default&pipelineId=pipe_perm&limit=5') return jsonResponse([])
      if (url === '/api/integration/dead-letters?tenantId=default&pipelineId=pipe_perm&status=open&limit=5') {
        return jsonResponse([
          { id: 'dl_perm_1', tenantId: 'default', workspaceId: null, pipelineId: 'pipe_perm', runId: 'run_p', errorCode: 'VALIDATION_FAILED', errorMessage: 'missing code', status: 'open' },
        ])
      }
      if (url === '/api/integration/dead-letters/dl_perm_1/replay') {
        expect(init?.method).toBe('POST')
        // Backend route enforces requireAccess(req, 'write').
        return new Response(
          JSON.stringify({ ok: false, error: { code: 'FORBIDDEN', message: 'write permission required' } }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        )
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi()

    const pipelineIdInput = container.querySelector('[data-testid="pipeline-id"]') as HTMLInputElement
    pipelineIdInput.value = 'pipe_perm'
    pipelineIdInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="refresh-observation"]') as HTMLButtonElement).click()
    await flushUi()
    ;(container.querySelector('[data-testid="replay-dead-letter-dl_perm_1"]') as HTMLButtonElement).click()
    await flushUi()
    ;(container.querySelector('[data-testid="confirm-replay-dead-letter-dl_perm_1"]') as HTMLButtonElement).click()
    await flushUi(15)

    // Permission failure is surfaced and the dead-letter stays put (the panel
    // reflects server truth on refresh — there is no optimistic removal).
    expect(container.textContent).toContain('write permission required')
    expect(container.querySelector('[data-testid="dead-letter-dl_perm_1"]')).not.toBeNull()
  })

  it('locks the confirm button while a replay is in flight (no double-submit window)', async () => {
    let resolveReplay!: (v: Response) => void
    let replayCalls = 0
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url.startsWith('/api/integration/external-systems')) return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/runs?tenantId=default&pipelineId=pipe_if&limit=5') return jsonResponse([])
      if (url === '/api/integration/dead-letters?tenantId=default&pipelineId=pipe_if&status=open&limit=5') {
        return jsonResponse([
          { id: 'dl_if_1', tenantId: 'default', workspaceId: null, pipelineId: 'pipe_if', runId: 'run_if', errorCode: 'VALIDATION_FAILED', errorMessage: 'missing code', status: 'open' },
        ])
      }
      if (url === '/api/integration/dead-letters/dl_if_1/replay') {
        replayCalls += 1
        // Hold the request open so the in-flight UI state is observable.
        return new Promise<Response>((resolve) => { resolveReplay = resolve })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi()

    const pipelineIdInput = container.querySelector('[data-testid="pipeline-id"]') as HTMLInputElement
    pipelineIdInput.value = 'pipe_if'
    pipelineIdInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="refresh-observation"]') as HTMLButtonElement).click()
    await flushUi()
    ;(container.querySelector('[data-testid="replay-dead-letter-dl_if_1"]') as HTMLButtonElement).click()
    await flushUi()
    const confirmBtn = container.querySelector('[data-testid="confirm-replay-dead-letter-dl_if_1"]') as HTMLButtonElement
    expect(confirmBtn).not.toBeNull()
    confirmBtn.click()
    await flushUi()

    // Request held open: the confirm button is disabled and shows the busy label,
    // so a second click cannot fire another POST.
    expect(confirmBtn.disabled).toBe(true)
    expect(confirmBtn.textContent).toContain('Replay 中…')
    expect(replayCalls).toBe(1)

    // Resolve and let the flow complete.
    resolveReplay(new Response(
      JSON.stringify({ ok: true, data: { deadLetter: { id: 'dl_if_1', status: 'replayed' }, replay: { run: { id: 'run_if2' }, metrics: { rowsFailed: 0 } } } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ))
    await flushUi(15)
    expect(replayCalls).toBe(1)
    expect(container.textContent).toContain('Replay 成功')
  })

  it('DF-T2c: derives a draft via the read-only route, and authoring edits reach the real preview request body', async () => {
    const deriveBodies: Array<Record<string, unknown>> = []
    const previewBodies: Array<Record<string, unknown>> = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      // a metasheet:staging system so the DF-T3b dual-binding picker has a system to bind
      if (url.startsWith('/api/integration/external-systems')) return jsonResponse([
        { id: 'ms_staging_1', name: 'MetaSheet staging', kind: 'metasheet:staging', status: 'active' },
      ])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/templates/derive') {
        deriveBodies.push(JSON.parse(String(init?.body)))
        // the read-only route returns the DF-T2a draft (scalar→replace, reference→preserve, gated excluded)
        // route returns values-free { fieldRules, gatedFields, evidence } — NO raw payloadTemplate
        return jsonResponse({
          fieldRules: [
            { targetField: 'FNumber', sourceType: 'from_staging', sourceField: 'FNumber', shape: 'scalar' },
            { targetField: 'FUnitID', sourceType: 'preserve_template', shape: 'object-passthrough', completeness: 'require-fnumber-fname' },
          ],
          gatedFields: ['FBaseUnitID'],
          evidence: {
            fields: [
              { field: 'FNumber', sourceType: 'from_staging', shape: 'scalar', isReference: false, hasValue: true },
              { field: 'FUnitID', sourceType: 'preserve_template', shape: 'object-passthrough', completeness: 'require-fnumber-fname', isReference: true, hasValue: true },
            ],
            gatedFields: ['FBaseUnitID'],
          },
        })
      }
      if (url === '/api/integration/templates/preview') {
        previewBodies.push(JSON.parse(String(init?.body)))
        return jsonResponse({ targetPayloadPreview: { fieldProvenance: {}, eligibleForSaveOnly: true } })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi()

    // raw operator-local sample + a payloadTemplate to derive from
    const sample = container.querySelector('[data-testid="sample-record"]') as HTMLTextAreaElement
    sample.value = JSON.stringify({ materialCode: 'MAT-1' })
    sample.dispatchEvent(new Event('input'))
    const tpl = container.querySelector('[data-testid="payload-template"]') as HTMLTextAreaElement
    tpl.value = JSON.stringify({ FNumber: 'MAT-1', FName: 'Widget', FUnitID: { FNumber: '01', FName: 'PCS' } })
    tpl.dispatchEvent(new Event('input'))
    await flushUi()

    // KEYSTONE 1 — derive FIRES the read-only route with the payloadTemplate (not a fixture)
    ;(container.querySelector('[data-testid="derive-template-draft"]') as HTMLButtonElement).click()
    await flushUi()
    expect(deriveBodies).toHaveLength(1)
    expect(deriveBodies[0]).toHaveProperty('payloadTemplate')
    expect((deriveBodies[0].payloadTemplate as Record<string, unknown>).FUnitID).toBeDefined()
    // the authoring UI is driven by the REAL derived draft
    expect(container.querySelector('[data-testid="field-rule-FNumber"]')).not.toBeNull()
    // DF-T3b-2d: a reference is now reference-EDITABLE (preserve↔from_reference_table), not locked — it
    // renders an editable mode <select>, and there is still no scalar source input (never downgradable).
    const refMode = container.querySelector('[data-testid="field-rule-mode-FUnitID"]') as HTMLSelectElement
    expect(refMode?.tagName).toBe('SELECT')
    expect(container.querySelector('[data-testid="field-rule-locked-FUnitID"]')).toBeNull()
    expect(container.querySelector('[data-testid="field-rule-source-FUnitID"]')).toBeNull()

    // author: set FNumber's cleansed staging column
    const source = container.querySelector('[data-testid="field-rule-source-FNumber"]') as HTMLInputElement
    expect(source).not.toBeNull()
    source.value = 'materialCode'
    source.dispatchEvent(new Event('input'))
    await flushUi()

    // KEYSTONE 2 — the PREVIEW request body carries payloadTemplate + the AUTHORED fieldRules
    // (the edit flowed through to the wire; this is a request-body assertion, not a render check).
    ;(container.querySelector('[data-testid="preview-payload"]') as HTMLButtonElement).click()
    await flushUi()
    expect(previewBodies).toHaveLength(1)
    expect(previewBodies[0]).toHaveProperty('payloadTemplate')
    const rules = previewBodies[0].fieldRules as Array<Record<string, unknown>>
    expect(rules.find((r) => r.targetField === 'FNumber')).toMatchObject({ sourceType: 'from_staging', sourceField: 'materialCode', shape: 'scalar' })
    expect(rules.find((r) => r.targetField === 'FUnitID')).toMatchObject({ sourceType: 'preserve_template' })

    // KEYSTONE 3 (DF-T3b DUAL-BINDING) — author FUnitID as from_reference_table, bind BOTH halves via the
    // structured picker, and assert the preview POST carries both: the sheet binding (referenceMappingSources)
    // AND the sourceCode-column binding (rule.sourceField on the from_reference_table rule).
    const refModeK3 = container.querySelector('[data-testid="field-rule-mode-FUnitID"]') as HTMLSelectElement
    refModeK3.value = 'mapping'
    refModeK3.dispatchEvent(new Event('change'))
    await flushUi()
    const domainSel = container.querySelector('[data-testid="field-rule-domain-FUnitID"]') as HTMLSelectElement
    domainSel.value = 'unit'
    domainSel.dispatchEvent(new Event('change'))
    await flushUi()
    const srcCol = container.querySelector('[data-testid="field-rule-source-code-FUnitID"]') as HTMLInputElement
    expect(srcCol).not.toBeNull() // the sourceCode-column input (binding #2)
    srcCol.value = 'unitSourceCode'
    srcCol.dispatchEvent(new Event('input'))
    await flushUi()

    // the picker now lists the 'unit' domain (derived from the authored from_reference_table rule) — bind it
    const sysSel = container.querySelector('[data-testid="ref-mapping-system-unit"]') as HTMLSelectElement
    expect(sysSel?.tagName).toBe('SELECT') // staging-system dropdown (by NAME → id; no typed systemId)
    sysSel.value = 'ms_staging_1'
    sysSel.dispatchEvent(new Event('change'))
    await flushUi()
    const objInput = container.querySelector('[data-testid="ref-mapping-object-unit"]') as HTMLInputElement
    objInput.value = 'unit_dict'
    objInput.dispatchEvent(new Event('input'))
    await flushUi()

    ;(container.querySelector('[data-testid="preview-payload"]') as HTMLButtonElement).click()
    await flushUi()
    const lastBody = previewBodies.at(-1)!
    // binding #1 — the sheet binding
    expect(lastBody.referenceMappingSources).toEqual([{ domain: 'unit', systemId: 'ms_staging_1', object: 'unit_dict' }])
    // binding #2 — the sourceCode column on the from_reference_table rule (NOT just the sheet)
    const rules2 = lastBody.fieldRules as Array<Record<string, unknown>>
    expect(rules2.find((r) => r.targetField === 'FUnitID')).toMatchObject({ sourceType: 'from_reference_table', domain: 'unit', sourceField: 'unitSourceCode' })

    // orphan-drop — revert FUnitID to preserve → 'unit' is no longer an authored from_reference_table
    // domain → the (now stale) sheet binding is dropped from the next preview POST (the send loop iterates
    // the CURRENT domains, not the bindings map).
    const refModeRevert = container.querySelector('[data-testid="field-rule-mode-FUnitID"]') as HTMLSelectElement
    refModeRevert.value = 'preserve'
    refModeRevert.dispatchEvent(new Event('change'))
    await flushUi()
    ;(container.querySelector('[data-testid="preview-payload"]') as HTMLButtonElement).click()
    await flushUi()
    expect(previewBodies.at(-1)!).not.toHaveProperty('referenceMappingSources')
  })

  // 整合切片 (2026-09-09): 连接管理 now hosts BOTH halves — the 外接数据源 panel that registers a
  // physical connection, and the connection-draft editor that references one by connectionId. The
  // whole point of folding them together is that the second sees the first's result WITHOUT a
  // reload. That only holds if the panel's `changed` emit reaches the view's refresh callback AND
  // that callback defeats the picker's `bridgeDataSourcesLoaded` first-open short-circuit — this
  // pins the end-to-end chain, not either half.
  it('a source registered in the embedded 外接数据源 panel shows up in the bridge picker without a reload', async () => {
    const registered: Array<{ id: string; name: string; type: string; connected: boolean }> = []
    apiGetMock.mockReset()
    apiGetMock.mockImplementation(async (url: string) => {
      if (url === '/api/data-sources') return { ok: true, data: { items: [...registered] } }
      throw new Error(`unexpected apiGet ${url}`)
    })
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'data-source:sql-readonly', label: 'Read-only SQL data source', roles: ['source'], supports: ['testConnection', 'listObjects', 'getSchema', 'read'], advanced: false, guardrails: { write: { supported: false } } },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/hub/overview?tenantId=default') return jsonResponse(EMPTY_HUB_OVERVIEW)
      if (url === '/api/data-sources' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}')) as { id?: string; name?: string; type?: string }
        registered.push({ id: String(body.id), name: String(body.name), type: String(body.type), connected: false })
        return jsonResponse({ id: body.id })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    // eslint-disable-next-line vue/one-component-per-file
    app.component('router-link', {
      props: { to: { type: [String, Object], required: false, default: '' } },
      setup(_props, { slots }) { return () => h('a', slots.default?.()) },
    })
    app.mount(container)
    await flushUi(8)

    // Open the picker first, so its list is already loaded (and therefore already STALE) before
    // the new source is registered. Without the refresh wiring the short-circuit keeps it stale.
    const kindSelect = container.querySelector('[data-testid="connection-draft-kind"]') as HTMLSelectElement
    kindSelect.value = 'data-source:sql-readonly'
    kindSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(6)
    const optionsBefore = Array.from(
      (container.querySelector('[data-testid="data-source-bridge-id"]') as HTMLSelectElement).options,
    ).map((option) => option.value)
    expect(optionsBefore).not.toContain('folded-pg')

    // Register a source in the embedded panel, in this same section.
    const panel = container.querySelector('[data-testid="connection-data-sources-panel"]') as HTMLElement
    expect(panel).not.toBeNull()
    ;(panel.querySelector('[data-testid="ds-new-button"]') as HTMLButtonElement).click()
    await flushUi(2)
    for (const [testid, value] of [['ds-field-id', 'folded-pg'], ['ds-field-name', 'Folded PG'], ['ds-field-host', 'db.internal'], ['ds-field-database', 'app']] as const) {
      const input = panel.querySelector(`[data-testid="${testid}"]`) as HTMLInputElement
      expect(input, testid).not.toBeNull()
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    await flushUi(2)
    ;(panel.querySelector('[data-testid="ds-create-form"]') as HTMLFormElement)
      .dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }))
    await flushUi(10)

    // The connection-draft editor's own picker now offers it — no remount, no reload.
    const optionsAfter = Array.from(
      (container.querySelector('[data-testid="data-source-bridge-id"]') as HTMLSelectElement).options,
    ).map((option) => option.value)
    expect(optionsAfter).toContain('folded-pg')
  })

  // 终审 (2026-09-09) 第 5 节: the mirror image of the case above — the panel can DELETE the source
  // the draft below is referencing. Refreshing the list alone left a DANGLING draft: the <select>
  // keeps a value that no longer has an <option>, the object list underneath it still shows the
  // dead source's tables, and 「保存」 would post a connectionId the server cannot resolve. This
  // pins all three consequences of the delete at once (picker cleared, objects cleared, save
  // refused), because clearing only one of them still leaves a saveable dangling draft.
  it('deleting the referenced source in the embedded panel clears the draft picker, its object list and the save button', async () => {
    let registered = [{ id: 'doomed-pg', name: 'Doomed PG', type: 'postgres', connected: true }]
    const upsertBodies: Array<Record<string, unknown>> = []
    apiGetMock.mockReset()
    apiGetMock.mockImplementation(async (url: string) => {
      if (url === '/api/data-sources') return { ok: true, data: { items: [...registered] } }
      throw new Error(`unexpected apiGet ${url}`)
    })
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'data-source:sql-readonly', label: 'Read-only SQL data source', roles: ['source'], supports: ['testConnection', 'listObjects', 'getSchema', 'read'], advanced: false, guardrails: { write: { supported: false } } },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default' && init?.method === 'POST') {
        upsertBodies.push(JSON.parse(String(init.body || '{}')) as Record<string, unknown>)
        return jsonResponse({ id: 'sys_1', name: 'x', kind: 'data-source:sql-readonly', role: 'source', status: 'active' })
      }
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/hub/overview?tenantId=default') return jsonResponse(EMPTY_HUB_OVERVIEW)
      if (url === '/api/data-sources/doomed-pg/schema') {
        return jsonResponse({ tables: [{ name: 'orders', schema: 'dbo', columns: [{ name: 'id' }] }], views: [] })
      }
      if (url === '/api/data-sources/doomed-pg' && init?.method === 'DELETE') {
        registered = registered.filter((item) => item.id !== 'doomed-pg')
        return jsonResponse({ deleted: true })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    // eslint-disable-next-line vue/one-component-per-file
    app.component('router-link', {
      props: { to: { type: [String, Object], required: false, default: '' } },
      setup(_props, { slots }) { return () => h('a', slots.default?.()) },
    })
    app.mount(container)
    await flushUi(8)

    // Author a draft that REFERENCES the source: name + bridge kind + connectionId + object.
    const nameInput = container.querySelector('[data-testid="connection-draft-name"]') as HTMLInputElement
    nameInput.value = 'Bridge draft'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    const kindSelect = container.querySelector('[data-testid="connection-draft-kind"]') as HTMLSelectElement
    kindSelect.value = 'data-source:sql-readonly'
    kindSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(6)
    const picker = container.querySelector('[data-testid="data-source-bridge-id"]') as HTMLSelectElement
    picker.value = 'doomed-pg'
    picker.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(8)
    const objectSelect = container.querySelector('[data-testid="data-source-bridge-object"]') as HTMLSelectElement
    expect(Array.from(objectSelect.options).map((option) => option.value)).toContain('dbo.orders')
    objectSelect.value = 'dbo.orders'
    objectSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(4)
    const saveButton = container.querySelector('[data-testid="save-connection-draft"]') as HTMLButtonElement
    expect(saveButton.disabled, 'a complete bridge draft must be saveable before the delete').toBe(false)

    // Delete THAT source from the embedded panel (window.confirm is stubbed true in beforeEach).
    const panel = container.querySelector('[data-testid="connection-data-sources-panel"]') as HTMLElement
    ;(panel.querySelector('[data-testid="ds-delete"]') as HTMLButtonElement).click()
    await flushUi(10)

    // 1. the reference is gone from the picker (not merely un-listed while still selected)
    expect((container.querySelector('[data-testid="data-source-bridge-id"]') as HTMLSelectElement).value).toBe('')
    expect(Array.from((container.querySelector('[data-testid="data-source-bridge-id"]') as HTMLSelectElement).options)
      .map((option) => option.value)).not.toContain('doomed-pg')
    // 2. the dead source's object list went with it (only the placeholder <option> is left)
    const objectsAfter = container.querySelector('[data-testid="data-source-bridge-object"]') as HTMLSelectElement
    expect(objectsAfter.value).toBe('')
    expect(Array.from(objectsAfter.options).map((option) => option.value)).toEqual([''])
    // 3. and the draft cannot be saved into a dangling reference
    expect(saveButton.disabled).toBe(true)
    saveButton.click()
    await flushUi(4)
    expect(upsertBodies).toHaveLength(0)
    // The operator is told why their picker just emptied, without naming the deleted source.
    expect(container.textContent || '').toContain('草稿引用的外接数据源已不在列表里')
  })

  // F04: two data-source list reads can be in flight at once (the picker's first-open load and a
  // refresh fired by the embedded panel, or two kind switches). Whoever lands LAST used to win,
  // so a slow FIRST read would paint its already-superseded list over the newer one — and set the
  // `bridgeDataSourcesLoaded` short-circuit, freezing it there until the next panel change.
  it('F04: a superseded data-source list read cannot overwrite a newer one', async () => {
    type ListItem = { id: string; name: string; type: string; connected: boolean }
    let queueing = false
    const pendingListReads: Array<(items: ListItem[]) => void> = []
    apiGetMock.mockReset()
    apiGetMock.mockImplementation(async (url: string) => {
      if (url !== '/api/data-sources') throw new Error(`unexpected apiGet ${url}`)
      if (!queueing) return { ok: true, data: { items: [] as ListItem[] } }
      return new Promise((resolve) => {
        pendingListReads.push((items) => resolve({ ok: true, data: { items } }))
      })
    })
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'http:generic', label: 'HTTP', roles: ['source'], supports: ['read'], advanced: false, guardrails: { write: { supported: false } } },
          { kind: 'data-source:sql-readonly', label: 'Read-only SQL data source', roles: ['source'], supports: ['testConnection', 'listObjects', 'getSchema', 'read'], advanced: false, guardrails: { write: { supported: false } } },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/hub/overview?tenantId=default') return jsonResponse(EMPTY_HUB_OVERVIEW)
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    // eslint-disable-next-line vue/one-component-per-file
    app.component('router-link', {
      props: { to: { type: [String, Object], required: false, default: '' } },
      setup(_props, { slots }) { return () => h('a', slots.default?.()) },
    })
    app.mount(container)
    await flushUi(8)

    // From here on the list read hangs until this test releases it, one read at a time.
    queueing = true
    const kindSelect = container.querySelector('[data-testid="connection-draft-kind"]') as HTMLSelectElement
    const selectKind = async (kind: string) => {
      kindSelect.value = kind
      kindSelect.dispatchEvent(new Event('change', { bubbles: true }))
      await flushUi(2)
    }
    await selectKind('data-source:sql-readonly')   // read #1 — hangs
    await selectKind('http:generic')
    await selectKind('data-source:sql-readonly')   // read #2 — hangs alongside it
    expect(pendingListReads).toHaveLength(2)

    // The NEWER read lands first, then the older one — the exact interleaving that used to leave
    // the picker showing a list the page had already moved past.
    pendingListReads[1]([{ id: 'fresh-pg', name: 'Fresh PG', type: 'postgres', connected: true }])
    await flushUi(4)
    pendingListReads[0]([{ id: 'stale-pg', name: 'Stale PG', type: 'postgres', connected: true }])
    await flushUi(4)

    const options = Array.from(
      (container.querySelector('[data-testid="data-source-bridge-id"]') as HTMLSelectElement).options,
    ).map((option) => option.value)
    expect(options).toContain('fresh-pg')
    expect(options).not.toContain('stale-pg')
  })

  it('C2b: data-source:sql-readonly connection uses the structured picker and references a data source by id (no credentials)', async () => {
    const upsertBodies: Array<Record<string, unknown>> = []
    apiGetMock.mockReset()
    apiGetMock.mockImplementation(async (url: string) => {
      if (url === '/api/data-sources') {
        return { ok: true, data: { items: [
          { id: 'pg-1', name: 'Warehouse PG', type: 'postgres', connected: true },
          { id: 'mssql-2', name: 'ERP MSSQL', type: 'sqlserver', connected: true },
        ] } }
      }
      throw new Error(`unexpected apiGet ${url}`)
    })
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'http', label: 'HTTP API', roles: ['source', 'target', 'bidirectional'], supports: ['read', 'upsert'], advanced: false },
          { kind: 'data-source:sql-readonly', label: 'Read-only SQL data source', roles: ['source'], supports: ['testConnection', 'listObjects', 'getSchema', 'read'], advanced: true, guardrails: { write: { supported: false } } },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/data-sources/pg-1/schema') {
        // A listing that DID read columns (detail:'full' / adapters that never had an N+1 listing).
        // The list-only default body — columns:[] + columnsLoaded:false + detail:'list' — is pinned
        // by the "list-only schema body" test below; both shapes have to render correctly.
        return jsonResponse({
          tables: [{ name: 'items', schema: 'public', columns: [{ name: 'id' }, { name: 'name' }] }],
          views: [{ name: 'item_view', schema: 'reporting', columns: [{ name: 'id' }] }],
        })
      }
      if (url === '/api/integration/external-systems' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>
        upsertBodies.push(body)
        return jsonResponse({ id: 'ds_bridge_1', ...body })
      }
      if (url.startsWith('/api/integration/external-systems/ds_bridge_1/objects')) {
        return jsonResponse([{ name: 'public.items', label: 'public.items', operations: ['read'], source: 'data-source:sql-readonly' }])
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    // eslint-disable-next-line vue/one-component-per-file
    app.component('RouterLink', {
      props: { to: { type: [String, Object], required: false, default: '' } },
      setup(_props, { slots }) { return () => h('a', slots.default?.()) },
    })
    app.mount(container)
    await flushUi()

    // Picker is hidden until the operator picks the bridge kind.
    //
    // 整合切片 (2026-09-09): the embedded 外接数据源 panel in this same section lists sources on
    // mount, so "GET /api/data-sources was never issued" is no longer the right shape for the
    // picker's laziness. What still has to hold — and is what this pinned — is that the PICKER
    // issues no load of its own until the bridge kind is chosen: exactly one call at mount (the
    // panel's), and the count goes up only after the kind select changes (asserted below).
    expect(container.querySelector('[data-testid="data-source-bridge-picker"]')).toBeNull()
    const dataSourceListCalls = (): number =>
      apiGetMock.mock.calls.filter(([url]) => url === '/api/data-sources').length
    expect(dataSourceListCalls()).toBe(1)

    // data-source:sql-readonly is an advanced connector — reveal it via the advanced toggle first.
    const advancedToggle = container.querySelector('[data-testid="show-advanced-connectors"]') as HTMLInputElement
    advancedToggle.checked = true
    advancedToggle.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()

    const kindSelect = container.querySelector('[data-testid="connection-draft-kind"]') as HTMLSelectElement
    kindSelect.value = 'data-source:sql-readonly'
    kindSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()

    // Picker appears + lists the data sources; the raw-JSON config is hidden for this kind.
    // The picker's OWN load happens here, not at mount — one additional call, triggered by the
    // kind selection.
    expect(dataSourceListCalls()).toBe(2)
    expect(container.querySelector('[data-testid="data-source-bridge-picker"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="connection-draft-config"]')).toBeNull()
    const dsSelect = container.querySelector('[data-testid="data-source-bridge-id"]') as HTMLSelectElement
    const dsOptions = Array.from(dsSelect.options).map((option) => option.textContent?.trim())
    expect(dsOptions).toContain('Warehouse PG · postgres')
    expect(dsOptions).toContain('ERP MSSQL · sqlserver')
    // 整合切片 (2026-09-09): the hint names the in-section panel now, not the retired bare path.
    expect(container.querySelector('[data-testid="data-source-bridge-hint"]')?.textContent).toContain('凭据由上方「外接数据源」面板管理')

    const nameInput = container.querySelector('[data-testid="connection-draft-name"]') as HTMLInputElement
    nameInput.value = 'Warehouse bridge'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    dsSelect.value = 'pg-1'
    dsSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(8)
    const objSelect = container.querySelector('[data-testid="data-source-bridge-object"]') as HTMLSelectElement
    expect(objSelect.tagName).toBe('SELECT')
    expect(Array.from(objSelect.options).map((option) => option.value)).toEqual(expect.arrayContaining(['public.items', 'reporting.item_view']))
    expect(container.querySelector('[data-testid="data-source-bridge-object-summary"]')).toBeNull()
    objSelect.value = 'public.items'
    objSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(container.querySelector('[data-testid="data-source-bridge-object-summary"]')?.textContent).toContain('2 列')

    ;(container.querySelector('[data-testid="save-connection-draft"]') as HTMLButtonElement).click()
    await flushUi(8)

    // The saved connection references the data source by id (+ object) and carries NO credentials.
    expect(upsertBodies).toHaveLength(1)
    const saved = upsertBodies[0]
    expect(saved.kind).toBe('data-source:sql-readonly')
    expect(saved.role).toBe('source')
    expect(saved.connectionId).toBe('pg-1')
    expect(saved.config).toEqual({ object: 'public.items' })
    expect(saved).not.toHaveProperty('credentials')
    expect(JSON.stringify(saved.config)).not.toMatch(/password|token|secret|credential/i)
    expect(container.textContent).toContain('连接已保存：Warehouse bridge')

    // Reachability: the saved bridge source is selectable as a Data Factory source, and loading its
    // objects routes through the (now principal-threaded) objects endpoint — not fail-closed.
    const sourceSystemSelect = container.querySelector('[data-testid="source-system"]') as HTMLSelectElement
    expect(Array.from(sourceSystemSelect.options).some((option) => option.value === 'ds_bridge_1')).toBe(true)
    sourceSystemSelect.value = 'ds_bridge_1'
    sourceSystemSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="load-source-objects"]') as HTMLButtonElement).click()
    await flushUi(8)
    expect(apiFetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/integration/external-systems/ds_bridge_1/objects'))).toBe(true)
    const objectSelect = container.querySelector('[data-testid="source-object"]') as HTMLSelectElement
    expect(Array.from(objectSelect.options).map((option) => option.value)).toContain('public.items')
  })

  it('C2b: a list-only schema body shows NO column count — empty columns is never rendered as 「0 列」', async () => {
    // GET /api/data-sources/:id/schema is list-only by default (the per-table fan-out timed out at
    // nginx on the customer PLM, 2026-09-10 222 error.log: four times upstream timed out (10060)).
    // The bridge object picker reads `columns` STRAIGHT off that listing, so without the
    // columnsLoaded/detail check every table would claim 「0 列」 — a wrong answer ("this table has
    // no fields"), not a slow one. Mutation probe: drop the columnsLoaded/detail branch in
    // bridgeObjectColumnCount() and both assertions below go red.
    apiGetMock.mockReset()
    apiGetMock.mockImplementation(async (url: string) => {
      if (url === '/api/data-sources') {
        return { ok: true, data: { items: [{ id: 'pg-1', name: 'Warehouse PG', type: 'postgres', connected: true }] } }
      }
      throw new Error(`unexpected apiGet ${url}`)
    })
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'http', label: 'HTTP API', roles: ['source', 'target', 'bidirectional'], supports: ['read', 'upsert'], advanced: false },
          { kind: 'data-source:sql-readonly', label: 'Read-only SQL data source', roles: ['source'], supports: ['testConnection', 'listObjects', 'getSchema', 'read'], advanced: true, guardrails: { write: { supported: false } } },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/data-sources/pg-1/schema') {
        // Verbatim shape of the default backend body (MSSQL/PG/MySQL/Mongo list-only path).
        return jsonResponse({
          detail: 'list',
          tables: [{ name: 'items', schema: 'public', columns: [], columnsLoaded: false }],
          views: [{ name: 'item_view', schema: 'reporting', columns: [], columnsLoaded: false }],
        })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    // eslint-disable-next-line vue/one-component-per-file
    app.component('RouterLink', { props: { to: { type: [String, Object], required: false, default: '' } }, setup(_props, { slots }) { return () => h('a', slots.default?.()) } })
    app.mount(container)
    await flushUi()

    ;(container.querySelector('[data-testid="show-advanced-connectors"]') as HTMLInputElement).checked = true
    container.querySelector('[data-testid="show-advanced-connectors"]')!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    const kindSelect = container.querySelector('[data-testid="connection-draft-kind"]') as HTMLSelectElement
    kindSelect.value = 'data-source:sql-readonly'
    kindSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()

    const dsSelect = container.querySelector('[data-testid="data-source-bridge-id"]') as HTMLSelectElement
    dsSelect.value = 'pg-1'
    dsSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(8)

    const objSelect = container.querySelector('[data-testid="data-source-bridge-object"]') as HTMLSelectElement
    const labels = Array.from(objSelect.options).map((option) => option.textContent?.trim() ?? '')
    // The objects are still listed by name...
    expect(labels).toContain('表 · public.items')
    expect(labels).toContain('视图 · reporting.item_view')
    // ...but nothing claims a column count, least of all 「0 列」.
    expect(labels.some((label) => label.includes('列'))).toBe(false)

    objSelect.value = 'public.items'
    objSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    const summary = container.querySelector('[data-testid="data-source-bridge-object-summary"]')?.textContent ?? ''
    expect(summary).toContain('仅保存对象名')
    expect(summary).not.toContain('0 列')
    expect(summary).not.toContain('列 ·')
  })

  it('C2b: editing an existing bridge sends a PATCH of the picker fields — it never restates (or blanks) the stored config keys it does not render', async () => {
    // The bridge lossy-save defect: this form rebuilds `config` from the two fields it owns, so a
    // rename used to arrive at a registry that replaced config wholesale and erased everything
    // else — most damagingly config.schema, the connection's default SQL schema. The registry now
    // patches, and the contract this test pins is the form's half of it: the payload names the
    // picker's own keys and NOTHING else. A `schema: null` (or any other stored key echoed back as
    // empty) would clear server-side just as surely as the old wholesale replace did.
    const upsertBodies: Array<Record<string, unknown>> = []
    apiGetMock.mockReset()
    apiGetMock.mockImplementation(async (url: string) => {
      if (url === '/api/data-sources') {
        return { ok: true, data: { items: [{ id: 'pg-1', name: 'Warehouse PG', type: 'postgres', connected: true }] } }
      }
      throw new Error(`unexpected apiGet ${url}`)
    })
    // The stored bridge carries keys the picker does not render. `schema` is the one the operator
    // loses on a rename; `pageSize` proves the rule is not schema-special-cased.
    const storedBridge = {
      id: 'ds_bridge_1',
      tenantId: 'default',
      name: 'Warehouse bridge',
      kind: 'data-source:sql-readonly',
      role: 'source',
      status: 'active',
      config: { dataSourceId: 'pg-1', object: 'public.items', schema: 'public', pageSize: 500 },
      capabilities: {},
    }
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'data-source:sql-readonly', label: 'Read-only SQL data source', roles: ['source'], supports: ['testConnection', 'listObjects', 'getSchema', 'read'], advanced: true, guardrails: { write: { supported: false } } },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([storedBridge])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/data-sources/pg-1/schema') {
        return jsonResponse({ tables: [{ name: 'items', schema: 'public', columns: [{ name: 'id' }] }], views: [] })
      }
      if (url === '/api/integration/external-systems' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>
        upsertBodies.push(body)
        return jsonResponse({ ...storedBridge, ...body })
      }
      if (url.startsWith('/api/integration/external-systems/ds_bridge_1/objects')) {
        return jsonResponse([{ name: 'public.items', label: 'public.items', operations: ['read'], source: 'data-source:sql-readonly' }])
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    // eslint-disable-next-line vue/one-component-per-file
    app.component('RouterLink', { props: { to: { type: [String, Object], required: false, default: '' } }, setup(_props, { slots }) { return () => h('a', slots.default?.()) } })
    app.mount(container)
    await flushUi(8)

    ;(container.querySelector('[data-testid="toggle-inventory-overview"]') as HTMLButtonElement).click()
    await flushUi()
    ;(container.querySelector('[data-testid="edit-connection-ds_bridge_1"]') as HTMLButtonElement).click()
    await flushUi(8)

    // The picker is populated from the stored config, and the raw JSON editor stays hidden for
    // this kind — so the operator has no surface on which to restate schema/pageSize.
    expect((container.querySelector('[data-testid="data-source-bridge-id"]') as HTMLSelectElement).value).toBe('pg-1')
    expect((container.querySelector('[data-testid="data-source-bridge-object"]') as HTMLSelectElement).value).toBe('public.items')
    expect(container.querySelector('[data-testid="connection-draft-config"]')).toBeNull()

    const nameInput = container.querySelector('[data-testid="connection-draft-name"]') as HTMLInputElement
    nameInput.value = 'Warehouse bridge (renamed)'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="save-connection-draft"]') as HTMLButtonElement).click()
    await flushUi(8)

    expect(upsertBodies).toHaveLength(1)
    const saved = upsertBodies[0]
    expect(saved.id).toBe('ds_bridge_1')
    expect(saved.name).toBe('Warehouse bridge (renamed)')
    // Exactly the picker's own keys: a patch the registry can apply without losing anything.
    expect(saved.connectionId).toBe('pg-1')
    expect(saved.config).toEqual({ object: 'public.items' })
    const savedConfig = saved.config as Record<string, unknown>
    expect(Object.prototype.hasOwnProperty.call(savedConfig, 'schema')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(savedConfig, 'pageSize')).toBe(false)
  })

  it('C2b: the save gate requires an object (no half-config without a table/view)', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'http', label: 'HTTP API', roles: ['source', 'target', 'bidirectional'], supports: ['read', 'upsert'], advanced: false },
          { kind: 'data-source:sql-readonly', label: 'Read-only SQL data source', roles: ['source'], supports: ['testConnection', 'listObjects', 'getSchema', 'read'], advanced: true, guardrails: { write: { supported: false } } },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/data-sources/pg-1/schema') {
        return jsonResponse({ tables: [{ name: 'items', schema: 'public' }], views: [] })
      }
      throw new Error(`unexpected URL ${url}`)
    })
    apiGetMock.mockReset()
    apiGetMock.mockImplementation(async (url: string) => {
      if (url === '/api/data-sources') return { ok: true, data: { items: [{ id: 'pg-1', name: 'Warehouse PG', type: 'postgres', connected: true }] } }
      throw new Error(`unexpected apiGet ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    // eslint-disable-next-line vue/one-component-per-file
    app.component('RouterLink', { props: { to: { type: [String, Object], required: false, default: '' } }, setup(_props, { slots }) { return () => h('a', slots.default?.()) } })
    app.mount(container)
    await flushUi()

    ;(container.querySelector('[data-testid="show-advanced-connectors"]') as HTMLInputElement).checked = true
    container.querySelector('[data-testid="show-advanced-connectors"]')!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    const kindSelect = container.querySelector('[data-testid="connection-draft-kind"]') as HTMLSelectElement
    kindSelect.value = 'data-source:sql-readonly'
    kindSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    const nameInput = container.querySelector('[data-testid="connection-draft-name"]') as HTMLInputElement
    nameInput.value = 'Half config'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    const dsSelect = container.querySelector('[data-testid="data-source-bridge-id"]') as HTMLSelectElement
    dsSelect.value = 'pg-1'
    dsSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(8)

    // dataSourceId picked but object empty → save must stay disabled.
    expect((container.querySelector('[data-testid="save-connection-draft"]') as HTMLButtonElement).disabled).toBe(true)

    const objInput = container.querySelector('[data-testid="data-source-bridge-object"]') as HTMLSelectElement
    objInput.value = 'public.items'
    objInput.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect((container.querySelector('[data-testid="save-connection-draft"]') as HTMLButtonElement).disabled).toBe(false)
  })

  it('C4-1: ignores stale schema responses when switching SQL data sources', async () => {
    let resolvePgSchema!: (response: Response) => void
    let resolveMssqlSchema!: (response: Response) => void
    const pgSchema = new Promise<Response>((resolve) => { resolvePgSchema = resolve })
    const mssqlSchema = new Promise<Response>((resolve) => { resolveMssqlSchema = resolve })

    apiGetMock.mockReset()
    apiGetMock.mockImplementation(async (url: string) => {
      if (url === '/api/data-sources') {
        return { ok: true, data: { items: [
          { id: 'pg-1', name: 'Warehouse PG', type: 'postgres', connected: true },
          { id: 'mssql-2', name: 'ERP MSSQL', type: 'sqlserver', connected: true },
        ] } }
      }
      throw new Error(`unexpected apiGet ${url}`)
    })
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'http', label: 'HTTP API', roles: ['source', 'target', 'bidirectional'], supports: ['read', 'upsert'], advanced: false },
          { kind: 'data-source:sql-readonly', label: 'Read-only SQL data source', roles: ['source'], supports: ['testConnection', 'listObjects', 'getSchema', 'read'], advanced: true, guardrails: { write: { supported: false } } },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/data-sources/pg-1/schema') return pgSchema
      if (url === '/api/data-sources/mssql-2/schema') return mssqlSchema
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    // eslint-disable-next-line vue/one-component-per-file
    app.component('RouterLink', { props: { to: { type: [String, Object], required: false, default: '' } }, setup(_props, { slots }) { return () => h('a', slots.default?.()) } })
    app.mount(container)
    await flushUi()

    ;(container.querySelector('[data-testid="show-advanced-connectors"]') as HTMLInputElement).checked = true
    container.querySelector('[data-testid="show-advanced-connectors"]')!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    const kindSelect = container.querySelector('[data-testid="connection-draft-kind"]') as HTMLSelectElement
    kindSelect.value = 'data-source:sql-readonly'
    kindSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()

    const dsSelect = container.querySelector('[data-testid="data-source-bridge-id"]') as HTMLSelectElement
    dsSelect.value = 'pg-1'
    dsSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    dsSelect.value = 'mssql-2'
    dsSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()

    resolveMssqlSchema(jsonResponse({ tables: [{ name: 'orders', schema: 'dbo' }], views: [] }))
    await flushUi(8)
    let objectSelect = container.querySelector('[data-testid="data-source-bridge-object"]') as HTMLSelectElement
    expect(Array.from(objectSelect.options).map((option) => option.value)).toContain('dbo.orders')

    resolvePgSchema(jsonResponse({ tables: [{ name: 'items', schema: 'public' }], views: [] }))
    await flushUi(8)
    objectSelect = container.querySelector('[data-testid="data-source-bridge-object"]') as HTMLSelectElement
    expect(Array.from(objectSelect.options).map((option) => option.value)).toContain('dbo.orders')
    expect(Array.from(objectSelect.options).map((option) => option.value)).not.toContain('public.items')
  })

  it('C4-1: blocks saving while SQL object discovery is pending or failed', async () => {
    let resolvePgSchema!: (response: Response) => void
    const pgSchema = new Promise<Response>((resolve) => { resolvePgSchema = resolve })
    const upsertBodies: Array<Record<string, unknown>> = []

    apiGetMock.mockReset()
    apiGetMock.mockImplementation(async (url: string) => {
      if (url === '/api/data-sources') {
        return { ok: true, data: { items: [
          { id: 'pg-1', name: 'Warehouse PG', type: 'postgres', connected: true },
          { id: 'mssql-2', name: 'ERP MSSQL', type: 'sqlserver', connected: true },
        ] } }
      }
      throw new Error(`unexpected apiGet ${url}`)
    })
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'http', label: 'HTTP API', roles: ['source', 'target', 'bidirectional'], supports: ['read', 'upsert'], advanced: false },
          { kind: 'data-source:sql-readonly', label: 'Read-only SQL data source', roles: ['source'], supports: ['testConnection', 'listObjects', 'getSchema', 'read'], advanced: true, guardrails: { write: { supported: false } } },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/data-sources/pg-1/schema') return pgSchema
      if (url === '/api/data-sources/mssql-2/schema') {
        return new Response(JSON.stringify({ error: { message: 'schema blocked for project P-001 token=abc' } }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url === '/api/integration/external-systems' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>
        upsertBodies.push(body)
        return jsonResponse({ id: 'ds_bridge_1', ...body })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    // eslint-disable-next-line vue/one-component-per-file
    app.component('RouterLink', { props: { to: { type: [String, Object], required: false, default: '' } }, setup(_props, { slots }) { return () => h('a', slots.default?.()) } })
    app.mount(container)
    await flushUi()

    ;(container.querySelector('[data-testid="show-advanced-connectors"]') as HTMLInputElement).checked = true
    container.querySelector('[data-testid="show-advanced-connectors"]')!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    const kindSelect = container.querySelector('[data-testid="connection-draft-kind"]') as HTMLSelectElement
    kindSelect.value = 'data-source:sql-readonly'
    kindSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()

    const nameInput = container.querySelector('[data-testid="connection-draft-name"]') as HTMLInputElement
    nameInput.value = 'Warehouse bridge'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    const dsSelect = container.querySelector('[data-testid="data-source-bridge-id"]') as HTMLSelectElement
    dsSelect.value = 'pg-1'
    dsSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()

    expect(container.querySelector('[data-testid="data-source-bridge-object-loading"]')).not.toBeNull()
    expect((container.querySelector('[data-testid="data-source-bridge-object"]') as HTMLSelectElement).disabled).toBe(true)
    expect((container.querySelector('[data-testid="save-connection-draft"]') as HTMLButtonElement).disabled).toBe(true)

    dsSelect.value = 'mssql-2'
    dsSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(8)
    const errorText = container.querySelector('[data-testid="data-source-bridge-object-error"]')?.textContent || ''
    expect(errorText).toContain('无法读取 schema/列信息')
    expect(errorText).not.toContain('P-001')
    expect(errorText).not.toContain('token=abc')
    expect((container.querySelector('[data-testid="data-source-bridge-object"]') as HTMLSelectElement).disabled).toBe(true)
    expect((container.querySelector('[data-testid="save-connection-draft"]') as HTMLButtonElement).disabled).toBe(true)
    ;(container.querySelector('[data-testid="save-connection-draft"]') as HTMLButtonElement).click()
    await flushUi()
    expect(upsertBodies).toHaveLength(0)

    resolvePgSchema(jsonResponse({ tables: [{ name: 'items', schema: 'public' }], views: [] }))
    await flushUi()
  })

  it('C4-4: shows a values-free actionable message when a SQL bridge source binding is missing', async () => {
    apiGetMock.mockReset()
    apiGetMock.mockImplementation(async (url: string) => {
      throw new Error(`unexpected apiGet ${url}`)
    })
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'data-source:sql-readonly', label: 'Read-only SQL data source', roles: ['source'], supports: ['testConnection', 'listObjects', 'getSchema', 'read'], advanced: false, guardrails: { write: { supported: false } } },
          { kind: 'metasheet:multitable', label: 'MetaSheet multitable', roles: ['target'], supports: ['upsert'], advanced: false },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([
          {
            id: 'ds_bridge_1',
            tenantId: 'default',
            workspaceId: null,
            name: 'Warehouse bridge',
            kind: 'data-source:sql-readonly',
            role: 'source',
            status: 'active',
            config: { dataSourceId: 'ds-403-gone', object: 'public.items' },
          },
          {
            id: 'ds_bridge_error',
            tenantId: 'default',
            workspaceId: null,
            name: 'Broken warehouse bridge',
            kind: 'data-source:sql-readonly',
            role: 'source',
            status: 'error',
            lastError: "Data source with id 'ds-403-gone' not found",
            config: { dataSourceId: 'ds-403-gone', object: 'public.items' },
          },
        ])
      }
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url.startsWith('/api/integration/external-systems/ds_bridge_1/objects')) {
        return new Response(JSON.stringify({ error: { message: "Data source with id 'ds-403-gone' not found" } }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    // eslint-disable-next-line vue/one-component-per-file
    app.component('RouterLink', { props: { to: { type: [String, Object], required: false, default: '' } }, setup(_props, { slots }) { return () => h('a', slots.default?.()) } })
    app.mount(container)
    await flushUi()

    const sourceSystemSelect = container.querySelector('[data-testid="source-system"]') as HTMLSelectElement
    sourceSystemSelect.value = 'ds_bridge_1'
    sourceSystemSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="load-source-objects"]') as HTMLButtonElement).click()
    await flushUi(8)

    const statusText = container.textContent || ''
    expect(statusText).toContain('引用的连接或数据源不存在、已删除')
    // F09/F14: the guidance names the in-page panel now that /data-sources is a redirect.
    expect(statusText).toContain('上方「外接数据源」面板里确认后重新选择连接')
    expect(statusText).not.toContain('重新选择 /data-sources')
    expect(apiFetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/integration/external-systems/ds_bridge_1/objects'))).toBe(true)
    expect(statusText).not.toContain('当前账号无权')
    expect(statusText).not.toContain('ds-403-gone')
  })

  it('C4-4: says that a listing was cut short instead of counting the rest as one more dataset', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'data-source:sql-readonly', label: 'Read-only SQL data source', roles: ['source'], supports: ['testConnection', 'listObjects', 'getSchema', 'read'], advanced: false, guardrails: { write: { supported: false } } },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([
          { id: 'ds_bridge_1', tenantId: 'default', workspaceId: null, name: 'Warehouse bridge', kind: 'data-source:sql-readonly', role: 'source', status: 'active', config: { dataSourceId: 'ds-1' } },
        ])
      }
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url.startsWith('/api/integration/external-systems/ds_bridge_1/objects')) {
        return jsonResponse([{ name: 'dbo.items', label: 'dbo.items' }, { name: 'dbo.orders', label: 'dbo.orders' }, '[201 more items truncated]'])
      }
      if (url.startsWith('/api/integration/external-systems/ds_bridge_1/schema')) {
        return jsonResponse({ object: 'dbo.items', fields: [{ name: 'code', type: 'text' }] })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    // eslint-disable-next-line vue/one-component-per-file
    app.component('RouterLink', { props: { to: { type: [String, Object], required: false, default: '' } }, setup(_props, { slots }) { return () => h('a', slots.default?.()) } })
    app.mount(container)
    await flushUi()

    const sourceSystemSelect = container.querySelector('[data-testid="source-system"]') as HTMLSelectElement
    sourceSystemSelect.value = 'ds_bridge_1'
    sourceSystemSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="load-source-objects"]') as HTMLButtonElement).click()
    await flushUi(8)

    const sourceObjectSelect = container.querySelector('[data-testid="source-object"]') as HTMLSelectElement
    expect([...sourceObjectSelect.options].map((option) => option.value)).toEqual(['', 'dbo.items', 'dbo.orders'])
    expect(container.textContent).toContain('来源数据集太多，只列出了前 2 个')
  })

  it('C4-4: does not echo unknown SQL bridge connection errors into the workbench status', async () => {
    apiGetMock.mockReset()
    apiGetMock.mockImplementation(async (url: string) => {
      throw new Error(`unexpected apiGet ${url}`)
    })
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'data-source:sql-readonly', label: 'Read-only SQL data source', roles: ['source'], supports: ['testConnection', 'listObjects', 'getSchema', 'read'], advanced: false, guardrails: { write: { supported: false } } },
          { kind: 'metasheet:multitable', label: 'MetaSheet multitable', roles: ['target'], supports: ['upsert'], advanced: false },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([
          {
            id: 'ds_bridge_1',
            tenantId: 'default',
            workspaceId: null,
            name: 'Warehouse bridge',
            kind: 'data-source:sql-readonly',
            role: 'source',
            status: 'active',
            config: { dataSourceId: 'ds-1', object: 'public.items' },
          },
        ])
      }
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url.startsWith('/api/integration/external-systems/ds_bridge_1/objects')) {
        return new Response(JSON.stringify({ error: { message: 'Failed to connect to SQL Server password=secret token=abc database=stockorder' } }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    // eslint-disable-next-line vue/one-component-per-file
    app.component('RouterLink', { props: { to: { type: [String, Object], required: false, default: '' } }, setup(_props, { slots }) { return () => h('a', slots.default?.()) } })
    app.mount(container)
    await flushUi()

    const sourceSystemSelect = container.querySelector('[data-testid="source-system"]') as HTMLSelectElement
    sourceSystemSelect.value = 'ds_bridge_1'
    sourceSystemSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="load-source-objects"]') as HTMLButtonElement).click()
    await flushUi(8)

    const statusText = container.textContent || ''
    expect(statusText).toContain('连接请求失败')
    expect(apiFetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/integration/external-systems/ds_bridge_1/objects'))).toBe(true)
    expect(statusText).not.toContain('password=secret')
    expect(statusText).not.toContain('token=abc')
    expect(statusText).not.toContain('stockorder')
  })

  it('C4-4: maps missing bridge owner-principal errors to the permission guidance', async () => {
    apiGetMock.mockReset()
    apiGetMock.mockImplementation(async (url: string) => {
      throw new Error(`unexpected apiGet ${url}`)
    })
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'data-source:sql-readonly', label: 'Read-only SQL data source', roles: ['source'], supports: ['testConnection', 'listObjects', 'getSchema', 'read'], advanced: false, guardrails: { write: { supported: false } } },
          { kind: 'metasheet:multitable', label: 'MetaSheet multitable', roles: ['target'], supports: ['upsert'], advanced: false },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([
          {
            id: 'ds_bridge_1',
            tenantId: 'default',
            workspaceId: null,
            name: 'Warehouse bridge',
            kind: 'data-source:sql-readonly',
            role: 'source',
            status: 'active',
            config: { dataSourceId: 'ds-1', object: 'public.items' },
          },
        ])
      }
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url.startsWith('/api/integration/external-systems/ds_bridge_1/objects')) {
        return new Response(JSON.stringify({ error: { message: 'DATA_SOURCE_PRINCIPAL_REQUIRED: data source read requires an owner principal (none provided)' } }), {
          status: 422,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.startsWith('/api/integration/external-systems/ds_bridge_1/test')) {
        return new Response(JSON.stringify({ ok: false, error: { code: 'CONNECTION_TEST_OWNER_ONLY', message: 'only the owner of this connection can test it' } }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    // eslint-disable-next-line vue/one-component-per-file
    app.component('RouterLink', { props: { to: { type: [String, Object], required: false, default: '' } }, setup(_props, { slots }) { return () => h('a', slots.default?.()) } })
    app.mount(container)
    await flushUi()

    const sourceSystemSelect = container.querySelector('[data-testid="source-system"]') as HTMLSelectElement
    sourceSystemSelect.value = 'ds_bridge_1'
    sourceSystemSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="load-source-objects"]') as HTMLButtonElement).click()
    await flushUi(8)

    const statusText = container.textContent || ''
    expect(statusText).toContain('当前账号无权读取该连接或 schema')
    // F09/F14: the copy names the in-page panel now that /data-sources is a redirect, not a page.
    expect(statusText).toContain('上方「外接数据源」面板的权限')
    expect(statusText).not.toContain('以及 /data-sources 权限')
    expect(statusText).not.toContain('owner principal')
    expect(statusText).not.toContain('none provided')

    ;(container.querySelector('[data-testid="test-source-system"]') as HTMLButtonElement).click()
    await flushUi(8)
    expect(container.textContent).toContain('来源连接测试失败：只有连接的所有者能测试这个连接。')
  })

  it('C4-4: keeps delayed SQL bridge errors values-free even after switching the selected source', async () => {
    let resolveBridgeObjects!: (response: Response) => void
    const bridgeObjectsResponse = new Promise<Response>((resolve) => { resolveBridgeObjects = resolve })
    apiGetMock.mockReset()
    apiGetMock.mockImplementation(async (url: string) => {
      if (url === '/api/data-sources') return { ok: true, data: { items: [] } }
      throw new Error(`unexpected apiGet ${url}`)
    })
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'data-source:sql-readonly', label: 'Read-only SQL data source', roles: ['source'], supports: ['testConnection', 'listObjects', 'getSchema', 'read'], advanced: false, guardrails: { write: { supported: false } } },
          { kind: 'http', label: 'HTTP API', roles: ['source'], supports: ['read'], advanced: false },
          { kind: 'metasheet:multitable', label: 'MetaSheet multitable', roles: ['target'], supports: ['upsert'], advanced: false },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([
          {
            id: 'ds_bridge_1',
            tenantId: 'default',
            workspaceId: null,
            name: 'Warehouse bridge',
            kind: 'data-source:sql-readonly',
            role: 'source',
            status: 'active',
            config: { dataSourceId: 'ds-1', object: 'public.items' },
          },
          {
            id: 'http_1',
            tenantId: 'default',
            workspaceId: null,
            name: 'HTTP Source',
            kind: 'http',
            role: 'source',
            status: 'active',
          },
        ])
      }
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url.startsWith('/api/integration/external-systems/ds_bridge_1/objects')) return bridgeObjectsResponse
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    // eslint-disable-next-line vue/one-component-per-file
    app.component('RouterLink', { props: { to: { type: [String, Object], required: false, default: '' } }, setup(_props, { slots }) { return () => h('a', slots.default?.()) } })
    app.mount(container)
    await flushUi()

    const sourceSystemSelect = container.querySelector('[data-testid="source-system"]') as HTMLSelectElement
    sourceSystemSelect.value = 'ds_bridge_1'
    sourceSystemSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="load-source-objects"]') as HTMLButtonElement).click()
    await flushUi()
    expect(apiFetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/integration/external-systems/ds_bridge_1/objects'))).toBe(true)
    expect(container.textContent || '').not.toContain('连接请求失败')
    sourceSystemSelect.value = 'http_1'
    sourceSystemSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(container.textContent || '').not.toContain('连接请求失败')

    resolveBridgeObjects(new Response(JSON.stringify({ error: { message: 'Failed to connect password=secret token=abc database=stockorder' } }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    }))
    await flushUi(8)

    const statusText = container.textContent || ''
    expect(statusText).toContain('连接请求失败')
    expect(statusText).not.toContain('password=secret')
    expect(statusText).not.toContain('token=abc')
    expect(statusText).not.toContain('stockorder')
  })

  it('C4-2: maps source fields through a schema-backed picker and sends the selected field in preview', async () => {
    const previewBodies: Array<Record<string, unknown>> = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'http', label: 'HTTP Target', roles: ['target'], supports: ['upsert'], advanced: false },
          { kind: 'data-source:sql-readonly', label: 'Read-only SQL data source', roles: ['source'], supports: ['read'], advanced: true },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([
          {
            id: 'ds_bridge_1',
            tenantId: 'default',
            workspaceId: null,
            name: 'Warehouse bridge',
            kind: 'data-source:sql-readonly',
            role: 'source',
            status: 'active',
            config: { dataSourceId: 'pg-1', object: 'public.items' },
          },
          {
            id: 'target_1',
            tenantId: 'default',
            workspaceId: null,
            name: 'ERP target',
            kind: 'http',
            role: 'target',
            status: 'active',
          },
        ])
      }
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url.startsWith('/api/integration/external-systems/ds_bridge_1/objects')) {
        return jsonResponse([{ name: 'public.items', label: 'Items', operations: ['read'], source: 'data-source:sql-readonly' }])
      }
      if (url.startsWith('/api/integration/external-systems/ds_bridge_1/schema')) {
        return jsonResponse({
          object: 'public.items',
          fields: [
            { name: 'materialCode', label: 'Material Code', type: 'string' },
            { name: 'itemName', label: 'Item Name', type: 'string' },
          ],
        })
      }
      if (url.startsWith('/api/integration/external-systems/target_1/objects')) {
        return jsonResponse([{ name: 'material', label: 'Material', operations: ['upsert'], target: 'http' }])
      }
      if (url.startsWith('/api/integration/external-systems/target_1/schema')) {
        return jsonResponse({
          object: 'material',
          fields: [
            { name: 'FNumber', label: 'Material number', type: 'string', required: true },
            { name: 'FName', label: 'Material name', type: 'string' },
          ],
          template: { id: 'material.v1', bodyKey: 'Data' },
        })
      }
      if (url === '/api/integration/templates/preview') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        previewBodies.push(body)
        return jsonResponse({
          valid: true,
          payload: { Data: { FNumber: 'MAT-001' } },
          targetRecord: { FNumber: 'MAT-001' },
          errors: [],
          transformErrors: [],
          validationErrors: [],
          schemaErrors: [],
        })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('RouterLink', { props: { to: { type: [String, Object], required: false, default: '' } }, setup(_props, { slots }) { return () => h('a', slots.default?.()) } })
    app.mount(container)
    await flushUi(8)

    ;(container.querySelector('[data-testid="show-advanced-connectors"]') as HTMLInputElement).checked = true
    container.querySelector('[data-testid="show-advanced-connectors"]')!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()

    const sourceSystemSelect = container.querySelector('[data-testid="source-system"]') as HTMLSelectElement
    sourceSystemSelect.value = 'ds_bridge_1'
    sourceSystemSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="load-source-objects"]') as HTMLButtonElement).click()
    await flushUi(8)

    const targetSystemSelect = container.querySelector('[data-testid="target-system"]') as HTMLSelectElement
    targetSystemSelect.value = 'target_1'
    targetSystemSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="load-target-objects"]') as HTMLButtonElement).click()
    await flushUi(8)

    const sourceField = container.querySelector('[data-testid="source-field-0"]') as HTMLSelectElement
    expect(sourceField.tagName).toBe('SELECT')
    expect(container.querySelector('[data-testid="source-field-picker-help-0"]')?.textContent).toContain('不显示行值')
    expect(container.querySelector('[data-testid="source-readonly-boundary-notice"]')?.textContent).toContain('SQL 只读通道')
    expect(container.querySelector('[data-testid="source-readonly-boundary-notice"]')?.textContent).toContain('不会写回该数据库连接')
    const optionTexts = Array.from(sourceField.options).map((option) => option.textContent?.trim())
    expect(optionTexts).toContain('当前值 · code（未在来源 schema 中）')
    expect(optionTexts).toContain('Material Code · materialCode · string')
    expect(optionTexts).toContain('Item Name · itemName · string')

    sourceField.value = 'materialCode'
    sourceField.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="preview-payload"]') as HTMLButtonElement).click()
    await flushUi(8)

    expect(previewBodies).toHaveLength(1)
    expect(previewBodies[0]).toMatchObject({
      fieldMappings: [
        { sourceField: 'materialCode', targetField: 'FNumber' },
        { sourceField: 'name', targetField: 'FName' },
      ],
    })
    expect(JSON.stringify(previewBodies[0])).not.toMatch(/password|token|secret|credential/i)
  })

  it('C4-3: saves schema-backed watermark config for incremental SQL source pipelines', async () => {
    const pipelineBodies: Array<Record<string, unknown>> = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'http', label: 'HTTP Target', roles: ['target'], supports: ['upsert'], advanced: false },
          { kind: 'data-source:sql-readonly', label: 'Read-only SQL data source', roles: ['source'], supports: ['read'], advanced: true },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([
          {
            id: 'ds_bridge_1',
            tenantId: 'default',
            workspaceId: null,
            name: 'Warehouse bridge',
            kind: 'data-source:sql-readonly',
            role: 'source',
            status: 'active',
            config: { dataSourceId: 'pg-1', object: 'public.items' },
          },
          {
            id: 'target_1',
            tenantId: 'default',
            workspaceId: null,
            name: 'ERP target',
            kind: 'http',
            role: 'target',
            status: 'active',
          },
        ])
      }
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url.startsWith('/api/integration/external-systems/ds_bridge_1/objects')) {
        return jsonResponse([
          { name: 'public.items', label: 'Items', operations: ['read'], source: 'data-source:sql-readonly' },
          { name: 'public.archive_items', label: 'Archived items', operations: ['read'], source: 'data-source:sql-readonly' },
        ])
      }
      if (url.startsWith('/api/integration/external-systems/ds_bridge_1/schema')) {
        const requestUrl = new URL(url, 'http://localhost')
        if (requestUrl.searchParams.get('object') === 'public.archive_items') {
          return jsonResponse({
            object: 'public.archive_items',
            fields: [
              { name: 'code', label: 'Code', type: 'string' },
            ],
          })
        }
        return jsonResponse({
          object: 'public.items',
          fields: [
            { name: 'id', label: 'ID', type: 'number' },
            { name: 'updated_at', label: 'Updated at', type: 'timestamp' },
            { name: 'code', label: 'Code', type: 'string' },
          ],
        })
      }
      if (url.startsWith('/api/integration/external-systems/target_1/objects')) {
        return jsonResponse([{ name: 'material', label: 'Material', operations: ['upsert'], target: 'http' }])
      }
      if (url.startsWith('/api/integration/external-systems/target_1/schema')) {
        return jsonResponse({
          object: 'material',
          fields: [
            { name: 'FNumber', label: 'Material number', type: 'string', required: true },
          ],
        })
      }
      if (url === '/api/integration/pipelines') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        pipelineBodies.push(body)
        return jsonResponse({
          id: 'pipe_watermark',
          tenantId: 'default',
          workspaceId: null,
          ...body,
        })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('RouterLink', { props: { to: { type: [String, Object], required: false, default: '' } }, setup(_props, { slots }) { return () => h('a', slots.default?.()) } })
    app.mount(container)
    await flushUi(8)

    ;(container.querySelector('[data-testid="show-advanced-connectors"]') as HTMLInputElement).checked = true
    container.querySelector('[data-testid="show-advanced-connectors"]')!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()

    const sourceSystemSelect = container.querySelector('[data-testid="source-system"]') as HTMLSelectElement
    sourceSystemSelect.value = 'ds_bridge_1'
    sourceSystemSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="load-source-objects"]') as HTMLButtonElement).click()
    await flushUi(8)

    const targetSystemSelect = container.querySelector('[data-testid="target-system"]') as HTMLSelectElement
    targetSystemSelect.value = 'target_1'
    targetSystemSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="load-target-objects"]') as HTMLButtonElement).click()
    await flushUi(8)

    const modeSelect = container.querySelector('[data-testid="pipeline-mode"]') as HTMLSelectElement
    modeSelect.value = 'incremental'
    modeSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()

    expect(container.querySelector('[data-testid="watermark-config-help"]')?.textContent).toContain('不读取数据库')
    const fieldSelect = container.querySelector('[data-testid="watermark-field"]') as HTMLSelectElement
    const tiebreakerSelect = container.querySelector('[data-testid="watermark-tiebreaker"]') as HTMLSelectElement
    expect(fieldSelect.tagName).toBe('SELECT')
    expect(Array.from(fieldSelect.options).map((option) => option.value)).toEqual(expect.arrayContaining(['updated_at', 'id', 'code']))

    tiebreakerSelect.value = ''
    tiebreakerSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(container.querySelector('[data-testid="watermark-config-error"]')?.textContent).toContain('必须选择 tiebreaker')
    expect((container.querySelector('[data-testid="save-pipeline"]') as HTMLButtonElement).disabled).toBe(true)

    fieldSelect.value = 'updated_at'
    fieldSelect.dispatchEvent(new Event('change', { bubbles: true }))
    tiebreakerSelect.value = 'id'
    tiebreakerSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(container.querySelector('[data-testid="watermark-config-error"]')).toBeNull()

    const sourceObjectSelect = container.querySelector('[data-testid="source-object"]') as HTMLSelectElement
    expect(Array.from(sourceObjectSelect.options).map((option) => option.value)).toEqual(expect.arrayContaining(['public.items', 'public.archive_items']))
    sourceObjectSelect.value = 'public.archive_items'
    sourceObjectSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(8)
    expect((container.querySelector('[data-testid="source-object"]') as HTMLSelectElement).value).toBe('public.archive_items')
    expect(container.querySelector('[data-testid="watermark-config-error"]')?.textContent).toContain('水位字段必须来自当前来源 schema')
    expect((container.querySelector('[data-testid="save-pipeline"]') as HTMLButtonElement).disabled).toBe(true)
    ;(container.querySelector('[data-testid="save-pipeline"]') as HTMLButtonElement).click()
    await flushUi()
    expect(pipelineBodies).toHaveLength(0)

    ;(container.querySelector('[data-testid="source-object"]') as HTMLSelectElement).value = 'public.items'
    container.querySelector('[data-testid="source-object"]')!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(8)
    ;(container.querySelector('[data-testid="watermark-field"]') as HTMLSelectElement).value = 'updated_at'
    container.querySelector('[data-testid="watermark-field"]')!.dispatchEvent(new Event('change', { bubbles: true }))
    ;(container.querySelector('[data-testid="watermark-tiebreaker"]') as HTMLSelectElement).value = 'id'
    container.querySelector('[data-testid="watermark-tiebreaker"]')!.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    expect(container.querySelector('[data-testid="watermark-config-error"]')).toBeNull()
    ;(container.querySelector('[data-testid="save-pipeline"]') as HTMLButtonElement).click()
    await flushUi(8)

    expect(pipelineBodies).toHaveLength(1)
    expect(pipelineBodies[0]).toMatchObject({
      sourceSystemId: 'ds_bridge_1',
      sourceObject: 'public.items',
      targetSystemId: 'target_1',
      targetObject: 'material',
      mode: 'incremental',
      options: {
        watermark: {
          type: 'updated_at',
          field: 'updated_at',
          tiebreaker: 'id',
        },
      },
    })
    expect(JSON.stringify(pipelineBodies[0])).not.toMatch(/password|token|secret|credential/i)
  })

  it('C3: shows an enabled approval automation entry for an entitled Yuantus PLM data-source bridge and marks stubbed actions', async () => {
    const capabilityCalls: string[] = []
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'http', label: 'HTTP API', roles: ['source'], supports: ['read'], advanced: false },
          { kind: 'data-source:sql-readonly', label: 'Read-only PLM data source', roles: ['source'], supports: ['read'], advanced: true },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([
          { id: 'http_1', tenantId: 'default', workspaceId: null, name: 'HTTP Source', kind: 'http', role: 'source', status: 'active' },
          {
            id: 'plm_bridge',
            tenantId: 'default',
            workspaceId: null,
            name: 'Yuantus PLM bridge',
            kind: 'data-source:sql-readonly',
            role: 'source',
            status: 'active',
            config: { dataSourceId: 'plm-ds', object: 'eco' },
          },
        ])
      }
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/plm-workbench/data-sources/plm-ds/capabilities') {
        capabilityCalls.push(url)
        return rawJsonResponse({
          data_source_id: 'plm-ds',
          available: true,
          manifest: {
            schema_version: 'v1',
            provider: 'yuantus-plm',
            advisory: true,
            features: {
              approval_automation: {
                supported: true,
                api_version: 'v1',
                entitled: true,
                scenarios: ['eco'],
                actions: ['notify'],
                action_status: 'stubbed',
              },
              bom_multitable: { supported: false, api_version: null, entitled: false },
            },
          },
        })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) { return () => h('a', slots.default?.()) },
    })
    app.mount(container)
    await flushUi(8)

    expect(container.querySelector('[data-testid="plm-approval-capability-entry"]')).toBeNull()

    ;(container.querySelector('[data-testid="show-advanced-connectors"]') as HTMLInputElement).click()
    await flushUi()
    const sourceSystemSelect = container.querySelector('[data-testid="source-system"]') as HTMLSelectElement
    sourceSystemSelect.value = 'plm_bridge'
    sourceSystemSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(8)

    const entry = container.querySelector('[data-testid="plm-approval-capability-entry"]') as HTMLElement | null
    expect(entry).not.toBeNull()
    expect(entry!.dataset.state).toBe('enabled')
    expect(entry!.dataset.actionStatus).toBe('stubbed')
    expect(entry!.textContent).toContain('ECO 审批自动化')
    expect(entry!.textContent).toContain('notify 当前仍是占位动作')
    expect(entry!.textContent).toContain('approval_automation · API v1')
    expect(capabilityCalls).toEqual(['/api/plm-workbench/data-sources/plm-ds/capabilities'])
  })

  it('P3-C: shows an enabled BOM-review entry (with the read-only panel) for an entitled bom_multitable, fetching no BOM until asked', async () => {
    const calls: string[] = []
    apiFetchMock.mockImplementation(async (url: string) => {
      calls.push(url)
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'data-source:sql-readonly', label: 'Read-only PLM data source', roles: ['source'], supports: ['read'], advanced: true },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([
          {
            id: 'plm_bridge', tenantId: 'default', workspaceId: null, name: 'Yuantus PLM bridge',
            kind: 'data-source:sql-readonly', role: 'source', status: 'active',
            config: { dataSourceId: 'plm-ds', object: 'eco' },
          },
        ])
      }
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/plm-workbench/data-sources/plm-ds/capabilities') {
        return rawJsonResponse({
          data_source_id: 'plm-ds',
          available: true,
          manifest: {
            schema_version: 'v1', provider: 'yuantus-plm', advisory: true,
            features: {
              bom_multitable: { supported: true, api_version: 'v1', entitled: true, scenarios: ['bom_review'] },
            },
          },
        })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', { props: ['to'], setup(_props, { slots }) { return () => h('a', slots.default?.()) } })
    app.mount(container)
    await flushUi(8)

    ;(container.querySelector('[data-testid="show-advanced-connectors"]') as HTMLInputElement).click()
    await flushUi()
    const sourceSystemSelect = container.querySelector('[data-testid="source-system"]') as HTMLSelectElement
    sourceSystemSelect.value = 'plm_bridge'
    sourceSystemSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(8)

    const entry = container.querySelector('[data-testid="plm-bom-multitable-capability-entry"]') as HTMLElement | null
    expect(entry).not.toBeNull()
    expect(entry!.dataset.state).toBe('enabled')
    expect(entry!.textContent).toContain('BOM 多维表 Review')
    expect(entry!.textContent).toContain('bom_multitable · API v1')
    // the read-only panel is mounted, but it must NOT have fetched any BOM context yet
    expect(container.querySelector('[data-testid="plm-bom-review-panel"]')).not.toBeNull()
    expect(calls.some((u) => u.includes('/bom-multitable/'))).toBe(false)
  })

  it('V1.1: hides the upgrade CTA for a supported-but-unentitled STUBBED approval automation (no over-promise)', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'data-source:sql-readonly', label: 'Read-only PLM data source', roles: ['source'], supports: ['read'], advanced: false },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([
          {
            id: 'plm_bridge',
            tenantId: 'default',
            workspaceId: null,
            name: 'Yuantus PLM bridge',
            kind: 'data-source:sql-readonly',
            role: 'source',
            status: 'active',
            config: { dataSourceId: 'plm-ds', object: 'eco' },
          },
        ])
      }
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/plm-workbench/data-sources/plm-ds/capabilities') {
        return rawJsonResponse({
          data_source_id: 'plm-ds',
          available: true,
          manifest: {
            schema_version: 'v1',
            provider: 'yuantus-plm',
            advisory: true,
            features: {
              approval_automation: {
                supported: true,
                api_version: 'v1',
                entitled: false,
                scenarios: ['eco'],
                actions: ['notify'],
                action_status: 'stubbed',
              },
            },
          },
        })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) { return () => h('a', slots.default?.()) },
    })
    app.mount(container)
    await flushUi(8)

    // V1.1 pilot: approval_automation is still a stub (no execution engine), so its upgrade CTA is
    // suppressed — an unentitled external pilot must not be shown an automation product promise.
    // (The entitled/'enabled' entry is unaffected — see the "marks stubbed actions" test above.)
    const entry = container.querySelector('[data-testid="plm-approval-capability-entry"]') as HTMLElement | null
    expect(entry).toBeNull()
  })

  it('C3: hides approval automation entry for unsupported or unavailable PLM capability manifests', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'data-source:sql-readonly', label: 'Read-only PLM data source', roles: ['source'], supports: ['read'], advanced: false },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') {
        return jsonResponse([
          {
            id: 'plm_bridge',
            tenantId: 'default',
            workspaceId: null,
            name: 'Yuantus PLM bridge',
            kind: 'data-source:sql-readonly',
            role: 'source',
            status: 'active',
            config: { dataSourceId: 'plm-ds', object: 'eco' },
          },
          {
            id: 'plm_unavailable',
            tenantId: 'default',
            workspaceId: null,
            name: 'Unavailable PLM bridge',
            kind: 'data-source:sql-readonly',
            role: 'source',
            status: 'active',
            config: { dataSourceId: 'plm-ds-unavailable', object: 'eco' },
          },
        ])
      }
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/plm-workbench/data-sources/plm-ds/capabilities') {
        return rawJsonResponse({
          data_source_id: 'plm-ds',
          available: true,
          manifest: {
            schema_version: 'v1',
            provider: 'yuantus-plm',
            advisory: true,
            features: {
              approval_automation: { supported: false, api_version: null, entitled: false },
            },
          },
        })
      }
      if (url === '/api/plm-workbench/data-sources/plm-ds-unavailable/capabilities') {
        return rawJsonResponse({ data_source_id: 'plm-ds-unavailable', available: false, reason: 'unavailable' })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) { return () => h('a', slots.default?.()) },
    })
    app.mount(container)
    await flushUi(8)

    expect(container.querySelector('[data-testid="plm-approval-capability-entry"]')).toBeNull()

    const sourceSystemSelect = container.querySelector('[data-testid="source-system"]') as HTMLSelectElement
    sourceSystemSelect.value = 'plm_unavailable'
    sourceSystemSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi(8)
    expect(container.querySelector('[data-testid="plm-approval-capability-entry"]')).toBeNull()
  })

  it('S1: checks standard stock-preparation target readiness without source reads or writes', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:admin']))
    const calls: Array<{ url: string, method: string, body?: Record<string, unknown> }> = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = String(init?.method || 'GET')
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined
      calls.push({ url, method, body })
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/stock-preparation/target/readiness?tenantId=default') {
        return jsonResponse({
          ready: false,
          mode: 'canonical_missing',
          targetBinding: null,
          evidence: {
            status: 'missing',
            mode: 'canonical_missing',
            objectId: 'plm_stock_preparation_main',
            fieldMapMode: 'canonical',
            keyField: 'idempotencyKey',
            fieldCounts: { total: 23, plmSystem: 15, humanPreserved: 8, required: 12 },
            missingFields: ['projectNo', 'idempotencyKey'],
            optionSources: [{ field: 'materialType', type: 'config_info', key: 'material_type' }],
            target: { objectId: 'plm_stock_preparation_main', keyField: 'idempotencyKey', fieldIdMapEmpty: true },
          },
        })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', { props: ['to'], setup(_props, { slots }) { return () => h('a', slots.default?.()) } })
    app.mount(container)
    await flushUi(8)

    expect(container.querySelector('[data-testid="stock-preparation-s1-panel"]')?.textContent).toContain('metadata-only')
    expect(container.querySelector('[data-testid="stock-preparation-s1-boundary"]')?.textContent).toContain('不读取 PLM')
    const baseInput = container.querySelector('[data-testid="stock-preparation-s1-base-id"]') as HTMLInputElement
    baseInput.value = 'base_stock_readiness'
    baseInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="stock-preparation-s1-readiness"]') as HTMLButtonElement).click()
    await flushUi(8)

    expect(calls.some((call) => call.url === '/api/integration/stock-preparation/target/readiness?tenantId=default')).toBe(true)
    // baseId is create/bind-time input only: even with the input filled, readiness must not carry it.
    expect(calls.some((call) => call.url.startsWith('/api/integration/stock-preparation/target/readiness') && call.url.includes('baseId'))).toBe(false)
    expect(calls.some((call) => call.url.includes('/dry-run'))).toBe(false)
    expect(calls.some((call) => call.url.includes('/apply'))).toBe(false)
    expect(calls.some((call) => call.url.includes('/options/sync'))).toBe(false)
    expect(container.querySelector('[data-testid="stock-preparation-s1-result"]')?.textContent).toContain('target not_ready · canonical_missing')
    expect(container.querySelector('[data-testid="stock-preparation-s1-metrics"]')?.textContent).toContain('missing 2')
    expect(container.querySelector('[data-testid="stock-preparation-s1-evidence"]')?.textContent).toContain('projectNo')
    expect(container.querySelector('[data-testid="stock-preparation-s1-result"]')?.textContent).not.toContain('sheet_stock_private')
  })

  it('S1: creates or binds the standard stock-preparation target without client-supplied sheet scope', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:admin']))
    const ensureBodies: Array<Record<string, unknown>> = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/stock-preparation/target/ensure') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        ensureBodies.push(body)
        return jsonResponse({
          ready: true,
          mode: 'canonical_create',
          targetBinding: {
            sheetId: 'sheet_stock_private',
            objectId: 'plm_stock_preparation_main',
            keyField: 'idempotencyKey',
            fieldIdMap: { projectNo: 'fld_project_no_private' },
          },
          evidence: {
            status: 'ready',
            mode: 'canonical_create',
            objectId: 'plm_stock_preparation_main',
            fieldMapMode: 'canonical',
            keyField: 'idempotencyKey',
            fieldCounts: { total: 23, plmSystem: 15, humanPreserved: 8, required: 12 },
            missingFields: [],
            optionSources: [],
            target: { objectId: 'plm_stock_preparation_main', keyField: 'idempotencyKey', fieldIdMapEmpty: false },
          },
        })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', { props: ['to'], setup(_props, { slots }) { return () => h('a', slots.default?.()) } })
    app.mount(container)
    await flushUi(8)

    const baseInput = container.querySelector('[data-testid="stock-preparation-s1-base-id"]') as HTMLInputElement
    baseInput.value = 'base_stock'
    baseInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    ;(container.querySelector('[data-testid="stock-preparation-s1-ensure"]') as HTMLButtonElement).click()
    await flushUi(8)

    expect(ensureBodies).toEqual([{ tenantId: 'default', workspaceId: null, baseId: 'base_stock' }])
    expect(ensureBodies[0]).not.toHaveProperty('projectId')
    expect(ensureBodies[0]).not.toHaveProperty('sheetId')
    expect(ensureBodies[0]).not.toHaveProperty('fieldIdMap')
    expect(ensureBodies[0]).not.toHaveProperty('source')
    expect(ensureBodies[0]).not.toHaveProperty('target')
    expect(ensureBodies[0]).not.toHaveProperty('plan')
    const boundResultText = container.querySelector('[data-testid="stock-preparation-s1-result"]')?.textContent || ''
    expect(boundResultText).toContain('target ready · canonical_create')
    // Leak lock covers the WHOLE result panel (summary + metrics + hint + evidence), not just the
    // evidence <pre>: the mock's targetBinding carries realistic private ids and none may render.
    expect(boundResultText).not.toContain('sheet_stock_private')
    expect(boundResultText).not.toContain('fld_project_no_private')
  })

  it('S1: ignores stale standard stock-preparation target responses', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:admin']))
    const readinessResponse = deferredResponse()
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/stock-preparation/target/readiness?tenantId=default') return readinessResponse.promise
      if (url === '/api/integration/stock-preparation/target/ensure') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        expect(body).toEqual({ tenantId: 'default', workspaceId: null, baseId: null })
        return jsonResponse({
          ready: true,
          mode: 'canonical_create',
          evidence: {
            status: 'ready',
            mode: 'canonical_create',
            objectId: 'plm_stock_preparation_main',
            fieldMapMode: 'canonical',
            keyField: 'idempotencyKey',
            fieldCounts: { total: 23, plmSystem: 15, humanPreserved: 8, required: 12 },
            missingFields: [],
            optionSources: [],
            target: { objectId: 'plm_stock_preparation_main', keyField: 'idempotencyKey', fieldIdMapEmpty: false },
          },
        })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', { props: ['to'], setup(_props, { slots }) { return () => h('a', slots.default?.()) } })
    app.mount(container)
    await flushUi(8)

    ;(container.querySelector('[data-testid="stock-preparation-s1-readiness"]') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="stock-preparation-s1-ensure"]') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi(8)

    expect(container.querySelector('[data-testid="stock-preparation-s1-result"]')?.textContent).toContain('target ready · canonical_create')
    readinessResponse.resolve({
      ready: false,
      mode: 'canonical_missing',
      evidence: {
        status: 'missing',
        mode: 'canonical_missing',
        objectId: 'plm_stock_preparation_main',
        fieldMapMode: 'canonical',
        keyField: 'idempotencyKey',
        fieldCounts: { total: 23, plmSystem: 15, humanPreserved: 8, required: 12 },
        missingFields: ['projectNo'],
        optionSources: [],
        target: { objectId: 'plm_stock_preparation_main', keyField: 'idempotencyKey', fieldIdMapEmpty: true },
      },
    })
    await flushUi(8)

    expect(container.querySelector('[data-testid="stock-preparation-s1-result"]')?.textContent).toContain('target ready · canonical_create')
    expect(container.querySelector('[data-testid="stock-preparation-s1-result"]')?.textContent).not.toContain('canonical_missing')
    expect(container.querySelector('[data-testid="stock-preparation-s1-evidence"]')?.textContent).not.toContain('projectNo')
  })

  it('S1: ignores standard stock-preparation target readiness when scope changes in flight', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:admin']))
    const readinessResponse = deferredResponse()
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/stock-preparation/target/readiness?tenantId=default') return readinessResponse.promise
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', { props: ['to'], setup(_props, { slots }) { return () => h('a', slots.default?.()) } })
    app.mount(container)
    await flushUi(8)

    const baseInput = container.querySelector('[data-testid="stock-preparation-s1-base-id"]') as HTMLInputElement
    baseInput.value = 'base_before'
    baseInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="stock-preparation-s1-readiness"]') as HTMLButtonElement).click()
    await flushUi()
    // In-flight lock: the baseId input is disabled while a request runs. The programmatic edit
    // below still lands (dispatchEvent bypasses the disabled attribute), which is exactly what the
    // signature guard exists to catch — it is the belt behind the disabled input.
    expect(baseInput.disabled).toBe(true)
    baseInput.value = 'base_after'
    baseInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    readinessResponse.resolve({
      ready: false,
      mode: 'canonical_missing',
      evidence: {
        status: 'missing',
        mode: 'canonical_missing',
        objectId: 'plm_stock_preparation_main',
        fieldMapMode: 'canonical',
        keyField: 'idempotencyKey',
        fieldCounts: { total: 23, plmSystem: 15, humanPreserved: 8, required: 12 },
        missingFields: ['projectNo'],
        optionSources: [],
        target: { objectId: 'plm_stock_preparation_main', keyField: 'idempotencyKey', fieldIdMapEmpty: true },
      },
    })
    await flushUi(8)

    expect(container.querySelector('[data-testid="stock-preparation-s1-result"]')).toBeNull()
    expect((container.querySelector('[data-testid="stock-preparation-s1-readiness"]') as HTMLButtonElement).disabled).toBe(false)
    expect(baseInput.disabled).toBe(false)
  })

  it('S1: hides the standard stock-preparation panel and its wire without integration:admin', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:write']))
    const calls: string[] = []
    apiFetchMock.mockImplementation(async (url: string) => {
      calls.push(url)
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([])
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', { props: ['to'], setup(_props, { slots }) { return () => h('a', slots.default?.()) } })
    app.mount(container)
    await flushUi(8)

    // Mount anchor: an ungated sibling panel proves the view rendered — the absence below is the
    // permission gate at work, not a render failure false-passing the test.
    expect(container.querySelector('[data-testid="external-write-panel"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="stock-preparation-s1-panel"]')).toBeNull()
    expect(calls.some((url) => url.includes('/stock-preparation/target/'))).toBe(false)
  })

  it('C5-2: runs a configured table action via dry-run token without client-supplied plan or sheet scope', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:write']))
    const dryRunBodies: Array<{ url: string; body: Record<string, unknown> }> = []
    const applyBodies: Array<{ url: string; body: Record<string, unknown> }> = []
    const publicAction = {
      actionId: 'plm.stock-preparation.pull-bom.v1',
      kind: 'parameterized_table_action',
      label: 'PLM project BOM -> stock preparation',
      configured: true,
      parameters: [{
        id: 'projectNo',
        label: 'Project number',
        type: 'string',
        required: true,
        trim: true,
        binding: { type: 'equality_filter', field: 'FileCode' },
      }],
      permissions: { dryRun: 'read', apply: 'write' },
      evidence: { valuesFreeIssueEvidence: true },
    }
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') {
        return jsonResponse([
          { kind: 'http', label: 'HTTP API', roles: ['source'], supports: ['read'], advanced: false },
        ])
      }
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([publicAction])
      if (url === '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run?tenantId=default') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        dryRunBodies.push({ url, body })
        return jsonResponse({
          action: publicAction,
          status: 'manual_confirm_required',
          dryRunToken: 'dry-token-secret',
          revision: 'rev-1',
          canApply: true,
          counts: { add: 1, update: 2, skip: 3, inactive: 1, manual_confirm: 1 },
          evidence: {
            actionId: publicAction.actionId,
            projectNoPresent: true,
            dryRunRevision: 'rev-1',
            expansion: { status: 'expanded', rows: 4, errorTypes: [] },
            plan: { counts: { add: 1, update: 2, skip: 3, inactive: 1, manual_confirm: 1 }, errorTypes: [] },
          },
        })
      }
      if (url === '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/apply?tenantId=default') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        applyBodies.push({ url, body })
        return jsonResponse({
          action: publicAction,
          status: 'partial',
          permission: 'write',
          dryRunRevision: 'rev-1',
          apply: { status: 'partial', created: 1, patched: 2, skipped: 3, manualConfirmHeld: 1 },
          evidence: {
            actionId: publicAction.actionId,
            projectNoPresent: true,
            dryRunRevision: 'rev-1',
            apply: { status: 'partial', errorCodes: [] },
          },
        })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi(12)

    const tableActionPanel = container.querySelector('[data-testid="table-action-panel"]')?.textContent || ''
    expect(tableActionPanel).toContain('Apply 到目标表')
    expect(tableActionPanel).not.toContain('PLM project BOM -> stock preparation')
    expect(tableActionPanel).not.toContain('Apply 到备料表')
    expect(container.querySelector('[data-testid="table-action-boundary"]')?.textContent).toContain('不提供 raw SQL')
    expect((container.querySelector('[data-testid="table-action-dry-run"]') as HTMLButtonElement).disabled).toBe(true)

    const projectInput = container.querySelector('[data-testid="table-action-project-no"]') as HTMLInputElement
    projectInput.value = 'P-001'
    projectInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    ;(container.querySelector('[data-testid="table-action-dry-run"]') as HTMLButtonElement).click()
    await flushUi(10)
    expect(dryRunBodies).toHaveLength(1)
    expect(dryRunBodies[0].body).toEqual({
      parameters: { projectNo: 'P-001' },
    })
    expect(dryRunBodies[0].body).not.toHaveProperty('sheetId')
    expect(dryRunBodies[0].body).not.toHaveProperty('source')
    expect(dryRunBodies[0].body).not.toHaveProperty('target')
    expect(dryRunBodies[0].body).not.toHaveProperty('plan')
    expect(dryRunBodies[0].body).not.toHaveProperty('payload')
    expect(container.querySelector('[data-testid="table-action-review"]')?.textContent).toContain('manual 1')
    expect(container.querySelector('[data-testid="table-action-token-state"]')?.textContent).toContain('token 已签发')
    expect(container.querySelector('[data-testid="table-action-panel"]')?.textContent).not.toContain('dry-token-secret')
    expect((container.querySelector('[data-testid="table-action-apply"]') as HTMLButtonElement).disabled).toBe(true)

    ;(container.querySelector('[data-testid="table-action-accept-manual-hold"]') as HTMLInputElement).click()
    await flushUi()
    expect((container.querySelector('[data-testid="table-action-apply"]') as HTMLButtonElement).disabled).toBe(false)
    ;(container.querySelector('[data-testid="table-action-apply"]') as HTMLButtonElement).click()
    await flushUi(10)

    expect(applyBodies).toHaveLength(1)
    expect(applyBodies[0].body).toEqual({
      parameters: { projectNo: 'P-001' },
      confirm: {
        dryRunToken: 'dry-token-secret',
        acceptManualConfirmHold: true,
        acceptDuplicateResolution: false,
      },
    })
    expect(applyBodies[0].body).not.toHaveProperty('sheetId')
    expect(applyBodies[0].body).not.toHaveProperty('source')
    expect(applyBodies[0].body).not.toHaveProperty('target')
    expect(applyBodies[0].body).not.toHaveProperty('plan')
    expect(applyBodies[0].body).not.toHaveProperty('payload')
    expect(container.querySelector('[data-testid="table-action-apply-result"]')?.textContent).toContain('apply partial')
    expect(container.querySelector('[data-testid="table-action-evidence"]')?.textContent).not.toContain('P-001')
    expect(container.querySelector('[data-testid="table-action-evidence"]')?.textContent).not.toContain('dry-token-secret')
  })

  it('C5-2: keeps apply disabled for read-only users after a successful dry-run', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:read']))
    const applyBodies: Array<Record<string, unknown>> = []
    const publicAction = {
      actionId: 'plm.stock-preparation.pull-bom.v1',
      kind: 'parameterized_table_action',
      label: 'PLM project BOM -> stock preparation',
      configured: true,
      display: {
        genericActionKind: 'apply_to_target_table',
        commandLabel: 'Apply to stock-preparation table',
        commandLabelZh: 'Apply 到备料表',
        targetLabel: 'configured target table',
        targetLabelZh: '已配置目标表',
        presetLabel: 'PLM stock-preparation preset',
        presetLabelZh: 'PLM 备料预设',
        policyLabel: 'fresh dry-run token + server recompute',
        policyLabelZh: 'fresh dry-run token + 服务端重新计算',
      },
      parameters: [{ id: 'projectNo', label: 'Project number', type: 'string', required: true }],
      permissions: { dryRun: 'read', apply: 'write' },
      evidence: { valuesFreeIssueEvidence: true },
    }
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([publicAction])
      if (url === '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run?tenantId=default') {
        return jsonResponse({
          action: publicAction,
          status: 'ready',
          dryRunToken: 'read-only-dry-token',
          revision: 'rev-read-only',
          canApply: true,
          counts: { add: 1, update: 0, skip: 0, inactive: 0, manual_confirm: 0 },
          evidence: { actionId: publicAction.actionId, projectNoPresent: true, dryRunRevision: 'rev-read-only' },
        })
      }
      if (url === '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/apply?tenantId=default') {
        applyBodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>)
        return jsonResponse({ status: 'succeeded' })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi(12)

    const tableActionPanel = container.querySelector('[data-testid="table-action-panel"]')?.textContent || ''
    expect(tableActionPanel).toContain('Apply 到目标表')
    expect(tableActionPanel).not.toContain('Apply 到备料表')
    expect(tableActionPanel).not.toContain('Apply to stock-preparation table')

    const projectInput = container.querySelector('[data-testid="table-action-project-no"]') as HTMLInputElement
    projectInput.value = 'P-READ'
    projectInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    ;(container.querySelector('[data-testid="table-action-dry-run"]') as HTMLButtonElement).click()
    await flushUi(10)

    expect(container.querySelector('[data-testid="table-action-review"]')?.textContent).toContain('add 1')
    expect(container.querySelector('[data-testid="table-action-token-state"]')?.textContent).toContain('token 已签发')
    const applyButton = container.querySelector('[data-testid="table-action-apply"]') as HTMLButtonElement
    expect(applyButton.disabled).toBe(true)
    applyButton.click()
    await flushUi()
    expect(applyBodies).toHaveLength(0)
  })

  it('D1 duplicate-expanded-key: renders values-free grouped duplicate diagnostics', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:write']))
    const applyBodies: Array<Record<string, unknown>> = []
    const publicAction = {
      actionId: 'plm.stock-preparation.pull-bom.v1',
      kind: 'parameterized_table_action',
      label: 'PLM project BOM -> stock preparation',
      configured: true,
      display: {
        genericActionKind: 'apply_to_target_table',
        commandLabel: 'Apply to target table',
        commandLabelZh: 'Apply 到目标表',
        targetLabel: 'configured target table',
        targetLabelZh: '已配置目标表',
        presetLabel: 'PLM stock-preparation preset',
        presetLabelZh: 'PLM 备料预设',
        policyLabel: 'fresh dry-run token + server recompute',
        policyLabelZh: 'fresh dry-run token + 服务端重新计算',
      },
      parameters: [{ id: 'projectNo', label: 'Project number', type: 'string', required: true }],
      permissions: { dryRun: 'read', apply: 'write' },
      evidence: { valuesFreeIssueEvidence: true },
    }
    const duplicateDiagnostics = {
      conflictType: 'duplicate_expanded_key',
      groupCount: 2,
      rowCount: 4,
      rowsPerGroup: [{ rowCount: 2, groups: 2 }],
      parentShapeCounts: { same_parent: 1, cross_parent: 1 },
      quantityShapeCounts: { all_equal: 1, varied: 1 },
      attributeShapeCounts: { all_equal: 2 },
      stableDiscriminatorCounts: { any: 2, sourceDetail: 1, pathParent: 1, sortLine: 1 },
      defaultPolicy: 'hold',
      allowedPolicies: ['hold', 'keep_multiple_rows', 'merge_quantity', 'skip_selected', 'source_correction_required'],
      groups: [
        {
          ordinal: 1,
          fingerprint: 'sha16:1111222233334444',
          rowCount: 2,
          parentShape: 'same_parent',
          quantityShape: 'varied',
          attributeShape: 'all_equal',
          stableDiscriminators: { any: true, sortLine: true },
        },
        {
          ordinal: 2,
          fingerprint: 'sha16:aaaabbbbccccdddd',
          rowCount: 2,
          parentShape: 'cross_parent',
          quantityShape: 'all_equal',
          attributeShape: 'all_equal',
          stableDiscriminators: { any: true, sourceDetail: true, pathParent: true },
        },
      ],
    }
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([publicAction])
      if (url === '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run?tenantId=default') {
        return jsonResponse({
          action: publicAction,
          status: 'manual_confirm_required',
          dryRunToken: 'duplicate-dry-token',
          revision: 'dup-rev-1',
          canApply: true,
          counts: { add: 190, update: 0, skip: 190, inactive: 0, manual_confirm: 2 },
          evidence: {
            actionId: publicAction.actionId,
            projectNoPresent: true,
            dryRunRevision: 'dup-rev-1',
            expansion: { status: 'expanded', rowsExpanded: 246, errorTypes: [] },
            plan: {
              counts: { add: 190, update: 0, skip: 190, inactive: 0, manual_confirm: 2 },
              conflictTypes: ['duplicate_expanded_key'],
              duplicateExpandedKeyDiagnostics: duplicateDiagnostics,
              duplicateExpandedKeyResolution: {
                conflictType: 'duplicate_expanded_key',
                resolvedPolicy: 'keep_multiple_rows',
                resolvedGroupCount: 0,
                resolvedRowCount: 0,
                heldGroupCount: 2,
                heldRowCount: 4,
                heldReasonCounts: {
                  default_hold: 1,
                  missing_stable_discriminator: 1,
                  'unsafe-reason': 1,
                },
                resolvedPolicies: [],
                heldPolicies: [
                  {
                    fingerprint: 'sha16:1111222233334444',
                    policy: 'hold',
                    scope: 'default',
                    reason: 'missing_stable_discriminator',
                    rowCount: 2,
                    writeEffect: 'manual_confirm_held',
                  },
                  {
                    fingerprint: 'sha16:aaaabbbbccccdddd',
                    policy: 'hold',
                    scope: 'default',
                    reason: 'default_hold',
                    rowCount: 2,
                    writeEffect: 'manual_confirm_held',
                  },
                ],
              },
            },
          },
        })
      }
      if (url === '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/apply?tenantId=default') {
        applyBodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>)
        return jsonResponse({ status: 'should-not-run' })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi(12)

    const tableActionPanel = container.querySelector('[data-testid="table-action-panel"]')?.textContent || ''
    const actionSelect = container.querySelector('[data-testid="table-action-id"]')?.textContent || ''
    const displayContext = container.querySelector('[data-testid="table-action-display-context"]')?.textContent || ''
    const applyButton = container.querySelector('[data-testid="table-action-apply"]') as HTMLButtonElement
    expect(applyButton.textContent).toContain('Apply 到目标表')
    expect(applyButton.textContent).not.toContain('备料表')
    expect(actionSelect).toContain('Apply 到目标表')
    expect(displayContext).toContain('预设: PLM 备料预设')
    expect(displayContext).toContain('目标: 已配置目标表')
    expect(displayContext).toContain('策略: fresh dry-run token + 服务端重新计算')
    expect(tableActionPanel).not.toContain('Apply 到备料表')

    const projectInput = container.querySelector('[data-testid="table-action-project-no"]') as HTMLInputElement
    projectInput.value = 'P-DUP'
    projectInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    ;(container.querySelector('[data-testid="table-action-dry-run"]') as HTMLButtonElement).click()
    await flushUi(10)

    const status = container.querySelector('.integration-workbench__status')?.textContent || ''
    expect(status).toContain('2 个重复分组需要 review')
    const block = container.querySelector('[data-testid="table-action-duplicate-diagnostics"]')?.textContent || ''
    expect(block).toContain('重复行分组待处理')
    expect(block).toContain('groups 2')
    expect(block).toContain('rows 4')
    expect(block).toContain('sameParent 1')
    expect(block).toContain('crossParent 1')
    expect(block).toContain('quantityVaried 1')
    expect(block).toContain('stableDiscriminator 2')
    expect(block).toContain('heldReason default_hold 1')
    expect(block).toContain('heldReason missing_stable_discriminator 1')
    expect(block).not.toContain('heldReason unsafe-reason 1')
    expect(block).toContain('keep_multiple_rows')
    expect(block).toContain('merge_quantity')
    expect(block).toContain('skip_selected')
    expect(block).toContain('sha16:1111222233334444')
    expect(block).toContain('same_parent')
    expect(block).toContain('cross_parent')
    expect(block).not.toContain('P-DUP')
    expect(block).not.toContain('PART-DUP')
    expect(block).not.toContain('Secret Alloy')
    expect(block).not.toContain('DETAIL-A')

    const evidence = container.querySelector('[data-testid="table-action-evidence"]')?.textContent || ''
    expect(evidence).toContain('duplicate_expanded_key')
    expect(evidence).toContain('sha16:aaaabbbbccccdddd')
    expect(evidence).not.toContain('P-DUP')
    expect(evidence).not.toContain('PART-DUP')
    expect(evidence).not.toContain('Secret Alloy')
    expect(evidence).not.toContain('DETAIL-A')
    expect(container.querySelector('[data-testid="table-action-panel"]')?.textContent).not.toContain('duplicate-dry-token')
    expect(applyButton.disabled).toBe(true)
    applyButton.click()
    await flushUi()
    expect(applyBodies).toHaveLength(0)
  })

  it('D2 duplicate-expanded-key: binds run-only and table-scoped policy choices without apply payloads', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:admin', 'integration:write']))
    const dryRunBodies: Array<Record<string, unknown>> = []
    const saveBodies: Array<Record<string, unknown>> = []
    const deleteBodies: Array<Record<string, unknown>> = []
    const applyBodies: Array<Record<string, unknown>> = []
    const publicAction = {
      actionId: 'plm.stock-preparation.pull-bom.v1',
      kind: 'parameterized_table_action',
      label: 'PLM project BOM -> stock preparation',
      configured: true,
      parameters: [{ id: 'projectNo', label: 'Project number', type: 'string', required: true }],
      permissions: { dryRun: 'read', apply: 'write' },
      evidence: { valuesFreeIssueEvidence: true },
    }
    const duplicateDiagnostics = {
      conflictType: 'duplicate_expanded_key',
      groupCount: 1,
      rowCount: 2,
      rowsPerGroup: [{ rowCount: 2, groups: 1 }],
      parentShapeCounts: { same_parent: 1 },
      quantityShapeCounts: { varied: 1 },
      attributeShapeCounts: { all_equal: 1 },
      stableDiscriminatorCounts: { any: 1, sourceDetail: 0, pathParent: 1, sortLine: 0 },
      defaultPolicy: 'hold',
      allowedPolicies: ['hold', 'keep_multiple_rows', 'merge_quantity', 'skip_selected', 'source_correction_required'],
      groups: [{
        ordinal: 1,
        fingerprint: 'sha16:1111222233334444',
        rowCount: 2,
        parentShape: 'same_parent',
        quantityShape: 'varied',
        attributeShape: 'all_equal',
        stableDiscriminators: { any: true, pathParent: true },
      }],
    }
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([publicAction])
      if (url === '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/conflict-policies?tenantId=default' && (!init || init.method === undefined)) {
        return jsonResponse({ conflictType: 'duplicate_expanded_key', scope: 'table_scope', policyCount: 0, policies: [] })
      }
      if (url === '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/conflict-policies?tenantId=default' && init?.method === 'PUT') {
        saveBodies.push(JSON.parse(String(init.body || '{}')) as Record<string, unknown>)
        return jsonResponse({
          conflictType: 'duplicate_expanded_key',
          scope: 'table_scope',
          policyCount: 1,
          policies: [{ fingerprint: 'sha16:1111222233334444', policy: 'merge_quantity', approvedAtPresent: true, approvedByPresent: true }],
        })
      }
      if (url === '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/conflict-policies?tenantId=default' && init?.method === 'DELETE') {
        deleteBodies.push(JSON.parse(String(init.body || '{}')) as Record<string, unknown>)
        return jsonResponse({ conflictType: 'duplicate_expanded_key', scope: 'table_scope', policyCount: 0, policies: [] })
      }
      if (url === '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run?tenantId=default') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        dryRunBodies.push(body)
        const hasRunOnly = Boolean(body.conflictPolicyReview)
        return jsonResponse({
          action: publicAction,
          status: 'manual_confirm_required',
          dryRunToken: hasRunOnly ? 'dup-token-run-only' : 'dup-token-default',
          revision: hasRunOnly ? 'dup-rev-2' : 'dup-rev-1',
          canApply: true,
          counts: { add: 190, update: 0, skip: 190, inactive: 0, manual_confirm: 1 },
          evidence: {
            actionId: publicAction.actionId,
            projectNoPresent: true,
            dryRunRevision: hasRunOnly ? 'dup-rev-2' : 'dup-rev-1',
            expansion: { status: 'expanded', rowsExpanded: 246, errorTypes: [] },
            plan: {
              counts: { add: 190, update: 0, skip: 190, inactive: 0, manual_confirm: 1 },
              conflictTypes: ['duplicate_expanded_key'],
              duplicateExpandedKeyDiagnostics: duplicateDiagnostics,
              conflictPolicyReview: {
                conflictType: 'duplicate_expanded_key',
                defaultPolicy: 'hold',
                writeEffect: 'manual_confirm_held',
                groupCount: 1,
                configuredPolicyCount: hasRunOnly ? 1 : 0,
                policyCounts: { [hasRunOnly ? 'keep_multiple_rows' : 'hold']: 1 },
                scopeCounts: { [hasRunOnly ? 'run_only' : 'default']: 1 },
                selectedPolicies: [{
                  fingerprint: 'sha16:1111222233334444',
                  policy: hasRunOnly ? 'keep_multiple_rows' : 'hold',
                  scope: hasRunOnly ? 'run_only' : 'default',
                  writeEffect: 'manual_confirm_held',
                }],
              },
            },
          },
        })
      }
      if (url === '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/apply?tenantId=default') {
        applyBodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>)
        return jsonResponse({ status: 'should-not-run' })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi(12)

    const projectInput = container.querySelector('[data-testid="table-action-project-no"]') as HTMLInputElement
    projectInput.value = 'P-DUP'
    projectInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    ;(container.querySelector('[data-testid="table-action-dry-run"]') as HTMLButtonElement).click()
    await flushUi(10)
    expect(dryRunBodies[0]).toEqual({ parameters: { projectNo: 'P-DUP' } })

    const select = container.querySelector('[data-testid="table-action-duplicate-policy-select"]') as HTMLSelectElement
    select.value = 'keep_multiple_rows'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="table-action-duplicate-run-only"]') as HTMLButtonElement).click()
    await flushUi()

    expect((container.querySelector('[data-testid="table-action-apply"]') as HTMLButtonElement).disabled).toBe(true)
    ;(container.querySelector('[data-testid="table-action-dry-run"]') as HTMLButtonElement).click()
    await flushUi(10)
    expect(dryRunBodies[1]).toEqual({
      parameters: { projectNo: 'P-DUP' },
      conflictPolicyReview: {
        conflictType: 'duplicate_expanded_key',
        scope: 'run_only',
        policies: [{ fingerprint: 'sha16:1111222233334444', policy: 'keep_multiple_rows' }],
      },
    })

    const block = container.querySelector('[data-testid="table-action-duplicate-diagnostics"]')?.textContent || ''
    expect(block).toContain('keep_multiple_rows')
    expect(block).toContain('run_only')
    expect(block).toContain('held')
    expect(block).not.toContain('P-DUP')

    select.value = 'merge_quantity'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
    ;(container.querySelector('[data-testid="table-action-duplicate-table-save"]') as HTMLButtonElement).click()
    await flushUi(4)
    expect(saveBodies[0]).toEqual({
      conflictType: 'duplicate_expanded_key',
      policies: [{ fingerprint: 'sha16:1111222233334444', policy: 'merge_quantity' }],
    })

    ;(container.querySelector('[data-testid="table-action-duplicate-table-revoke"]') as HTMLButtonElement).click()
    await flushUi(4)
    expect(deleteBodies[0]).toEqual({
      conflictType: 'duplicate_expanded_key',
      fingerprints: ['sha16:1111222233334444'],
    })
    expect(applyBodies).toHaveLength(0)
  })

  it('D3 duplicate-expanded-key: requires explicit acknowledgement before applying resolved duplicate groups', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:write']))
    const applyBodies: Array<Record<string, unknown>> = []
    const publicAction = {
      actionId: 'plm.stock-preparation.pull-bom.v1',
      kind: 'parameterized_table_action',
      label: 'PLM project BOM -> stock preparation',
      configured: true,
      parameters: [{ id: 'projectNo', label: 'Project number', type: 'string', required: true }],
      permissions: { dryRun: 'read', apply: 'write' },
      evidence: { valuesFreeIssueEvidence: true },
    }
    const duplicateDiagnostics = {
      conflictType: 'duplicate_expanded_key',
      groupCount: 1,
      rowCount: 2,
      rowsPerGroup: [{ rowCount: 2, groups: 1 }],
      parentShapeCounts: { same_parent: 1 },
      quantityShapeCounts: { varied: 1 },
      attributeShapeCounts: { all_equal: 1 },
      stableDiscriminatorCounts: { any: 1, sortLine: 1 },
      defaultPolicy: 'hold',
      allowedPolicies: ['hold', 'keep_multiple_rows'],
      groups: [{
        ordinal: 1,
        fingerprint: 'sha16:1111222233334444',
        rowCount: 2,
        parentShape: 'same_parent',
        quantityShape: 'varied',
        attributeShape: 'all_equal',
        stableDiscriminators: { any: true, sortLine: true },
      }],
    }
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([publicAction])
      if (url === '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/conflict-policies?tenantId=default') {
        return jsonResponse({
          conflictType: 'duplicate_expanded_key',
          scope: 'table_scope',
          policyCount: 1,
          policies: [{ fingerprint: 'sha16:1111222233334444', policy: 'keep_multiple_rows', scope: 'table_scope' }],
        })
      }
      if (url === '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run?tenantId=default') {
        return jsonResponse({
          action: publicAction,
          status: 'ready',
          dryRunToken: 'resolved-duplicate-token',
          revision: 'resolved-duplicate-rev',
          canApply: true,
          counts: { add: 2, update: 0, skip: 0, inactive: 0, manual_confirm: 0 },
          evidence: {
            actionId: publicAction.actionId,
            projectNoPresent: true,
            dryRunRevision: 'resolved-duplicate-rev',
            expansion: { status: 'expanded', rowsExpanded: 2, errorTypes: [] },
            plan: {
              counts: { add: 2, update: 0, skip: 0, inactive: 0, manual_confirm: 0 },
              conflictTypes: [],
              duplicateExpandedKeyDiagnostics: duplicateDiagnostics,
              conflictPolicyReview: {
                conflictType: 'duplicate_expanded_key',
                defaultPolicy: 'hold',
                groupCount: 1,
                configuredPolicyCount: 1,
                policyCounts: { keep_multiple_rows: 1 },
                scopeCounts: { table_scope: 1 },
                selectedPolicies: [{
                  fingerprint: 'sha16:1111222233334444',
                  policy: 'keep_multiple_rows',
                  scope: 'table_scope',
                }],
              },
              duplicateExpandedKeyResolution: {
                conflictType: 'duplicate_expanded_key',
                resolvedPolicy: 'keep_multiple_rows',
                resolvedGroupCount: 1,
                resolvedRowCount: 2,
                heldGroupCount: 0,
                heldRowCount: 0,
                tableScopeResolvedGroupCount: 1,
                runOnlyResolvedGroupCount: 0,
                heldReasonCounts: {},
                resolvedPolicies: [{
                  fingerprint: 'sha16:1111222233334444',
                  policy: 'keep_multiple_rows',
                  scope: 'table_scope',
                  discriminator: 'sortLine',
                  rowCount: 2,
                  writeEffect: 'add_decisions',
                }],
              },
            },
          },
        })
      }
      if (url === '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/apply?tenantId=default') {
        applyBodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>)
        return jsonResponse({ status: 'succeeded', apply: { counts: { created: 2 } }, evidence: { actionId: publicAction.actionId } })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi(12)

    const projectInput = container.querySelector('[data-testid="table-action-project-no"]') as HTMLInputElement
    projectInput.value = 'P-DUP'
    projectInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    ;(container.querySelector('[data-testid="table-action-dry-run"]') as HTMLButtonElement).click()
    await flushUi(10)

    const block = container.querySelector('[data-testid="table-action-duplicate-diagnostics"]')?.textContent || ''
    expect(block).toContain('本次 dry-run 已解决 1 组')
    expect(block).toContain('当前 keep_multiple_rows · table_scope · resolved · sortLine')
    expect(block).not.toContain('P-DUP')
    const applyButton = container.querySelector('[data-testid="table-action-apply"]') as HTMLButtonElement
    expect(applyButton.disabled).toBe(true)
    ;(container.querySelector('[data-testid="table-action-accept-duplicate-resolution"]') as HTMLInputElement).click()
    await flushUi()
    expect(applyButton.disabled).toBe(false)
    applyButton.click()
    await flushUi(6)

    expect(applyBodies).toHaveLength(1)
    expect(applyBodies[0]).toEqual({
      parameters: { projectNo: 'P-DUP' },
      confirm: {
        dryRunToken: 'resolved-duplicate-token',
        acceptManualConfirmHold: false,
        acceptDuplicateResolution: true,
      },
    })
    expect(applyBodies[0]).not.toHaveProperty('sheetId')
    expect(applyBodies[0]).not.toHaveProperty('source')
    expect(applyBodies[0]).not.toHaveProperty('target')
    expect(applyBodies[0]).not.toHaveProperty('plan')
    expect(applyBodies[0]).not.toHaveProperty('payload')
    expect(applyBodies[0]).not.toHaveProperty('conflictPolicyReview')
  })

  it('C2 large-BOM: renders bounded dry-run state as non-authoritative and blocks apply', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:write']))
    const dryRunBodies: Array<Record<string, unknown>> = []
    const applyBodies: Array<Record<string, unknown>> = []
    const publicAction = {
      actionId: 'plm.stock-preparation.pull-bom.v1',
      kind: 'parameterized_table_action',
      label: 'PLM project BOM -> stock preparation',
      configured: true,
      parameters: [{ id: 'projectNo', label: 'Project number', type: 'string', required: true }],
      permissions: { dryRun: 'read', apply: 'write' },
      evidence: { valuesFreeIssueEvidence: true },
    }
    const boundedPreview = {
      complete: false,
      authoritative: false,
      rowsExpanded: 500,
      readCount: 1068,
      maxRows: 500,
      maxPages: 100,
      maxReadCount: 1200,
      errorTypes: ['max_rows_exceeded'],
    }
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([publicAction])
      if (url === '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run?tenantId=default') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        dryRunBodies.push(body)
        return jsonResponse({
          action: publicAction,
          status: 'large_bom_bounded',
          largeBom: true,
          boundedPreview,
          dryRunToken: null,
          revision: 'large-rev-1',
          canApply: false,
          counts: { add: 190, update: 0, skip: 0, inactive: 0, manual_confirm: 28 },
          evidence: {
            actionId: publicAction.actionId,
            projectNoPresent: true,
            dryRunRevision: 'large-rev-1',
            expansion: {
              status: 'failed',
              largeBom: true,
              boundedPreview,
              rowsExpanded: 500,
              readCount: 1068,
              errorTypes: ['max_rows_exceeded'],
            },
            plan: {
              counts: { add: 190, update: 0, skip: 0, inactive: 0, manual_confirm: 28 },
              authoritative: false,
            },
          },
        })
      }
      if (url === '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/apply?tenantId=default') {
        applyBodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>)
        return jsonResponse({ status: 'should-not-run' })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi(12)

    const projectInput = container.querySelector('[data-testid="table-action-project-no"]') as HTMLInputElement
    projectInput.value = 'P-LARGE'
    projectInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    ;(container.querySelector('[data-testid="table-action-dry-run"]') as HTMLButtonElement).click()
    await flushUi(10)

    expect(dryRunBodies).toHaveLength(1)
    expect(dryRunBodies[0]).toEqual({ parameters: { projectNo: 'P-LARGE' } })
    const review = container.querySelector('[data-testid="table-action-review"]')?.textContent || ''
    expect(review).toContain('large_bom_bounded')
    expect(review).toContain('bounded rows 500')
    expect(review).toContain('reads 1068')
    const bounded = container.querySelector('[data-testid="table-action-large-bom-bounded"]')?.textContent || ''
    expect(bounded).toContain('大 BOM 有界预览')
    expect(bounded).toContain('Apply blocked')
    expect(bounded).toContain('rows 500')
    expect(bounded).toContain('reads 1068')
    expect(bounded).toContain('maxRows 500')
    expect(bounded).toContain('maxPages 100')
    expect(bounded).toContain('maxReadCount 1200')
    expect(bounded).toContain('max_rows_exceeded')
    expect(container.querySelector('[data-testid="table-action-token-state"]')?.textContent).toContain('不可 apply')
    const status = container.querySelector('.integration-workbench__status')?.textContent || ''
    expect(status).toContain('大 BOM 有界预览')
    const applyButton = container.querySelector('[data-testid="table-action-apply"]') as HTMLButtonElement
    expect(applyButton.disabled).toBe(true)
    applyButton.click()
    await flushUi()
    expect(applyBodies).toHaveLength(0)
    const evidence = container.querySelector('[data-testid="table-action-evidence"]')?.textContent || ''
    expect(evidence).toContain('max_rows_exceeded')
    expect(evidence).not.toContain('P-LARGE')
    expect(evidence).not.toContain('PART-')
    expect(evidence).not.toContain('dry-token')
  })

  it('C6/FOS-3: routes optionSets carrying action bindings to the legacy stock-preparation route without client scope or payload fields', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:admin']))
    const syncBodies: Array<Record<string, unknown>> = []
    const genericBodies: Array<Record<string, unknown>> = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/field-options/sync') {
        genericBodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>)
        return jsonResponse({ ok: true, target: { fieldCount: 0 }, evidence: {} })
      }
      if (url === '/api/integration/stock-preparation/options/sync') {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
        syncBodies.push(body)
        return jsonResponse({
          ok: true,
          target: { objectId: 'plm_stock_preparation_main', fieldCount: 2 },
          evidence: {
            objectId: 'plm_stock_preparation_main',
            fields: [
              { field: 'materialType', optionSource: { type: 'config_info', key: 'material_type' }, optionCount: 1, actionBindingCount: 1 },
            ],
            skipped: [],
          },
        })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi(12)

    // FOS-3: panel is generalized to 字段选项同步 with the stock-preparation preset selected by default.
    expect(container.querySelector('[data-testid="stock-option-sync-panel"] h3')?.textContent).toContain('字段选项同步')
    expect(container.querySelector('[data-testid="stock-option-sync-boundary"]')?.textContent).toContain('不接受 SQL/JS/URL/function body')
    const presetSelect = container.querySelector('[data-testid="field-options-preset"]') as HTMLSelectElement
    expect(presetSelect.value).toBe('preset.stock-preparation.v1')
    const textarea = container.querySelector('[data-testid="stock-option-sync-json"]') as HTMLTextAreaElement
    textarea.value = JSON.stringify({
      optionSets: {
        material_type: [{
          value: 'plate',
          label: 'Plate',
          actionBindings: [{ actionId: 'plm.stock-preparation.pull-bom.v1' }],
        }],
      },
    })
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    const syncButton = container.querySelector('[data-testid="field-options-sync-run"]') as HTMLButtonElement
    expect(syncButton.disabled).toBe(false)
    syncButton.click()
    await flushUi(10)

    // action bindings → legacy route only; the generic route must NOT be hit.
    expect(genericBodies).toHaveLength(0)
    expect(syncBodies).toHaveLength(1)
    expect(syncBodies[0]).toEqual({
      tenantId: 'default',
      workspaceId: null,
      optionSets: {
        material_type: [{
          value: 'plate',
          label: 'Plate',
          actionBindings: [{ actionId: 'plm.stock-preparation.pull-bom.v1' }],
        }],
      },
    })
    expect(syncBodies[0]).not.toHaveProperty('sheetId')
    expect(syncBodies[0]).not.toHaveProperty('source')
    expect(syncBodies[0]).not.toHaveProperty('target')
    expect(syncBodies[0]).not.toHaveProperty('plan')
    expect(syncBodies[0]).not.toHaveProperty('payload')
    expect(syncBodies[0]).not.toHaveProperty('presetId')
    // dual-route is not silent: the compat path is indicated in the DOM.
    expect(container.querySelector('[data-testid="field-options-sync-path"]')?.textContent).toContain('stock-preparation compatibility path')
    const evidence = container.querySelector('[data-testid="stock-option-sync-evidence"]')?.textContent || ''
    expect(evidence).toContain('material_type')
    expect(evidence).not.toContain('plate')
    expect(evidence).not.toContain('Plate')
  })

  it('FOS-3: routes pure option sets to the generic /field-options/sync route with the resolved presetId', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:admin']))
    const syncBodies: Array<Record<string, unknown>> = []
    const genericBodies: Array<Record<string, unknown>> = []
    const genericUrls: string[] = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/stock-preparation/options/sync') {
        syncBodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>)
        return jsonResponse({ ok: true, target: { fieldCount: 1 }, evidence: {} })
      }
      if (url === '/api/integration/field-options/sync') {
        genericUrls.push(url)
        genericBodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>)
        return jsonResponse({
          ok: true,
          target: { presetId: 'preset.stock-preparation.v1', targetTable: 'plm_stock_preparation_main', fieldCount: 1 },
          evidence: {
            presetId: 'preset.stock-preparation.v1',
            targetTable: 'plm_stock_preparation_main',
            fields: [
              { field: 'materialType', sourceKey: 'material_type', optionCount: 1 },
            ],
            skipped: [],
          },
        })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi(12)

    const textarea = container.querySelector('[data-testid="stock-option-sync-json"]') as HTMLTextAreaElement
    textarea.value = JSON.stringify({
      optionSets: {
        material_type: [{ value: 'plate', label: 'Plate' }],
      },
    })
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    const syncButton = container.querySelector('[data-testid="field-options-sync-run"]') as HTMLButtonElement
    expect(syncButton.disabled).toBe(false)
    syncButton.click()
    await flushUi(10)

    // pure options → generic route only; legacy stock-preparation route must NOT be hit.
    expect(syncBodies).toHaveLength(0)
    expect(genericUrls).toEqual(['/api/integration/field-options/sync'])
    expect(genericBodies).toHaveLength(1)
    expect(genericBodies[0]).toMatchObject({
      tenantId: 'default',
      workspaceId: null,
      presetId: 'preset.stock-preparation.v1',
      optionSets: {
        material_type: [{ value: 'plate', label: 'Plate' }],
      },
    })
    // dual-route is not silent: the generic path is indicated in the DOM.
    expect(container.querySelector('[data-testid="field-options-sync-path"]')?.textContent).toContain('generic field-option-sync')
    expect(container.querySelector('[data-testid="field-options-sync-path"]')?.textContent).toContain('preset.stock-preparation.v1')
    // evidence is values-free: only field/source ids + counts, never option values.
    const evidence = container.querySelector('[data-testid="stock-option-sync-evidence"]')?.textContent || ''
    expect(evidence).toContain('material_type')
    expect(evidence).toContain('materialType')
    expect(evidence).not.toContain('plate')
    expect(evidence).not.toContain('Plate')
  })

  it('FOS-3: routes legacy alias payloads (optionSources/configInfo) to the stock-preparation route, not the generic route', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['integration:admin']))
    const syncBodies: Array<Record<string, unknown>> = []
    const genericBodies: Array<Record<string, unknown>> = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/integration/adapters') return jsonResponse([])
      if (url === '/api/integration/external-systems?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/staging/descriptors') return jsonResponse([])
      if (url === '/api/integration/table-actions?tenantId=default') return jsonResponse([])
      if (url === '/api/integration/field-options/sync') {
        genericBodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>)
        return jsonResponse({ ok: true, target: { fieldCount: 0 }, evidence: {} })
      }
      if (url === '/api/integration/stock-preparation/options/sync') {
        syncBodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>)
        return jsonResponse({ ok: true, target: { fieldCount: 1 }, evidence: { fields: [{ field: 'materialType' }], skipped: [] } })
      }
      throw new Error(`unexpected URL ${url}`)
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('ElCard', ElCard)
    app.component('router-link', {
      props: ['to'],
      setup(_props, { slots }) {
        return () => h('a', slots.default?.())
      },
    })
    app.mount(container)
    await flushUi(12)

    const textarea = container.querySelector('[data-testid="stock-option-sync-json"]') as HTMLTextAreaElement
    // legacy alias key, pure options (no action bindings): the generic route's allowlist would
    // reject optionSources, so this must take the stock-preparation compatibility path.
    textarea.value = JSON.stringify({
      optionSources: {
        material_type: [{ value: 'plate', label: 'Plate' }],
      },
    })
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()

    const syncButton = container.querySelector('[data-testid="field-options-sync-run"]') as HTMLButtonElement
    syncButton.click()
    await flushUi(10)

    expect(genericBodies).toHaveLength(0)
    expect(syncBodies).toHaveLength(1)
    expect(syncBodies[0]).toEqual({
      tenantId: 'default',
      workspaceId: null,
      optionSources: {
        material_type: [{ value: 'plate', label: 'Plate' }],
      },
    })
    expect(container.querySelector('[data-testid="field-options-sync-path"]')?.textContent).toContain('stock-preparation compatibility path')
  })
})
