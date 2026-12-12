import { createApp, h, nextTick, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Assistant from '../src/components/integration/stockPreparation/StockPreparationBoardAssistant.vue'
import { multitableClient } from '../src/multitable/api/client'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import { readChangeExplanation } from '../src/services/integration/stockPreparation/changeAssistant'
import { readOperationsAnswer } from '../src/services/integration/stockPreparation/operationsAssistant'
import { readStockPreparationProjectBoard, type StockPreparationProjectBoard } from '../src/services/integration/stockPreparation/projectBoard'

vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ locale: ref('en-US') }) }))
vi.mock('../src/multitable/api/client', () => ({ multitableClient: { interpretStockPreparationAssistant: vi.fn() } }))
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
