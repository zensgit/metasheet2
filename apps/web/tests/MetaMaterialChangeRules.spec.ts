import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'
import MetaMaterialChangeRules from '../src/multitable/components/MetaMaterialChangeRules.vue'
import { defaultPlan } from '../src/services/integration/stockPreparation/materialDisposition'
import type { StockPrepMaterialRulesBinding } from '../src/services/integration/stockPreparation/refreshChangePlan'
import { apiFetch } from '../src/utils/api'

vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))
const request = vi.mocked(apiFetch)
const registration = {
  projectNo: 'SYN/ORDER-A', sheetId: 'sheet-a', targetId: 'registration-a', status: 'active', version: 4,
} satisfies StockPrepMaterialRulesBinding
const registryPath = '/api/integration/stock-preparation/project-targets'
const rulesPath = '/api/integration/stock-preparation/projects/SYN%2FORDER-A/target/material-change-rules'
const success = (data: unknown) => Response.json({ ok: true, data })
const refused = () => Response.json({ ok: false }, { status: 403 })
const sheet = ref('sheet-a')
const host = document.createElement('div')
let app: App
let currentBinding: StockPrepMaterialRulesBinding
let listing: { count: number; limit: number; items: StockPrepMaterialRulesBinding[] }
let maySet: boolean
let writes: Record<string, unknown>[]

function mount(inline = true, expectedBinding?: StockPrepMaterialRulesBinding, expectedProjectNo?: string) {
  document.body.append(host)
  app = createApp({ render: () => h(MetaMaterialChangeRules, {
    sheetId: sheet.value, isZh: true, inline, expectedBinding, expectedProjectNo,
    scope: { tenantId: 'synthetic-tenant', workspaceId: 'synthetic-workspace' },
  }) })
  app.mount(host)
}

function click(text: string) {
  const button = Array.from(document.querySelectorAll('button')).find(el => el.textContent?.trim() === text)
  expect(button, text).toBeDefined()
  button!.click()
  return nextTick()
}

beforeEach(() => {
  sheet.value = 'sheet-a'
  currentBinding = { ...registration }
  listing = { count: 1, limit: 200, items: [registration] }
  maySet = true
  writes = []
  request.mockReset()
  request.mockImplementation(async (path, options) => {
    const [endpoint, query] = path.split('?')
    const params = new URLSearchParams(query)
    expect(params.get('tenantId')).toBe('synthetic-tenant')
    expect(params.get('workspaceId')).toBe('synthetic-workspace')
    if (endpoint === registryPath) return success(listing)
    if (endpoint !== rulesPath) return refused()
    if (params.get('history') === 'previous') {
      return success({ ...registration, history: [{ version: 3, active: defaultPlan('spare') }] })
    }
    if (options?.method === 'POST') {
      const body = JSON.parse(String(options.body))
      writes.push(body)
      return success({ ...registration, version: 5, rules: body.rules, may: { set: maySet }, written: true })
    }
    return success({ ...currentBinding, may: { set: maySet }, rules: { active: defaultPlan('std'), saved: [] } })
  })
})
afterEach(() => {
  app.unmount()
  host.remove()
})

async function choosePlan() {
  await vi.waitFor(() => expect(host.textContent).toContain('订单方案 v4'))
  await click('更多')
  await click('非标设备')
  await click('采用此方案')
}

describe('material change rules in sheet settings', () => {
  it('stops before reading rules when the opened project no longer owns this sheet', async () => {
    mount(true, undefined, 'SYN/ORDER-B')
    await vi.waitFor(() => expect(host.textContent).toContain('无法核实'))
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0][0]).toContain(registryPath)
    expect(writes).toHaveLength(0)
  })

  it('opens only the registered sheet, reads actual history and saves against its active version', async () => {
    mount(false)
    expect(request).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(host.querySelector('summary')?.textContent).toBe('表设置'))
    host.querySelector('summary')!.click()
    await vi.waitFor(() => expect(host.querySelector('[data-testid="material-rules-open"]')).not.toBeNull())
    await click('物料变更规则')
    await vi.waitFor(() => expect(document.querySelector('dialog')?.textContent).toContain('订单方案 v4'))
    await click('更多')
    await click('查看历史方案')
    await vi.waitFor(() => expect(document.querySelector('dialog')?.textContent).toContain('v3 ·'))
    await click('非标设备')
    await click('采用此方案')
    await click('保存到本订单')
    await vi.waitFor(() => expect(document.querySelector('dialog')?.textContent).toContain('订单方案 v5'))
    expect(writes).toEqual([expect.objectContaining({ expectedVersion: 4, expectedTargetId: registration.targetId })])
    await click('关闭')
    expect(document.querySelector('dialog')).toBeNull()
  })

  it('omits the toolbar entry on a table without access and ignores a late result for the last sheet', async () => {
    let previous!: (response: Response) => void
    request.mockImplementationOnce(() => new Promise(resolve => { previous = resolve }))
    mount()
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1))
    sheet.value = 'sheet-b'
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    previous(success(listing))
    await nextTick()
    await vi.waitFor(() => expect(host.textContent).toContain('当前无法核实'))
    expect(request.mock.calls.some(([url]) => url.includes('/projects/'))).toBe(false)
  })

  it('rejects a stale target ID without displaying a different registration', async () => {
    mount(true, { ...registration, targetId: 'previous-registration' })
    await vi.waitFor(() => expect(host.textContent).toContain('当前无法核实'))
    expect(host.textContent).not.toContain('订单方案')
    expect(writes).toEqual([])
  })

  it.each(['ambiguous', 'over-limit', 'incomplete', 'archived'])('does not open project data for a %s directory', async reason => {
    if (reason === 'ambiguous') listing = { ...listing, count: 2, items: [registration, { ...registration, projectNo: 'OTHER' }] }
    if (reason === 'over-limit') listing.limit = 0
    if (reason === 'incomplete') listing.count = 2
    if (reason === 'archived') listing.items = [{ ...registration, status: 'archived' }]
    mount()
    await vi.waitFor(() => expect(host.textContent).toContain('当前无法核实'))
    expect(request.mock.calls.some(([url]) => url.includes('/projects/'))).toBe(false)
  })

  it('uses server read-only permission even when settings and history are visible', async () => {
    maySet = false
    mount()
    await choosePlan()
    expect(host.querySelector('[data-testid="stock-prep-project-material-change-rules-set"]')).toBeNull()
    expect(writes).toEqual([])
  })

  it('revalidates the sheet before saving and discards an editor whose registration changed', async () => {
    mount()
    await choosePlan()
    currentBinding = { ...registration, targetId: 'replacement-registration' }
    await click('保存到本订单')
    await vi.waitFor(() => expect(host.textContent).toContain('当前无法核实'))
    expect(host.textContent).not.toContain('订单方案 v4')
    expect(writes).toEqual([])
  })
})
