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
const brokenOff = () => new Response(new ReadableStream({ start: body => body.error(new TypeError('network error')) }))
const refused = () => Response.json({ ok: false }, { status: 403 })
const sheet = ref('sheet-a')
const host = document.createElement('div')
let app: App
let currentBinding: StockPrepMaterialRulesBinding
let listing: { count: number; limit: number; items: StockPrepMaterialRulesBinding[] }
let maySet: boolean
let activeName: string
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
  activeName = defaultPlan('std').name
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
    return success({ ...currentBinding, may: { set: maySet }, rules: { active: { ...defaultPlan('std'), name: activeName }, saved: [] } })
  })
})
afterEach(() => {
  app.unmount()
  host.remove()
})

async function choosePlan() {
  await vi.waitFor(() => expect(host.textContent).toContain('订单方案 v4'))
  await click('非标设备')
  expect(host.querySelector('[data-testid="stock-prep-rule-name"]')?.getAttribute('value')).toBe('非标设备')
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
    await click('查看历史方案')
    await vi.waitFor(() => expect(document.querySelector('dialog')?.textContent).toContain('v3 ·'))
    await click('非标设备')
    await click('保存')
    await vi.waitFor(() => expect(document.querySelector('dialog')?.textContent).toContain('订单方案 v5'))
    expect(writes).toEqual([expect.objectContaining({ expectedVersion: 4, expectedTargetId: registration.targetId })])
    await click('关闭')
    expect(document.querySelector('dialog')).toBeNull()
  })

  it('keeps a previously renamed default when saving a new copy and rejects duplicate names locally', async () => {
    activeName = '旧订单专用'
    mount()
    await vi.waitFor(() => expect(host.textContent).toContain('订单方案 v4'))
    const labels = () => Array.from(host.querySelectorAll('button')).map(el => el.textContent?.trim())
    expect(labels()).toContain(activeName)
    expect(labels()).not.toContain('标准设备')
    const typeName = async (id: string, name: string) => {
      const field = host.querySelector<HTMLInputElement>('[data-testid="' + id + '"]')!
      field.value = name
      field.dispatchEvent(new Event('input', { bubbles: true }))
      await nextTick()
    }
    await typeName('stock-prep-rule-name', '草稿名')
    await click('另存为')
    await typeName('stock-prep-rule-copy-name', '  非标设备  ')
    await click('确认另存为')
    expect(host.textContent).toContain('方案名称已使用')
    expect(writes).toHaveLength(0)
    await typeName('stock-prep-rule-copy-name', '单独留档')
    await click('确认另存为')
    await vi.waitFor(() => expect(host.textContent).toContain('订单方案 v5'))
    const copied = { ...defaultPlan('std'), name: '单独留档' }
    expect(writes).toEqual([expect.objectContaining({ expectedVersion: 4, rules: {
      active: copied, saved: [copied], builtinOverrides: { std: { ...defaultPlan('std'), name: activeName } },
    } })])
    expect(labels()).toContain(activeName)
    expect(labels()).toContain('单独留档')
    expect(labels()).not.toContain('草稿名')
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

  it.each([
    ['the registry answers 502', registryPath, () => Response.json({ ok: false }, { status: 502 })],
    ['the rules answer 503', rulesPath, () => Response.json({ ok: false }, { status: 503 })],
    ['the network is down', registryPath, () => { throw new TypeError('Failed to fetch') }],
    ['the registry answer breaks off', registryPath, brokenOff],
    ['the rules answer breaks off', rulesPath, brokenOff],
  ])('keeps the edits and can save them again when the check before the write fails for a moment: %s', async (_label, failing, answer) => {
    mount()
    await choosePlan()
    const normal = request.getMockImplementation()!
    let failures = 1
    request.mockImplementation(async (path, options) => {
      if (failures && path.split('?')[0] === failing) { failures -= 1; return answer() }
      return normal(path, options)
    })
    await click('保存')
    await vi.waitFor(() => expect(host.textContent).toContain('还没有保存'))
    expect(host.querySelector('[data-testid="stock-prep-rule-name"]')?.getAttribute('value')).toBe('非标设备')
    expect(writes).toEqual([])
    await click('保存')
    await vi.waitFor(() => expect(host.textContent).toContain('订单方案 v5'))
    expect(host.textContent).not.toContain('还没有保存')
    expect(writes).toEqual([expect.objectContaining({ expectedVersion: 4, expectedTargetId: registration.targetId })])
  })

  it('saves the earlier plan, or its copy, that was selected when the first attempt was not sent', async () => {
    mount()
    await vi.waitFor(() => expect(host.textContent).toContain('订单方案 v4'))
    await click('查看历史方案')
    await vi.waitFor(() => expect(host.textContent).toContain('v3 ·'))
    await click('v3 · 售后备件')
    await click('另存为')
    const name = () => host.querySelector<HTMLInputElement>('[data-testid="stock-prep-rule-copy-name"]')!
    name().value = '单独留档'
    name().dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    request.mockImplementationOnce(async () => Response.json({ ok: false }, { status: 502 }))
    await click('确认另存为')
    await vi.waitFor(() => expect(host.textContent).toContain('还没有保存'))
    expect(name().value).toBe('单独留档')
    await click('确认另存为')
    await vi.waitFor(() => expect(host.textContent).toContain('订单方案 v5'))
    const copied = { ...defaultPlan('spare'), name: '单独留档' }
    expect(writes).toEqual([expect.objectContaining({ rules: expect.objectContaining({ active: copied, saved: [copied] }) })])
  })

  it('stops saying the edits are kept once saving a copy of an earlier plan is cancelled', async () => {
    mount()
    await vi.waitFor(() => expect(host.textContent).toContain('订单方案 v4'))
    await click('查看历史方案')
    await vi.waitFor(() => expect(host.textContent).toContain('v3 ·'))
    await click('v3 · 售后备件')
    await click('另存为')
    const name = host.querySelector<HTMLInputElement>('[data-testid="stock-prep-rule-copy-name"]')!
    name.value = '单独留档'
    name.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    request.mockImplementationOnce(async () => Response.json({ ok: false }, { status: 502 }))
    await click('确认另存为')
    await vi.waitFor(() => expect(host.textContent).toContain('还没有保存'))
    name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await vi.waitFor(() => expect(host.textContent).not.toContain('还没有保存'))
  })

  it('stops saying the edits are kept once they are cancelled', async () => {
    mount()
    await choosePlan()
    request.mockImplementationOnce(async () => Response.json({ ok: false }, { status: 502 }))
    await click('保存')
    await vi.waitFor(() => expect(host.textContent).toContain('还没有保存'))
    await click('取消')
    await vi.waitFor(() => expect(host.textContent).not.toContain('还没有保存'))
  })

  it('discards the editor when the server says the registered rules are corrupt', async () => {
    mount()
    await choosePlan()
    const normal = request.getMockImplementation()!
    request.mockImplementation(async (path, options) => path.split('?')[0] === rulesPath
      ? Response.json({ ok: false, error: { code: 'STOCK_PREP_MATERIAL_CHANGE_RULES_CORRUPT' } }, { status: 500 })
      : normal(path, options))
    await click('保存')
    await vi.waitFor(() => expect(host.textContent).toContain('当前无法核实'))
    expect(writes).toEqual([])
  })

  it('drops the edits when another tab signs in as someone else, and keeps them when it renews the token', async () => {
    const signIn = (sub: string, issued: number) => {
      localStorage.setItem('auth_token', `e30.${btoa(JSON.stringify({ sub, iat: issued }))}.x`)
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
      return nextTick()
    }
    try {
      await signIn('synthetic-a', 1)
      mount()
      await choosePlan()
      await signIn('synthetic-a', 2)
      const name = () => host.querySelector('[data-testid="stock-prep-rule-name"]')?.getAttribute('value')
      expect(name()).toBe('非标设备')
      await signIn('synthetic-b', 1)
      expect(name()).toBeUndefined()
      await vi.waitFor(() => expect(host.textContent).toContain('订单方案 v4'))
      expect(name()).not.toBe('非标设备')
      expect(writes).toEqual([])
    } finally { localStorage.removeItem('auth_token') }
  })

  it('keeps the edits when reading the history fails for a moment', async () => {
    mount()
    await choosePlan()
    request.mockImplementationOnce(async () => Response.json({ ok: false }, { status: 502 }))
    await click('查看历史方案')
    await new Promise(resolve => setTimeout(resolve))
    expect(host.querySelector('[data-testid="stock-prep-rule-name"]')?.getAttribute('value')).toBe('非标设备')
    await click('保存')
    await vi.waitFor(() => expect(host.textContent).toContain('订单方案 v5'))
  })

  it.each([401, 403, 404, 409])('an answer about the access or the registration (%i) before the write still discards the editor', async status => {
    mount()
    await choosePlan()
    request.mockImplementationOnce(async () => Response.json({ ok: false }, { status }))
    await click('保存')
    await vi.waitFor(() => expect(host.textContent).toContain('当前无法核实'))
    expect(host.textContent).not.toContain('订单方案 v4')
    expect(writes).toEqual([])
  })

  it('a write whose answer was lost is not offered again as if nothing had been sent', async () => {
    mount()
    await choosePlan()
    const normal = request.getMockImplementation()!
    request.mockImplementation(async (path, options) => {
      if (options?.method === 'POST') throw new TypeError('Failed to fetch')
      return normal(path, options)
    })
    await click('保存')
    await vi.waitFor(() => expect(host.textContent).toContain('保存结果未确认'))
    expect(host.textContent).not.toContain('还没有保存')
  })

  it('revalidates the sheet before saving and discards an editor whose registration changed', async () => {
    mount()
    await choosePlan()
    currentBinding = { ...registration, targetId: 'replacement-registration' }
    await click('保存')
    await vi.waitFor(() => expect(host.textContent).toContain('当前无法核实'))
    expect(host.textContent).not.toContain('订单方案 v4')
    expect(writes).toEqual([])
  })
})
