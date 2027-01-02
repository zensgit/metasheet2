import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import MetaMaterialChangeRules from '../src/multitable/components/MetaMaterialChangeRules.vue'
import type { MaterialChangeRules, MaterialRulesHistoryEntry } from '../src/services/integration/stockPreparation/materialChangeRules'
import { defaultPlan, type DispositionPlan } from '../src/services/integration/stockPreparation/materialDisposition'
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
const readable = ref(true)
const host = document.createElement('div')
let app: App
let currentBinding: StockPrepMaterialRulesBinding
let listing: { count: number; limit: number; items: StockPrepMaterialRulesBinding[] }
let maySet: boolean
let rules: MaterialChangeRules
let history: MaterialRulesHistoryEntry[]
let writes: Record<string, unknown>[]

// The multitable toolbar (not inline) mounts one per sheet, only while the sheet can be read: MultitableWorkbench.vue.
function mount(inline = true, expectedBinding?: StockPrepMaterialRulesBinding, expectedProjectNo?: string, keyed = !inline) {
  document.body.append(host)
  app = createApp({ render: () => readable.value && h(MetaMaterialChangeRules, {
    key: keyed ? sheet.value : undefined, sheetId: sheet.value, isZh: true, inline, expectedBinding, expectedProjectNo,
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
  readable.value = true
  currentBinding = { ...registration }
  listing = { count: 1, limit: 200, items: [registration] }
  maySet = true
  rules = { active: defaultPlan('std'), saved: [] }
  history = [{ version: 3, active: defaultPlan('spare') }]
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
      return success({ ...registration, history })
    }
    if (options?.method === 'POST') {
      const body = JSON.parse(String(options.body))
      writes.push(body)
      return success({ ...registration, version: 5, rules: body.rules, may: { set: maySet }, written: true })
    }
    return success({ ...currentBinding, may: { set: maySet }, rules })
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
    const activeName = '旧订单专用'
    rules.active.name = activeName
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

  describe('restoring a historical copy in settings', () => {
    const first: DispositionPlan = { ...defaultPlan('std'), name: 'A', overrides: { version_changed: 'log' } }
    const renamed = { ...first, name: 'B' }
    const later: DispositionPlan = { ...first, overrides: { version_changed: 'must' } }
    const otherCopies = Array.from({ length: 18 }, (_, i) => ({ ...first, name: `Copy ${i}` }))

    async function chooseFirst(current: DispositionPlan, extra: DispositionPlan[] = [], original = first) {
      rules = { active: renamed, saved: [renamed, current, ...extra] }
      history = [{ version: 3, active: current }, { version: 2, active: renamed }, { version: 1, active: original }]
      mount()
      await vi.waitFor(() => expect(host.textContent).toContain('订单方案 v4'))
      await click('查看历史方案')
      await vi.waitFor(() => expect(host.textContent).toContain('v1 ·'))
      await click(`v1 · ${original.name}`)
    }

    it('keeps the newer copy intact and activates the earlier settings under a free name', async () => {
      await chooseFirst(later)
      expect(host.textContent).toContain('保存后会新增一份副本「A (2)」')
      expect(writes).toHaveLength(0)
      await click('保存')
      await vi.waitFor(() => expect(host.textContent).toContain('订单方案 v5'))
      const restored = { ...first, name: 'A (2)' }
      expect(writes).toEqual([expect.objectContaining({
        expectedVersion: 4, editorVersion: 2, rules: { active: restored, saved: [renamed, later, restored] },
      })])
    })

    it('keeps a different same-name copy after a preview made an earlier plan active', async () => {
      rules = { active: first, saved: [later] }
      mount()
      await vi.waitFor(() => expect(host.textContent).toContain('保存后会新增一份副本「A (2)」'))
      await click('保存')
      const restored = { ...first, name: 'A (2)' }
      await vi.waitFor(() => expect(writes).toEqual([expect.objectContaining({
        rules: { active: restored, saved: [later, restored] },
      })]))
    })

    it('still protects the newer copy when a save that was not sent is tried again', async () => {
      await chooseFirst(later)
      request.mockImplementationOnce(async () => Response.json({ ok: false }, { status: 502 }))
      await click('保存')
      await vi.waitFor(() => expect(host.textContent).toContain('还没有保存'))
      expect(host.textContent).toContain('保存后会新增一份副本「A (2)」')
      await click('保存')
      await vi.waitFor(() => expect(host.textContent).toContain('订单方案 v5'))
      const restored = { ...first, name: 'A (2)' }
      expect(writes).toEqual([expect.objectContaining({ rules: { active: restored, saved: [renamed, later, restored] } })])
    })

    it('reuses an equivalent copy as stored even at the limit', async () => {
      const same: DispositionPlan = { ...first, name: 'a', manual: { owner: 'keep' } }
      await chooseFirst(same, otherCopies)
      expect(host.textContent).not.toContain('保存后会新增一份副本')
      await click('保存')
      await vi.waitFor(() => expect(host.textContent).toContain('订单方案 v5'))
      expect(writes).toEqual([expect.objectContaining({ rules: { active: same, saved: rules.saved } })])
    })

    it('protects the copy after editing a historical choice and skips names across presets and case', async () => {
      await chooseFirst(first, [{ ...defaultPlan('custom'), name: 'a (2)' }])
      const owner = host.querySelector<HTMLSelectElement>('[data-testid="stock-prep-rule-owner"]')!
      owner.value = 'reassign'
      owner.dispatchEvent(new Event('change'))
      await nextTick()
      expect(host.textContent).toContain('保存后会新增一份副本「A (3)」')
      await click('保存')
      await vi.waitFor(() => expect(host.textContent).toContain('订单方案 v5'))
      const restored = { ...first, name: 'A (3)', manual: { owner: 'reassign' } }
      expect(writes).toEqual([expect.objectContaining({ rules: { active: restored, saved: [...rules.saved, restored] } })])
    })

    it('blocks only the extra copy at capacity and still allows ordinary edits', async () => {
      await chooseFirst(later, otherCopies)
      expect(host.textContent).toContain('已有 20 个副本，无法新增副本')
      await click('保存')
      expect(writes).toHaveLength(0)
      await click('A')
      const input = host.querySelector<HTMLInputElement>('[data-testid="stock-prep-rule-name"]')!
      input.value = 'Edited'
      input.dispatchEvent(new Event('input'))
      await click('保存')
      await vi.waitFor(() => expect(host.textContent).toContain('订单方案 v5'))
      const edited = { ...later, name: 'Edited' }
      expect(writes).toEqual([expect.objectContaining({ editorVersion: 2, rules: { active: edited, saved: [renamed, edited, ...otherCopies] } })])
    })

    it('asks for a shorter name when the suffix would exceed 32 characters', async () => {
      const name = 'A'.repeat(32)
      await chooseFirst({ ...later, name }, [], { ...first, name })
      expect(host.textContent).toContain('新副本的名称会超过 32 个字符')
      await click('保存')
      expect(writes).toHaveLength(0)
      await click('另存为')
      const input = host.querySelector<HTMLInputElement>('[data-testid="stock-prep-rule-copy-name"]')!
      input.value = 'Short'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await nextTick()
      await click('确认另存为')
      await vi.waitFor(() => expect(host.textContent).toContain('订单方案 v5'))
      const restored = { ...first, name: 'Short' }
      expect(writes).toEqual([expect.objectContaining({ rules: { active: restored, saved: [...rules.saved, restored] } })])
    })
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

describe('batch labels in sheet settings', () => {
  const settingsPath = '/api/integration/stock-preparation/pull-batch/settings'
  const savePath = '/api/integration/stock-preparation/projects/SYN%2FORDER-A/target/pull-batch/settings'
  type Row = Record<string, unknown>
  let rows: Row[]
  let sent: Array<{ path: string; body: Record<string, unknown> }>
  let settingsReads: number
  let answerSettings: () => Response | Promise<Response>
  let answerSave: () => Response | Promise<Response>

  const row = (over: Row = {}): Row => ({
    projectNo: 'SYN/ORDER-A', sheetId: 'sheet-a', registryStatus: 'active',
    captured: { firstPullBatchRule: 'material', labelFormat: 'ordinal_date', landing: null, placement: 'left' },
    labelLocale: 'zh-CN', historyStatus: 'born_empty',
    locks: { firstPullBatchRule: false, labelFormat: false, landing: false, placement: true },
    lockedAt: null, version: 2, may: { set: true }, ...over,
  })
  const settings = (sheets: Row[]) => {
    const builtIn = { firstPullBatchRule: 'material', labelFormat: 'ordinal_date', landing: 'promote_prep_fill', placement: 'left' }
    return success({
      vocabulary: {
        firstPullBatchRule: ['material', 'predecessor_suffix'], labelFormat: ['ordinal_date', 'ordinal'],
        landing: ['promote_prep_fill', 'keep_current'], placement: ['left', 'right'],
      },
      builtIn, tenant: { settings: builtIn, source: 'built_in', version: 0 },
      fixedFacts: { pullBatchMeaning: 'created', formalExport: 'excluded', trashedRowsAreEvidence: false, firstPullBatchColumn: 'shown' },
      locks: { firstPullBatchRule: 'hasStamped', labelFormat: 'hasStamped', landing: 'landingApplied', placement: 'placementApplied' },
      sheetKeys: ['firstPullBatchRule', 'labelFormat'],
      help: { firstPullBatchRule: {
        material: { 'zh-CN': '合成说明：按物料', en: 'Synthetic help: material' },
        predecessor_suffix: { 'zh-CN': '合成说明：按位置', en: 'Synthetic help: position' },
      } },
      sheets, unregisteredLedgerRowCount: 0,
    })
  }
  const refusal = (status: number, code: string, details?: unknown) => Response.json({ ok: false, error: { code, details } }, { status })
  const find = (id: string) => document.querySelector<HTMLElement>('[data-testid="' + id + '"]')
  const settle = () => new Promise(resolve => setTimeout(resolve, 20))

  beforeEach(() => {
    localStorage.setItem('user_permissions', JSON.stringify(['stock-prep:admin']))
    rows = [row({ projectNo: 'SYN/ORDER-B', sheetId: 'sheet-b', version: 7 }), row()]
    sent = []
    settingsReads = 0
    answerSettings = () => settings(rows)
    answerSave = () => success({ sheet: row({ version: 3 }), written: true })
    const rest = request.getMockImplementation()!
    request.mockImplementation(async (path, options) => {
      const [endpoint, query] = path.split('?')
      if (endpoint === settingsPath && options?.method === undefined) {
        settingsReads += 1
        expect(new URLSearchParams(query).get('tenantId')).toBe('synthetic-tenant')
        return answerSettings()
      }
      if (endpoint.endsWith('/target/pull-batch/settings')) {
        sent.push({ path, body: JSON.parse(String(options?.body)) })
        return answerSave()
      }
      return rest(path, options)
    })
  })
  afterEach(() => {
    localStorage.removeItem('user_permissions')
    localStorage.removeItem('auth_token')
    localStorage.removeItem('tenantId')
  })

  async function openMenu(keyed = true) {
    mount(false, undefined, undefined, keyed)
    await nextTick()
    host.querySelector('summary')!.click()
  }
  async function openDialog(keyed = true) {
    await openMenu(keyed)
    await vi.waitFor(() => expect(find('pull-batch-sheet-open')).not.toBeNull())
    find('pull-batch-sheet-open')!.click()
    await vi.waitFor(() => expect(find('pull-batch-sheet-settings')).not.toBeNull())
  }
  async function chooseByPosition(projectNo = 'SYN/ORDER-A') {
    find('stock-prep-project-pull-batch-settings-set')!.click()
    await nextTick()
    document.querySelector<HTMLInputElement>('[data-testid="stock-prep-pull-batch-settings-sheet-option"][data-value="predecessor_suffix"] input')!
      .dispatchEvent(new Event('change'))
    const input = find('stock-prep-pull-batch-settings-sheet-input') as HTMLInputElement
    input.value = projectNo
    input.dispatchEvent(new Event('input'))
    await nextTick()
  }
  const saveButton = () => find('stock-prep-pull-batch-settings-sheet-save') as HTMLButtonElement
  const result = () => find('stock-prep-pull-batch-settings-sheet-result')
  /** Presses 保存 and holds the check it makes before writing. */
  async function saveUntilChecking() {
    await chooseByPosition()
    let checked!: (response: Response) => void
    const reads = settingsReads
    const answerAfter = answerSettings
    answerSettings = () => new Promise(resolve => { checked = resolve })
    saveButton().click()
    await vi.waitFor(() => expect(settingsReads).toBe(reads + 1))
    answerSettings = answerAfter
    expect(sent).toEqual([])
    return () => { checked(settings(rows)); return settle() }
  }
  const otherTabSignsIn = (token: string) => {
    localStorage.setItem('auth_token', token)
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
  }

  it('asks only when the menu opens, and shows this sheet: read-only position and default view, the help the server sent', async () => {
    mount(false)
    await settle()
    expect(settingsReads).toBe(0)
    host.querySelector('summary')!.click()
    await vi.waitFor(() => expect(find('pull-batch-sheet-open')?.textContent).toBe('批次标识'))
    expect(settingsReads).toBe(1)
    find('pull-batch-sheet-open')!.click()
    await vi.waitFor(() => expect(find('pull-batch-sheet-settings')).not.toBeNull())
    const dialog = find('pull-batch-sheet-settings')!
    expect(host.querySelector('details')!.open).toBe(false)
    expect(dialog.textContent).toContain('项目 SYN/ORDER-A')
    expect(dialog.textContent).not.toContain('SYN/ORDER-B')
    expect(find('stock-prep-pull-batch-settings-sheet-landing')!.textContent).toBe('尚未应用(安装时按默认值)')
    expect(find('stock-prep-pull-batch-settings-sheet-placement')!.textContent).toBe('最左 · 已应用,已锁定')
    expect(find('stock-prep-pull-batch-settings-sheet-rule-help')!.textContent).toBe('合成说明：按物料')
    find('stock-prep-project-pull-batch-settings-set')!.click()
    await nextTick()
    const options = [...dialog.querySelectorAll<HTMLElement>('[data-testid="stock-prep-pull-batch-settings-sheet-option"]')]
    expect([...new Set(options.map(el => el.dataset.key))]).toEqual(['firstPullBatchRule', 'labelFormat'])
    expect([...dialog.querySelectorAll('[data-testid="stock-prep-pull-batch-settings-sheet-rule-help"]')].map(el => el.textContent))
      .toEqual(['合成说明：按物料', '合成说明：按位置'])
  })

  it('sends one edit for this project after its number is typed, then reads the new state', async () => {
    await openDialog()
    await chooseByPosition('SYN/ORDER')
    expect(saveButton().disabled).toBe(true)
    await click('取消')
    await chooseByPosition()
    expect(saveButton().disabled).toBe(false)
    rows = [row({ version: 3, captured: { firstPullBatchRule: 'predecessor_suffix', labelFormat: 'ordinal_date', landing: null, placement: 'left' } })]
    saveButton().click()
    await vi.waitFor(() => expect(find('stock-prep-pull-batch-settings-sheet-rule')!.textContent).toBe('按位置'))
    expect(result()!.dataset.result).toBe('saved')
    expect(sent).toEqual([{ path: savePath, body: { confirmProjectNo: 'SYN/ORDER-A', expectedVersion: 2, firstPullBatchRule: 'predecessor_suffix' } }])
    await click('关闭')
    expect(find('pull-batch-sheet-settings')).toBeNull()
    await vi.waitFor(() => expect(document.activeElement).toBe(host.querySelector('summary')))
  })

  it.each([
    [409, 'STOCK_PREP_PULL_BATCH_SETTINGS_VERSION_CONFLICT', 'conflict', '设置刚被别人改过'],
    [409, 'STOCK_PREP_PULL_BATCH_CONFIG_LOCKED', 'locked', '已锁定,不能再改'],
    [503, 'STOCK_PREP_PULL_BATCH_STORE_FAILED', 'refused', 'STOCK_PREP_PULL_BATCH_STORE_FAILED'],
  ])('keeps the reason of a refused save on screen, even when the sheet can no longer be read (%i %s)', async (status, code, kind, words) => {
    await openDialog()
    await chooseByPosition()
    answerSave = () => {
      answerSettings = () => refusal(403, 'FORBIDDEN')
      return refusal(status, code, { locked: ['firstPullBatchRule'] })
    }
    saveButton().click()
    await vi.waitFor(() => expect(find('pull-batch-sheet-unavailable')).not.toBeNull())
    expect(result()!.dataset.result).toBe(kind)
    expect(result()!.textContent).toContain(words)
  })

  it('a locked or archived sheet is shown with its reason and without an edit', async () => {
    rows = [row({ locks: { firstPullBatchRule: true, labelFormat: true, landing: false, placement: true }, lockedAt: '2026-11-07T10:00:00.000Z', may: { set: false } })]
    await openDialog()
    expect(find('stock-prep-pull-batch-settings-sheet-lock')!.textContent).toContain('已锁定:本表已有批次标签')
    expect(find('stock-prep-pull-batch-settings-sheet-locked-at')!.textContent).toContain('锁定于')
    expect(find('stock-prep-project-pull-batch-settings-set')).toBeNull()
    await click('关闭')
    rows = [row({ registryStatus: 'archived', may: { set: false } })]
    app.unmount()
    await openDialog()
    expect(find('stock-prep-pull-batch-settings-sheet-lock')!.textContent).toBe('已归档')
    expect(find('stock-prep-project-pull-batch-settings-set')).toBeNull()
  })

  it('asks nothing below the stock-prep admin tier', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull']))
    await openMenu()
    await vi.waitFor(() => expect(find('material-rules-open')).not.toBeNull())
    await settle()
    expect(settingsReads).toBe(0)
    expect(find('pull-batch-sheet-open')).toBeNull()
  })

  it.each([
    ['the switch is off', () => refusal(404, 'STOCK_PREP_PULL_BATCH_SETTINGS_DISABLED')],
    ['the permission is refused', () => refusal(403, 'FORBIDDEN')],
    ['this sheet is not a registered project sheet', () => settings([row({ sheetId: 'sheet-b', projectNo: 'SYN/ORDER-B' })])],
    ['the sheet is registered twice', () => settings([row(), row({ projectNo: 'SYN/ORDER-B' })])],
  ])('shows no entry when %s, and says there is nothing only when the rules are absent too', async (_label, answer) => {
    answerSettings = answer
    listing = { ...listing, items: [], count: 0 }
    await openMenu()
    await vi.waitFor(() => expect(settingsReads).toBe(1))
    await vi.waitFor(() => expect(host.querySelector('details')!.textContent).toContain('没有可用的备料设置'))
    expect(find('pull-batch-sheet-open')).toBeNull()
    expect(find('pull-batch-sheet-refused')).toBeNull()
    app.unmount()
    answerSettings = () => settings(rows)
    await openMenu()
    await vi.waitFor(() => expect(find('pull-batch-sheet-open')).not.toBeNull())
    await settle()
    expect(find('material-rules-open')).toBeNull()
    expect(host.querySelector('details')!.textContent).not.toContain('没有可用的备料设置')
  })

  it('says a failed read in the menu instead of hiding the entry', async () => {
    answerSettings = () => refusal(503, 'STOCK_PREP_PULL_BATCH_STORE_FAILED')
    await openMenu()
    await vi.waitFor(() => expect(find('pull-batch-sheet-refused')?.textContent).toContain('批次设置暂时读不出来'))
    expect(find('pull-batch-sheet-refused')!.textContent).toContain('STOCK_PREP_PULL_BATCH_STORE_FAILED')
  })

  it.each([
    ['before', true], ['after', true], ['before', false], ['after', false],
  ])('a late answer for the previous sheet does not reach the next one (%s its own answer, own mount per sheet: %s)', async (order, keyed) => {
    const answers: Array<(response: Response) => void> = []
    answerSettings = () => new Promise(resolve => { answers.push(resolve) })
    await openMenu(keyed)
    await vi.waitFor(() => expect(answers).toHaveLength(1))
    sheet.value = 'sheet-b'
    if (keyed) {
      await nextTick()
      host.querySelector('summary')!.click()
    }
    await vi.waitFor(() => expect(answers).toHaveLength(2))
    const late = () => answers[0](settings([row({ projectNo: 'SYN/OLD', sheetId: 'sheet-b' }), row()]))
    if (order === 'before') {
      late()
      await settle()
      expect(find('pull-batch-sheet-open')).toBeNull()
    }
    answers[1](settings(rows))
    await vi.waitFor(() => expect(find('pull-batch-sheet-open')).not.toBeNull())
    if (order === 'after') late()
    await settle()
    find('pull-batch-sheet-open')!.click()
    await vi.waitFor(() => expect(find('pull-batch-sheet-settings')?.textContent).toContain('项目 SYN/ORDER-B'))
  })

  it.each([
    ['another sheet is opened', true, () => { sheet.value = 'sheet-b' }],
    ['the same mount is given another sheet', false, () => { sheet.value = 'sheet-b' }],
    ['the sheet settings are removed', true, () => { readable.value = false }],
  ])('a save still checking when %s closes and is not sent', async (_label, keyed, leave) => {
    await openDialog(keyed)
    const release = await saveUntilChecking()
    leave()
    await nextTick()
    expect(find('pull-batch-sheet-settings')).toBeNull()
    await release()
    expect(sent).toEqual([])
    expect(settingsReads).toBe(2)
    expect(result()).toBeNull()
  })

  it.each([
    ['session', () => localStorage.setItem('auth_token', 'synthetic-other')],
    ['tenant', () => localStorage.setItem('tenantId', 'synthetic-other-tenant')],
  ])('a save still checking when the browser holds another %s is not sent, even before anything announces it', async (_label, replace) => {
    await openDialog()
    const release = await saveUntilChecking()
    replace()
    await release()
    expect(sent).toEqual([])
    expect(result()).toBeNull()
  })

  it('cannot be closed while a save is running', async () => {
    await openDialog()
    await chooseByPosition()
    let release!: (response: Response) => void
    answerSave = () => new Promise(resolve => { release = resolve })
    saveButton().click()
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect((find('pull-batch-sheet-close') as HTMLButtonElement).disabled).toBe(true)
    find('pull-batch-sheet-settings')!.dispatchEvent(new Event('cancel', { cancelable: true }))
    await nextTick()
    expect(find('pull-batch-sheet-settings')).not.toBeNull()
    release(success({ sheet: row({ version: 3 }), written: true }))
    await vi.waitFor(() => expect(result()?.dataset.result).toBe('saved'))
    find('pull-batch-sheet-settings')!.dispatchEvent(new Event('cancel', { cancelable: true }))
    await vi.waitFor(() => expect(find('pull-batch-sheet-settings')).toBeNull())
  })

  it('does not write once the project has another sheet', async () => {
    await openDialog()
    await chooseByPosition()
    rows = [row({ sheetId: 'sheet-new', version: 2 })]
    saveButton().click()
    await vi.waitFor(() => expect(result()?.dataset.result).toBe('conflict'))
    expect(sent).toEqual([])
  })

  it('another tab signing in as someone else drops the open edit and reads again for that session', async () => {
    await openDialog()
    await chooseByPosition()
    rows = [row({ version: 9 })]
    otherTabSignsIn('synthetic-other')
    await vi.waitFor(() => expect(settingsReads).toBe(2))
    await vi.waitFor(() => expect(find('stock-prep-project-pull-batch-settings-set')).not.toBeNull())
    expect(find('stock-prep-pull-batch-settings-sheet-form')).toBeNull()
    localStorage.setItem('user_permissions', '[]')
    otherTabSignsIn('synthetic-third')
    await vi.waitFor(() => expect(find('pull-batch-sheet-settings')).toBeNull())
    expect(settingsReads).toBe(2)
    expect(sent).toEqual([])
  })

  it('signing in as someone else in this tab drops the open edit and reads again; below the admin tier it closes', async () => {
    await openDialog()
    await chooseByPosition()
    rows = [row({ version: 9 })]
    localStorage.setItem('auth_token', 'synthetic-other')
    notifyAuthPrincipalChange()
    await vi.waitFor(() => expect(settingsReads).toBe(2))
    await vi.waitFor(() => expect(find('stock-prep-project-pull-batch-settings-set')).not.toBeNull())
    expect(find('stock-prep-pull-batch-settings-sheet-form')).toBeNull()
    localStorage.setItem('user_permissions', '[]')
    localStorage.setItem('auth_token', 'synthetic-third')
    notifyAuthPrincipalChange()
    await vi.waitFor(() => expect(find('pull-batch-sheet-settings')).toBeNull())
    expect(settingsReads).toBe(2)
    expect(sent).toEqual([])
  })

  it('an answer to a save is not painted for the session that replaced it', async () => {
    await openDialog()
    await chooseByPosition()
    let release!: (response: Response) => void
    answerSave = () => new Promise(resolve => { release = resolve })
    saveButton().click()
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    localStorage.setItem('auth_token', 'synthetic-other')
    release(success({ sheet: row({ version: 3 }), written: true }))
    await settle()
    expect(result()).toBeNull()
  })
})
