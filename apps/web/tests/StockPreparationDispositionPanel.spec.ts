import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, shallowRef, type App, type VNode } from 'vue'
import StockPreparationDispositionPanel from '../src/components/integration/stockPreparation/StockPreparationDispositionPanel.vue'
import StockPreparationOrderDisposition from '../src/components/integration/stockPreparation/StockPreparationOrderDisposition.vue'
import { createRuleDraftSession, ruleDraftKey } from '../src/components/integration/stockPreparation/materialRulesDraft'
import { StockPreparationConfirmApiError } from '../src/services/integration/stockPreparation/confirmApi'
import type { StockPreparationSnapshotDiffRow } from '../src/services/integration/stockPreparation/bomSnapshotDiff'
import { defaultPlan, type DispositionLevel, type DispositionPlan, type DispositionRow } from '../src/services/integration/stockPreparation/materialDisposition'
import { MaterialRulesHistoryChangedError, type MaterialRulesApi, type MaterialRulesHistoryEntry, type MaterialRulesState } from '../src/services/integration/stockPreparation/materialChangeRules'

type Row = DispositionRow & Pick<StockPreparationSnapshotDiffRow, 'diffId' | 'keyFingerprint'>

function row(diffType: Row['diffType'], changeTypes: Row['changeTypes'], reviewStatus: Row['reviewStatus'] = 'held'): Row {
  return { diffType, changeTypes, reviewStatus, rowCount: 1, diffId: 'hidden-row-id', keyFingerprint: 'hidden-fingerprint' }
}

const example = [
  row('unchanged', [], 'ready'),
  row('added', ['added'], 'ready'),
  row('changed', ['version_changed']),
  row('changed', ['quantity_changed', 'version_changed']),
  row('held', ['duplicate_path_key']),
]
let app: App
let host: HTMLDivElement
function mountRoot(render: () => VNode, drafts?: ReturnType<typeof createRuleDraftSession>) {
  app = createApp({ setup: () => render })
  if (drafts) app.provide(ruleDraftKey, drafts)
  host = document.createElement('div')
  document.body.append(host)
  app.mount(host)
}

interface Configuration { active: DispositionPlan; saved: DispositionPlan[] }
function mount(initialRows: Row[] = example, chinese = true, initial?: Configuration) {
  const rows = shallowRef(initialRows)
  const scopeKey = ref('hidden-project-scope')
  const isZh = ref(chinese)
  const configuration = shallowRef(initial)
  const canSave = ref(false)
  const saving = ref(false)
  const onSave = vi.fn((_value: Configuration) => undefined)
  const onPreview = vi.fn((_value: DispositionPlan) => undefined)
  mountRoot(() => h(StockPreparationDispositionPanel, {
    rows: rows.value, scopeKey: scopeKey.value, isZh: isZh.value, configuration: configuration.value,
    canSave: canSave.value, saving: saving.value, onSave, onPreview,
  }))
  return { rows, scopeKey, isZh, configuration, canSave, saving, onSave, onPreview }
}
afterEach(() => {
  app.unmount()
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function button(name: string) {
  const found = Array.from(host.querySelectorAll('button')).find(el => el.textContent?.trim() === name)
  if (!found) throw new Error(`Missing button: ${name}`)
  return found
}
async function click(name: string) {
  button(name).click()
  await flushUpdates()
}
async function namePlan(name: string) {
  const input = host.querySelector('input')!
  input.value = name
  input.dispatchEvent(new Event('input'))
  await nextTick()
}
function field(label: string) {
  const found = Array.from(host.querySelectorAll('label')).find(el => el.querySelector('span')?.textContent === label)
  if (!found) throw new Error(`Missing field: ${label}`)
  return found.querySelector('select')!
}
const count = (level: string) => Number(host.querySelector(`[data-level="${level}"] b`)?.textContent)

const planInHistory = { ...defaultPlan('custom'), name: 'Version-sensitive' }
type ReadHistory = NonNullable<MaterialRulesApi['history']>
const mockHistory = () => vi.fn<Parameters<ReadHistory>, ReturnType<ReadHistory>>()
const earlier = [{ version: 2, active: planInHistory }, { version: 1, active: defaultPlan('spare') }]
const projectState = (projectNo: string, canSave: boolean): MaterialRulesState => ({
  projectNo, targetId: projectNo + '-target', sheetId: projectNo + '-sheet', version: 3, canSave, status: 'active',
  rules: { active: defaultPlan('std'), saved: [{ ...defaultPlan('std'), name: 'Order copy' }] },
})
async function mountOrder(history?: MaterialRulesApi['history'], canSave = false, chinese = true) {
  const projectNo = ref('Order A')
  const levelFilter = ref<'all' | DispositionLevel>()
  const blocked = ref(false)
  const updateFilter = vi.fn((value: 'all' | DispositionLevel) => { levelFilter.value = value })
  const api = {
    read: vi.fn(async (key: string) => projectState(key, canSave)),
    save: vi.fn(async (state: MaterialRulesState, rules: Configuration) => ({ ...state, version: state.version + 1, rules })),
    history,
  } satisfies MaterialRulesApi
  const onPreview = vi.fn()
  mountRoot(() => h(StockPreparationOrderDisposition, {
    binding: { ...projectState(projectNo.value, canSave), status: 'active' }, rows: example, api, isZh: chinese, onPreview,
    levelFilter: levelFilter.value, blocked: blocked.value, 'onUpdate:levelFilter': updateFilter,
  }))
  await flushUpdates()
  onPreview.mockClear()
  return { projectNo, api, onPreview, levelFilter, updateFilter, blocked }
}
async function flushUpdates() {
  await new Promise<void>(resolve => setTimeout(resolve, 0))
  await nextTick()
}
function pendingHistory() {
  let resolve!: (entries: MaterialRulesHistoryEntry[]) => void
  let reject!: (error: Error) => void
  const promise = new Promise<MaterialRulesHistoryEntry[]>((ok, fail) => { resolve = ok; reject = fail })
  return { resolve, reject, promise }
}

describe('StockPreparationDispositionPanel', () => {
  it('starts compact, counts only changed entries and compares their original page numbers without exposing handles', async () => {
    const source = JSON.stringify(example)
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const storage = vi.spyOn(window.localStorage, 'setItem')
    mount()
    expect(host.querySelectorAll('button')).toHaveLength(1)
    expect(button('更多').getAttribute('aria-expanded')).toBe('false')
    expect(['must', 'warn', 'auto', 'log'].map(count)).toEqual([2, 1, 1, 0])
    await click('更多')
    expect(host.querySelectorAll('button[aria-pressed]')).toHaveLength(3)
    await click('非标设备')
    const differences = Array.from(host.querySelectorAll('.differences li'), el => el.textContent)
    expect(differences).toHaveLength(2)
    expect(differences[0]).toMatch(/第 2 行.*新增物料.*自动处理.*必须确认/s)
    expect(differences[1]).toMatch(/第 3 行.*版本变更.*原行挂起.*提示变化.*必须确认/s)
    expect(host.querySelector('.current-name')?.textContent).toBe('标准设备')
    await click('应用到本项目预览')
    expect(host.querySelector('.current-name')?.textContent).toBe('非标设备')
    expect(count('must')).toBe(4)
    expect(host.innerHTML).not.toContain('hidden-')
    expect(JSON.stringify(example)).toBe(source)
    expect(storage).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  const fieldChanges = '[data-testid="stock-prep-trial-field-changes"]'
  const rowFieldChange = '[data-testid="stock-prep-trial-row-field-change"]'

  it('identifies the one rule that changes a compound row level without applying the trial', async () => {
    const rows = [
      row('changed', ['name_changed', 'version_changed']),
      row('changed', ['version_changed']),
      row('changed', ['quantity_changed', 'version_changed']),
    ]
    const { onPreview, onSave } = mount(rows, true, { active: defaultPlan('std'), saved: [] })
    await nextTick()
    onPreview.mockClear()
    await click('更多')
    await click('改名或自定义字段')
    const version = field('版本变更')
    version.value = 'must'
    version.dispatchEvent(new Event('change'))
    await nextTick()
    const differences = host.querySelectorAll('.differences li')
    expect(differences).toHaveLength(2)
    expect(differences[0].textContent).toContain('名称变更、版本变更')
    expect(differences[0].querySelector(rowFieldChange)?.textContent?.trim()).toBe('版本变更 · 提示变化 → 必须确认')
    expect(host.querySelectorAll(rowFieldChange)).toHaveLength(1)
    expect(host.querySelector(fieldChanges)?.textContent).toContain('第 3 行')
    expect(host.innerHTML).not.toContain('hidden-')
    await click('取消试算')
    expect(host.querySelector(rowFieldChange)).toBeNull()
    expect(onPreview).not.toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()
  })

  it('shows each effective field change only for an eligible private proposal row', async () => {
    const types: Row['changeTypes'] = ['name_changed', 'version_changed']
    const rows = [
      row('changed', types), row('changed', types, 'ready'), row('held', types),
      { ...row('changed', types), rowCount: 2 }, row('changed', ['version_changed', 'parent_changed']),
      row('changed', ['version_changed', 'version_changed']), row('changed', ['version_changed', 'blank_type_changed']),
    ]
    mount(rows, false, { active: defaultPlan('std'), saved: [] })
    await click('More')
    await click('Custom equipment')
    const fields = Array.from(host.querySelectorAll(rowFieldChange), el => el.textContent?.trim())
    expect(fields).toEqual(['Name changed · Flag change → Must confirm', 'Version changed · Flag change → Must confirm'])
    expect(host.querySelector(fieldChanges)).toBeNull()
    await click('Standard equipment')
    expect(host.querySelector(rowFieldChange)).toBeNull()
  })

  it('groups field changes by type and original page number while keeping whole-row changes separate', async () => {
    const rows = [
      row('changed', ['quantity_changed', 'version_changed', 'name_changed']),
      row('unchanged', [], 'ready'),
      row('changed', ['component_code_changed', 'version_changed']),
      row('changed', ['version_changed', 'name_changed']),
    ]
    const original = JSON.stringify(rows)
    const { onPreview, onSave } = mount(rows, true, { active: defaultPlan('std'), saved: [] })
    await nextTick()
    onPreview.mockClear()
    await click('更多')
    expect(host.querySelector(fieldChanges)).toBeNull()
    await click('非标设备')
    const groups = Array.from(host.querySelectorAll(fieldChanges + ' li'), el => el.textContent ?? '')
    expect(groups).toHaveLength(2)
    expect(groups.find(group => group.includes('版本变更'))).toContain('第 1、3 行')
    expect(groups.find(group => group.includes('名称变更'))).toContain('第 1 行')
    for (const group of groups) expect(group).toMatch(/提示变化\s*→\s*必须确认/)
    const wholeRows = host.querySelectorAll('.differences li')
    expect(wholeRows).toHaveLength(1)
    expect(wholeRows[0].textContent).toMatch(/第 4 行.*原行挂起/s)
    await click('取消试算')
    expect(count('must')).toBe(2)
    expect(host.querySelector('.current-name')?.textContent).toBe('标准设备')
    await click('更多')
    expect(host.querySelector(fieldChanges)).toBeNull()
    expect(onPreview).not.toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()
    expect(JSON.stringify(rows)).toBe(original)
  })

  it('lets the reviewer inspect ten affected materials together without renumbering around a held item', async () => {
    const rows = Array.from({ length: 10 }, () => row('changed', ['quantity_changed', 'version_changed']))
    rows.splice(4, 0, row('held', ['duplicate_path_key']))
    const { onPreview, onSave } = mount(rows, true, { active: defaultPlan('std'), saved: [] })
    await nextTick()
    onPreview.mockClear()
    await click('更多')
    await click('非标设备')
    expect(host.querySelectorAll(fieldChanges + ' li')).toHaveLength(1)
    const details = host.querySelector<HTMLDetailsElement>(fieldChanges + ' details')!
    expect(details.open).toBe(false)
    expect(details.querySelector('summary')?.textContent).toBe('查看 10 行')
    details.querySelector('summary')!.click()
    expect(details.open).toBe(true)
    expect(details.textContent).toContain('第 1、2、3、4、6、7、8、9、10、11 行')
    expect(host.innerHTML).not.toContain('hidden-')
    await click('标准设备')
    expect(host.querySelector(fieldChanges)).toBeNull()
    expect(onPreview).not.toHaveBeenCalled()
    expect(onSave).not.toHaveBeenCalled()
  })

  it('updates an English field override live and omits held, multi-source, operator-owned and unexplained records', async () => {
    const types: Row['changeTypes'] = ['quantity_changed', 'spec_changed']
    const rows = [
      row('changed', types),
      row('held', types),
      row('changed', ['material_changed', 'spec_changed']),
      { ...row('changed', types), rowCount: 2 },
      row('changed', [...types, 'blank_type_changed']),
      row('changed', [...types, 'source_fingerprint_changed']),
      row('changed', types, 'ready'),
    ]
    const original = JSON.stringify(rows)
    mount(rows, false, { active: defaultPlan('std'), saved: [] })
    await click('More')
    await click('Rename or customize fields')
    const spec = field('Specification changed')
    spec.value = 'warn'
    spec.dispatchEvent(new Event('change'))
    await nextTick()
    const groups = host.querySelectorAll(fieldChanges + ' li')
    expect(groups).toHaveLength(1)
    expect(groups[0].textContent).toContain('Specification changed')
    expect(groups[0].textContent).toMatch(/Must confirm\s*→\s*Flag change/)
    expect(groups[0].textContent).toMatch(/Rows 1, 3(?![,\d])/)
    expect(host.querySelectorAll('.differences li')).toHaveLength(0)
    expect(host.innerHTML).not.toContain('hidden-')
    spec.value = 'must'
    spec.dispatchEvent(new Event('change'))
    await nextTick()
    expect(host.querySelector(fieldChanges)).toBeNull()
    expect(JSON.stringify(rows)).toBe(original)
  })

  it('omits the order field comparison for a snapshot even when its change types match a private material', async () => {
    mount([
      row('changed', ['quantity_changed', 'version_changed']), row('changed', ['version_changed']),
      row('changed', ['name_changed', 'version_changed']),
    ])
    await click('更多')
    await click('售后备件')
    expect(host.querySelector(fieldChanges)).toBeNull()
    expect(host.querySelector(rowFieldChange)).toBeNull()
    const wholeRows = host.querySelectorAll('.differences li')
    expect(wholeRows).toHaveLength(2)
    expect(wholeRows[0].textContent).toMatch(/第 2 行.*版本变更.*提示变化.*仅记录/s)
  })

  it('keeps a revision with an unexplained aggregate fingerprint in the review count when applying spares', async () => {
    mount([row('changed', ['version_changed', 'source_fingerprint_changed']), row('changed', ['version_changed'])])
    expect(count('must')).toBe(1)
    await click('更多')
    await click('售后备件')
    expect(host.querySelectorAll('.differences li')).toHaveLength(1)
    expect(host.querySelector('.differences li')?.textContent).toContain('第 2 行')
    await click('应用到本项目预览')
    expect(count('must')).toBe(1)
    expect(count('log')).toBe(1)
  })

  it('saves an independently reusable plan, guards protected fields and discards uncommitted edits on Escape', async () => {
    mount()
    await click('更多')
    await click('售后备件')
    await click('改名或自定义字段')
    expect(field('数量变更').disabled).toBe(true)
    expect(Array.from(field('版本变更').options, option => option.value)).toEqual(['must', 'warn', 'log'])
    await click('另存为可复用方案')
    expect(host.textContent).toContain('不同的名称')
    await namePlan('追踪版本')
    const version = field('版本变更')
    version.value = 'must'
    version.dispatchEvent(new Event('change'))
    await nextTick()
    await click('另存为可复用方案')
    expect(host.querySelector('.current-name')?.textContent).toBe('标准设备')
    await click('售后备件')
    expect(host.querySelector('.differences')?.textContent).toMatch(/第 3 行.*仅记录/s)
    await click('追踪版本')
    expect(host.querySelector('.differences')?.textContent).toMatch(/第 3 行.*必须确认/s)
    await click('应用到本项目预览')
    await click('更多')
    await click('改名或自定义字段')
    await namePlan('未保存')
    host.querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(document.activeElement).toBe(button('更多'))
    expect(host.textContent).not.toContain('未保存')
    expect(host.querySelector('.current-name')?.textContent).toBe('追踪版本')
  })

  it('distinguishes a renamed plan from a built-in plan with a different base', async () => {
    mount()
    await click('更多')
    await click('改名或自定义字段')
    await namePlan('售后备件')
    await click('应用到本项目预览')
    expect(host.querySelector('.current-name')?.textContent).toBe('售后备件（基于标准设备）')
    await click('更多')
    await click('售后备件')
    expect(host.querySelector('.comparison')?.textContent).toContain('仅记录')
    await click('应用到本项目预览')
    expect(host.querySelector('.current-name')?.textContent).toBe('售后备件')
  })

  it('labels a read-only copy as temporary and drops it when the trial is cancelled', async () => {
    const { api } = await mountOrder(undefined, false, false)
    await click('More')
    await click('Rename or customize fields')
    await namePlan('Trial copy')
    await click('Save as reusable plan')
    expect(host.textContent).toContain('Temporary copies in this trial')
    expect(host.textContent).not.toContain('Saved.')
    expect(host.querySelector('.save-order')).toBeNull()
    await click('Cancel trial')
    await click('More')
    expect(host.textContent).not.toContain('Trial copy')
    expect(button('Order copy')).toBeTruthy()
    expect(api.save).not.toHaveBeenCalled()
  })

  it('cancels only new trial copies and submits only the applied copies named beside Save', async () => {
    const { api } = await mountOrder(undefined, true)
    await click('更多')
    await click('改名或自定义字段')
    await namePlan('保留副本')
    await click('另存为可复用方案')
    expect(host.textContent).toContain('本次试算暂存的副本')
    await click('应用到本项目预览')
    expect(host.querySelector('.save-order')?.textContent).toMatch(/待保存副本.*保留副本/s)
    await click('更多')
    await click('改名或自定义字段')
    await namePlan('取消副本')
    await click('另存为可复用方案')
    await click('取消试算')
    expect(host.querySelector('.save-order')?.textContent).toMatch(/待保存副本.*保留副本/s)
    expect(host.textContent).not.toContain('取消副本')
    expect(api.save).not.toHaveBeenCalled()
    await click('保存到本订单')
    const base = projectState('Order A', true)
    const kept = { ...base.rules.active, name: '保留副本' }
    expect(api.save.mock.calls).toEqual([[base, { active: kept, saved: [...base.rules.saved, kept] }]])
  })

  it('keeps Save disabled after cancelling a copy on a clean order', async () => {
    const { api } = await mountOrder(undefined, true)
    await click('更多')
    await click('改名或自定义字段')
    await namePlan('应当取消')
    await click('另存为可复用方案')
    await click('取消试算')
    expect(button('保存到本订单').disabled).toBe(true)
    await click('保存到本订单')
    await click('更多')
    expect(host.textContent).not.toContain('应当取消')
    expect(button('Order copy')).toBeTruthy()
    expect(api.save).not.toHaveBeenCalled()
  })

  it('can apply only the new copies and discard the order draft without touching stored copies', async () => {
    const { api } = await mountOrder(undefined, true, false)
    await click('More')
    for (const name of ['First copy', 'Second copy']) {
      await click('Rename or customize fields')
      await namePlan(name)
      await click('Save as reusable plan')
    }
    await click('Standard equipment')
    expect(button('Save to this order').disabled).toBe(true)
    expect(button('Use in this project preview').disabled).toBe(false)
    await click('Use in this project preview')
    const summary = host.querySelector('.save-order')!.textContent
    expect(summary).toMatch(/Copies pending save.*First copy.*Second copy/s)
    expect(summary).not.toContain('Order copy')
    expect(button('Save to this order').disabled).toBe(false)
    await click('Discard order draft')
    expect(button('Save to this order').disabled).toBe(true)
    await click('More')
    expect(host.textContent).not.toContain('First copy')
    expect(host.textContent).not.toContain('Second copy')
    expect(button('Order copy')).toBeTruthy()
    expect(api.save).not.toHaveBeenCalled()
  })

  it.each(['name', 'field', 'preset'])('clears the prior order-save confirmation on a new %s trial', async kind => {
    const { api } = await mountOrder(undefined, true)
    await click('更多')
    await click('非标设备')
    await click('应用到本项目预览')
    await click('保存到本订单')
    expect(host.textContent).toContain('已保存到本订单')
    await click('更多')
    if (kind === 'preset') {
      await click('售后备件')
    } else {
      await click('改名或自定义字段')
      if (kind === 'name') await namePlan('第二次修改')
      else {
        const version = field('版本变更')
        version.value = 'log'
        version.dispatchEvent(new Event('change'))
        await nextTick()
      }
    }
    expect(host.textContent).not.toContain('已保存到本订单')
    expect(api.save).toHaveBeenCalledOnce()
  })

  it('keeps applied and temporary copies distinct when restoring an interrupted order draft', async () => {
    const drafts = createRuleDraftSession(() => true)
    const key = ref(0)
    const base = projectState('Order A', true)
    const api = { read: vi.fn(async () => base), save: vi.fn() }
    mountRoot(() => h(StockPreparationOrderDisposition, {
      key: key.value, binding: base, rows: example, api, isZh: true,
    }), drafts)
    await flushUpdates()
    for (const name of ['已应用副本', '未应用副本']) {
      await click('更多')
      await click('改名或自定义字段')
      await namePlan(name)
      await click('另存为可复用方案')
      if (name === '已应用副本') await click('应用到本项目预览')
    }
    drafts.suspend()
    key.value++
    await flushUpdates()
    expect(host.textContent).toMatch(/本次试算暂存的副本.*未应用副本/s)
    await click('取消试算')
    expect(host.textContent).not.toContain('未应用副本')
    expect(host.querySelector('.save-order')?.textContent).toMatch(/待保存副本.*已应用副本/s)
    await click('放弃本单草稿')
    expect(drafts.dirty.value).toBe(false)
    expect(host.querySelector('.current-name')?.textContent).toBe('标准设备')
    await click('更多')
    expect(button('Order copy')).toBeTruthy()
    expect(host.textContent).not.toContain('已应用副本')
    expect(api.save).not.toHaveBeenCalled()
  })

  it('resets the applied plan, saved options and draft immediately on a project switch', async () => {
    const { scopeKey } = mount()
    await click('更多')
    await click('改名或自定义字段')
    await namePlan('仅供甲单')
    await click('另存为可复用方案')
    await click('应用到本项目预览')
    await click('更多')
    await click('改名或自定义字段')
    await namePlan('甲单草稿')
    scopeKey.value = 'second-hidden-project-scope'
    await nextTick()
    expect(host.querySelector('.current-name')?.textContent).toBe('标准设备')
    await click('更多')
    expect(host.querySelectorAll('button[aria-pressed]')).toHaveLength(3)
    expect(host.textContent).not.toContain('甲单')
    expect(host.querySelector('input')).toBeNull()
  })

  it('shows no panel for an empty or unchanged page and keeps English preview copy when new rows arrive', async () => {
    const { rows } = mount([], false)
    expect(host.querySelector('section')).toBeNull()
    rows.value = [row('unchanged', [], 'ready')]
    await nextTick()
    expect(host.querySelector('section')).toBeNull()
    rows.value = Array.from({ length: 10 }, () => row('changed', ['version_changed']))
    await nextTick()
    await click('More')
    await click('After-sales spares')
    expect(host.querySelectorAll('.differences li')).toHaveLength(8)
    await click('Show more changes')
    expect(host.querySelectorAll('.differences li')).toHaveLength(10)
    expect(host.textContent).toContain('Row 10')
    expect(host.textContent).toContain('Source on hold')
    await click('Rename or customize fields')
    await namePlan('  ')
    await click('Use in this project preview')
    expect(host.textContent).toContain('Enter a valid plan name')
    await namePlan('Follow revisions')
    await click('Use in this project preview')
    rows.value = []
    await nextTick()
    rows.value = [row('changed', ['version_changed'])]
    await nextTick()
    expect(host.querySelector('.current-name')?.textContent).toBe('Follow revisions')
    expect(count('log')).toBe(1)
    expect(host.querySelectorAll('button')).toHaveLength(1)
  })

  it('loads order configuration, emits copies only on explicit save and discards the draft on configuration replacement', async () => {
    const initial = { active: defaultPlan('spare'), saved: [] }
    const { configuration, canSave, saving, onSave } = mount(example, true, initial)
    expect(host.querySelector('.current-name')?.textContent).toBe('售后备件')
    const saveSelector = '[data-testid="stock-prep-project-material-change-rules-set"]'
    expect(host.querySelector(saveSelector)).toBeNull()
    canSave.value = true
    await nextTick()
    const save = host.querySelector<HTMLButtonElement>(saveSelector)!
    expect(save.parentElement?.style.display).toBe('none')
    expect(save.disabled).toBe(true)
    await click('更多')
    await click('非标设备')
    expect(save.disabled).toBe(true)
    await click('改名或自定义字段')
    await namePlan('机加工')
    await click('另存为可复用方案')
    expect(save.disabled).toBe(true)
    await click('应用到本项目预览')
    expect(save.disabled).toBe(false)
    expect(onSave).not.toHaveBeenCalled()
    await click('更多')
    await click('标准设备')
    expect(save.disabled).toBe(true)
    await click('取消试算')
    saving.value = true
    await nextTick()
    expect(save.disabled).toBe(true)
    saving.value = false
    await nextTick()
    await click('保存到本订单')
    const plan = { ...defaultPlan('custom'), name: '机加工' }
    expect(onSave).toHaveBeenCalledOnce()
    expect(onSave).toHaveBeenCalledWith({ active: plan, saved: [plan] })
    expect(initial).toEqual({ active: defaultPlan('spare'), saved: [] })
    const savedConfiguration = onSave.mock.calls[0][0]
    await click('更多')
    await click('改名或自定义字段')
    await namePlan('丢弃的草稿')
    configuration.value = savedConfiguration
    await nextTick()
    expect(save.disabled).toBe(true)
    expect(host.querySelector('input')).toBeNull()
    expect(host.querySelector('.current-name')?.textContent).toBe('机加工')
  })

  it('enforces the reusable plan limit and drops stale writable state when a new scope has not loaded', async () => {
    const saved = Array.from({ length: 20 }, (_, index) => ({ ...defaultPlan('custom'), name: `本单 ${index}` }))
    const { canSave, scopeKey, configuration } = mount(example, true, { active: defaultPlan('spare'), saved })
    canSave.value = true
    await click('更多')
    await click('改名或自定义字段')
    expect(button('另存为可复用方案').disabled).toBe(true)
    scopeKey.value = 'next'
    await nextTick()
    expect(host.querySelector('.current-name')?.textContent).toBe('标准设备')
    expect(host.querySelector('[data-testid="stock-prep-project-material-change-rules-set"]')).toBeNull()
    configuration.value = { active: defaultPlan('custom'), saved: [] }
    await nextTick()
    expect(host.querySelector('.current-name')?.textContent).toBe('非标设备')
    expect(host.querySelector('[data-testid="stock-prep-project-material-change-rules-set"]')).not.toBeNull()
  })

  it('localizes governed field changes and emits only the applied plan when the user confirms it', async () => {
    const { onPreview, onSave } = mount([
      row('changed', ['name_changed']), row('changed', ['spec_changed']),
      row('changed', ['material_type_changed']), row('changed', ['blank_type_changed']),
    ], false)
    await nextTick()
    onPreview.mockClear()
    await click('More')
    await click('After-sales spares')
    expect(host.querySelector('.differences')?.textContent).toContain('Name changed')
    await click('Rename or customize fields')
    for (const label of ['Specification changed', 'Material type changed', 'Blank type changed']) {
      const select = field(label)
      expect(Array.from(select.options, option => option.value)).toEqual(['must', 'warn'])
      select.value = 'warn'
      select.dispatchEvent(new Event('change'))
    }
    await nextTick()
    expect(host.querySelectorAll('.differences li')).toHaveLength(4)
    expect(onPreview).not.toHaveBeenCalled()
    await click('Use in this project preview')
    expect(onPreview.mock.calls).toEqual([[{
      ...defaultPlan('spare'), overrides: { spec_changed: 'warn', material_type_changed: 'warn', blank_type_changed: 'warn' },
    }]])
    expect(onSave).not.toHaveBeenCalled()
  })
})

describe('built-in plans in the settings editor', () => {
  type Stored = Configuration & { builtinOverrides?: Partial<Record<DispositionPlan['preset'], DispositionPlan>> }
  const renamed: DispositionPlan = { ...defaultPlan('std'), name: 'Workshop', overrides: { version_changed: 'must' } }
  async function mountSettings(configuration: Stored, canSave = true) {
    const onSave = vi.fn((_value: Stored) => undefined)
    mountRoot(() => h(StockPreparationDispositionPanel, {
      rows: [], settingsOnly: true, scopeKey: 'scope', isZh: true, configuration, canSave, onSave,
    }))
    await nextTick()
    return onSave
  }
  const name = () => host.querySelector<HTMLInputElement>('[data-testid="stock-prep-rule-name"]')!
  const changed = () => host.querySelector('[data-testid="stock-prep-rule-builtin"]')
  const plans = () => Array.from(host.querySelectorAll('.choices button')).map(el => el.textContent?.trim())

  it('fixes the name of a built-in plan and leaves a saved copy renamable', async () => {
    const saved = [{ ...defaultPlan('spare'), name: 'Copy' }]
    const onSave = await mountSettings({ active: defaultPlan('std'), saved })
    expect(name().readOnly).toBe(true)
    expect(host.textContent).toContain('内置方案不能直接改名')
    expect(changed()).toBeNull()
    await click('Copy')
    expect(name().readOnly).toBe(false)
    expect(host.textContent).not.toContain('内置方案不能直接改名')
    name().value = 'Renamed copy'
    name().dispatchEvent(new Event('input'))
    await click('保存')
    const copy = { ...saved[0], name: 'Renamed copy' }
    expect(onSave.mock.calls).toEqual([[{ active: copy, saved: [copy] }]])
  })

  it.each([
    ['its own slot', { active: renamed, saved: [], builtinOverrides: { std: renamed } }],
    ['the active plan only', { active: renamed, saved: [] }],
  ])('shows a built-in renamed earlier, stored in %s, and saves it unchanged', async (_label, stored) => {
    const onSave = await mountSettings(stored)
    expect(plans()).toEqual(['Workshop', '非标设备', '售后备件'])
    expect(host.querySelector('[data-testid="stock-prep-rule-renamed-builtin"]')?.textContent).toContain('「Workshop」基于标准设备')
    expect(changed()?.textContent).toContain('基于标准设备')
    expect(name().value).toBe('Workshop')
    expect(name().readOnly).toBe(true)
    await click('保存')
    expect(onSave.mock.calls).toEqual([[{ active: renamed, saved: [], builtinOverrides: { std: renamed } }]])
  })

  it('restores the built-in only when it is saved, and keeps the other changed plans and copies', async () => {
    const custom: DispositionPlan = { ...defaultPlan('custom'), overrides: { version_changed: 'warn' } }
    const saved = [{ ...defaultPlan('std'), name: 'Copy' }]
    const onSave = await mountSettings({ active: renamed, saved, builtinOverrides: { std: renamed, custom } })
    await click('恢复默认')
    expect(onSave).not.toHaveBeenCalled()
    expect(name().value).toBe('标准设备')
    expect(changed()).toBeNull()
    expect(host.textContent).toContain('点「保存」后生效')
    await click('取消')
    expect(name().value).toBe('Workshop')
    await click('恢复默认')
    await click('保存')
    expect(onSave.mock.calls).toEqual([[{ active: defaultPlan('std'), saved, builtinOverrides: { custom } }]])
    // A built-in changed under its own name offers the same way back.
    await click('非标设备（已调整）')
    expect(changed()?.textContent).toContain('基于非标设备')
  })

  it('tells a reader which built-in was changed without offering to restore it', async () => {
    await mountSettings({ active: renamed, saved: [] }, false)
    expect(changed()?.textContent).toContain('基于标准设备')
    expect(host.querySelector('[data-testid="stock-prep-rule-restore"]')).toBeNull()
  })
})

describe('Order disposition level filters', () => {
  it('keeps human-owned columns fixed when editing a registered order', async () => {
    const { api } = await mountOrder(undefined, true)
    await click('更多')
    await click('改名或自定义字段')
    for (const label of ['材料类型变更', '毛坯类型变更']) {
      expect(field(label).disabled).toBe(true)
      expect(field(label).value).toBe('must')
      expect(field(label).textContent).toContain('人工维护')
    }
    expect(field('版本变更').disabled).toBe(false)
    expect(api.save).not.toHaveBeenCalled()
  })

  it('uses the applied plan to count whole records and keeps trial edits when filtering', async () => {
    const { levelFilter, updateFilter, blocked, api, onPreview } = await mountOrder(undefined, true)
    levelFilter.value = 'all'
    await nextTick()
    expect(host.querySelectorAll('.totals')).toHaveLength(1)
    expect(Array.from(host.querySelectorAll('.totals button'), el => el.textContent?.trim())).toEqual([
      '本页全部 5', '必须确认 2', '提示变化 1', '自动处理 1',
    ])
    expect(button('本页全部 5').getAttribute('aria-pressed')).toBe('true')
    await click('更多')
    await click('售后备件')
    await click('改名或自定义字段')
    await namePlan('留在试算')
    await click('提示变化 1')
    expect(updateFilter.mock.calls).toEqual([['warn']])
    expect(button('提示变化 1').getAttribute('aria-pressed')).toBe('true')
    expect(button('本页全部 5').getAttribute('aria-pressed')).toBe('false')
    expect(host.querySelector('[data-testid="stock-prep-material-filter-log"]')).toBeNull()
    expect(host.querySelector('input')?.value).toBe('留在试算')
    expect(button('保存到本订单').disabled).toBe(true)
    expect(onPreview).not.toHaveBeenCalled()
    expect(api.save).not.toHaveBeenCalled()

    blocked.value = true
    await nextTick()
    expect(button('必须确认 2').disabled).toBe(true)
    await click('必须确认 2')
    expect(updateFilter).toHaveBeenCalledTimes(1)
    blocked.value = false
    await nextTick()
    await click('本页全部 5')
    await click('应用到本项目预览')
    expect(host.querySelector('[data-testid="stock-prep-material-filter-warn"]')).toBeNull()
    expect(button('仅记录 1').type).toBe('button')
    expect(button('保存到本订单').disabled).toBe(false)
    await click('仅记录 1')
    expect(button('保存到本订单').disabled).toBe(false)
    expect(api.save).not.toHaveBeenCalled()
  })

  it('disables filters while saving and returns to static counts for a single level', async () => {
    const { levelFilter, updateFilter, api } = await mountOrder(undefined, true, false)
    levelFilter.value = 'all'
    await nextTick()
    expect(button('All on this page 5').getAttribute('aria-pressed')).toBe('true')
    await click('More')
    await click('After-sales spares')
    await click('Use in this project preview')
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    api.save.mockImplementationOnce(async (state, rules) => {
      await pending
      return { ...state, version: state.version + 1, rules }
    })
    await click('Save to this order')
    expect(button('Log only 1').disabled).toBe(true)
    await click('Log only 1')
    expect(updateFilter).not.toHaveBeenCalled()
    finish()
    await flushUpdates()
    expect(button('Log only 1').disabled).toBe(false)
    await click('More')
    await click('Custom equipment')
    expect(button('Log only 1')).toBeTruthy()
    await click('Use in this project preview')
    expect(host.querySelectorAll('.totals button')).toHaveLength(0)
    expect(['must', 'warn', 'auto', 'log'].map(count)).toEqual([4, 0, 0, 0])
  })
})

describe('Order disposition plan history', () => {
  it('hides history when the API does not support it', async () => {
    await mountOrder()
    await click('更多')
    expect(host.textContent).not.toContain('查看历史方案')
  })

  it('reads on demand, compares current page rows and keeps the original review and plan until applied', async () => {
    const source = JSON.stringify(example)
    const history = vi.fn(async () => earlier)
    const { api, onPreview } = await mountOrder(history, false, false)
    expect(host.textContent).not.toContain('View plan history')
    await click('More')
    expect(button('View plan history').getAttribute('aria-expanded')).toBe('false')
    expect(history).not.toHaveBeenCalled()
    await click('View plan history')
    expect(history).toHaveBeenCalledOnce()
    expect(history).toHaveBeenCalledWith(projectState('Order A', false))
    expect(host.textContent).toContain('up to 10 recent versions')
    expect(host.textContent).toContain('classify this page')
    expect(host.textContent).toContain('does not reconstruct the old batch')
    expect(Array.from(host.querySelectorAll('.versions button'), el => el.textContent)).toEqual(['v2 · Version-sensitive', 'v1 · After-sales spares'])
    await click('v2 · Version-sensitive')
    expect(button('v2 · Version-sensitive').getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('.comparison')?.textContent).toContain('(from v2)')
    expect(host.querySelectorAll('.differences li')).toHaveLength(2)
    expect(host.querySelector('.differences')?.textContent).toContain('Source on hold')
    expect(host.querySelector('.current-name')?.textContent).toBe('Standard equipment')
    expect(onPreview).not.toHaveBeenCalled()
    await click('Cancel trial')
    expect(document.activeElement).toBe(button('More'))
    expect(onPreview).not.toHaveBeenCalled()
    await click('More')
    expect(host.textContent).not.toContain('Version-sensitive')
    await click('View plan history')
    await click('v2 · Version-sensitive')
    await click('Use in this project preview')
    expect(onPreview.mock.calls).toEqual([[planInHistory]])
    expect(host.querySelector('.current-name')?.textContent).toBe('Version-sensitive')
    expect(host.textContent).not.toContain('Save to this order')
    expect(api.save).not.toHaveBeenCalled()
    expect(JSON.stringify(example)).toBe(source)
  })

  it('saves an applied historical candidate only on request, retaining current copies and loading the next history against the new version', async () => {
    const history = vi.fn(async () => earlier)
    const { api, onPreview } = await mountOrder(history, true)
    await click('更多')
    await click('查看历史方案')
    await click('v2 · Version-sensitive')
    expect(button('保存到本订单').disabled).toBe(true)
    expect(host.textContent).toContain('单独保存到本订单，才会形成新版本')
    expect(onPreview).not.toHaveBeenCalled()
    await click('应用到本项目预览')
    expect(api.save).not.toHaveBeenCalled()
    expect(button('保存到本订单').disabled).toBe(false)
    await click('保存到本订单')
    await flushUpdates()
    const base = projectState('Order A', true)
    expect(api.save.mock.calls).toEqual([[base, { active: planInHistory, saved: base.rules.saved }]])
    expect(host.textContent).toContain('订单方案 v4')
    expect(host.textContent).not.toContain('查看历史方案')
    await click('更多')
    expect(host.textContent).toContain('Order copy')
    expect(button('查看历史方案').getAttribute('aria-expanded')).toBe('false')
    expect(history).toHaveBeenCalledTimes(1)
    await click('查看历史方案')
    expect(history).toHaveBeenLastCalledWith(expect.objectContaining({ version: 4 }))
  })

  it('discards a pending history list when the order is saved from an applied preview', async () => {
    const pending = pendingHistory()
    const history = mockHistory().mockReturnValueOnce(pending.promise).mockResolvedValueOnce([])
    const { api, onPreview } = await mountOrder(history, true)
    await click('更多')
    await click('非标设备')
    await click('应用到本项目预览')
    await click('更多')
    await click('查看历史方案')
    expect(host.textContent).toContain('正在读取历史方案')
    await click('保存到本订单')
    await click('更多')
    await click('查看历史方案')
    expect(host.textContent).toContain('暂无可查看的历史方案')
    onPreview.mockClear()
    pending.resolve(earlier)
    await flushUpdates()
    expect(history.mock.calls.map(([state]) => state.version)).toEqual([3, 4])
    expect(host.textContent).not.toContain('Version-sensitive')
    expect(onPreview).not.toHaveBeenCalled()
    expect(api.save).toHaveBeenCalledOnce()
  })

  it('lets the reader close pending history, retry errors and see empty history without changing the current preview', async () => {
    const abandoned = pendingHistory()
    const retry = pendingHistory()
    const history = mockHistory()
      .mockReturnValueOnce(abandoned.promise).mockRejectedValueOnce(new Error('private error'))
      .mockReturnValueOnce(retry.promise)
    const { api, onPreview } = await mountOrder(history)
    await click('更多')
    await click('售后备件')
    await click('查看历史方案')
    expect(host.textContent).toContain('正在读取历史方案')
    await click('收起历史方案')
    await click('查看历史方案')
    expect(host.textContent).toContain('暂时无法读取历史方案')
    expect(host.textContent).not.toContain('private error')
    await click('重读历史方案')
    expect(document.activeElement).toBe(button('收起历史方案'))
    abandoned.resolve(earlier)
    await flushUpdates()
    expect(host.textContent).toContain('正在读取历史方案')
    expect(host.textContent).not.toContain('Version-sensitive')
    retry.resolve([])
    await flushUpdates()
    expect(host.textContent).toContain('暂无可查看的历史方案')
    expect(host.querySelector('.comparison')?.textContent).toMatch(/试算.*售后备件/s)
    expect(api.save).not.toHaveBeenCalled()
    expect(onPreview).not.toHaveBeenCalled()
  })

  it('ignores a late failure from a previous order and a late success after cancelling the current trial', async () => {
    const first = pendingHistory()
    const second = pendingHistory()
    const history = mockHistory().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const { projectNo, api, onPreview } = await mountOrder(history)
    await click('更多')
    await click('查看历史方案')
    projectNo.value = 'Order B'
    await flushUpdates()
    expect(button('更多').getAttribute('aria-expanded')).toBe('false')
    await click('更多')
    await click('查看历史方案')
    expect(history).toHaveBeenLastCalledWith(projectState('Order B', false))
    first.reject(new Error('obsolete response'))
    await flushUpdates()
    expect(host.textContent).toContain('正在读取历史方案')
    expect(host.querySelector('[role="alert"]')).toBeNull()
    onPreview.mockClear()
    await click('取消试算')
    second.resolve(earlier)
    await flushUpdates()
    await click('更多')
    expect(host.textContent).not.toContain('Version-sensitive')
    expect(button('查看历史方案').getAttribute('aria-expanded')).toBe('false')
    expect(onPreview).not.toHaveBeenCalled()
    expect(api.save).not.toHaveBeenCalled()
  })

  it.each([401, 403, 404, 410])('revokes access to the loaded plan after history refuses with %i', async status => {
    const history = vi.fn().mockRejectedValue(new StockPreparationConfirmApiError(status, 'FORBIDDEN', null))
    const { api, onPreview } = await mountOrder(history, true)
    await click('更多')
    await click('查看历史方案')
    expect(host.textContent).toContain('本订单方案暂时不可用')
    expect(host.textContent).not.toContain('Order copy')
    expect(host.querySelector('.current-name')).toBeNull()
    expect(host.querySelector('[data-testid="stock-prep-project-material-change-rules-set"]')).toBeNull()
    expect(onPreview).toHaveBeenLastCalledWith(null)
    expect(api.save).not.toHaveBeenCalled()
  })

  it('compares only changed field levels after a conflict without adopting the new version or discarding new copies', async () => {
    const { api, onPreview, levelFilter } = await mountOrder(undefined, true)
    levelFilter.value = 'must'
    await nextTick()
    expect(button('必须确认 2').getAttribute('aria-pressed')).toBe('true')
    await click('更多')
    await click('改名或自定义字段')
    await namePlan('本地试制方案')
    await click('另存为可复用方案')
    await click('应用到本项目预览')
    api.save.mockRejectedValueOnce(new StockPreparationConfirmApiError(409, 'CONFLICT', null))
    await click('保存到本订单')
    expect(host.textContent).toContain('本地新增副本')
    expect(host.textContent).toContain('已暂停分级')
    expect(host.querySelector('.totals')).toBeNull()
    api.read.mockRejectedValueOnce(new Error('private message'))
    await click('对照本单最新方案')
    expect(host.textContent).toContain('本地修改仍保留')
    expect(host.textContent).not.toContain('private message')
    const state = projectState('Order A', true)
    state.version = 4
    state.rules.active = { ...state.rules.active, name: '最新版', overrides: { version_changed: 'must' } }
    api.read.mockResolvedValueOnce(state)
    await click('对照本单最新方案')
    expect(host.textContent).toContain('本单最新方案 v4 · 最新版')
    expect(host.textContent).toContain('您这边是Order copy、本地试制方案；最新保存的是Order copy。')
    expect([...host.querySelectorAll('tbody tr')].map(row => [...row.children].map(cell => cell.textContent?.trim())))
      .toEqual([['方案', '本地试制方案', '最新版'], ['版本变更', '提示变化', '必须确认']])
    expect(host.querySelector('.current-name')?.textContent).toBe('本地试制方案')
    expect(host.querySelector('[data-testid="stock-prep-project-material-change-rules-set"]')).toBeNull()
    expect(onPreview).toHaveBeenLastCalledWith(null)
    expect(api.save).toHaveBeenCalledOnce()
    // The replica now returns v3 after the private comparison already showed v4.
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await click('放弃本地修改并重读')
    expect(host.textContent).toContain('重读待确认项与变更计划')
    expect(host.querySelector('.current-name')).toBeNull()
    expect(onPreview).toHaveBeenLastCalledWith(null)
  })

  it.each(['replacement', 'access', 'older', 'switch'])('does not show a comparison after %s', async reason => {
    const { api, projectNo, onPreview } = await mountOrder(undefined, true)
    await click('更多')
    await click('非标设备')
    await click('应用到本项目预览')
    api.save.mockRejectedValueOnce(new StockPreparationConfirmApiError(409, 'CONFLICT', null))
    await click('保存到本订单')
    const comparison = projectState('Order A', true)
    comparison.version = reason === 'older' ? 2 : 4
    if (reason === 'replacement') comparison.targetId = 'other-registration'
    comparison.rules.active.name = 'hidden comparison'
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    api.read.mockImplementationOnce(async () => {
      await gate
      if (reason === 'access') throw new StockPreparationConfirmApiError(403, 'FORBIDDEN', null)
      return comparison
    })
    await click('对照本单最新方案')
    expect(button('正在核对…').disabled).toBe(true)
    if (reason === 'switch') projectNo.value = 'Order B'
    await nextTick()
    finish()
    await flushUpdates()
    expect(host.textContent).not.toContain('hidden comparison')
    expect(host.querySelector('.paused')).toBeNull()
    if (reason !== 'switch') {
      expect(host.querySelector('.current-name')).toBeNull()
      expect(onPreview).toHaveBeenLastCalledWith(null)
    } else {
      expect(host.querySelector('.current-name')?.textContent).toBe('标准设备')
    }
    expect(api.save).toHaveBeenCalledOnce()
  })

  it.each(['reload', 'compare', 'recover'])('refuses an older revision after history observed v4 on %s', async action => {
    const drafts = createRuleDraftSession(() => true)
    const key = ref(0)
    const binding = projectState('Order A', true)
    const api = {
      read: vi.fn(async () => binding),
      save: vi.fn(),
      history: mockHistory().mockRejectedValueOnce(new MaterialRulesHistoryChangedError('version', 4)),
    }
    const onPreview = vi.fn()
    mountRoot(() => h(StockPreparationOrderDisposition, {
      key: key.value, binding, rows: example, api, isZh: true, onPreview,
    }), drafts)
    await flushUpdates()
    await click('更多')
    await click('售后备件')
    await click('应用到本项目预览')
    await click('更多')
    await click('查看历史方案')
    expect(host.textContent).toContain('已暂停分级')
    expect(onPreview).toHaveBeenLastCalledWith(null)
    onPreview.mockClear()
    if (action === 'recover') {
      drafts.suspend()
      expect(drafts.suspended.value).toBe(true)
      key.value++
      await flushUpdates()
    } else {
      vi.spyOn(window, 'confirm').mockReturnValue(true)
      await click(action === 'reload' ? '放弃本地修改并重读本单' : '对照本单最新方案')
    }
    expect(api.read).toHaveBeenCalledTimes(2)
    expect(host.textContent).toContain('重读待确认项与变更计划')
    expect(host.querySelector('.current-name')).toBeNull()
    expect(onPreview.mock.calls.map(([plan]) => plan).filter(Boolean)).toEqual([])
    expect(api.save).not.toHaveBeenCalled()
  })

  it('still protects a newer copy after an unsaved earlier plan is recovered in settings', async () => {
    const drafts = createRuleDraftSession(() => true)
    const key = ref(0)
    const first = { ...defaultPlan('custom'), name: 'Order copy' }
    const binding = projectState('Order A', true)
    const [newer] = binding.rules.saved
    const api = {
      read: vi.fn(async () => binding),
      save: vi.fn(async (state: MaterialRulesState, rules: Configuration) => ({ ...state, version: state.version + 1, rules })),
      history: vi.fn(async () => [{ version: 1, active: first }]),
    }
    mountRoot(() => h(StockPreparationOrderDisposition, { key: key.value, binding, rows: [], api, isZh: true, settingsOnly: true }), drafts)
    await flushUpdates()
    await click('查看历史方案')
    await click('v1 · Order copy')
    const owner = host.querySelector<HTMLSelectElement>('[data-testid="stock-prep-rule-owner"]')!
    owner.value = 'reassign'
    owner.dispatchEvent(new Event('change'))
    await nextTick()
    drafts.suspend()
    expect(drafts.suspended.value).toBe(true)
    key.value++
    await flushUpdates()
    expect(host.textContent).toContain('保存后会新增一份副本「Order copy (2)」')
    await click('保存')
    const restored = expect.objectContaining({ name: 'Order copy (2)', manual: { owner: 'reassign' } })
    expect(api.save).toHaveBeenCalledWith(expect.anything(), { active: restored, saved: [newer, restored] })
  })

  it('requires a fresh binding after a history registration change and accepts another order at its own revision', async () => {
    const history = mockHistory().mockRejectedValueOnce(new MaterialRulesHistoryChangedError('registration'))
    const { api, projectNo, onPreview } = await mountOrder(history, true)
    await click('更多')
    await click('查看历史方案')
    expect(host.textContent).toContain('重读待确认项与变更计划')
    expect(host.querySelector('.current-name')).toBeNull()
    expect(onPreview).toHaveBeenLastCalledWith(null)
    projectNo.value = 'Order B'
    await flushUpdates()
    expect(host.textContent).toContain('订单方案 v3')
    expect(api.save).not.toHaveBeenCalled()
  })

  it('lets the operator explicitly discard their edits and reload a changed order before trying history again', async () => {
    const history = mockHistory()
      .mockRejectedValueOnce(new MaterialRulesHistoryChangedError('version', 4)).mockResolvedValueOnce(earlier)
    const { api, onPreview } = await mountOrder(history, true)
    await click('更多')
    await click('非标设备')
    await click('应用到本项目预览')
    await click('更多')
    await click('查看历史方案')
    expect(host.textContent).toContain('重新读取本单后再查看历史')
    expect(host.textContent).not.toContain('重读历史方案')
    expect(onPreview).toHaveBeenLastCalledWith(null)
    expect(host.querySelector('[data-testid="stock-prep-project-material-change-rules-set"]')).toBeNull()
    expect(host.querySelector('.current-name')?.textContent).toBe('非标设备')
    expect(api.read).toHaveBeenCalledOnce()
    api.read.mockResolvedValueOnce({ ...projectState('Order A', true), version: 4 })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await click('放弃本地修改并重读本单')
    expect(document.activeElement).toBe(host.querySelector('h5'))
    expect(host.querySelector('.current-name')?.textContent).toBe('标准设备')
    expect(host.textContent).toContain('订单方案 v4')
    expect(history).toHaveBeenCalledOnce()
    expect(button('更多').getAttribute('aria-expanded')).toBe('false')
    await click('更多')
    await click('查看历史方案')
    expect(history).toHaveBeenLastCalledWith(expect.objectContaining({ version: 4 }))
    expect(button('v2 · Version-sensitive')).toBeTruthy()
    expect(api.save).not.toHaveBeenCalled()
  })

  async function mountRuleSettings(isZh = true, canSave = true, history?: MaterialRulesApi['history']) {
    const api = {
      read: vi.fn(async (key: string) => projectState(key, canSave)),
      save: vi.fn(async (state: MaterialRulesState, rules: Configuration) => ({ ...state, version: state.version + 1, rules })),
      history,
    } satisfies MaterialRulesApi
    mountRoot(() => h(StockPreparationOrderDisposition, {
      binding: { ...projectState('Order A', canSave), status: 'active' },
      rows: [], settingsOnly: true, api, isZh,
    }))
    await flushUpdates()
    return api
  }
  async function pick(testId: string, value: string) {
    const select = host.querySelector<HTMLSelectElement>(`[data-testid="${testId}"]`)
    expect(select, testId).not.toBeNull()
    select!.value = value
    select!.dispatchEvent(new Event('change'))
    await nextTick()
  }
  const comparisonHead = () => [...host.querySelectorAll('.paused thead th')].map(cell => cell.textContent?.trim())
  const comparisonRows = () => [...host.querySelectorAll('.paused tbody tr')].map(row =>
    [...row.children].map(cell => cell.textContent?.trim()))

  it('keeps the old comparison when nothing is unsaved', async () => {
    const api = await mountRuleSettings()
    api.save.mockRejectedValueOnce(new StockPreparationConfirmApiError(409, 'CONFLICT', null))
    await click('保存')
    const state = projectState('Order A', true)
    state.version = 4
    state.rules.active = { ...defaultPlan('std'), overrides: { name_changed: 'must' } }
    api.read.mockResolvedValueOnce(state)
    await click('对照本单最新方案')
    expect(comparisonHead()).toEqual(['变化', '本地', '最新'])
    expect(comparisonRows()).toEqual([['名称变更', '提示变化', '必须确认']])
    expect(host.textContent).toContain('仅核对本地已应用方案')
    expect(host.textContent).not.toContain('我的修改')
  })

  it('lists an unsaved edit beside the other person’s saved edit', async () => {
    const api = await mountRuleSettings()
    await pick('stock-prep-rule-level-version_changed', 'must')
    await pick('stock-prep-rule-remark_changed', 'must')
    api.save.mockRejectedValueOnce(new StockPreparationConfirmApiError(409, 'CONFLICT', null))
    await click('保存')
    const state = projectState('Order A', true)
    state.version = 4
    state.rules.active = {
      ...defaultPlan('std'), overrides: { name_changed: 'must' }, actions: { designer_changed: 'warn' },
    }
    api.read.mockResolvedValueOnce(state)
    await click('对照本单最新方案')
    expect(comparisonHead()).toEqual(['变化', '我的修改', '最新保存'])
    expect(comparisonRows()).toEqual([
      ['版本变更', '必须确认', '提示变化'],
      ['名称变更', '提示变化', '必须确认'],
      ['设计人员变化', '仅记录', '提示变化'],
      ['备注变化', '必须确认', '仅记录'],
    ])
    expect(host.textContent).toContain('左边是您还没保存的，右边是最新保存的')
    expect(host.textContent).toContain('照着重新填')
    expect(host.textContent).not.toContain('仅核对本地已应用方案')
  })

  it('names the two sides in English', async () => {
    const api = await mountRuleSettings(false)
    await pick('stock-prep-rule-level-version_changed', 'must')
    api.save.mockRejectedValueOnce(new StockPreparationConfirmApiError(409, 'CONFLICT', null))
    await click('Save')
    const state = projectState('Order A', true)
    state.version = 4
    state.rules.active = { ...defaultPlan('std'), overrides: { name_changed: 'must' } }
    api.read.mockResolvedValueOnce(state)
    await click('Compare with latest plan')
    expect(comparisonHead()).toEqual(['Change', 'My edit', 'Latest saved'])
    expect(comparisonRows()).toEqual([
      ['Version changed', 'Must confirm', 'Flag change'],
      ['Name changed', 'Flag change', 'Must confirm'],
    ])
    expect(host.textContent).toContain('what you have not saved')
  })

  it('asks before unsaved edits are dropped, and only then', async () => {
    const api = await mountRuleSettings()
    const consent = vi.spyOn(window, 'confirm').mockReturnValue(false)
    api.save.mockRejectedValue(new StockPreparationConfirmApiError(409, 'CONFLICT', null))
    await pick('stock-prep-rule-level-version_changed', 'must')
    await click('保存')
    await click('放弃本地修改并重读')
    expect(consent).toHaveBeenCalledOnce()
    expect(api.read).toHaveBeenCalledOnce()
    expect(host.textContent).toContain('未覆盖其他人的修改')
    consent.mockReturnValue(true)
    await click('放弃本地修改并重读')
    expect(api.read).toHaveBeenCalledTimes(2)
    await click('保存')
    await click('放弃本地修改并重读')
    expect(api.read).toHaveBeenCalledTimes(3)
    expect(consent).toHaveBeenCalledTimes(2)
  })

  it.each(['售后备件', 'v2 · 售后备件'])('asks as well when the plan was only chosen: %s', async (choice) => {
    const api = await mountRuleSettings(true, true, vi.fn(async () => [{ version: 2, active: defaultPlan('spare') }]))
    const consent = vi.spyOn(window, 'confirm').mockReturnValue(false)
    api.save.mockRejectedValue(new StockPreparationConfirmApiError(409, 'CONFLICT', null))
    if (choice.startsWith('v2')) await click('查看历史方案')
    await click(choice)
    await click('保存')
    await click('放弃本地修改并重读')
    expect(consent).toHaveBeenCalledOnce()
    expect(api.read).toHaveBeenCalledOnce()
    consent.mockReturnValue(true)
    await click('放弃本地修改并重读')
    expect(api.read).toHaveBeenCalledTimes(2)
  })

  it('asks nothing of a person who can only look at the plans', async () => {
    const history = vi.fn().mockRejectedValue(new StockPreparationConfirmApiError(409, 'CONFLICT', null))
    const api = await mountRuleSettings(true, false, history)
    const consent = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await click('售后备件')
    await click('查看历史方案')
    await click('放弃本地修改并重读本单')
    expect(consent).not.toHaveBeenCalled()
    expect(api.read).toHaveBeenCalledTimes(2)
  })

  async function conflictWith(api: Awaited<ReturnType<typeof mountRuleSettings>>, save: string, saved: Configuration['saved']) {
    api.save.mockRejectedValueOnce(new StockPreparationConfirmApiError(409, 'CONFLICT', null))
    await click(save)
    api.read.mockResolvedValueOnce({ ...projectState('Order A', true), version: 4, rules: { active: defaultPlan('std'), saved } })
    await click('对照本单最新方案')
  }

  it.each([
    ['another plan', '售后备件', async () => { await click('售后备件') }, '保存'],
    ['a renamed copy', '改过的名字', async () => { await click('Order copy'); await namePlan('改过的名字') }, '保存'],
    ['a new copy', '另存的名字', async () => {
      await click('另存为')
      const input = host.querySelector<HTMLInputElement>('[data-testid="stock-prep-rule-copy-name"]')!
      input.value = '另存的名字'
      input.dispatchEvent(new Event('input'))
      await nextTick()
    }, '确认另存为'],
  ])('the comparison names %s that was not saved', async (_label, name, change, save) => {
    const api = await mountRuleSettings()
    await change()
    await conflictWith(api, save, projectState('Order A', true).rules.saved)
    expect(comparisonHead()).toEqual(['变化', '我的修改', '最新保存'])
    expect(comparisonRows()[0]).toEqual(['方案', name, '标准设备'])
    expect(host.textContent).not.toContain('重读后只保留最新保存的副本')
  })

  it.each([
    ['one was added', [{ ...defaultPlan('std'), name: 'Order copy' }, { ...defaultPlan('spare'), name: '别人的副本' }], '您这边是Order copy；最新保存的是Order copy、别人的副本。'],
    ['all were removed', [], '您这边是Order copy；最新保存的是（没有）。'],
    ['one was changed', [{ ...defaultPlan('std'), name: 'Order copy', overrides: { name_changed: 'must' } }], '两边的副本名称相同，但内容有变化。'],
  ] as Array<[string, Configuration['saved'], string]>)('the comparison says how the saved copies differ: %s', async (_label, saved, sentence) => {
    const api = await mountRuleSettings()
    await conflictWith(api, '保存', saved)
    expect(host.textContent).toContain(sentence + '重读后只保留最新保存的副本。')
  })

  it('says from when saved rules are used', async () => {
    await mountRuleSettings()
    await pick('stock-prep-rule-level-version_changed', 'must')
    await click('保存')
    expect(host.textContent).toContain('已保存到本订单。本项目开启分批拉取后，从下一批起使用。')
  })

  it.each([true, false])('offers an earlier plan to save again on a settings page (zh %s)', async (isZh) => {
    const loadHistory = vi.fn(async () => [{ version: 2, active: defaultPlan('spare') }])
    mountRoot(() => h(StockPreparationDispositionPanel, {
      rows: [], settingsOnly: true, scopeKey: 'scope', isZh,
      configuration: { active: defaultPlan('std'), saved: [] }, canSave: true, loadHistory,
    }))
    await nextTick()
    await click(isZh ? '查看历史方案' : 'View plan history')
    expect(host.textContent).toContain(isZh ? '选一个以前的方案，保存后重新启用' : 'Pick an earlier plan')
    expect(host.textContent).not.toContain(isZh ? '试算本页数据' : 'classify this page')
    expect(loadHistory).toHaveBeenCalledOnce()
  })

  it.each([true, false])('tells nobody to save an earlier plan who cannot (zh %s)', async (isZh) => {
    await mountRuleSettings(isZh, false, vi.fn(async () => [{ version: 2, active: defaultPlan('spare') }]))
    await click(isZh ? '查看历史方案' : 'View plan history')
    expect(host.textContent).toContain(isZh ? '选一个可以查看当时启用的方案' : 'Pick one to see the plan that was active then')
    expect(host.textContent).not.toContain(isZh ? '保存后重新启用' : 'After you save')
  })
})
