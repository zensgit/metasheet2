import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, ref, type App, type Component } from 'vue'
import { apiFetch } from '../src/utils/api'
import { createGatewayInterferenceError } from '../src/utils/networkErrors'
import StockPreparationMaterialRulesView from '../src/components/integration/stockPreparation/StockPreparationMaterialRulesView.vue'
import StockPreparationRulePlanApply from '../src/components/integration/stockPreparation/StockPreparationRulePlanApply.vue'
import StockPreparationRulePlanLibrary from '../src/components/integration/stockPreparation/StockPreparationRulePlanLibrary.vue'
import type { MaterialRulesOrigin, MaterialRulesUsageRow } from '../src/services/integration/stockPreparation/materialChangeRules'
import { defaultPlan, type DispositionPlan } from '../src/services/integration/stockPreparation/materialDisposition'
import type { RulePlanItem } from '../src/services/integration/stockPreparation/materialRulePlans'

vi.mock('../src/utils/api', async importOriginal => ({ ...await importOriginal<object>(), apiFetch: vi.fn() }))
const permissions = vi.hoisted(() => ({ codes: [] as string[] }))
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({ getAccessSnapshot: () => ({ isAdmin: false, email: '', roles: [], permissions: permissions.codes }) }),
}))

const fetch = vi.mocked(apiFetch)
const base = '/api/integration/stock-preparation'
const plansPath = base + '/material-change-rules/plans'
const usagePath = base + '/material-change-rules/usage'
const rulesPath = (no: string) => `${base}/projects/${no}/target/material-change-rules`
const applyPath = (no: string) => rulesPath(no) + '/apply-plan'
const scope = { tenantId: 'synthetic-tenant', workspaceId: 'synthetic-space' }
const id = (n: number) => `srp_00000000-0000-4000-8000-00000000000${n}`

const shared = (over: Partial<DispositionPlan> = {}): DispositionPlan => ({ ...defaultPlan('custom'), name: '检修规则', ...over })
const item = (over: Partial<RulePlanItem> = {}): RulePlanItem =>
  ({ id: id(1), version: 3, status: 'active', plan: shared(), updatedAt: '2026-01-02T03:04:05.000Z', ...over })
const origin = (over: Partial<MaterialRulesOrigin> = {}): MaterialRulesOrigin =>
  ({ planId: id(1), planVersion: 3, sheetChanged: false, planState: 'same', ...over })
const sheet = (projectNo: string, over: Partial<MaterialRulesUsageRow> = {}): MaterialRulesUsageRow => ({
  projectNo, sheetId: 'sheet-' + projectNo, targetId: 'target-' + projectNo, status: 'active', shared: false, version: 1,
  plan: { name: '标准设备', preset: 'std', adjusted: false }, copies: [], origin: null, ...over,
})

type Answer = Response | Error | Promise<Response>
const ok = (data: unknown) => Response.json({ ok: true, data })
const refuse = (status: number, code: string) => Response.json({ ok: false, error: { code, message: 'raw server detail' } }, { status })
const lost = () => new TypeError('Failed to fetch')
const listOf = (items: RulePlanItem[], set = true) => ok({ count: items.length, limit: 100, items, may: { set } })
const usageOf = (rows: MaterialRulesUsageRow[]) => ok({ count: rows.length, items: rows.map(row => ({ ...row, readable: row.plan !== null })) })
const appliedTo = (no: string, version: number, written = true, planVersion = 3) => ok({
  projectNo: no, targetId: 'target-' + no, sheetId: 'sheet-' + no, status: 'active', version, may: { set: true },
  rules: { active: shared(), saved: [shared()] }, written, replaced: false, origin: origin({ planVersion }),
})

let calls: Array<{ method: string; path: string; body?: Record<string, unknown> }>
let handlers: Record<string, () => Answer>
/** Answers in turn. The last one repeats. */
function on(method: string, path: string, ...answers: Array<() => Answer>) {
  let turn = 0
  handlers[method + ' ' + path] = () => answers[Math.min(turn++, answers.length - 1)]()
}
const posts = () => calls.filter(call => call.method === 'POST')
const countOf = (method: string, path: string) => calls.filter(call => call.method === method && call.path === path).length
function deferred() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>(done => { resolve = done })
  return { promise, resolve }
}

let app: App | undefined
let root: HTMLDivElement
let confirm: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  calls = []
  handlers = {}
  permissions.codes = ['stock-prep:admin']
  fetch.mockReset().mockImplementation(async (url, options) => {
    const path = String(url).split('?')[0]
    const method = options?.method ?? 'GET'
    expect(new URLSearchParams(String(url).split('?')[1]).get('tenantId')).toBe(scope.tenantId)
    calls.push({ method, path, ...(options?.body ? { body: JSON.parse(String(options.body)) } : {}) })
    const answer = handlers[method + ' ' + path]?.() ?? refuse(404, 'NOT_MOCKED')
    if (answer instanceof Error) throw answer
    return answer
  })
  root = document.createElement('div')
  document.body.append(root)
  confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
})
afterEach(() => {
  app?.unmount()
  app = undefined
  root.remove()
  confirm.mockRestore()
})

const all = <T extends HTMLElement = HTMLElement>(key: string, within: ParentNode = root) =>
  [...within.querySelectorAll<T>(`[data-testid="${key}"]`)]
function one<T extends HTMLElement = HTMLElement>(key: string, within: ParentNode = root): T {
  const found = all<T>(key, within)
  expect(found, key).toHaveLength(1)
  return found[0]
}
async function click(target: HTMLElement) {
  expect((target as HTMLButtonElement).disabled, target.textContent ?? '').not.toBe(true)
  target.click()
  await nextTick()
}
async function set(target: HTMLInputElement | HTMLSelectElement, value: string) {
  target.value = value
  target.dispatchEvent(new Event(target instanceof HTMLSelectElement ? 'change' : 'input'))
  await nextTick()
}
const text = (key: string) => one(key).textContent!.replace(/\s+/g, ' ').trim()
interface Exposed { confirmRuleLeave(): boolean }
function mount(component: Component, props: Record<string, unknown>) {
  const exposed = ref<Exposed>()
  app = createApp(() => h(component, { ...props, ref: exposed }))
  app.mount(root)
  return exposed
}

describe('公共方案库', () => {
  const changed = vi.fn()
  const apply = vi.fn()
  function library(over: Record<string, unknown> = {}) {
    changed.mockReset()
    apply.mockReset()
    const props = reactive({ scope, isZh: true, canEdit: true, plans: [item()], rows: [sheet('SYN-1')], onChanged: changed, onApply: apply, ...over })
    return { props, exposed: mount(StockPreparationRulePlanLibrary, props) }
  }
  const name = () => one<HTMLInputElement>('stock-prep-rule-plan-name')
  const saveButton = () => one<HTMLButtonElement>('stock-prep-material-rule-plan-save')
  // The first one: after a reload the latest version is shown below the draft, read only.
  const quantity = () => all<HTMLSelectElement>('stock-prep-rule-quantity_increase', one('stock-prep-rule-plan-editor'))[0]
  const editors = () => all('stock-prep-rule-plan-editor')
  const notice = () => text('stock-prep-rule-plan-notice')
  const editing = async () => { await click(one('stock-prep-rule-plan-edit')); await set(quantity(), 'update') }
  const edited = shared({ actions: { quantity_increase: 'update' } })

  it('shows a reader the plans and their content, and no way to change them', async () => {
    library({ canEdit: false, plans: [item(), item({ id: id(2), status: 'retired', plan: shared({ name: '旧规则' }) }), item({ id: id(3), plan: null })] })
    expect(all('stock-prep-rule-plan-builtin').map(row => row.querySelector('th')!.textContent)).toEqual(['标准设备', '非标设备', '售后备件'])
    expect(all('stock-prep-rule-plan-row').map(row => row.children[1].textContent)).toEqual(['使用中', '已停用', '使用中'])
    expect(root.textContent).toContain('此方案内容无法读取')
    for (const key of ['copy', 'edit', 'retire', 'restore', 'apply-open', 'from-sheet']) expect(all('stock-prep-rule-plan-' + key), key).toHaveLength(0)
    await click(all('stock-prep-rule-plan-row')[0].querySelector('button')!)
    expect(one<HTMLFieldSetElement>('stock-prep-rule-plan-view').disabled).toBe(true)
    expect(calls).toEqual([])
  })

  it('copies a built-in under a new name and refuses an empty, reserved or used one before sending', async () => {
    on('POST', plansPath, () => ok({ item: item({ id: id(2), version: 1, plan: shared({ name: '车间规则', actions: { quantity_increase: 'update' } }) }), written: true }))
    library()
    await click(all('stock-prep-rule-plan-copy')[1])
    await set(quantity(), 'update')
    for (const [value, message] of [['', '请输入有效的方案名称'], ['Custom Equipment', '不能使用内置方案的名称'], [' 检修规则 ', '已有同名的公共方案']]) {
      await set(name(), value)
      await click(saveButton())
      expect(notice()).toContain(message)
    }
    expect(calls).toEqual([])
    await set(name(), '车间规则')
    await click(saveButton())
    await vi.waitFor(() => expect(editors()).toHaveLength(0))
    expect(posts().map(call => call.body)).toEqual([{
      planId: null, expectedVersion: 0, status: 'active', plan: { preset: 'custom', name: '车间规则', overrides: {}, actions: { quantity_increase: 'update' } },
    }])
    expect(notice()).toContain('没有改动任何备料表')
    expect(changed).toHaveBeenCalledWith([expect.objectContaining({ id: id(2) })])
  })

  it('keeps every part of a plan it does not show as a control', async () => {
    const full = shared({ overrides: { removed: 'must', version_changed: 'warn' }, actions: { spec_changed: 'update' }, manual: { owner: 'reassign' } })
    const next = { ...full, actions: { ...full.actions, quantity_increase: 'update' as const } }
    on('POST', plansPath, () => ok({ item: item({ version: 4, plan: next }), written: true }))
    library({ plans: [item({ plan: full })] })
    await editing()
    await click(saveButton())
    await vi.waitFor(() => expect(editors()).toHaveLength(0))
    expect(posts()[0].body).toEqual({ planId: id(1), expectedVersion: 3, status: 'active', plan: next })
  })

  it('starts from a sheet by reading it, and asks for a name when the sheet uses a built-in one', async () => {
    const adjusted = { ...defaultPlan('std'), actions: { quantity_increase: 'choose' } }
    on('GET', rulesPath('SYN-1'), () => refuse(503, 'BUSY'), () => ok({ projectNo: 'SYN-1', targetId: 'target-SYN-1', sheetId: 'sheet-SYN-1',
      status: 'active', version: 1, may: { set: true }, rules: { active: adjusted, saved: [] } }))
    library()
    await set(one<HTMLSelectElement>('stock-prep-rule-plan-source'), 'SYN-1')
    await click(one('stock-prep-rule-plan-from-sheet'))
    await vi.waitFor(() => expect(notice()).toContain('暂时无法读取'))
    await click(one('stock-prep-rule-plan-from-sheet'))
    await vi.waitFor(() => expect(editors()).toHaveLength(1))
    expect(name().value).toBe('')
    expect(quantity().value).toBe('choose')
    expect(text('stock-prep-rule-plan-editor')).toContain('请起一个新名称')
    expect(posts()).toEqual([])
  })

  it('lets an unreadable plan be replaced', async () => {
    library({ plans: [item({ plan: null })] })
    expect(root.textContent).toContain('此方案内容无法读取，请编辑后保存或停用。')
    expect(all('stock-prep-rule-plan-apply-open')).toHaveLength(0)
    await click(one('stock-prep-rule-plan-edit'))
    expect(name().value).toBe('')
    expect(text('stock-prep-rule-plan-editor')).toContain('保存后替换原内容')
  })

  it('keeps the draft on a conflict and overwrites the newer version only after a reload and another save', async () => {
    const theirs = item({ version: 4, plan: shared({ name: '检修规则二' }) })
    on('POST', plansPath, () => refuse(409, 'STOCK_PREP_RULE_PLAN_CONFLICT'), () => ok({ item: item({ version: 5, plan: edited }), written: true }))
    on('GET', plansPath, () => refuse(503, 'BUSY'), () => listOf([theirs]))
    library()
    await editing()
    await click(saveButton())
    await vi.waitFor(() => expect(notice()).toContain('你的修改还在，请重新载入后再保存'))
    await click(one('stock-prep-rule-plan-reload'))
    await vi.waitFor(() => expect(notice()).toContain('暂时无法重新载入'))
    await click(one('stock-prep-rule-plan-reload'))
    await vi.waitFor(() => expect(notice()).toContain('已载入最新版本'))
    expect(name().value).toBe('检修规则')
    expect(text('stock-prep-rule-plan-editor')).toContain('检修规则二')
    expect(posts()).toHaveLength(1)
    await click(saveButton())
    await vi.waitFor(() => expect(editors()).toHaveLength(0))
    expect(posts()[1].body).toMatchObject({ expectedVersion: 4, plan: edited })
  })

  it('needs a plan retired in the meantime to be restored before its draft can be saved', async () => {
    const retired = item({ version: 4, status: 'retired' })
    on('POST', plansPath, () => refuse(409, 'STOCK_PREP_RULE_PLAN_CONFLICT'), () => ok({ item: item({ version: 5 }), written: true }))
    on('GET', plansPath, () => listOf([retired]))
    const { props } = library()
    await editing()
    await click(saveButton())
    await vi.waitFor(() => one('stock-prep-rule-plan-reload'))
    await click(one('stock-prep-rule-plan-reload'))
    await vi.waitFor(() => expect(notice()).toContain('该方案已停用，请先恢复'))
    expect(saveButton().disabled).toBe(true)
    props.plans = [retired]
    await nextTick()
    await click(one('stock-prep-rule-plan-restore'))
    await vi.waitFor(() => expect(saveButton().disabled).toBe(false))
    expect(quantity().value).toBe('update')
  })

  it.each([true, false])('keeps a stale draft behind the version a restore made (save tried first: %s)', async triedFirst => {
    // Someone else saved other content as version 4, then retired the plan as version 5.
    const theirs = shared({ actions: { quantity_increase: 'choose' } })
    const retired = item({ version: 5, status: 'retired', plan: theirs })
    const restored = item({ version: 6, plan: theirs })
    const conflict = () => refuse(409, 'STOCK_PREP_RULE_PLAN_CONFLICT')
    on('POST', plansPath, ...(triedFirst ? [conflict] : []), () => ok({ item: restored, written: true }), conflict,
      () => ok({ item: item({ version: 7, plan: edited }), written: true }))
    on('GET', plansPath, () => listOf([restored]))
    const { props } = library()
    await editing()
    if (triedFirst) {
      await click(saveButton())
      await vi.waitFor(() => one('stock-prep-rule-plan-reload'))
    }
    props.plans = [retired]
    await nextTick()
    await click(one('stock-prep-rule-plan-restore'))
    await vi.waitFor(() => expect(notice()).toContain('已恢复公共方案「检修规则」。它在你编辑期间有过改动'))
    expect(posts().at(-1)!.body).toMatchObject({ expectedVersion: 5, status: 'active', plan: null })
    await click(saveButton())
    await vi.waitFor(() => expect(notice()).toContain('方案刚被别人改过'))
    expect(posts().at(-1)!.body).toMatchObject({ expectedVersion: 3, plan: edited })
    await click(one('stock-prep-rule-plan-reload'))
    await vi.waitFor(() => expect(notice()).toContain('已载入最新版本'))
    expect(quantity().value).toBe('update')
    await click(saveButton())
    await vi.waitFor(() => expect(editors()).toHaveLength(0))
    expect(posts().at(-1)!.body).toMatchObject({ expectedVersion: 6, plan: edited })
  })

  it.each([
    ['saved', [item({ version: 4, plan: edited })], '已保存公共方案「检修规则」'],
    ['not saved', [item()], '还没有看到关闭的那次修改，服务器也可能仍在处理'],
    ['changed since', [item({ version: 5 })], '无法确认上次操作是否生效'],
  ])('still learns what became of a lost save after its editor is closed: %s', async (_outcome, items, message) => {
    on('POST', plansPath, lost)
    on('GET', plansPath, lost, lost, () => listOf(items))
    library()
    await editing()
    await click(saveButton())
    await vi.waitFor(() => expect(notice()).toContain('保存结果未知'))
    await click(one('stock-prep-rule-plan-cancel'))
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('这次修改可能已经保存'))
    expect(editors()).toHaveLength(1)
    confirm.mockReturnValue(true)
    await click(one('stock-prep-rule-plan-cancel'))
    await vi.waitFor(() => expect(countOf('GET', plansPath)).toBe(2))
    await vi.waitFor(() => expect(one('stock-prep-rule-plan-notice').querySelector('button')!.disabled).toBe(false))
    expect(editors()).toHaveLength(0)
    expect(notice()).toContain('保存结果未知')
    expect(one<HTMLButtonElement>('stock-prep-rule-plan-edit').disabled).toBe(true)
    await click(one('stock-prep-rule-plan-notice').querySelector('button')!)
    await vi.waitFor(() => expect(notice()).toContain(message))
    expect(one<HTMLButtonElement>('stock-prep-rule-plan-edit').disabled).toBe(false)
    expect(changed).toHaveBeenLastCalledWith(items)
    expect(posts()).toHaveLength(1)
  })

  it('keeps an unknown save on screen after an agreed leave, without asking or holding the page again', async () => {
    on('POST', plansPath, lost)
    on('GET', plansPath, lost)
    const { exposed } = library()
    await editing()
    await click(saveButton())
    await vi.waitFor(() => expect(notice()).toContain('保存结果未知'))
    confirm.mockReturnValue(true)
    expect(exposed.value!.confirmRuleLeave()).toBe(true)
    await nextTick()
    expect(editors()).toHaveLength(0)
    expect(notice()).toContain('保存结果未知')
    expect(exposed.value!.confirmRuleLeave()).toBe(true)
    expect(confirm).toHaveBeenCalledOnce()
  })

  it('never resends a save whose reply was lost, and reads the list to learn the outcome', async () => {
    on('POST', plansPath, lost)
    on('GET', plansPath, lost, () => listOf([item()]), () => listOf([item({ version: 4, plan: edited })]))
    library()
    await editing()
    await click(saveButton())
    await vi.waitFor(() => expect(notice()).toContain('保存结果未知'))
    expect(saveButton().disabled).toBe(true)
    await click(one('stock-prep-rule-plan-notice').querySelector('button')!)
    await vi.waitFor(() => expect(notice()).toContain('刚才核对时还没有保存，服务器也可能仍在处理'))
    expect(quantity().value).toBe('update')
    expect(posts()).toHaveLength(1)
    await click(saveButton())
    await vi.waitFor(() => expect(editors()).toHaveLength(0))
    expect(posts()).toHaveLength(2)
    expect(notice()).toContain('已保存公共方案「检修规则」')
  })

  it('says beforehand that a used name on the retry may be the lost create itself', async () => {
    on('POST', plansPath, lost, () => refuse(409, 'STOCK_PREP_RULE_PLAN_NAME_TAKEN'))
    on('GET', plansPath, () => listOf([item()]))
    library()
    await click(all('stock-prep-rule-plan-copy')[1])
    await set(name(), '车间规则')
    await click(saveButton())
    await vi.waitFor(() => expect(notice()).toContain('如果提示同名或刚被改过，请先看清单，可能就是这次的修改'))
    await click(saveButton())
    await vi.waitFor(() => expect(notice()).toContain('已有同名的公共方案'))
    expect(posts()).toHaveLength(2)
  })

  it('finds a plan whose create reply was lost, and treats another writer’s version as a conflict', async () => {
    const created = shared({ name: '车间规则' })
    on('POST', plansPath, lost)
    on('GET', plansPath, () => listOf([item(), item({ id: id(2), version: 1, plan: created })]), () => listOf([item({ version: 4 })]))
    library()
    await click(all('stock-prep-rule-plan-copy')[1])
    await set(name(), '车间规则')
    await click(saveButton())
    await vi.waitFor(() => expect(editors()).toHaveLength(0))
    await editing()
    await click(saveButton())
    await vi.waitFor(() => expect(notice()).toContain('方案刚被别人改过'))
    expect(editors()).toHaveLength(1)
    expect(posts()).toHaveLength(2)
  })

  it.each([
    [409, 'STOCK_PREP_RULE_PLAN_NAME_TAKEN', '已有同名的公共方案，请换一个名称。'],
    [409, 'STOCK_PREP_RULE_PLAN_LIMIT', '公共方案已达 100 个。'],
    [409, 'STOCK_PREP_RULE_PLAN_RETIRED', '该方案已停用，请先恢复。'],
    [400, 'STOCK_PREP_RULE_PLAN_REQUEST_INVALID', '方案内容无效，未保存。'],
    [404, 'NOT_FOUND', '服务器还没有升级，公共方案暂不可用。'],
    [501, 'STOCK_PREP_RULE_PLAN_UNAVAILABLE', '服务器还没有升级，公共方案暂不可用。'],
    [404, 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED', '服务器没有开启项目备料表'],
  ])('explains %i %s and keeps the draft', async (status, code, message) => {
    on('POST', plansPath, () => refuse(status, code))
    library()
    await editing()
    await click(saveButton())
    await vi.waitFor(() => expect(notice()).toContain(message))
    expect(quantity().value).toBe('update')
    expect(countOf('GET', plansPath)).toBe(0)
  })

  it('retires and restores by version, and says why a restore cannot take its old name', async () => {
    on('POST', plansPath, () => ok({ item: item({ version: 4, status: 'retired' }), written: true }), () => refuse(409, 'STOCK_PREP_RULE_PLAN_NAME_TAKEN'))
    library({ plans: [item(), item({ id: id(2), version: 7, status: 'retired' })] })
    await click(one('stock-prep-rule-plan-retire'))
    await vi.waitFor(() => expect(notice()).toContain('已停用公共方案「检修规则」'))
    await click(one('stock-prep-rule-plan-restore'))
    await vi.waitFor(() => expect(notice()).toContain('暂时不能恢复'))
    expect(posts().map(call => call.body)).toEqual([
      { planId: id(1), expectedVersion: 3, status: 'retired', plan: null },
      { planId: id(2), expectedVersion: 7, status: 'active', plan: null },
    ])
  })

  it('asks before a draft is dropped, and holds the page while a save is under way', async () => {
    const reply = deferred()
    on('POST', plansPath, () => reply.promise)
    const { props, exposed } = library()
    await click(one('stock-prep-rule-plan-edit'))
    expect(exposed.value!.confirmRuleLeave()).toBe(true)
    await nextTick()
    await editing()
    await click(one('stock-prep-rule-plan-cancel'))
    await click(all('stock-prep-rule-plan-copy')[0])
    expect(exposed.value!.confirmRuleLeave()).toBe(false)
    expect(confirm).toHaveBeenCalledTimes(3)
    props.plans = [item({ version: 9 })]
    props.canEdit = false
    await nextTick()
    expect(quantity().value).toBe('update')
    expect(saveButton().disabled).toBe(true)
    props.canEdit = true
    await nextTick()
    confirm.mockReturnValue(true)
    await click(saveButton())
    expect(exposed.value!.confirmRuleLeave()).toBe(false)
    expect(confirm).toHaveBeenCalledTimes(3)
    reply.resolve(refuse(409, 'STOCK_PREP_RULE_PLAN_CONFLICT'))
    await vi.waitFor(() => expect(notice()).toContain('方案刚被别人改过'))
    expect(exposed.value!.confirmRuleLeave()).toBe(true)
    await nextTick()
    expect(editors()).toHaveLength(0)
  })
})

describe('应用到备料表', () => {
  const done = vi.fn()
  function panel(rows: MaterialRulesUsageRow[], over: Record<string, unknown> = {}) {
    done.mockReset()
    const props = reactive({ scope, isZh: true, canEdit: true, plan: item(), rows, onDone: done,
      lockedReason: (row: MaterialRulesUsageRow) => row.shared ? '多个项目登记了同一张表' : '', ...over })
    return { props, exposed: mount(StockPreparationRulePlanApply, props) }
  }
  const row = (no: string) => all('stock-prep-rule-plan-apply-row').find(entry => entry.querySelector('th')!.textContent!.trim() === no)!
  const box = (no: string) => row(no).querySelector<HTMLInputElement>('th input')!
  const outcome = (no: string) => all('stock-prep-rule-plan-apply-result', row(no))[0]?.textContent
  const override = (no: string) => all<HTMLInputElement>('stock-prep-rule-plan-apply-override', row(no))[0]
  const summary = () => text('stock-prep-rule-plan-apply-summary')
  async function run(...nos: string[]) {
    for (const no of nos) await click(box(no))
    await click(one('stock-prep-rule-plan-apply-next'))
    await click(one('stock-prep-material-rule-plan-apply'))
    await vi.waitFor(() => one('stock-prep-rule-plan-apply-summary'))
  }

  it('sends nothing before the confirmation, then one sheet at a time with the versions on screen', async () => {
    const first = deferred()
    on('POST', applyPath('SYN-1'), () => first.promise)
    on('POST', applyPath('SYN-2'), () => appliedTo('SYN-2', 4, false))
    const { exposed } = panel([sheet('SYN-1'), sheet('SYN-2', { version: 4 }), sheet('SYN-3')])
    expect(one<HTMLButtonElement>('stock-prep-rule-plan-apply-next').disabled).toBe(true)
    await click(box('SYN-1'))
    await click(box('SYN-2'))
    await click(one('stock-prep-rule-plan-apply-next'))
    expect(text('stock-prep-rule-plan-apply-confirm')).toContain('将把「检修规则」复制到 2 张备料表。已接收批次不受影响；这些表上未完成的变更预览需要重新载入。')
    expect(calls).toEqual([])
    await click(one('stock-prep-material-rule-plan-apply'))
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    expect(outcome('SYN-2')).toBe('未发送')
    expect(exposed.value!.confirmRuleLeave()).toBe(false)
    expect(one<HTMLButtonElement>('stock-prep-rule-plan-apply-close').disabled).toBe(true)
    first.resolve(appliedTo('SYN-1', 2))
    await vi.waitFor(() => expect(summary()).toBe('已应用 2 张，未应用 0 张，未知 0 张'))
    expect(calls.map(call => call.body)).toEqual([
      { expectedTargetId: 'target-SYN-1', expectedVersion: 1, planId: id(1), expectedPlanVersion: 3, replaceExisting: false },
      { expectedTargetId: 'target-SYN-2', expectedVersion: 4, planId: id(1), expectedPlanVersion: 3, replaceExisting: false },
    ])
    expect([outcome('SYN-1'), outcome('SYN-2'), outcome('SYN-3')]).toEqual(['已应用', '已是该方案', undefined])
    expect(box('SYN-1').disabled).toBe(true)
    expect(done).toHaveBeenCalledOnce()
    expect(exposed.value!.confirmRuleLeave()).toBe(true)
  })

  it('goes on after a refusal that concerns one sheet, and overwrites only where that was ticked', async () => {
    const codes = ['SHEET_CHANGED', 'SHEET_NAME_CLASH', 'SHEET_BUILTIN_CLASH', 'SHEET_FULL'].map(code => 'STOCK_PREP_RULE_PLAN_' + code)
      .concat('STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT', 'STOCK_PREPARATION_PROJECT_ARCHIVED', 'STOCK_PREPARATION_PROJECT_ABSENT')
    const nos = codes.map((_code, index) => 'SYN-' + index)
    codes.forEach((code, index) => on('POST', applyPath(nos[index]), () => refuse(409, code), () => appliedTo(nos[index], 2)))
    panel(nos.map(no => sheet(no)))
    await run(...nos)
    expect(posts()).toHaveLength(7)
    expect(summary()).toBe('已应用 0 张，未应用 7 张，未知 0 张')
    expect(nos.map(outcome)).toEqual(['本表有自己的修改', '本表已有同名但内容不同的方案', '本表有一个改过名的内置方案', '本表已有 20 个副本',
      '本表规则刚被别人改过', '该表已归档', '该项目已不存在'].map(reason => expect.stringContaining('未应用：' + reason)))
    expect(nos.map(no => override(no)?.checked)).toEqual([false, false, ...Array(5).fill(undefined)])
    expect(box('SYN-0').disabled).toBe(true)
    await click(override('SYN-0'))
    await click(box('SYN-0'))
    await click(one('stock-prep-rule-plan-apply-next'))
    expect(text('stock-prep-rule-plan-apply-confirm')).toContain('会覆盖这些表自己的修改：SYN-0')
    await click(one('stock-prep-material-rule-plan-apply'))
    await vi.waitFor(() => expect(outcome('SYN-0')).toBe('已应用'))
    expect(posts().slice(7).map(call => [call.path, call.body!.replaceExisting])).toEqual([[applyPath('SYN-0'), true]])
  })

  it('moves the focus with the confirmation instead of dropping it', async () => {
    on('POST', applyPath('SYN-1'), () => refuse(409, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT'))
    panel([sheet('SYN-1')])
    const next = () => one('stock-prep-rule-plan-apply-next')
    await click(box('SYN-1'))
    next().focus()
    await click(next())
    const confirmation = one('stock-prep-rule-plan-apply-confirm')
    await vi.waitFor(() => expect(document.activeElement).toBe(confirmation))
    expect(confirmation.getAttribute('role')).toBe('group')
    const described = confirmation.getAttribute('aria-describedby')!.split(' ').map(key => document.getElementById(key)?.textContent ?? '')
    expect(described.join()).toContain('复制到 1 张备料表')
    await click(one('stock-prep-rule-plan-apply-back'))
    await vi.waitFor(() => expect(document.activeElement).toBe(next()))
    await click(next())
    one('stock-prep-material-rule-plan-apply').focus()
    await click(one('stock-prep-material-rule-plan-apply'))
    expect(document.activeElement).toBe(root.querySelector('h3'))
    await vi.waitFor(() => one('stock-prep-rule-plan-apply-retry'))
    expect(document.activeElement).toBe(root.querySelector('h3'))
    // 返回 leads back to the button that opened the confirmation.
    await click(one('stock-prep-rule-plan-apply-retry'))
    await click(one('stock-prep-rule-plan-apply-back'))
    await vi.waitFor(() => expect(document.activeElement).toBe(one('stock-prep-rule-plan-apply-retry')))
  })

  it('locks a confirmation once the user may no longer apply', async () => {
    const { props } = panel([sheet('SYN-1')])
    await click(box('SYN-1'))
    await click(one('stock-prep-rule-plan-apply-next'))
    props.canEdit = false
    await nextTick()
    expect(one<HTMLButtonElement>('stock-prep-material-rule-plan-apply').disabled).toBe(true)
    expect(root.textContent).toContain('你现在不能应用公共方案')
    expect(calls).toEqual([])
  })

  it.each([
    ['the sheet', { rows: [sheet('SYN-1', { version: 2 })] }],
    ['the shared plan', { plan: item({ version: 4 }) }],
  ])('drops the agreement to overwrite once %s has changed again', async (_what, change) => {
    on('POST', applyPath('SYN-1'), () => refuse(409, 'STOCK_PREP_RULE_PLAN_SHEET_CHANGED'))
    const { props } = panel([sheet('SYN-1')])
    await run('SYN-1')
    await click(override('SYN-1'))
    expect(all('stock-prep-rule-plan-apply-retry')).toHaveLength(1)
    Object.assign(props, change)
    await nextTick()
    expect(override('SYN-1').checked).toBe(false)
    expect(all('stock-prep-rule-plan-apply-retry')).toHaveLength(0)
  })

  it('carries neither a result nor an agreement over to a project registered again at the same version', async () => {
    on('POST', applyPath('SYN-1'), () => refuse(409, 'STOCK_PREP_RULE_PLAN_SHEET_CHANGED'))
    on('POST', applyPath('SYN-2'), () => appliedTo('SYN-2', 2))
    const { props } = panel([sheet('SYN-1'), sheet('SYN-2')])
    await run('SYN-1', 'SYN-2')
    await click(override('SYN-1'))
    props.rows = [sheet('SYN-1', { targetId: 'target-new-1' }), sheet('SYN-2', { targetId: 'target-new-2' })]
    await nextTick()
    expect([outcome('SYN-1'), outcome('SYN-2'), override('SYN-1')]).toEqual([undefined, undefined, undefined])
    expect(all('stock-prep-rule-plan-apply-retry')).toHaveLength(0)
    expect(all('stock-prep-rule-plan-apply-summary')).toHaveLength(0)
    await run('SYN-1')
    expect(posts().at(-1)!.body).toMatchObject({ expectedTargetId: 'target-new-1', replaceExisting: false })
  })

  it('checks only unknown results belonging to the same registration, even with a search active', async () => {
    on('POST', applyPath('SYN-1'), lost)
    on('POST', applyPath('SYN-2'), lost)
    on('POST', applyPath('SYN-3'), () => appliedTo('SYN-3', 2))
    const rebuilt = sheet('SYN-1', { targetId: 'target-new-1' })
    on('GET', usagePath, lost, () => usageOf([rebuilt, sheet('SYN-2', { version: 2, origin: origin() }), sheet('SYN-3')]))
    const { props } = panel([sheet('SYN-1'), sheet('SYN-2'), sheet('SYN-3')])
    await run('SYN-1', 'SYN-2', 'SYN-3')
    props.rows = [rebuilt, sheet('SYN-2'), sheet('SYN-3')]
    await set(one<HTMLInputElement>('stock-prep-rule-plan-apply-search'), 'SYN-1')
    expect(summary()).toContain('已应用 1 张，未应用 0 张，未知 1 张')
    await click(one('stock-prep-rule-plan-apply-check'))
    await vi.waitFor(() => expect(summary()).toBe('已应用 2 张，未应用 0 张，未知 0 张'))
    expect(outcome('SYN-1')).toBeUndefined()
    expect(posts()).toHaveLength(3)
  })

  it('does not offer or run another check for the previous sheet after a rebuild', async () => {
    on('POST', applyPath('SYN-1'), lost)
    on('POST', applyPath('SYN-2'), () => appliedTo('SYN-2', 2))
    on('GET', usagePath, lost)
    const { props } = panel([sheet('SYN-1'), sheet('SYN-2')])
    await run('SYN-1')
    props.rows = [sheet('SYN-1', { targetId: 'target-new-1' }), sheet('SYN-2')]
    await nextTick()
    expect(all('stock-prep-rule-plan-apply-check')).toHaveLength(0)
    await run('SYN-2')
    expect(summary()).toBe('已应用 1 张，未应用 0 张，未知 0 张')
    expect(countOf('GET', usagePath)).toBe(1)
  })

  it('counts sheets holding an earlier version of the plan apart', async () => {
    on('POST', applyPath('SYN-1'), () => appliedTo('SYN-1', 2))
    on('POST', applyPath('SYN-2'), () => appliedTo('SYN-2', 2, true, 4))
    const { props } = panel([sheet('SYN-1'), sheet('SYN-2')])
    await run('SYN-1')
    props.plan = item({ version: 4 })
    await nextTick()
    expect(summary()).toBe('已应用 0 张，未应用 0 张，未知 0 张；另有 1 张是较早版本')
    expect(outcome('SYN-1')).toBe('已应用（较早版本）')
    expect(box('SYN-1').disabled).toBe(false)
    await run('SYN-2')
    expect(summary()).toBe('已应用 1 张，未应用 0 张，未知 0 张；另有 1 张是较早版本')
  })

  it.each([
    [401, 'UNAUTHORIZED', '登录已失效'],
    [403, 'FORBIDDEN', '没有权限'],
    [404, 'NOT_FOUND', '服务器还没有升级'],
    [501, 'STOCK_PREP_RULE_PLAN_UNAVAILABLE', '服务器还没有升级'],
    [409, 'STOCK_PREP_RULE_PLAN_CONFLICT', '公共方案刚被别人改过'],
    [409, 'STOCK_PREP_RULE_PLAN_ABSENT', '该公共方案已不存在'],
    [409, 'STOCK_PREP_RULE_PLAN_RETIRED', '该公共方案已停用'],
  ])('stops at %i %s and leaves the rest unsent, to be retried by hand', async (status, code, message) => {
    on('POST', applyPath('SYN-1'), () => appliedTo('SYN-1', 2))
    on('POST', applyPath('SYN-2'), () => refuse(status, code))
    panel(['SYN-1', 'SYN-2', 'SYN-3'].map(no => sheet(no)))
    await run('SYN-1', 'SYN-2', 'SYN-3')
    expect(posts()).toHaveLength(2)
    expect(outcome('SYN-2')).toContain(message)
    expect(outcome('SYN-3')).toBe('未发送')
    expect(root.querySelector('[role="alert"]')!.textContent).toContain(message)
    expect(summary()).toBe('已应用 1 张，未应用 2 张，未知 0 张')
    await click(one('stock-prep-rule-plan-apply-retry'))
    expect(text('stock-prep-rule-plan-apply-confirm')).toContain('SYN-2、SYN-3')
    expect(posts()).toHaveLength(2)
  })

  it('reads the list once after lost replies, and never resends by itself', async () => {
    const nos = ['SYN-1', 'SYN-2', 'SYN-3', 'SYN-4']
    on('POST', applyPath('SYN-1'), lost)
    on('POST', applyPath('SYN-2'), () => refuse(500, 'STOCK_PREP_RULE_PLAN_CORRUPT'))
    on('POST', applyPath('SYN-3'), lost)
    on('POST', applyPath('SYN-4'), () => ok({ written: true }))
    on('GET', usagePath, () => usageOf([
      sheet('SYN-1', { version: 2, origin: origin() }), sheet('SYN-2'), sheet('SYN-3', { version: 2 }),
      sheet('SYN-4', { version: 3, origin: origin({ sheetChanged: true }) }),
    ]))
    panel(nos.map(no => sheet(no)))
    await run(...nos)
    await vi.waitFor(() => expect(outcome('SYN-1')).toBe('已应用（已核对）'))
    expect(nos.slice(1).map(outcome)).toEqual(['核对时未写入，可重试', '结果未知：请打开该表核对', '结果未知：请打开该表核对'])
    expect(summary()).toBe('已应用 1 张，未应用 1 张，未知 2 张')
    expect(posts()).toHaveLength(4)
    expect(countOf('GET', usagePath)).toBe(1)
    expect(box('SYN-3').disabled).toBe(true)
    await click(one('stock-prep-rule-plan-apply-retry'))
    expect(text('stock-prep-rule-plan-apply-confirm')).toContain('复制到 1 张备料表')
    expect(posts()).toHaveLength(4)
  })

  it('keeps an unverified result unknown until the user checks again', async () => {
    on('POST', applyPath('SYN-1'), lost)
    on('GET', usagePath, lost, () => usageOf([sheet('SYN-1', { version: 2, origin: origin() })]))
    panel([sheet('SYN-1')])
    await run('SYN-1')
    expect(outcome('SYN-1')).toBe('结果未知')
    expect(box('SYN-1').disabled).toBe(true)
    expect(all('stock-prep-rule-plan-apply-retry')).toHaveLength(0)
    one('stock-prep-rule-plan-apply-check').focus()
    await click(one('stock-prep-rule-plan-apply-check'))
    expect(document.activeElement).toBe(root.querySelector('h3'))
    await vi.waitFor(() => expect(outcome('SYN-1')).toBe('已应用（已核对）'))
    expect(posts()).toHaveLength(1)
  })

  it('offers only sheets that can be changed, and nothing for a plan that is no longer active', async () => {
    const { props } = panel([sheet('SYN-1'), sheet('SYN-2', { shared: true }), sheet('SYN-3', { targetId: null }), sheet('SYN-4', { version: null, plan: null })])
    expect(['SYN-1', 'SYN-2', 'SYN-3', 'SYN-4'].map(no => box(no).disabled)).toEqual([false, true, true, true])
    expect(row('SYN-2').textContent).toContain('多个项目登记了同一张表')
    expect(row('SYN-3').textContent).toContain('缺少登记信息')
    await click(one('stock-prep-rule-plan-apply-all'))
    expect(text('stock-prep-rule-plan-apply-next')).toBe('应用到选中的 1 张')
    props.plan = item({ version: 4, status: 'retired' })
    await nextTick()
    expect(one<HTMLButtonElement>('stock-prep-rule-plan-apply-next').disabled).toBe(true)
    expect(root.textContent).toContain('已停用或无法读取，不能应用')
  })
})

describe('物料变更规则 page', () => {
  const select = vi.fn()
  function page(isZh = true) {
    select.mockReset()
    return mount(StockPreparationMaterialRulesView, { scope, projectNo: '', isZh, onSelectProjectNo: select })
  }
  const rows = () => all('stock-prep-material-rules-row')
  const loaded = () => vi.waitFor(() => { one('stock-prep-material-rule-plans'); expect(rows().length).toBeGreaterThan(0) })
  async function edit() {
    await click(one('stock-prep-rule-plan-edit'))
    await set(one<HTMLInputElement>('stock-prep-rule-plan-name'), '改过的名称')
  }

  it('says the rules apply only where batched pulls are on', async () => {
    on('GET', plansPath, () => listOf([]))
    on('GET', usagePath, () => usageOf([]))
    page()
    expect(text('stock-prep-material-rules-batch-note')).toBe(
      '这些规则只在开启了分批拉取的项目里使用。没开启的项目也可以先保存规则，但拉取后不会按规则逐项核对。')
    app?.unmount()
    page(false)
    expect(text('stock-prep-material-rules-batch-note')).toBe(
      'These rules are used only on projects with batched pulls turned on. You can already save rules for the others, but their pulls are not checked item by item against them.')
  })

  it('says where each sheet stands against its shared plan', async () => {
    const states: Array<[MaterialRulesOrigin | null, string]> = [
      [null, '本表自有方案'],
      [origin(), '与公共方案一致'],
      [origin({ planState: 'updated' }), '公共方案已更新，本表仍是应用时的版本'],
      [origin({ sheetChanged: true }), '本表已改'],
      [origin({ planState: 'updated', sheetChanged: true }), '本表已改，公共方案也已更新'],
      [origin({ planState: 'retired' }), '公共方案已停用，本表规则不受影响'],
      [origin({ planState: 'retired', sheetChanged: true }), '公共方案已停用，本表规则不受影响；本表已改'],
      [origin({ planState: 'unreadable' }), '公共方案暂时无法读取'],
    ]
    on('GET', plansPath, () => listOf([item()]))
    on('GET', usagePath, () => usageOf([...states.map(([value], index) => sheet('SYN-' + index, { origin: value })), sheet('SYN-X', { plan: null, version: null })]))
    page()
    await loaded()
    expect(rows().map(row => row.children[2].textContent)).toEqual([...states.map(([, label]) => label), '未知'])
    expect(root.textContent).toContain('修改公共方案不会自动改动任何备料表，需要时再应用到选中的表。')
    expect(posts()).toEqual([])
  })

  it.each([
    [404, 'NOT_FOUND', '服务器还没有升级，公共方案暂不可用。'],
    [503, 'BUSY', '公共方案暂时无法读取，请重试。'],
  ])('keeps the sheets usable when the library answers %i, with its own retry', async (status, code, message) => {
    on('GET', plansPath, () => refuse(status, code), () => listOf([item()]))
    on('GET', usagePath, () => usageOf([sheet('SYN-1')]))
    page()
    await vi.waitFor(() => expect(text('stock-prep-rule-plans-unavailable')).toContain(message))
    await vi.waitFor(() => expect(rows()).toHaveLength(1))
    await click(one('stock-prep-rule-plans-unavailable').querySelector('button')!)
    await loaded()
    expect(all('stock-prep-rule-plans-unavailable')).toHaveLength(0)
    expect(countOf('GET', usagePath)).toBe(1)
  })

  it('keeps a library draft through failed reads of either list', async () => {
    on('GET', plansPath, () => listOf([item(), item({ id: id(2), plan: shared({ name: '车间规则' }) })]), () => refuse(503, 'BUSY'))
    on('GET', usagePath, () => refuse(503, 'BUSY'), () => usageOf([sheet('SYN-1')]), lost)
    on('POST', plansPath, () => ok({ item: item({ id: id(2), version: 4, status: 'retired', plan: shared({ name: '车间规则' }) }), written: true }))
    page()
    await vi.waitFor(() => { one('stock-prep-material-rule-plans'); one('stock-prep-material-rules-unavailable') })
    await click(all('stock-prep-rule-plan-edit')[0])
    const input = one<HTMLInputElement>('stock-prep-rule-plan-name')
    await set(input, '改过的名称')
    await click(one('stock-prep-material-rules-unavailable').querySelector('button')!)
    await vi.waitFor(() => expect(rows()).toHaveLength(1))
    await click(all('stock-prep-rule-plan-retire')[1])
    await vi.waitFor(() => { one('stock-prep-rule-plans-unavailable'); one('stock-prep-material-rules-stale') })
    expect(rows()).toHaveLength(1)
    expect(all('stock-prep-rule-plan-row')[1].children[1].textContent).toBe('已停用')
    expect(one('stock-prep-rule-plan-name')).toBe(input)
    expect(input.value).toBe('改过的名称')
  })

  it('asks about a library draft before opening a sheet or leaving, and warns before the tab closes', async () => {
    on('GET', plansPath, () => listOf([item()]))
    on('GET', usagePath, () => usageOf([sheet('SYN-1')]))
    const exposed = page()
    await loaded()
    const closing = () => { const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented }
    expect(closing()).toBe(false)
    await edit()
    expect(closing()).toBe(true)
    await click(one('stock-prep-material-rules-open'))
    expect(exposed.value!.confirmRuleLeave()).toBe(false)
    expect(select).not.toHaveBeenCalled()
    confirm.mockReturnValue(true)
    await click(one('stock-prep-material-rules-open'))
    expect(select).toHaveBeenCalledWith('SYN-1')
    expect(confirm).toHaveBeenCalledTimes(3)
    expect(closing()).toBe(false)
  })

  it('applies from the library, holds the page while a sheet is written, then refreshes both lists', async () => {
    const reply = deferred()
    on('GET', plansPath, () => listOf([item()]))
    on('GET', usagePath, () => usageOf([sheet('SYN-1'), sheet('SYN-2', { status: 'archived' })]), () => usageOf([sheet('SYN-1', { version: 2, origin: origin() })]))
    on('POST', applyPath('SYN-1'), () => reply.promise)
    const exposed = page()
    await loaded()
    await click(one('stock-prep-rule-plan-apply-open'))
    expect(text('stock-prep-rule-plan-apply-panel')).toContain('已归档，只读')
    await click(one('stock-prep-rule-plan-apply-all'))
    await click(one('stock-prep-rule-plan-apply-next'))
    expect(posts()).toEqual([])
    await click(one('stock-prep-material-rule-plan-apply'))
    await click(one('stock-prep-material-rules-open'))
    expect(exposed.value!.confirmRuleLeave()).toBe(false)
    expect(select).not.toHaveBeenCalled()
    reply.resolve(appliedTo('SYN-1', 2))
    await vi.waitFor(() => expect(rows().map(row => row.children[2].textContent)).toEqual(['与公共方案一致']))
    expect(text('stock-prep-rule-plan-apply-result')).toBe('已应用')
    expect([countOf('GET', plansPath), countOf('GET', usagePath), posts().length]).toEqual([2, 2, 1])
    expect(exposed.value!.confirmRuleLeave()).toBe(true)
    await click(one('stock-prep-rule-plan-apply-close'))
    await vi.waitFor(() => expect(document.activeElement).toBe(one('stock-prep-material-rule-plans').querySelector('h3')))
  })

  it.each(['library', 'list'])('drops everything read earlier once the server refuses the reader (%s)', async refused => {
    on('GET', plansPath, () => listOf([item()]), () => refused === 'library' ? refuse(403, 'FORBIDDEN') : listOf([item()]), () => listOf([item()]))
    on('GET', usagePath, () => usageOf([sheet('SYN-1')]), () => refused === 'list' ? refuse(403, 'FORBIDDEN') : usageOf([sheet('SYN-1')]), () => usageOf([sheet('SYN-1')]))
    on('POST', applyPath('SYN-1'), () => appliedTo('SYN-1', 2))
    page()
    await loaded()
    await click(one('stock-prep-rule-plan-apply-open'))
    await click(one('stock-prep-rule-plan-apply-all'))
    await click(one('stock-prep-rule-plan-apply-next'))
    await click(one('stock-prep-material-rule-plan-apply'))
    await vi.waitFor(() => expect(text('stock-prep-material-rules-unavailable')).toContain('没有权限'))
    expect(rows()).toHaveLength(0)
    for (const key of ['material-rule-plans', 'rule-plan-apply-panel', 'material-rules-stale']) expect(all('stock-prep-' + key), key).toHaveLength(0)
    await click(one('stock-prep-rule-plans-unavailable').querySelector('button')!)
    await click(one('stock-prep-material-rules-unavailable').querySelector('button')!)
    await loaded()
  })

  it.each([
    ['initial', 'library'], ['initial', 'list'], ['refresh', 'library'], ['refresh', 'list'],
  ])('ignores a late successful read after a refusal during %s loading of the %s', async (phase, refused) => {
    const pending = deferred()
    const plans = () => listOf([item()])
    const usage = () => usageOf([sheet('SYN-1')])
    const deny = () => refuse(403, 'FORBIDDEN')
    const later = () => pending.promise
    on('GET', plansPath, ...(phase === 'initial' ? [] : [plans]), refused === 'library' ? deny : later, plans)
    on('GET', usagePath, ...(phase === 'initial' ? [] : [usage]), refused === 'list' ? deny : later, usage)
    on('POST', applyPath('SYN-1'), () => appliedTo('SYN-1', 2))
    page()
    if (phase === 'refresh') {
      await loaded()
      await click(one('stock-prep-rule-plan-apply-open'))
      await click(one('stock-prep-rule-plan-apply-all'))
      await click(one('stock-prep-rule-plan-apply-next'))
      await click(one('stock-prep-material-rule-plan-apply'))
    }
    await vi.waitFor(() => expect(text(refused === 'library'
      ? 'stock-prep-rule-plans-unavailable' : 'stock-prep-material-rules-unavailable')).toContain('没有权限'))
    pending.resolve(refused === 'library' ? usage() : plans())
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(rows()).toHaveLength(0)
    expect(all('stock-prep-material-rule-plans')).toHaveLength(0)
    expect(all('stock-prep-rule-plan-apply-panel')).toHaveLength(0)
    await click(one('stock-prep-rule-plans-unavailable').querySelector('button')!)
    await click(one('stock-prep-material-rules-unavailable').querySelector('button')!)
    await loaded()
  })

  it.each(['lost save', 'conflict'])('distinguishes a gateway failure from lost read access after a %s', async reason => {
    const plans = () => listOf([item()])
    const gateway = () => createGatewayInterferenceError({ status: 403, reason: 'rewritten-error-page', requestId: 'web-synthetic' })
    const conflict = reason === 'conflict'
    // After a conflict the page refreshes both lists before the user reloads the editor.
    on('GET', plansPath, plans, ...(conflict ? [plans] : []), gateway, () => refuse(403, 'FORBIDDEN'))
    on('GET', usagePath, () => usageOf([sheet('SYN-1')]))
    on('POST', plansPath, conflict ? () => refuse(409, 'STOCK_PREP_RULE_PLAN_CONFLICT') : lost)
    page()
    await loaded()
    await edit()
    await click(one('stock-prep-material-rule-plan-save'))
    if (conflict) {
      await vi.waitFor(() => one('stock-prep-rule-plan-reload'))
      await click(one('stock-prep-rule-plan-reload'))
    }
    await vi.waitFor(() => expect(text('stock-prep-rule-plan-notice')).toContain(conflict ? '暂时无法重新载入' : '保存结果未知'))
    expect(one<HTMLInputElement>('stock-prep-rule-plan-name').value).toBe('改过的名称')
    expect(rows()).toHaveLength(1)
    await click(one('stock-prep-rule-plan-notice').querySelector('button')!)
    await vi.waitFor(() => expect(text('stock-prep-rule-plans-unavailable')).toContain('没有权限'))
    expect(rows()).toHaveLength(0)
    expect(all('stock-prep-material-rule-plans')).toHaveLength(0)
    expect(all('stock-prep-rule-plan-editor')).toHaveLength(0)
    expect(posts()).toHaveLength(1)
  })

  it('keeps the library and draft if only saving the shared plan was refused', async () => {
    on('GET', plansPath, () => listOf([item()]))
    on('GET', usagePath, () => usageOf([sheet('SYN-1')]))
    on('POST', plansPath, () => refuse(403, 'FORBIDDEN'))
    page()
    await loaded()
    await edit()
    await click(one('stock-prep-material-rule-plan-save'))
    await vi.waitFor(() => expect(text('stock-prep-rule-plan-notice')).toContain('没有权限'))
    expect(one<HTMLInputElement>('stock-prep-rule-plan-name').value).toBe('改过的名称')
    expect(rows()).toHaveLength(1)
    expect(countOf('GET', plansPath)).toBe(1)
  })

  it('clears both lists if the user loses read access while checking an unknown result', async () => {
    const usage = () => usageOf([sheet('SYN-1')])
    on('GET', plansPath, () => listOf([item()]))
    on('GET', usagePath, usage, lost, usage, () => refuse(403, 'FORBIDDEN'), lost)
    on('POST', applyPath('SYN-1'), lost)
    page()
    await loaded()
    await click(one('stock-prep-rule-plan-apply-open'))
    await click(one('stock-prep-rule-plan-apply-all'))
    await click(one('stock-prep-rule-plan-apply-next'))
    await click(one('stock-prep-material-rule-plan-apply'))
    await vi.waitFor(() => expect(countOf('GET', usagePath)).toBe(3))
    await click(one('stock-prep-rule-plan-apply-check'))
    await vi.waitFor(() => expect(text('stock-prep-material-rules-unavailable')).toContain('没有权限'))
    expect(rows()).toHaveLength(0)
    expect(all('stock-prep-material-rule-plans')).toHaveLength(0)
    expect(all('stock-prep-rule-plan-apply-panel')).toHaveLength(0)
    expect(countOf('GET', usagePath)).toBe(4)
    expect(posts()).toHaveLength(1)
  })

  it('turns the apply panel read only, results kept, once the server says the user may not change plans', async () => {
    on('GET', plansPath, () => listOf([item()]), () => listOf([item()], false))
    on('GET', usagePath, () => usageOf([sheet('SYN-1'), sheet('SYN-2')]))
    on('POST', applyPath('SYN-1'), () => refuse(403, 'FORBIDDEN'))
    page()
    await loaded()
    await click(one('stock-prep-rule-plan-apply-open'))
    await click(one('stock-prep-rule-plan-apply-all'))
    await click(one('stock-prep-rule-plan-apply-next'))
    await click(one('stock-prep-material-rule-plan-apply'))
    await vi.waitFor(() => expect(text('stock-prep-rule-plan-apply-panel')).toContain('你现在不能应用公共方案'))
    expect(all('stock-prep-rule-plan-apply-result').map(cell => cell.textContent)).toEqual([expect.stringContaining('没有权限'), '未发送'])
    expect(one('stock-prep-rule-plan-apply-panel').querySelector('fieldset')!.disabled).toBe(true)
    for (const key of ['retry', 'next']) expect(one<HTMLButtonElement>('stock-prep-rule-plan-apply-' + key).disabled, key).toBe(true)
    expect(posts()).toHaveLength(1)
  })

  it('reads the library again when it refuses a used name, so a name freed meanwhile can be saved', async () => {
    const renamed = item({ version: 4, plan: shared({ name: '检修规则二' }) })
    const created = item({ id: id(2), version: 1 })
    on('GET', plansPath, () => listOf([item()]), () => listOf([renamed]), () => listOf([renamed, created]))
    on('GET', usagePath, () => usageOf([sheet('SYN-1')]))
    on('POST', plansPath, () => ok({ item: created, written: true }))
    page()
    await loaded()
    await click(all('stock-prep-rule-plan-copy')[1])
    await set(one<HTMLInputElement>('stock-prep-rule-plan-name'), '检修规则')
    await click(one('stock-prep-material-rule-plan-save'))
    expect(text('stock-prep-rule-plan-notice')).toContain('已有同名的公共方案')
    expect(posts()).toEqual([])
    await vi.waitFor(() => expect(all('stock-prep-rule-plan-row')[0].textContent).toContain('检修规则二'))
    expect(one<HTMLInputElement>('stock-prep-rule-plan-name').value).toBe('检修规则')
    await click(one('stock-prep-material-rule-plan-save'))
    await vi.waitFor(() => expect(all('stock-prep-rule-plan-editor')).toHaveLength(0))
    expect(posts()).toHaveLength(1)
  })
})
