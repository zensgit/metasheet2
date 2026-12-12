import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref } from 'vue'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import Assistant from '../src/components/integration/stockPreparation/StockPreparationBoardAssistant.vue'
import { BOARD_QUESTIONS } from '../src/services/integration/stockPreparation/boardAssistant'
import { readStockPreparationProjectBoard, type StockPreparationProjectBoard } from '../src/services/integration/stockPreparation/projectBoard'

vi.mock('../src/services/integration/stockPreparation/projectBoard', () => ({ readStockPreparationProjectBoard: vi.fn() }))
vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ locale: ref('zh-CN') }) }))
import { readChangeExplanation } from '../src/services/integration/stockPreparation/changeAssistant'
vi.mock('../src/services/integration/stockPreparation/changeAssistant', () => ({ readChangeExplanation: vi.fn() }))
import { readProcurementFollowUp } from '../src/services/integration/stockPreparation/procurementAssistant'
vi.mock('../src/services/integration/stockPreparation/procurementAssistant', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/integration/stockPreparation/procurementAssistant')>(),
  readProcurementFollowUp: vi.fn(),
}))
const followUp = vi.mocked(readProcurementFollowUp)
const read = vi.mocked(readStockPreparationProjectBoard)
let dispose: (() => void) | undefined

async function openPanel() {
  const project = ref('P1')
  const root = document.createElement('div')
  const app = createApp(defineComponent({ setup: () => () => h(Assistant, { projectNo: project.value, scope: {} }) }))
  app.mount(root)
  root.querySelector<HTMLButtonElement>('[data-testid="open-stock-prep-assistant"]')!.click()
  await nextTick()
  dispose = () => app.unmount()
  function ask(question: string) {
    const input = root.querySelector('input')!
    input.value = question
    input.dispatchEvent(new Event('input'))
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  }
  return { project, root, ask }
}

afterEach(() => { dispose?.(); read.mockReset(); followUp.mockReset(); vi.mocked(readChangeExplanation).mockReset() })
function board(): StockPreparationProjectBoard {
  return { assistantEnabled: true, projectNo: 'P1', pullTargetReady: true, activePulledRowCount: 17, pulledRowCountBounded: false } as StockPreparationProjectBoard
}

describe('project board assistant', () => {
  it('reads on demand, shows provenance and drops the previous answer on refusal', async () => {
    read.mockResolvedValueOnce(board()).mockRejectedValueOnce(new Error('permission changed'))
    const { root, ask } = await openPanel()
    const dialog = root.querySelector('[data-testid="stock-prep-assistant"]')
    expect(dialog?.getAttribute('role')).toBe('dialog')
    expect(root.querySelector('[data-testid="open-stock-prep-assistant"]')?.getAttribute('aria-label')).toBe('问小千')
    expect(dialog?.querySelector('h2')?.textContent).toBe('小千')
    expect(dialog?.querySelector('header p')?.textContent).toBe('项目 P1')
    expect(read).not.toHaveBeenCalled()
    const question = BOARD_QUESTIONS.find(q => q.id === 'active_rows')!.zh
    ask(question)
    await vi.waitFor(() => expect(root.querySelector('[role=status]')?.textContent).toContain('17'))
    expect(root.textContent).toContain('来源：项目看板')
    ask(question)
    await vi.waitFor(() => expect(root.textContent).toContain('当前无法读取'))
    expect(root.textContent).not.toContain('17')
  })

  it('clarifies unsupported questions without reading any data', async () => {
    const { root, ask } = await openPanel()
    ask('给我看看全公司的采购报价')
    await nextTick()
    expect(root.textContent).toContain('请选择下方的常用问题')
    expect(read).not.toHaveBeenCalled()
  })

  it('drops a late answer for a previously opened project', async () => {
    let finish!: (data: StockPreparationProjectBoard) => void
    read.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const { project, root, ask } = await openPanel()
    ask(BOARD_QUESTIONS[0].zh)
    project.value = 'P2'
    await nextTick()
    finish(board())
    await Promise.resolve()
    await nextTick()
    expect(root.querySelector('[role=status]')?.textContent?.trim()).toBe('')
  })

  it('clears a rendered answer after the user session changes', async () => {
    read.mockResolvedValue(board())
    const { root, ask } = await openPanel()
    ask(BOARD_QUESTIONS.find(item => item.id === 'active_rows')!.zh)
    await vi.waitFor(() => expect(root.textContent).toContain('来源：项目看板'))
    const previous = localStorage.getItem('auth_token')
    try {
      localStorage.setItem('auth_token', 'synthetic-switched-session')
      notifyAuthPrincipalChange()
      await Promise.resolve()
      await nextTick()
      expect(root.querySelector('[role=status]')?.textContent?.trim()).toBe('')
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
      notifyAuthPrincipalChange()
    }
  })

  it('runs purchase clarification and a fresh authorized query from the board buttons', async () => {
    const target = { sheetId: 'test-sheet', viewId: 'fill' }
    const source = { ...target, projectFieldId: 'project', fieldId: 'make' }
    const choice = { ...source, value: '采购选项' }
    read.mockResolvedValue({ ...board(), fillTarget: target })
    followUp.mockResolvedValueOnce({ kind: 'choose', source, options: ['采购选项', '自制选项'] })
      .mockResolvedValueOnce({
        kind: 'answer', choice, viewName: '备料填写', reviewed: 3, matched: 1, distinctMaterials: null,
        rows: [{ group: 'unanswered', id: 'demo', label: '合成零件', manual: true, replyDate: null }],
      })
    const { root } = await openPanel()
    const button = (label: string) => Array.from(root.querySelectorAll('button')).find(b => b.textContent?.trim() === label)!
    button('哪些外购项还没回复？').click()
    await vi.waitFor(() => expect(root.textContent).toContain('哪个选项代表外购'))
    button(choice.value).click()
    await vi.waitFor(() => expect(root.textContent).toContain('合成零件'))
    expect(read).toHaveBeenCalledTimes(2)
    expect(followUp).toHaveBeenLastCalledWith('unanswered_purchases', 'P1', target, choice, expect.any(Function))
    expect(root.textContent).toContain('人工补充')
    expect(root.textContent).toContain('首个读取窗口')
    read.mockResolvedValueOnce({ ...board(), assistantEnabled: false, fillTarget: target })
    button('合成零件').click()
    await vi.waitFor(() => expect(root.textContent).toContain('当前无法读取'))
    expect(root.textContent).not.toContain('合成零件')
    expect(followUp).toHaveBeenCalledTimes(2)
  })

  it('resolves a purchase follow-up using the same project intent and the exact dictionary option', async () => {
    const target = { sheetId: 's', viewId: 'v' }
    const source = { ...target, projectFieldId: 'p', fieldId: 'm' }
    const { ask, root, project } = await openPanel()
    read.mockResolvedValue({ ...board(), fillTarget: target })
    followUp.mockResolvedValue({ kind: 'choose', source, options: ['外购', '外购相似值'] })
    ask('查未回复')
    await vi.waitFor(() => expect(root.textContent).toContain('哪个选项代表外购'))
    ask('只看外购')
    await vi.waitFor(() => expect(followUp).toHaveBeenLastCalledWith('unanswered_purchases', 'P1', target, { ...source, value: '外购' }, expect.any(Function)))
    project.value = 'P2'
    await nextTick()
    ask('只看外购')
    await nextTick()
    expect(read).toHaveBeenCalledTimes(2)
    ask('上一批呢？')
    await nextTick()
    expect(root.textContent).toContain('归档快照还是现场拉取')
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('drops late purchase dictionary values when the project changes', async () => {
    let finish!: (value: Awaited<ReturnType<typeof readProcurementFollowUp>>) => void
    const target = { sheetId: 's', viewId: 'v' }
    read.mockResolvedValue({ ...board(), fillTarget: target })
    followUp.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const { project, root, ask } = await openPanel()
    ask('哪些采购还没完成？')
    await vi.waitFor(() => expect(followUp).toHaveBeenCalledOnce())
    project.value = 'P2'
    await nextTick()
    finish({ kind: 'choose', source: { ...target, fieldId: 'make', projectFieldId: 'project' }, options: ['旧项目选项'] })
    await Promise.resolve()
    await nextTick()
    expect(root.textContent).not.toContain('旧项目选项')
  })

  it('routes archive and live questions to distinct source summaries', async () => {
    read.mockResolvedValue({ ...board(), fillTarget: { sheetId: 'sheet', viewId: 'fill' } })
    const query = vi.mocked(readChangeExplanation)
    const { root, ask } = await openPanel()
    for (const [id, question, source] of [
      ['archive_changes', '最近两次归档快照有什么变化？', '归档快照'],
      ['live_changes', '上次变了什么', '当前私有变更计划'],
    ]) {
      query.mockResolvedValueOnce({ source: { zh: source, en: source }, lines: [{ zh: '合成范围', en: 'Synthetic scope' }], evidence: [] })
      ask(question)
      await vi.waitFor(() => expect(root.querySelector('[role=status] small')?.textContent).toContain(source))
      expect(query).toHaveBeenLastCalledWith(id, expect.objectContaining({ projectNo: 'P1' }), {}, false, expect.any(Function))
    }
  })

  it('checks the deployment capability again for each answer', async () => {
    read.mockResolvedValue({ ...board(), assistantEnabled: false })
    const { root, ask } = await openPanel()
    ask(BOARD_QUESTIONS[0].zh)
    await vi.waitFor(() => expect(root.textContent).toContain('当前无法读取'))
    expect(root.textContent).not.toContain('来源：项目看板')
  })
})
