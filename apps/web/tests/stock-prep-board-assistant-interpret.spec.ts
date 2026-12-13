import { createApp, h, nextTick, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import business from '../../../scripts/ops/fixtures/qian-nlu-business.json'
import validation from '../../../scripts/ops/fixtures/qian-nlu-purchase-validation.json'
import Assistant from '../src/components/integration/stockPreparation/StockPreparationBoardAssistant.vue'
import { multitableClient } from '../src/multitable/api/client'
import type { MetaFieldType } from '../src/multitable/types'
import { apiFetch } from '../src/utils/api'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import { BOARD_QUESTIONS, routeBoardQuestion } from '../src/services/integration/stockPreparation/boardAssistant'
import { readChangeExplanation } from '../src/services/integration/stockPreparation/changeAssistant'
import { readOperationsAnswer } from '../src/services/integration/stockPreparation/operationsAssistant'
import { readStockPreparationProjectBoard, type StockPreparationProjectBoard } from '../src/services/integration/stockPreparation/projectBoard'

vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ locale: ref('en-US') }) }))
vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))
vi.mock('../src/multitable/api/client', () => ({ multitableClient: {
  interpretStockPreparationAssistant: vi.fn(), businessAssistantCapabilities: vi.fn(), loadAssistantView: vi.fn(),
  listBases: vi.fn(), patchRecords: vi.fn(),
} }))
vi.mock('../src/services/integration/stockPreparation/projectBoard', () => ({ readStockPreparationProjectBoard: vi.fn() }))
vi.mock('../src/services/integration/stockPreparation/changeAssistant', () => ({ readChangeExplanation: vi.fn() }))
vi.mock('../src/services/integration/stockPreparation/operationsAssistant', () => ({ readOperationsAnswer: vi.fn() }))

const target = { sheetId: 'source-sheet', viewId: 'fill-view' }
const board = { projectNo: 'P1', tenantId: 'synthetic', assistantEnabled: true, pullTargetReady: true,
  activePulledRowCount: 7, pulledRowCountBounded: false, fillTarget: target } as StockPreparationProjectBoard
const read = vi.mocked(readStockPreparationProjectBoard)
const interpret = vi.mocked(multitableClient.interpretStockPreparationAssistant)
const operations = vi.mocked(readOperationsAnswer)
let dispose: (() => void) | undefined

async function mount() {
  const project = ref('P1')
  const root = document.createElement('div')
  const app = createApp({ render: () => h(Assistant, { projectNo: project.value, scope: {}, target, canReadPlan: true }) })
  app.mount(root)
  dispose = () => app.unmount()
  root.querySelector<HTMLButtonElement>('[data-testid="open-stock-prep-assistant"]')!.click()
  await nextTick()
  const input = root.querySelector('input')!
  function setQuestion(question: string) {
    input.value = question
    input.dispatchEvent(new Event('input'))
  }
  function ask(question: string) {
    setQuestion(question)
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  }
  const button = (text: string) => [...root.querySelectorAll('button')].find(button => button.textContent?.trim() === text)
  return { root, project, ask, setQuestion, button }
}

beforeEach(() => {
  vi.resetAllMocks()
  read.mockResolvedValue(board)
  interpret.mockResolvedValue({ available: true, intent: 'warehouse_status' })
  operations.mockResolvedValue({ kind: 'answer', source: { zh: '合成视图', en: 'Synthetic view' },
    lines: [{ zh: '已核对', en: 'Verified visible warehouse marks' }], action: 'project' })
})
afterEach(() => { dispose?.() })

describe('conversational purchase questions', () => {
  const zh = ['帮我看看哪些外购件还没回音啊？', '只看外购', '这几条里还有哪些没做完的？', '还剩几条？']
  const en = ['Show me the purchases with no reply yet.', 'Purchased items only', 'Which of those are still open?', 'How many of them are left?']
  const loadView = vi.mocked(multitableClient.loadAssistantView)

  beforeEach(() => {
    const bindings = {
      projectNo: 'project', active: 'active', makeOrBuy: 'choice', procurementReply: 'reply',
      procurementDone: 'done', procurementReplyDate: 'date', componentName: 'name',
    }
    const types: Record<string, MetaFieldType> = { active: 'boolean', choice: 'select', done: 'boolean', date: 'date' }
    const ids = Object.values(bindings)
    vi.mocked(multitableClient.businessAssistantCapabilities).mockResolvedValue({ enabled: true, mode: 'inherit', canManage: false })
    loadView.mockImplementation(async ({ limit }) => ({
      id: target.sheetId,
      view: { id: target.viewId, sheetId: target.sheetId, name: 'Purchases', type: 'grid' },
      fields: ids.map(id => ({
        id, name: id, type: types[id] ?? 'string',
        options: id === 'choice' ? [{ value: business.purchaseOption }, { value: '自制' }] : undefined,
      })),
      rows: business.purchases.slice(0, limit).map(p => ({ id: p.id, version: 1, data: { ...p, name: 'Part ' + p.id } })),
      meta: {
        stockPreparationProcurementFields: bindings,
        permissions: {
          viewPermissions: { [target.viewId]: { canAccess: true, canConfigure: false, canDelete: false } },
          fieldPermissions: Object.fromEntries(ids.map(id => [id, { visible: true, readOnly: true }])),
        },
      },
    }))
  })

  afterEach(() => {
    expect(multitableClient.listBases).not.toHaveBeenCalled()
    expect(multitableClient.patchRecords).not.toHaveBeenCalled()
    expect(apiFetch).not.toHaveBeenCalled()
  })

  async function awaitingReply(question: string, choice: string) {
    const { root, ask, button } = await mount()
    const rows = () => [...root.querySelectorAll('[role=status] section li button')].map(b => b.textContent?.trim())
    const submit = async (text: string) => {
      ask(text)
      await nextTick()
      await vi.waitFor(() => expect(button('Ask')?.disabled).toBe(false), { interval: 5 })
    }
    await submit(question)
    expect(interpret).not.toHaveBeenCalled()
    expect(button(business.purchaseOption)).toBeTruthy()
    expect(rows()).toEqual([])
    await submit(choice)
    expect(rows()).toEqual(['Part A', 'Part C'])
    expect(interpret).not.toHaveBeenCalled()
    return { root, submit, rows, button }
  }

  it.each([
    ['Chinese', ...zh],
    ['English', ...en],
    ['alternating Chinese and English', zh[0], en[1], zh[2], en[3]],
  ])('narrows and counts locally in %s', async (_language, first, choice, narrow, count) => {
    const { root, submit, rows } = await awaitingReply(first, choice)
    await submit(narrow)
    expect(root.querySelector('[data-testid=purchase-context]')?.textContent).toContain('Awaiting reply and unfinished')
    expect(root.querySelector('[data-testid=purchase-count]')).toBeNull()
    expect(rows()).toEqual(['Part A'])
    await submit(count)
    expect(root.querySelector('[data-testid=purchase-count] strong')?.textContent).toBe('1')
    expect(rows()).toEqual(['Part A'])
    expect(interpret).not.toHaveBeenCalled()
    expect(loadView).toHaveBeenCalledTimes(4)
    for (const [params] of loadView.mock.calls.slice(1)) {
      expect(JSON.parse(params.viewerFilter!)).toEqual({ conditions: [{ fieldId: 'project', operator: 'is', value: 'P1' }] })
    }
  })

  // Replay the same frozen questions in the component. A local hit must return
  // the annotated rows and presentation. An unresolved prompt cannot read rows.
  it.each(validation)('checks the offline board result for $id', async ({ question, expectedIntent, request }) => {
    interpret.mockResolvedValueOnce({ available: false, intent: 'clarify' })
    const { root, ask, button } = await mount()
    ask(question)
    await nextTick()
    await vi.waitFor(() => expect(button('Ask')?.disabled).toBe(false), { interval: 5 })
    const rows = () => [...root.querySelectorAll('[role=status] section li button')].map(b => b.textContent?.trim())
    expect(rows()).toEqual([])
    expect(operations).not.toHaveBeenCalled()
    if (expectedIntent === 'clarify' || routeBoardQuestion(question).kind === 'unrecognized') {
      expect(interpret.mock.calls).toEqual([[target.sheetId, question]])
      expect(root.textContent).toContain('temporarily unavailable')
      expect(root.querySelector('[data-testid=purchase-context]')).toBeNull()
      expect(multitableClient.businessAssistantCapabilities).not.toHaveBeenCalled()
      expect(loadView).not.toHaveBeenCalled()
      return
    }
    expect(interpret).not.toHaveBeenCalled()
    expect(loadView.mock.calls).toEqual([[{ ...target, limit: 1, offset: 0 }]])
    button(business.purchaseOption)!.click()
    const expected = expectedIntent === 'unanswered_purchases' ? ['Part A', 'Part C'] : ['Part B', 'Part A']
    await vi.waitFor(() => expect(rows()).toEqual(expected), { interval: 5 })
    expect(root.querySelector('[data-testid=purchase-count] strong')?.textContent)
      .toBe(request === 'count' ? String(expected.length) : undefined)
    expect(loadView).toHaveBeenCalledTimes(2)
    expect(interpret).not.toHaveBeenCalled()
  })

  describe('purchase suggestions awaiting a display choice', () => {
    const suggestion = '[data-testid=purchase-suggestion]'
    const unresolved = validation.filter(row => row.category === 'supported' && routeBoardQuestion(row.question).kind === 'unrecognized')

    // Feed the annotated intent as a synthetic suggestion. This tests the user's
    // choice and the subsequent scoped read, without scoring a model prediction.
    it.each(unresolved)('waits for the user to choose $request for $id', async ({ question, expectedIntent, request }) => {
      if (expectedIntent !== 'unanswered_purchases' && expectedIntent !== 'unfinished_purchases') throw new Error('Invalid purchase fixture')
      interpret.mockResolvedValueOnce({ available: true, intent: expectedIntent })
      const { root, ask, button } = await mount()
      const rows = () => [...root.querySelectorAll('[role=status] section li button')].map(b => b.textContent?.trim())
      ask(question)
      await nextTick()
      await vi.waitFor(() => expect(button('Ask')?.disabled).toBe(false), { interval: 5 })
      expect([...root.querySelectorAll(suggestion + ' button')].map(b => b.textContent?.trim())).toEqual(['View list', 'Show count'])
      expect(button('Run this question')).toBeUndefined()
      expect(root.querySelector('input')?.value).toBe(question)
      expect(rows()).toEqual([])
      expect(read).toHaveBeenCalledOnce()
      expect(multitableClient.businessAssistantCapabilities).not.toHaveBeenCalled()
      expect(loadView).not.toHaveBeenCalled()

      const count = request === 'count'
      const unanswered = expectedIntent === 'unanswered_purchases'
      const quantity = unanswered ? 'How many purchases have no reply?' : 'How many purchases are unfinished?'
      const list = BOARD_QUESTIONS.find(item => item.id === expectedIntent)!.en
      button(count ? 'Show count' : 'View list')!.click()
      await vi.waitFor(() => expect(button(business.purchaseOption)).toBeTruthy(), { interval: 5 })
      expect(root.querySelector('input')?.value).toBe(count ? quantity : list)
      expect(root.querySelector(suggestion)).toBeNull()
      expect(loadView.mock.calls).toEqual([[{ ...target, limit: 1, offset: 0 }]])
      expect(rows()).toEqual([])
      button(business.purchaseOption)!.click()
      const expected = unanswered ? ['Part A', 'Part C'] : ['Part B', 'Part A']
      await vi.waitFor(() => expect(rows()).toEqual(expected), { interval: 5 })
      expect(root.querySelector('[data-testid=purchase-count] strong')?.textContent).toBe(count ? '2' : undefined)
      expect(loadView).toHaveBeenCalledTimes(2)
      expect(loadView).toHaveBeenLastCalledWith({
        ...target, limit: 200, offset: 0,
        viewerFilter: JSON.stringify({ conditions: [{ fieldId: 'project', operator: 'is', value: board.projectNo }] }),
      })
      expect(interpret.mock.calls).toEqual([[target.sheetId, question]])
    })

    it.each([
      ['edited input', 'View list', null],
      ['view', 'Show count', { fillTarget: { ...target, viewId: 'other' } }],
      ['tenant', 'View list', { tenantId: 'other' }],
    ] as const)('discards a purchase suggestion after a change to %s', async (_field, action, change) => {
      const panel = await mount()
      const original = 'Which purchases still need attention?'
      interpret.mockResolvedValueOnce({ available: true, intent: 'unfinished_purchases' })
      panel.ask(original)
      await vi.waitFor(() => expect(panel.button(action)).toBeTruthy(), { interval: 5 })
      if (change) {
        read.mockResolvedValueOnce({ ...board, ...change })
        panel.button(action)!.click()
        await vi.waitFor(() => expect(panel.root.textContent).toContain('The assistant result for this project is unavailable.'), { interval: 5 })
        expect(read).toHaveBeenCalledTimes(2)
      } else {
        panel.setQuestion('Something else')
        panel.setQuestion(original)
        await nextTick()
        expect(read).toHaveBeenCalledOnce()
      }
      expect(panel.root.querySelector(suggestion)).toBeNull()
      expect(interpret).toHaveBeenCalledOnce()
      expect(multitableClient.businessAssistantCapabilities).not.toHaveBeenCalled()
      expect(loadView).not.toHaveBeenCalled()
    })
  })

  describe('guided purchase retries', () => {
    const unanswered = 'How many purchases have no reply?'
    const unfinished = 'How many purchases are unfinished?'
    const vague = 'Which purchases still need attention?'
    const retry = '[data-testid=purchase-retry]'

    it.each([
      { available: false, question: vague, selected: unanswered, expected: ['Part A', 'Part C'] },
      { available: true, question: '采购这边卡在哪儿了？', selected: unfinished, expected: ['Part B', 'Part A'] },
    ])('starts a new scoped count only after explicit choice (available=$available)', async ({ available, question, selected, expected }) => {
      const { root, submit, rows, button } = await awaitingReply(en[0], en[1])
      await submit(en[2])
      expect(rows()).toEqual(['Part A'])
      loadView.mockClear()
      vi.mocked(multitableClient.businessAssistantCapabilities).mockClear()
      interpret.mockResolvedValueOnce({ available, intent: 'clarify' })
      await submit(question)
      expect([...root.querySelectorAll(retry + ' button')].map(b => b.textContent?.trim())).toEqual([unanswered, unfinished])
      expect(button('Run this question')).toBeUndefined()
      expect(root.querySelector('[data-testid=purchase-context]')).toBeNull()
      expect(rows()).toEqual([])
      expect(loadView).not.toHaveBeenCalled()
      expect(multitableClient.businessAssistantCapabilities).not.toHaveBeenCalled()

      button(selected)!.click()
      await vi.waitFor(() => expect(button(business.purchaseOption)).toBeTruthy(), { interval: 5 })
      expect(root.querySelector('input')?.value).toBe(selected)
      expect(root.querySelector(retry)).toBeNull()
      expect(rows()).toEqual([])
      expect(loadView.mock.calls).toEqual([[{ ...target, limit: 1, offset: 0 }]])
      button(business.purchaseOption)!.click()
      await vi.waitFor(() => expect(rows()).toEqual(expected), { interval: 5 })
      expect(root.querySelector('[data-testid=purchase-count] strong')?.textContent).toBe('2')
      expect(loadView).toHaveBeenCalledTimes(2)
      expect(loadView).toHaveBeenLastCalledWith({
        ...target, limit: 200, offset: 0,
        viewerFilter: JSON.stringify({ conditions: [{ fieldId: 'project', operator: 'is', value: board.projectNo }] }),
      })
      expect(interpret.mock.calls).toEqual([[target.sheetId, question]])
    })

    async function offeredRetry(available: boolean) {
      const panel = await mount()
      interpret.mockResolvedValueOnce({ available, intent: 'clarify' })
      panel.ask(vague)
      await vi.waitFor(() => expect(panel.button(unfinished)).toBeTruthy(), { interval: 5 })
      return panel
    }

    it('removes both choices when the original question is edited and restored', async () => {
      const panel = await offeredRetry(true)
      panel.setQuestion('Something else')
      panel.setQuestion(vague)
      await nextTick()
      expect(panel.root.querySelector(retry)).toBeNull()
      expect(loadView).not.toHaveBeenCalled()
      expect(interpret).toHaveBeenCalledOnce()
    })

    it.each([
      ['view', { fillTarget: { ...target, viewId: 'other' } }],
      ['tenant', { tenantId: 'other' }],
    ] as const)('rejects the chosen read if its %s has changed', async (_field, change) => {
      const panel = await offeredRetry(false)
      read.mockResolvedValueOnce({ ...board, ...change })
      panel.button(unfinished)!.click()
      await vi.waitFor(() => expect(panel.root.textContent).toContain('The assistant result for this project is unavailable.'), { interval: 5 })
      expect(read).toHaveBeenCalledTimes(2)
      expect(panel.root.querySelector(retry)).toBeNull()
      expect(loadView).not.toHaveBeenCalled()
      expect(interpret).toHaveBeenCalledOnce()
    })

    it.each([
      [vague, 'unfinished_purchases'],
      ['How is the warehouse doing?', 'clarify'],
    ] as const)('keeps purchase retries out of unrelated or resolved input %s', async (question, intent) => {
      const panel = await mount()
      interpret.mockResolvedValueOnce({ available: true, intent })
      panel.ask(question)
      await nextTick()
      await vi.waitFor(() => expect(panel.button('Ask')?.disabled).toBe(false), { interval: 5 })
      expect(interpret).toHaveBeenCalledOnce()
      expect(panel.root.querySelector(retry)).toBeNull()
      expect(panel.button('Run this question')).toBeUndefined()
      expect(!!panel.root.querySelector('[data-testid=purchase-suggestion]')).toBe(intent !== 'clarify')
      expect(loadView).not.toHaveBeenCalled()
    })
  })

  it.each([
    ['a different project', '帮我看看 P2 项目哪些外购件还没回音啊？'],
    ['an additional filter', 'Which of those are still open for supplier Alpha?'],
    ['a write request', '这几条里还有哪些没做完的？帮我都改成已完成。'],
    ['two conditions together', 'Show me the purchases with no reply yet and still open.'],
  ])('does not execute a partial match containing %s', async (_reason, question) => {
    const { root, submit, rows, button } = await awaitingReply('查未回复', '只看外购')
    interpret.mockResolvedValue({ available: true, intent: 'unfinished_purchases' })
    await submit(question)
    expect(interpret).toHaveBeenCalledWith(target.sheetId, question)
    expect(button('Run this question')).toBeUndefined()
    expect(button('View list')).toBeTruthy()
    expect(button('Show count')).toBeTruthy()
    expect(root.querySelector('[data-testid=purchase-context]')).toBeNull()
    expect(rows()).toEqual([])
    expect(loadView).toHaveBeenCalledTimes(2)
    expect(multitableClient.businessAssistantCapabilities).toHaveBeenCalledTimes(2)
  })
})

describe('project-scoped natural questions', () => {
  it('requires confirmation of a supported interpretation, then reads fresh evidence', async () => {
    const panel = await mount()
    panel.ask('Is the warehouse finished with my project yet?')
    await vi.waitFor(() => expect(panel.button('Run this question')).toBeTruthy())
    expect(interpret).toHaveBeenCalledWith(target.sheetId, 'Is the warehouse finished with my project yet?')
    expect(operations).not.toHaveBeenCalled()
    expect(panel.root.textContent).toContain('Confirm this question about the current project')
    panel.button('Run this question')!.click()
    await vi.waitFor(() => expect(panel.root.textContent).toContain('Verified visible warehouse marks'))
    expect(read).toHaveBeenCalledTimes(2)
    expect(operations).toHaveBeenCalledWith('warehouse_status', board, {}, expect.any(Function))
    expect(panel.root.textContent).toContain('Synthetic view')
  })

  it('refuses a changed project binding before sending a question to the model', async () => {
    read.mockResolvedValue({ ...board, fillTarget: { ...target, sheetId: 'other' } })
    const panel = await mount()
    panel.ask('What remains for the warehouse?')
    await vi.waitFor(() => expect(panel.root.textContent).toContain('unavailable'))
    expect(interpret).not.toHaveBeenCalled()
    expect(operations).not.toHaveBeenCalled()
  })

  it('keeps board read failures distinct from unavailable interpretation', async () => {
    read.mockRejectedValueOnce(new Error('internal board failure'))
    const panel = await mount()
    panel.ask('How is the warehouse doing?')
    await vi.waitFor(() => expect(panel.root.textContent).toContain('The assistant result for this project is unavailable.'))
    expect(panel.root.textContent).not.toContain('internal board failure')
    expect(interpret).not.toHaveBeenCalled()
  })

  it.each(['offline', 'failed', 'clarify', 'unknown'] as const)('keeps fixed questions usable when interpretation is %s', async mode => {
    if (mode === 'failed') interpret.mockRejectedValue(new Error('internal failure details'))
    else interpret.mockResolvedValue({ available: mode !== 'offline', intent: mode === 'unknown' ? 'unsupported_action' as never : 'clarify' })
    const panel = await mount()
    panel.ask('Show me the interesting things')
    const offline = mode === 'offline' || mode === 'failed'
    await vi.waitFor(() => expect(panel.root.textContent).toContain('Choose a question below'))
    expect(panel.root.textContent).not.toContain('internal failure details')
    expect(panel.root.textContent?.includes('temporarily unavailable')).toBe(offline)
    expect(panel.button('Run this question')).toBeUndefined()
    panel.ask('How many active stock-preparation rows are there?')
    await vi.waitFor(() => expect(panel.root.textContent).toContain('7 active stock-preparation rows'))
    expect(interpret).toHaveBeenCalledOnce()
  })

  it.each([
    ['sheet', { fillTarget: { ...target, sheetId: 'other' } }],
    ['view', { fillTarget: { ...target, viewId: 'other' } }],
    ['tenant', { tenantId: 'other' }],
    ['readiness', { pullTargetReady: false }],
  ] as const)('refuses an interpretation after a change in %s on the same project', async (_field, change) => {
    const panel = await mount()
    panel.ask('How is the warehouse doing?')
    await vi.waitFor(() => expect(panel.button('Run this question')).toBeTruthy())
    read.mockResolvedValueOnce({ ...board, ...change })
    panel.button('Run this question')!.click()
    await vi.waitFor(() => expect(panel.root.textContent).toContain('unavailable'))
    expect(panel.button('Run this question')).toBeUndefined()
    expect(operations).not.toHaveBeenCalled()
    expect(interpret).toHaveBeenCalledOnce()
  })

  it('discards a late confirmed answer after the question was edited and restored', async () => {
    let finish!: (value: Awaited<ReturnType<typeof readOperationsAnswer>>) => void
    operations.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const panel = await mount()
    const original = 'How is the warehouse doing?'
    panel.ask(original)
    await vi.waitFor(() => expect(panel.button('Run this question')).toBeTruthy())
    panel.button('Run this question')!.click()
    await vi.waitFor(() => expect(operations).toHaveBeenCalledOnce())
    panel.setQuestion('Whose turn is it?')
    panel.setQuestion(original)
    finish({ kind: 'answer', source: { zh: '旧来源', en: 'Old source' }, lines: [{ zh: '旧结果', en: 'Old result' }] })
    await vi.waitFor(() => expect(panel.button('Ask')?.disabled).toBe(false))
    expect(panel.root.querySelector('[role=status]')?.textContent?.trim()).toBe('')
    expect(operations.mock.calls[0][3]()).toBe(false)
  })

  it('drops a late drawing prompt after a direct question is edited and allows a fresh query', async () => {
    let finish!: (value: StockPreparationProjectBoard) => void
    read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const panel = await mount()
    panel.ask('Review a BOM change')
    panel.setQuestion('How many active rows are there?')
    finish(board)
    await vi.waitFor(() => expect(panel.button('Ask')?.disabled).toBe(false))
    expect(panel.button('Find candidate rows')).toBeUndefined()
    panel.ask('How many active rows are there?')
    await vi.waitFor(() => expect(panel.root.textContent).toContain('7 active stock-preparation rows'))
    expect(interpret).not.toHaveBeenCalled()
  })

  it('stops opening a record when the question changes during its fresh board check', async () => {
    const changes = vi.mocked(readChangeExplanation)
    changes.mockResolvedValueOnce({
      source: { zh: '变更', en: 'Changes' }, lines: [],
      evidence: [{ id: 'synthetic-row', label: 'Synthetic part', manual: false }],
    })
    const panel = await mount()
    panel.ask('What changed in the live stock-preparation project?')
    await vi.waitFor(() => expect(panel.button('Synthetic part')).toBeTruthy())
    let finish!: (value: StockPreparationProjectBoard) => void
    read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    panel.button('Synthetic part')!.click()
    await nextTick()
    panel.setQuestion('Whose turn is it?')
    finish(board)
    await vi.waitFor(() => expect(panel.button('Ask')?.disabled).toBe(false))
    expect(changes).toHaveBeenCalledOnce()
    expect(panel.root.querySelector('[role=status]')?.textContent?.trim()).toBe('')
  })

  it('rechecks current access after the interpretation is confirmed', async () => {
    const panel = await mount()
    panel.ask('How is the warehouse doing?')
    await vi.waitFor(() => expect(panel.button('Run this question')).toBeTruthy())
    read.mockResolvedValue({ ...board, assistantEnabled: false })
    panel.button('Run this question')!.click()
    await vi.waitFor(() => expect(panel.root.textContent).toContain('unavailable'))
    expect(operations).not.toHaveBeenCalled()
  })

  it('discards a late model response after the project or typed question changes', async () => {
    let finish!: (value: Awaited<ReturnType<typeof multitableClient.interpretStockPreparationAssistant>>) => void
    interpret.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const panel = await mount()
    panel.ask('How is the warehouse doing?')
    await vi.waitFor(() => expect(interpret).toHaveBeenCalledOnce())
    panel.setQuestion('Another question')
    finish({ available: true, intent: 'warehouse_status' })
    await vi.waitFor(() => expect(panel.button('Ask')?.disabled).toBe(false))
    expect(panel.button('Run this question')).toBeUndefined()
    panel.ask('How is the warehouse doing?')
    await vi.waitFor(() => expect(panel.button('Run this question')).toBeTruthy())
    panel.project.value = 'P2'
    await nextTick()
    expect(panel.button('Run this question')).toBeUndefined()
    expect(operations).not.toHaveBeenCalled()
  })

  it('clears the pending interpretation when the signed-in user changes', async () => {
    const panel = await mount()
    panel.ask('How is the warehouse doing?')
    await vi.waitFor(() => expect(panel.button('Run this question')).toBeTruthy())
    const previous = localStorage.getItem('auth_token')
    try {
      localStorage.setItem('auth_token', 'synthetic-session-switch')
      notifyAuthPrincipalChange()
      await vi.waitFor(() => expect(panel.button('Run this question')).toBeUndefined())
      expect(operations).not.toHaveBeenCalled()
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
      notifyAuthPrincipalChange()
    }
  })

  it('discards a response when the question was edited and then changed back', async () => {
    let finish!: (value: Awaited<ReturnType<typeof multitableClient.interpretStockPreparationAssistant>>) => void
    interpret.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const panel = await mount()
    const original = 'How is the warehouse doing?'
    panel.ask(original)
    await vi.waitFor(() => expect(interpret).toHaveBeenCalledOnce())
    panel.setQuestion('A different question')
    panel.setQuestion(original)
    finish({ available: true, intent: 'warehouse_status' })
    await vi.waitFor(() => expect(panel.button('Ask')?.disabled).toBe(false))
    expect(panel.button('Run this question')).toBeUndefined()
    expect(operations).not.toHaveBeenCalled()
  })

  it('does not route a missing report to a possibly writable sync control', async () => {
    operations.mockResolvedValue({ kind: 'answer', source: { zh: '试算', en: 'Preview' },
      lines: [{ zh: '暂无完整报告', en: 'No complete report; use the project pull workflow with a pull operator.' }], action: 'preview' } as never)
    const panel = await mount()
    panel.ask('Which missing BOM components block the pull?')
    await vi.waitFor(() => expect(panel.root.textContent).toContain('No complete report'))
    expect(interpret).not.toHaveBeenCalled()
    expect(panel.button('Open the project pull preview entry')).toBeUndefined()
    expect(operations).toHaveBeenCalledOnce()
  })

  it('drops pending suggestions on a token-only storage event without an auth notification', async () => {
    const panel = await mount()
    panel.ask('How is the warehouse doing?')
    await vi.waitFor(() => expect(panel.button('Run this question')).toBeTruthy())
    const previous = localStorage.getItem('auth_token')
    try {
      localStorage.setItem('auth_token', 'synthetic-storage-switch')
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token', newValue: 'synthetic-storage-switch' }))
      await vi.waitFor(() => expect(panel.button('Run this question')).toBeUndefined())
      expect(operations).not.toHaveBeenCalled()
      expect(read).toHaveBeenCalledOnce()
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('binds confirmation to the session that produced the suggestion even before a storage event', async () => {
    const panel = await mount()
    panel.ask('How is the warehouse doing?')
    await vi.waitFor(() => expect(panel.button('Run this question')).toBeTruthy())
    const previous = localStorage.getItem('auth_token')
    try {
      localStorage.setItem('auth_token', 'synthetic-unannounced-switch')
      panel.button('Run this question')!.click()
      await nextTick()
      expect(read).toHaveBeenCalledOnce()
      expect(operations).not.toHaveBeenCalled()
      expect(panel.button('Run this question')).toBeUndefined()
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it.each(['focus', 'storage'])('removes rendered business details on a token-only %s transition', async event => {
    const panel = await mount()
    panel.ask('Has warehouse work been completed?')
    await vi.waitFor(() => expect(panel.root.textContent).toContain('Verified visible warehouse marks'))
    const previous = localStorage.getItem('auth_token')
    try {
      localStorage.setItem('auth_token', 'synthetic-rendered-switch')
      window.dispatchEvent(new Event(event))
      await vi.waitFor(() => expect(panel.root.textContent).not.toContain('Verified visible warehouse marks'))
      expect(operations).toHaveBeenCalledOnce()
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })
})
