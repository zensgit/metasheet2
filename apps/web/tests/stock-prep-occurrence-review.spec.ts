import { createApp, h, ref } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Review from '../src/components/integration/stockPreparation/StockPreparationOccurrenceReview.vue'
import { multitableClient } from '../src/multitable/api/client'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import { readStockPreparationProjectBoard, type StockPreparationProjectBoard } from '../src/services/integration/stockPreparation/projectBoard'

vi.mock('../src/multitable/api/client', () => ({ multitableClient: { readBomOccurrence: vi.fn() } }))
vi.mock('../src/services/integration/stockPreparation/projectBoard', () => ({ readStockPreparationProjectBoard: vi.fn() }))
vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ locale: ref('en-US') }) }))
const row = { projectNo:'P1', sheetId:'sheet', viewId:'view', recordId:'left', code:'BOLT-42' }
const board = { projectNo:'P1', assistantEnabled:true, pullTargetReady:true,
  fillTarget:{ sheetId:'sheet', viewId:'view' } } as StockPreparationProjectBoard
const read = vi.mocked(multitableClient.readBomOccurrence)
const project = vi.mocked(readStockPreparationProjectBoard)
let dispose: () => void
function mount(key = 'a'.repeat(32)) {
  const el = document.createElement('div')
  const open = vi.fn()
  const app = createApp({ render: () => h(Review, { reviewKey:key, scope:{}, onOpenProject:open }) })
  app.mount(el)
  dispose = () => app.unmount()
  return {el, open}
}
afterEach(() => { dispose(); vi.resetAllMocks() })

describe('Qian linked stock occurrence', () => {
  it('requires the current project fill target and permission on every navigation', async () => {
    read.mockResolvedValue(row)
    project.mockResolvedValueOnce(board).mockResolvedValueOnce({...board, fillTarget:null})
    const {el, open} = mount()
    await vi.waitFor(() => expect(el.textContent).toContain(row.code))
    Array.from(el.querySelectorAll('button')).find(b => b.textContent === 'Open project board')!.click()
    await vi.waitFor(() => expect(el.textContent).toContain('could not be verified'))
    expect(el.textContent).not.toContain(row.code)
    expect(open).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('clears the evidence on session switch', async () => {
    read.mockResolvedValue(row)
    project.mockResolvedValue(board)
    const {el} = mount()
    await vi.waitFor(() => expect(el.textContent).toContain(row.code))
    const previous = localStorage.getItem('auth_token')
    try {
      localStorage.setItem('auth_token', 'synthetic-switched-session')
      notifyAuthPrincipalChange()
      await vi.waitFor(() => expect(el.textContent).not.toContain(row.code))
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
      notifyAuthPrincipalChange()
    }
  })

  it('does not query for a malformed key', async () => {
    const {el} = mount('invalid')
    expect(el.textContent).toContain('could not be verified')
    expect(read).not.toHaveBeenCalled()
  })
})
