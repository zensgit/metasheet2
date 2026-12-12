import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import Assistant from '../src/components/integration/stockPreparation/StockPreparationBoardAssistant.vue'
import { readStockPreparationProjectBoard, type StockPreparationProjectBoard } from '../src/services/integration/stockPreparation/projectBoard'
import { readProcurementFollowUp } from '../src/services/integration/stockPreparation/procurementAssistant'
import { commitAssistantFollowUp, previewAssistantFollowUp, commitAssistantSharedView, previewAssistantSharedView, type AssistantSharedViewDraft } from '../src/multitable/api/businessAssistantDrafts'
import { multitableClient } from '../src/multitable/api/client'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'

vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ locale: ref('zh-CN') }) }))
vi.mock('../src/services/integration/stockPreparation/projectBoard', () => ({ readStockPreparationProjectBoard: vi.fn() }))
vi.mock('../src/services/integration/stockPreparation/procurementAssistant', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/integration/stockPreparation/procurementAssistant')>(), readProcurementFollowUp: vi.fn(),
}))
vi.mock('../src/multitable/api/businessAssistantDrafts', () => ({ previewAssistantFollowUp: vi.fn(), commitAssistantFollowUp: vi.fn(), previewAssistantSharedView: vi.fn(), commitAssistantSharedView: vi.fn() }))
vi.mock('../src/multitable/api/client', () => ({ multitableClient: { listBases: vi.fn(), interpretStockPreparationAssistant: vi.fn() } }))

const target = { sheetId: 'source', viewId: 'fill' }
const source = { ...target, projectNo: 'P1', purchaseOption: 'option-buy', intent: 'unanswered_purchases' } as const
const choice = { ...target, fieldId: 'selector-field', projectFieldId: 'project-field', value: 'option-buy' }
const answer = {
  kind: 'answer', choice, matched: 1, reviewed: 2, distinctMaterials: 1, viewName: '备料填写',
  rows: [
    { group: 'unanswered', id: 'do-not-submit-row-id', label: '合成部件', manual: false, replyDate: null },
    { group: 'unknown_class', id: 'uncertain-row-id', label: '待判断部件', manual: false, replyDate: null },
  ],
} as const
const preview = vi.mocked(previewAssistantFollowUp)
const commit = vi.mocked(commitAssistantFollowUp)
const query = vi.mocked(readProcurementFollowUp)
const board = vi.mocked(readStockPreparationProjectBoard)
const list = vi.mocked(multitableClient.listBases)
let dispose: () => void

async function mount() {
  const project = ref('P1')
  const opened = vi.fn()
  const root = document.createElement('div')
  const app = createApp({ setup: () => () => h(Assistant, { target, scope: {}, projectNo: project.value, onOpenMultitable: opened }) })
  app.mount(root)
  dispose = () => app.unmount()
  root.querySelector<HTMLButtonElement>('[data-testid="open-stock-prep-assistant"]')!.click()
  await nextTick()
  const button = (name: string) => [...root.querySelectorAll('button')].find(b => b.textContent?.trim() === name)
  function ask(text: string) {
    const input = root.querySelector('input')!
    input.value = text
    input.dispatchEvent(new Event('input'))
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  }
  async function start() {
    ask('哪些外购项还没回复？')
    await vi.waitFor(() => expect(root.textContent).toContain('合成部件'))
    ask('把这些做成今天的跟进表。')
    await vi.waitFor(() => expect(root.querySelectorAll('select option')).toHaveLength(3))
    const form = root.querySelector('[data-test=procurement-follow-up-table] form')!
    const select = form.querySelector('select')!
    expect(select.value).toBe('')
    select.value = 'base-2'
    select.dispatchEvent(new Event('change'))
    const input = form.querySelector('input')!
    input.value = '今日采购跟进'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    form.dispatchEvent(new Event('submit', { cancelable: true }))
  }
  return { root, project, opened, ask, button, start }
}

beforeEach(() => {
  vi.resetAllMocks()
  board.mockResolvedValue({ projectNo: 'P1', tenantId: 'test', assistantEnabled: true, fillTarget: target, pullTargetReady: true } as StockPreparationProjectBoard)
  query.mockResolvedValue({ ...answer, rows: [...answer.rows] })
  list.mockResolvedValue({ bases: [{ id: 'base-1', name: 'Base A' }, { id: 'base-2', name: 'Base B' }] })
  preview.mockResolvedValue({
    draftId: 'draft', version: 1, baseId: 'base-2', baseName: 'Base B', name: '今日采购跟进', recordCount: 2,
    audience: 'source_and_target', expiresAt: '2026-12-12T00:00:00Z', items: [{ label: '服务器核定部件' }, { label: null }],
  })
  commit.mockResolvedValue({ baseId: 'base-2', sheetId: 'new-sheet', viewId: 'new-view', replayed: false })
})
afterEach(() => dispose?.())

describe('project-board follow-up table', () => {
  it.each(['只看外购', 'Save a shared filtered view!', '把这些做成今天的跟进表。'])(
    'keeps "%s" local after a project switch and asks for a new purchase query',
    async command => {
      const panel = await mount()
      panel.ask('查未回复')
      await vi.waitFor(() => expect(panel.root.textContent).toContain('合成部件'))
      panel.project.value = 'P2'
      await nextTick()
      panel.ask(command)
      await nextTick()
      expect(panel.root.textContent).toContain('请先查询当前项目的未回复或未完成采购项')
      expect(panel.root.textContent).not.toContain('合成部件')
      expect(board).toHaveBeenCalledOnce()
      expect(multitableClient.interpretStockPreparationAssistant).not.toHaveBeenCalled()
      expect(list).not.toHaveBeenCalled()
      expect(previewAssistantSharedView).not.toHaveBeenCalled()
    },
  )

  it('keeps dictionary choices visible while explaining the missing purchase selection', async () => {
    query.mockResolvedValueOnce({ kind: 'choose', source: choice, options: ['采购', '自制'] })
    const panel = await mount()
    panel.ask('查未回复')
    await vi.waitFor(() => expect(panel.button('采购')).toBeTruthy())
    panel.ask('Create a follow-up table from these matches')
    await nextTick()
    expect(panel.root.textContent).toContain('请先选择代表外购的选项')
    expect(board).toHaveBeenCalledOnce()
    expect(list).not.toHaveBeenCalled()
    panel.button('采购')!.click()
    await vi.waitFor(() => expect(panel.root.textContent).toContain('合成部件'))
    expect(panel.root.textContent).not.toContain('请先选择代表外购的选项')
  })

  it('requires a Base choice, previews only the query definition and navigates after confirming the server draft', async () => {
    const panel = await mount()
    await panel.start()
    await vi.waitFor(() => expect(panel.root.textContent).toContain('服务器核定部件'))
    expect(list).toHaveBeenCalledWith({ force: true })
    expect(preview).toHaveBeenCalledWith('base-2', '今日采购跟进', source, expect.any(Function))
    expect(commit).not.toHaveBeenCalled()
    expect(panel.root.textContent).toContain('上次查询命中 1 项')
    expect(panel.root.textContent).toContain('建表后可逐项设置跟进截止日')
    expect(panel.root.textContent).toContain('来源视图和对应源行的读取权限')
    expect(panel.root.textContent).toContain('未判定项和此范围外的记录不进入')
    expect(panel.root.querySelectorAll('.follow-up-table ol li')).toHaveLength(2)
    panel.button('确认创建并打开跟进表')!.click()
    await vi.waitFor(() => expect(panel.opened).toHaveBeenCalledWith({ sheetId: 'new-sheet', viewId: 'new-view' }))
    expect(commit.mock.calls[0][0].draftId).toBe('draft')
  })

  it('keeps the frozen draft for retry after a lost commit response', async () => {
    commit.mockRejectedValueOnce(new Error('response interrupted'))
    const panel = await mount()
    await panel.start()
    await vi.waitFor(() => expect(panel.button('确认创建并打开跟进表')).toBeTruthy())
    panel.button('确认创建并打开跟进表')!.click()
    await vi.waitFor(() => expect(panel.root.textContent).toContain('请求未完成'))
    panel.button('确认创建并打开跟进表')!.click()
    await vi.waitFor(() => expect(panel.opened).toHaveBeenCalledOnce())
    expect(commit.mock.calls[1][0]).toBe(commit.mock.calls[0][0])
    expect(preview).toHaveBeenCalledOnce()
  })

  it('clears changed or expired previews and requires a fresh server preview', async () => {
    commit.mockRejectedValueOnce({ status: 409, code: 'DRAFT_SOURCE_CHANGED' })
    const panel = await mount()
    await panel.start()
    await vi.waitFor(() => expect(panel.button('确认创建并打开跟进表')).toBeTruthy())
    panel.button('确认创建并打开跟进表')!.click()
    await vi.waitFor(() => expect(panel.root.textContent).toContain('请重新预览'))
    expect(panel.root.textContent).not.toContain('服务器核定部件')
    expect(panel.button('确认创建并打开跟进表')).toBeUndefined()
    expect(panel.opened).not.toHaveBeenCalled()
  })

  it.each([
    [{ status: 409, code: 'FOLLOW_UP_EMPTY' }, '没有可创建的命中项'],
    [{ status: 413, code: 'FOLLOW_UP_TOO_LARGE' }, '读取上限'],
  ])('explains an empty or oversized server scope before creation', async (failure, text) => {
    preview.mockRejectedValueOnce(failure)
    const panel = await mount()
    await panel.start()
    await vi.waitFor(() => expect(panel.root.textContent).toContain(text))
    expect(panel.button('确认创建并打开跟进表')).toBeUndefined()
    expect(commit).not.toHaveBeenCalled()
  })

  it('clears source and preview labels after authorization refusal', async () => {
    preview.mockRejectedValueOnce({ status: 403 })
    const panel = await mount()
    await panel.start()
    await vi.waitFor(() => expect(panel.root.textContent).toContain('当前无法读取'))
    expect(panel.root.textContent).not.toContain('合成部件')
    expect(panel.button('确认创建并打开跟进表')).toBeUndefined()
  })

  it('does not offer creation for a query containing only undetermined records', async () => {
    query.mockResolvedValueOnce({ ...answer, matched: 0, distinctMaterials: null, rows: [answer.rows[1]] })
    const panel = await mount()
    panel.ask('哪些外购项还没回复？')
    await vi.waitFor(() => expect(panel.root.textContent).toContain('没有可生成跟进表的确定命中项'))
    panel.ask('把这些做成跟进表')
    await nextTick()
    expect(panel.root.textContent).toContain('只有确定命中的采购项才能生成跟进表')
    expect(panel.root.textContent).toContain('待判断部件')
    expect(panel.button('把这些做成跟进表')).toBeUndefined()
    expect(preview).not.toHaveBeenCalled()
    expect(list).not.toHaveBeenCalled()
  })

  it('distinguishes the personal-view audience and invalidates a draft when its Base is edited', async () => {
    preview.mockResolvedValueOnce({
      draftId: 'private', version: 1, baseId: 'base-2', baseName: 'Base B', name: '今日采购跟进', recordCount: 1,
      audience: 'actor_only', expiresAt: '2026-12-12T00:00:00Z', items: [{ label: '单人可见' }],
    })
    const panel = await mount()
    await panel.start()
    await vi.waitFor(() => expect(panel.root.textContent).toContain('只有发起人能查看'))
    const select = panel.root.querySelector('select')!
    select.value = 'base-1'
    select.dispatchEvent(new Event('change'))
    await nextTick()
    expect(panel.root.textContent).not.toContain('单人可见')
    expect(panel.button('确认创建并打开跟进表')).toBeUndefined()
  })

  it('drops late preview titles and invalidates the sending guard when the project changes', async () => {
    let finish!: (result: Awaited<ReturnType<typeof previewAssistantFollowUp>>) => void
    preview.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const panel = await mount()
    await panel.start()
    const guard = preview.mock.calls[0][3]
    panel.project.value = 'P2'
    await nextTick()
    expect(guard()).toBe(false)
    finish({ draftId: 'old', version: 1, baseId: 'base-2', baseName: 'Old', name: '今日采购跟进', recordCount: 1,
      audience: 'source_and_target', expiresAt: '2026-12-12T00:00:00Z', items: [{ label: '另一项目' }] })
    await Promise.resolve()
    await nextTick()
    expect(panel.root.textContent).not.toContain('另一项目')
    expect(panel.opened).not.toHaveBeenCalled()
  })

  it('does not navigate from a late commit after a session switch', async () => {
    let finish!: (result: Awaited<ReturnType<typeof commitAssistantFollowUp>>) => void
    commit.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const panel = await mount()
    await panel.start()
    await vi.waitFor(() => expect(panel.button('确认创建并打开跟进表')).toBeTruthy())
    panel.button('确认创建并打开跟进表')!.click()
    const previous = localStorage.getItem('auth_token')
    try {
      localStorage.setItem('auth_token', 'synthetic-switched-principal')
      notifyAuthPrincipalChange()
      expect(commit.mock.calls[0][1]()).toBe(false)
      finish({ baseId: 'base-2', sheetId: 'private-sheet', viewId: 'v', replayed: true })
      await Promise.resolve()
      await nextTick()
      expect(panel.opened).not.toHaveBeenCalled()
      expect(panel.root.textContent).not.toContain('合成部件')
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
      notifyAuthPrincipalChange()
    }
  })
})

describe('project-board shared procurement grid', () => {
  const shared: AssistantSharedViewDraft = {
    draftId: 'shared-draft', version: 1, name: '采购跟进', sheetId: target.sheetId, audience: 'sheet_readers', expiresAt: '2026-12-12T00:00:00Z',
    conditions: [
      { field: 'projectNo', operator: 'is', value: source.projectNo },
      { field: 'makeOrBuy', operator: 'is', value: source.purchaseOption },
      { field: 'active', operator: 'is', value: true },
      { field: 'procurementReply', operator: 'isEmpty' },
    ],
  }
  const previewShared = vi.mocked(previewAssistantSharedView)
  const commitShared = vi.mocked(commitAssistantSharedView)
  async function start(panel: ReturnType<typeof mount>) {
    query.mockResolvedValueOnce({ ...answer, rows: [...answer.rows], canSaveView: true })
    panel.ask('哪些外购项还没回复？')
    await vi.waitFor(() => expect(panel.button('保存共享筛选视图')).toBeTruthy())
    panel.ask('保存共享筛选视图。')
    await nextTick()
    panel.root.querySelector('.shared-view form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  }

  it('offers only users with view configuration rights a live shared grid', async () => {
    const panel = await mount()
    panel.ask('哪些外购项还没回复？')
    await vi.waitFor(() => expect(panel.root.textContent).toContain('合成部件'))
    expect(panel.button('保存共享筛选视图')).toBeUndefined()
    panel.ask('保存共享筛选视图')
    await nextTick()
    expect(panel.root.textContent).toContain('保存共享筛选视图需要视图配置权限')
    expect(panel.root.textContent).toContain('合成部件')
    expect(multitableClient.interpretStockPreparationAssistant).not.toHaveBeenCalled()
    expect(board).toHaveBeenCalledOnce()
    expect(previewShared).not.toHaveBeenCalled()
    expect(commitShared).not.toHaveBeenCalled()
    panel.ask('把这些做成跟进表')
    await vi.waitFor(() => expect(list).toHaveBeenCalledOnce())
    expect(panel.root.textContent).not.toContain('保存共享筛选视图需要视图配置权限')
  })

  it('shows the audience and all four rules, then retries the same draft and opens the saved live grid', async () => {
    previewShared.mockResolvedValueOnce(shared)
    commitShared.mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce({ sheetId: target.sheetId, viewId: 'saved', replayed: true })
    const panel = await mount()
    await start(panel)
    await vi.waitFor(() => expect(panel.root.textContent).toContain('当前表的读者'))
    expect(previewShared).toHaveBeenCalledWith(shared.name, source, expect.any(Function))
    expect(panel.root.querySelectorAll('.shared-view ol li')).toHaveLength(4)
    expect(panel.root.querySelector('.shared-view ol')?.textContent).toContain(source.purchaseOption)
    expect(commitShared).not.toHaveBeenCalled()
    panel.button('确认保存并打开共享视图')!.click()
    await vi.waitFor(() => expect(panel.root.textContent).toContain('请重试'))
    panel.button('确认保存并打开共享视图')!.click()
    await vi.waitFor(() => expect(panel.opened).toHaveBeenCalledWith({ sheetId: target.sheetId, viewId: 'saved' }))
    expect(commitShared.mock.calls[0][0]).toBe(commitShared.mock.calls[1][0])
  })

  it('offers a controlled follow-up table for a personal selection and refuses changed preview rules', async () => {
    previewShared.mockRejectedValueOnce({ code: 'SHARED_VIEW_RESTRICTED', status: 409 })
      .mockResolvedValueOnce({ ...shared, conditions: shared.conditions.slice(0, 2) })
    const panel = await mount()
    await start(panel)
    await vi.waitFor(() => expect(panel.root.textContent).toContain('可创建受控跟进表'))
    panel.root.querySelector('.shared-view form')!.dispatchEvent(new Event('submit', { cancelable: true }))
    await vi.waitFor(() => expect(panel.root.textContent).toContain('请重试'))
    expect(panel.button('确认保存并打开共享视图')).toBeUndefined()
    expect(panel.button('把这些做成跟进表')).toBeTruthy()
    expect(commitShared).not.toHaveBeenCalled()
  })

  it('discards a delayed preview after switching projects', async () => {
    let finish!: (data: AssistantSharedViewDraft) => void
    previewShared.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const panel = await mount()
    await start(panel)
    const guard = previewShared.mock.calls[0][2]
    panel.project.value = 'P2'
    await nextTick()
    expect(guard()).toBe(false)
    finish(shared)
    await nextTick()
    expect(panel.root.textContent).not.toContain(source.purchaseOption)
    expect(commitShared).not.toHaveBeenCalled()
  })
})
