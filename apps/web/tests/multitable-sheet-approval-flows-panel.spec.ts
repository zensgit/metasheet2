/**
 * #7094 S1b 「表设置 → 关联流程」 — MetaSheetApprovalFlowsPanel + the client's links wire.
 *
 *   A. MultitableApiClient: GET/PUT …/approval-flows; the PUT body carries ONLY { templateId, positionFieldMap }
 *      per entry (the server body is `.strict()`), and a refusal keeps status + code and gains the values-free
 *      `details` ({ flowIndex }).
 *   B. The panel: lists the current links (names from the link or the published roster), adds a published
 *      template, removes / reorders, saves as ONE full replace that sends a kept link's positionFieldMap back
 *      unchanged, shows readable save errors (403 / 422 with the flow's position / 409), keeps working when the
 *      roster read is refused, and resolves 「编辑流程」 through the router to the existing editor route.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, type App } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import MetaSheetApprovalFlowsPanel from '../src/multitable/components/MetaSheetApprovalFlowsPanel.vue'
import { MultitableApiClient } from '../src/multitable/api/client'
import type { SheetApprovalFlowLink } from '../src/multitable/utils/sheet-approval-flows'
import { useLocale } from '../src/composables/useLocale'

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function flush(cycles = 6): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function apiError(status: number, code: string, details?: Record<string, unknown>): Error {
  return Object.assign(new Error('server sentence that must not be shown'), { name: 'MultitableApiError', status, code, ...(details ? { details } : {}) })
}

const T_PARALLEL = '11111111-1111-4111-8111-111111111111'
const T_OTHER = '22222222-2222-4222-8222-222222222222'
const T_NEW = '33333333-3333-4333-8333-333333333333'
const POSITIONS = {
  purchase: { seatLabel: '采购', nodeKey: 'handler_fill', sourceIndex: 0, requiredFieldIds: ['fld_qty', 'fld_supplier'] },
}

const LINKS: SheetApprovalFlowLink[] = [
  { id: 'saf_1', templateId: T_PARALLEL, templateName: '采购与仓库并行填写', sortOrder: 0, positionFieldMap: POSITIONS },
  { id: 'saf_2', templateId: T_OTHER, templateName: null, sortOrder: 1, positionFieldMap: {} },
]
const ROSTER = {
  data: [
    { id: T_PARALLEL, name: '采购与仓库并行填写', status: 'published' },
    { id: T_OTHER, name: '质检放行', status: 'published' },
    { id: T_NEW, name: '紧急备料', status: 'published' },
  ],
  total: 3,
}

describe('MultitableApiClient — sheet approval links wire (#7094 S1b)', () => {
  it('GET …/approval-flows normalizes the links', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true, data: { flows: [{ ...LINKS[0], sheetId: 's', createdBy: 'u' }] } }))
    const client = new MultitableApiClient({ fetchFn })
    const flows = await client.listSheetApprovalFlows('sheet 1')
    expect(fetchFn.mock.calls[0][0]).toBe('/api/multitable/sheets/sheet%201/approval-flows')
    expect(flows).toEqual([LINKS[0]])
  })

  it('PUT sends only { templateId, positionFieldMap } per flow, in order', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true, data: { flows: LINKS } }))
    const client = new MultitableApiClient({ fetchFn })
    const extra = { ...LINKS[0], id: 'saf_1', templateName: 'x', sortOrder: 9 } as unknown as { templateId: string; positionFieldMap: typeof POSITIONS }
    await client.replaceSheetApprovalFlows('sheet_1', [extra, { templateId: T_OTHER, positionFieldMap: {} }])
    const [url, init] = fetchFn.mock.calls[0]
    expect(url).toBe('/api/multitable/sheets/sheet_1/approval-flows')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body)).toEqual({ flows: [{ templateId: T_PARALLEL, positionFieldMap: POSITIONS }, { templateId: T_OTHER, positionFieldMap: {} }] })
  })

  it('a 422 refusal keeps status + code and carries details.flowIndex', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(422, {
      ok: false,
      error: { code: 'SHEET_APPROVAL_FLOW_TEMPLATE_NOT_PUBLISHED', message: 'm', details: { flowIndex: 1, junk: 'x' } },
    }))
    const client = new MultitableApiClient({ fetchFn })
    await expect(client.replaceSheetApprovalFlows('s', [])).rejects.toMatchObject({
      status: 422,
      code: 'SHEET_APPROVAL_FLOW_TEMPLATE_NOT_PUBLISHED',
      details: { flowIndex: 1 },
    })
  })
})

type Mounted = { app: App; container: HTMLElement }

describe('MetaSheetApprovalFlowsPanel', () => {
  let mounted: Mounted | null = null
  let client: {
    listSheetApprovalFlows: ReturnType<typeof vi.fn>
    replaceSheetApprovalFlows: ReturnType<typeof vi.fn>
    listApprovalTemplates: ReturnType<typeof vi.fn>
  }
  let onClose: ReturnType<typeof vi.fn>
  let onSaved: ReturnType<typeof vi.fn>
  let state: { visible: boolean; sheetId: string }

  beforeEach(() => {
    useLocale().setLocale('zh-CN')
    client = {
      listSheetApprovalFlows: vi.fn().mockResolvedValue(LINKS),
      replaceSheetApprovalFlows: vi.fn().mockImplementation(async (_sheetId: string, flows: Array<{ templateId: string; positionFieldMap: unknown }>) =>
        flows.map((flow, index) => ({ id: `saf_${index}`, templateId: flow.templateId, templateName: null, sortOrder: index, positionFieldMap: flow.positionFieldMap }))),
      listApprovalTemplates: vi.fn().mockResolvedValue(ROSTER),
    }
    onClose = vi.fn()
    onSaved = vi.fn()
    state = reactive({ visible: true, sheetId: 'sheet_orders' })
  })

  afterEach(() => {
    if (mounted) {
      mounted.app.unmount()
      mounted.container.remove()
    }
    mounted = null
    useLocale().setLocale('en')
    vi.restoreAllMocks()
  })

  async function mount(options: { router?: boolean } = {}): Promise<void> {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp({
      setup: () => () => h(MetaSheetApprovalFlowsPanel, { ...state, client, onClose, onSaved }),
    })
    if (options.router) {
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [
          { path: '/', component: { render: () => null } },
          { path: '/approval-templates/:id/edit', name: 'approval-template-edit', component: { render: () => null } },
        ],
      })
      app.use(router)
    }
    app.mount(container)
    mounted = { app, container }
    await flush()
  }

  const q = <T extends Element = HTMLElement>(id: string) => document.body.querySelector(`[data-testid="${id}"]`) as T | null
  const qa = (id: string) => Array.from(document.body.querySelectorAll(`[data-testid="${id}"]`)) as HTMLElement[]
  const names = () => qa('approval-flows-item').map((item) => item.querySelector('.meta-approval-flows__name')?.textContent?.trim())
  const saveButton = () => q<HTMLButtonElement>('approval-flows-save')!
  const savedBody = (call = 0) => client.replaceSheetApprovalFlows.mock.calls[call]

  it('lists the current links in order (name from the link, else from the published roster) and asks for published templates only', async () => {
    await mount()
    expect(client.listSheetApprovalFlows).toHaveBeenCalledWith('sheet_orders')
    expect(client.listApprovalTemplates).toHaveBeenCalledWith({ status: 'published', pageSize: 200 })
    expect(names()).toEqual(['采购与仓库并行填写', '质检放行'])
    expect(qa('approval-flows-item')[0]!.textContent).toContain('1 个岗位')
    // Only the not-yet-linked published template is offered.
    const options = Array.from(q<HTMLSelectElement>('approval-flows-candidate')!.options).map((option) => option.value).filter(Boolean)
    expect(options).toEqual([T_NEW])
    expect(saveButton().disabled).toBe(true)
  })

  it('add + remove → ONE full-replace PUT that sends the kept link\'s positionFieldMap back unchanged', async () => {
    await mount()
    const select = q<HTMLSelectElement>('approval-flows-candidate')!
    select.value = T_NEW
    select.dispatchEvent(new Event('change'))
    await flush()
    q<HTMLButtonElement>('approval-flows-add')!.click()
    await flush()
    qa('approval-flows-remove')[1]!.click() // remove T_OTHER
    await flush()
    expect(names()).toEqual(['采购与仓库并行填写', '紧急备料'])
    expect(saveButton().disabled).toBe(false)
    saveButton().click()
    await flush()
    expect(client.replaceSheetApprovalFlows).toHaveBeenCalledTimes(1)
    expect(savedBody()).toEqual(['sheet_orders', [
      { templateId: T_PARALLEL, positionFieldMap: POSITIONS },
      { templateId: T_NEW, positionFieldMap: {} },
    ]])
    expect(q('approval-flows-saved')?.textContent).toContain('已保存')
    expect(onSaved).toHaveBeenCalledWith(2)
    expect(saveButton().disabled).toBe(true)
  })

  it('reordering changes the array order of the PUT', async () => {
    await mount()
    const down = qa('approval-flows-item')[0]!.querySelector('button[aria-label="下移"]') as HTMLButtonElement
    down.click()
    await flush()
    saveButton().click()
    await flush()
    expect(savedBody()[1].map((flow: { templateId: string }) => flow.templateId)).toEqual([T_OTHER, T_PARALLEL])
  })

  it('save errors are readable: 403, 422 naming the flow position, 409; the server sentence never shows', async () => {
    await mount()
    qa('approval-flows-remove')[1]!.click()
    await flush()
    for (const [error, expected] of [
      [apiError(403, 'FORBIDDEN'), '没有权限'],
      [apiError(422, 'SHEET_APPROVAL_FLOW_TEMPLATE_NOT_PUBLISHED', { flowIndex: 0 }), '第 1 个流程尚未发布'],
      [apiError(422, 'SHEET_APPROVAL_FLOW_TEMPLATE_UNAVAILABLE', { flowIndex: 0 }), '第 1 个流程不可用'],
      [apiError(409, 'CONFLICT'), '关联已被他人修改'],
    ] as const) {
      client.replaceSheetApprovalFlows.mockRejectedValueOnce(error)
      saveButton().click()
      await flush()
      const text = q('approval-flows-save-error')?.textContent ?? ''
      expect(text).toContain(expected)
      expect(text).not.toContain('server sentence')
    }
  })

  it('a refused roster read still lets the admin remove links (and says why nothing can be added)', async () => {
    client.listApprovalTemplates.mockRejectedValue(apiError(403, 'FORBIDDEN'))
    await mount()
    expect(q('approval-flows-templates-error')?.textContent).toContain('无法读取已发布流程列表')
    expect(q<HTMLSelectElement>('approval-flows-candidate')!.disabled).toBe(true)
    expect(names()).toEqual(['采购与仓库并行填写', `流程 ${T_OTHER.slice(0, 8)}`])
    qa('approval-flows-remove')[0]!.click()
    await flush()
    saveButton().click()
    await flush()
    expect(savedBody()[1]).toEqual([{ templateId: T_OTHER, positionFieldMap: {} }])
  })

  it('a refused links read shows the error and cannot save', async () => {
    client.listSheetApprovalFlows.mockRejectedValue(apiError(403, 'FORBIDDEN'))
    await mount()
    expect(q('approval-flows-load-error')?.textContent).toContain('没有权限')
    expect(saveButton().disabled).toBe(true)
  })

  it('「编辑流程」 links to the existing template editor route; without a router it is rendered disabled', async () => {
    await mount({ router: true })
    const links = qa('approval-flows-edit') as HTMLAnchorElement[]
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      `/approval-templates/${T_PARALLEL}/edit`,
      `/approval-templates/${T_OTHER}/edit`,
    ])
    mounted!.app.unmount()
    mounted!.container.remove()
    mounted = null

    await mount()
    expect(qa('approval-flows-edit')).toHaveLength(0)
    expect(qa('approval-flows-edit-disabled')).toHaveLength(2)
  })
})
