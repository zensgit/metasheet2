import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref } from 'vue'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import Assistant from '../src/components/integration/stockPreparation/StockPreparationBoardAssistant.vue'
import { BOARD_QUESTIONS } from '../src/services/integration/stockPreparation/boardAssistant'
import { readStockPreparationProjectBoard, type StockPreparationProjectBoard } from '../src/services/integration/stockPreparation/projectBoard'

vi.mock('../src/services/integration/stockPreparation/projectBoard', () => ({ readStockPreparationProjectBoard: vi.fn() }))
vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ locale: ref('zh-CN') }) }))
const read = vi.mocked(readStockPreparationProjectBoard)
let dispose: (() => void) | undefined

function openPanel() {
  const project = ref('P1')
  const root = document.createElement('div')
  const app = createApp(defineComponent({ setup: () => () => h(Assistant, { projectNo: project.value, scope: {} }) }))
  app.mount(root)
  root.querySelector('details')!.open = true
  dispose = () => app.unmount()
  function ask(question: string) {
    const input = root.querySelector('input')!
    input.value = question
    input.dispatchEvent(new Event('input'))
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
  }
  return { project, root, ask }
}

afterEach(() => { dispose?.(); read.mockReset() })
function board(): StockPreparationProjectBoard {
  return { assistantEnabled: true, projectNo: 'P1', pullTargetReady: true, activePulledRowCount: 17, pulledRowCountBounded: false } as StockPreparationProjectBoard
}

describe('project board assistant', () => {
  it('reads on demand, shows provenance and drops the previous answer on refusal', async () => {
    read.mockResolvedValueOnce(board()).mockRejectedValueOnce(new Error('permission changed'))
    const { root, ask } = openPanel()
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
    const { root, ask } = openPanel()
    ask('给我看看全公司的采购报价')
    await nextTick()
    expect(root.textContent).toContain('请选择上方的问题')
    expect(read).not.toHaveBeenCalled()
  })

  it('drops a late answer for a previously opened project', async () => {
    let finish!: (data: StockPreparationProjectBoard) => void
    read.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const { project, root, ask } = openPanel()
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
    const { root, ask } = openPanel()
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

  it('checks the deployment capability again for each answer', async () => {
    read.mockResolvedValue({ ...board(), assistantEnabled: false })
    const { root, ask } = openPanel()
    ask(BOARD_QUESTIONS[0].zh)
    await vi.waitFor(() => expect(root.textContent).toContain('当前无法读取'))
    expect(root.textContent).not.toContain('来源：项目看板')
  })
})
