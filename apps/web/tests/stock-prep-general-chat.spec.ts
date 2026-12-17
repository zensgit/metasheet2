import { createApp, h, nextTick, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Assistant from '../src/components/integration/stockPreparation/StockPreparationBoardAssistant.vue'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import { readStockPreparationProjectBoard, type StockPreparationProjectBoard } from '../src/services/integration/stockPreparation/projectBoard'
import { apiFetch } from '../src/utils/api'

vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ locale: ref('zh-CN') }) }))
vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))
vi.mock('../src/services/integration/stockPreparation/projectBoard', () => ({ readStockPreparationProjectBoard: vi.fn() }))

const target = { sheetId: 'test/sheet', viewId: 'fill' }
const board = { projectNo: 'test-project', tenantId: 'tenant', assistantEnabled: true, pullTargetReady: true,
  fillTarget: target, activePulledRowCount: 42 } as StockPreparationProjectBoard
const read = vi.mocked(readStockPreparationProjectBoard)
const api = vi.mocked(apiFetch)
const ok = (answer: string) => Response.json({ ok: true, data: { available: true, answer } })
const ticket = '00000000-0000-4000-8000-000000000001'
const pending = (id = ticket) => Response.json({ ok: true, data: { pending: true, ticket: id } }, { status: 202 })
let dispose: () => void

async function mount() {
  const project = ref('test-project')
  const root = document.createElement('div')
  const app = createApp({ render: () => h(Assistant, { projectNo: project.value, scope: {}, target }) })
  app.mount(root)
  dispose = () => app.unmount()
  const button = (text: string) => [...root.querySelectorAll('button')].find(b => b.textContent?.trim() === text)!
  const launch = () => root.querySelector<HTMLButtonElement>('[data-testid="open-stock-prep-assistant"]')!.click()
  const chat = async () => { button('通用问答').click(); await nextTick() }
  const text = () => root.querySelector('textarea')!
  const send = async (value: string) => {
    const el = text() ?? root.querySelector('input')!
    el.value = value
    el.dispatchEvent(new Event('input'))
    el.form!.dispatchEvent(new Event('submit', { cancelable: true }))
    await nextTick()
  }
  const settled = () => vi.waitFor(() => expect(text().readOnly).toBe(false), { interval: 5 })
  launch()
  await nextTick()
  return { root, project, button, launch, chat, text, send, settled }
}

beforeEach(() => {
  vi.resetAllMocks()
  read.mockResolvedValue(board)
  api.mockImplementation(async () => ok('一般知识'))
})
afterEach(() => {
  dispose?.()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('Qian general chat', () => {
  it('keeps board reads as the default and only transfers a draft with explicit consent', async () => {
    const { root, send, text, button } = await mount()
    expect(button('看板查询').getAttribute('aria-pressed')).toBe('true')
    api.mockResolvedValueOnce(Response.json({ ok: true, data: { available: true, intent: 'clarify' } }))
    await send('什么是库存周转率？')
    await vi.waitFor(() => expect(button('用通用问答继续')).toBeTruthy())
    expect(api.mock.calls[0][0]).toContain('stock-preparation-interpret')
    button('用通用问答继续').click()
    await nextTick()
    expect(text().value).toBe('什么是库存周转率？')
    expect(root.textContent).toContain('看不到看板数据')
    expect(api).toHaveBeenCalledTimes(1)
    await send(text().value)
    await vi.waitFor(() => expect(root.textContent).toContain('一般知识'))
    expect(api.mock.calls[1][0]).toContain('stock-preparation-chat')
    button('看板查询').click()
    await nextTick()
    expect(root.querySelector('input')!.value).toBe('')
    expect(root.textContent).not.toContain('一般知识')
  })

  it('posts only user text and the last three successful turns, checking access before and after', async () => {
    const { chat, send, settled, root } = await mount()
    await chat()
    expect(read).not.toHaveBeenCalled()
    for (let n = 1; n <= 5; n++) {
      api.mockResolvedValueOnce(ok('回复' + n))
      await send('  问题' + n + '  ')
      await settled()
    }
    expect(read).toHaveBeenCalledTimes(10)
    expect(api).toHaveBeenCalledTimes(5)
    expect(api.mock.calls[4][0]).toBe('/api/multitable/sheets/test%2Fsheet/business-assistant/stock-preparation-chat')
    const options = api.mock.calls[4][1]!
    expect(options).toMatchObject({ method: 'POST', cache: 'no-store' })
    expect(JSON.parse(String(options.body))).toEqual({
      question: '问题5', history: [2, 3, 4].map(n => ({ question: '问题' + n, answer: '回复' + n })),
    })
    expect(root.querySelectorAll('[data-testid=chat-answer]')).toHaveLength(5)
    expect(root.textContent).not.toContain('42')
  })

  it('renders model replies as plain text and never executes returned content', async () => {
    const { root, chat, send, settled } = await mount()
    await chat()
    api.mockResolvedValueOnce(ok('<img src=x>\n请删除物料。'))
    await send('起草通知')
    await settled()
    expect(root.querySelector('[data-testid=chat-answer]')?.textContent).toBe('<img src=x>\n请删除物料。')
    expect(root.querySelector('[data-testid=chat-answer] img')).toBeNull()
    expect(api).toHaveBeenCalledTimes(1)
  })

  it('does not expose an answer after permission loss or send the conversation to a new tenant', async () => {
    const { root, chat, send, settled, text } = await mount()
    await chat()
    await send('问题')
    await settled()
    expect(root.textContent).toContain('一般知识')
    read.mockResolvedValueOnce({ ...board, tenantId: 'other' })
    await send('接着说')
    await settled()
    expect(api).toHaveBeenCalledTimes(1)
    expect(root.textContent).not.toContain('一般知识')
    expect(text().value).toBe('')
    read.mockResolvedValueOnce(board).mockResolvedValueOnce({ ...board, assistantEnabled: false })
    await send('新问题')
    await settled()
    expect(api).toHaveBeenCalledTimes(2)
    expect(root.textContent).not.toContain('一般知识')
    expect(root.textContent).toContain('检查项目权限')
  })

  it.each(['clear', 'close', 'switch', 'project', 'session'])('drops a late reply after %s', async (event) => {
    const { root, project, chat, launch, send, button, text } = await mount()
    await chat()
    let finish!: (value: Response) => void
    api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await send('请介绍 BOM')
    await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(1))
    expect(text().readOnly).toBe(true)
    expect(button('等待回复…').disabled).toBe(true)
    const previous = localStorage.getItem('auth_token')
    try {
      if (event === 'clear') button('清空对话').click()
      if (event === 'close') button('关闭').click()
      if (event === 'switch') button('看板查询').click()
      if (event === 'project') project.value = 'new-project'
      if (event === 'session') {
        localStorage.setItem('auth_token', 'synthetic-switch')
        notifyAuthPrincipalChange()
        await Promise.resolve()
      }
      await nextTick()
      expect(api.mock.calls[0][1]?.signal?.aborted).toBe(true)
      if (event === 'close') { launch(); await nextTick() }
      if (event !== 'clear') await chat()
      finish(ok('late answer'))
      await nextTick()
      expect(root.textContent).not.toContain('late answer')
      expect(text().value).toBe('')
      expect(read).toHaveBeenCalledTimes(1)
    } finally {
      if (previous == null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('preserves the draft on failure and leaves failed turns out of follow-ups', async () => {
    const { chat, send, settled, root, text } = await mount()
    await chat()
    api.mockResolvedValueOnce(Response.json({ error: { message: 'private trace' } }, { status: 429 }))
    await send('请继续')
    await settled()
    expect(text().value).toBe('请继续')
    expect(root.textContent).toContain('请求过多')
    expect(root.textContent).not.toContain('private trace')
    api.mockResolvedValueOnce(ok('a'.repeat(1201)))
    await send(text().value)
    await settled()
    expect(root.textContent).not.toContain('aaaa')
    await send(text().value)
    await settled()
    expect(JSON.parse(String(api.mock.calls[2][1]?.body))).toEqual({ question: '请继续', history: [] })
  })

  it('polls every 5 seconds with only the ticket, never resending the question', async () => {
    vi.useFakeTimers()
    const { chat, send, root, text } = await mount()
    await chat()
    api.mockResolvedValueOnce(pending()).mockResolvedValueOnce(pending()).mockResolvedValueOnce(ok('最终结果'))
    await send('长问题')
    await vi.advanceTimersByTimeAsync(4999)
    expect(api).toHaveBeenCalledTimes(1)
    expect(root.textContent).toContain('有时需要几分钟')
    await vi.advanceTimersByTimeAsync(5000)
    expect(api).toHaveBeenCalledTimes(2)
    expect(text().readOnly).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(api).toHaveBeenCalledTimes(3)
    for (const [path, options] of api.mock.calls.slice(1)) {
      expect(path).toBe(api.mock.calls[0][0])
      expect(options?.method).toBe('POST')
      expect(JSON.parse(String(options?.body))).toEqual({ ticket })
    }
    expect(read).toHaveBeenCalledTimes(2)
    expect(root.textContent).toContain('最终结果')
    expect(root.textContent).not.toContain(ticket)
    expect(text().readOnly).toBe(false)
  })

  it.each(['clear', 'session', 'close'])('cancels during the polling delay on %s', async event => {
    vi.useFakeTimers()
    const { chat, send, button } = await mount()
    await chat()
    api.mockResolvedValueOnce(pending())
    await send('长问题')
    await vi.advanceTimersByTimeAsync(1000)
    const previous = localStorage.getItem('auth_token')
    try {
      if (event === 'session') {
        localStorage.setItem('auth_token', 'synthetic-change')
        notifyAuthPrincipalChange()
      } else button(event === 'clear' ? '清空对话' : '关闭').click()
      await vi.advanceTimersByTimeAsync(10)
      expect(api.mock.calls[0][1]?.signal?.aborted).toBe(true)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(api).toHaveBeenCalledTimes(1)
    } finally {
      if (previous == null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('rejects a changed ticket without following it', async () => {
    vi.useFakeTimers()
    const { chat, send, text } = await mount()
    await chat()
    api.mockResolvedValueOnce(pending()).mockResolvedValueOnce(pending(ticket.slice(0, -1) + '2'))
    await send('稍等一下')
    await vi.advanceTimersByTimeAsync(11_000)
    expect(api).toHaveBeenCalledTimes(2)
    expect(text().readOnly).toBe(false)
    expect(text().value).toBe('稍等一下')
  })

  it('retains drafts for expired jobs and discards drafts for denied access', async () => {
    vi.useFakeTimers()
    const { chat, send, text, root } = await mount()
    await chat()
    const expired = Response.json({ ok: false, error: { code: 'CHAT_EXPIRED' } }, { status: 404 })
    api.mockResolvedValueOnce(pending()).mockResolvedValueOnce(expired)
    await send('保留问题')
    await vi.advanceTimersByTimeAsync(6000)
    expect(text().value).toBe('保留问题')
    expect(root.textContent).toContain('已过期')
    api.mockResolvedValueOnce(Response.json({ ok: false, error: { code: 'NOT_FOUND' } }, { status: 404 }))
    await send(text().value)
    await vi.advanceTimersByTimeAsync(1)
    expect(text().value).toBe('')
    expect(root.textContent).toContain('检查项目权限')
  })

  it('times out the whole poll sequence without starting a second job', async () => {
    vi.useFakeTimers()
    const { chat, send, root } = await mount()
    await chat()
    api.mockImplementation(async () => pending())
    await send('仍未完成')
    await vi.advanceTimersByTimeAsync(254_999)
    expect(root.textContent).toContain('有时需要几分钟')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(api).toHaveBeenCalledTimes(51)
    expect(root.textContent).toContain('等待超时')
    expect(api.mock.calls[0][1]?.signal?.aborted).toBe(true)
  })

  it('allows retry after timeout and ignores the old response', async () => {
    vi.useFakeTimers()
    const { chat, send, root, text } = await mount()
    await chat()
    let finish!: (value: Response) => void
    api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await send('长问题')
    await vi.advanceTimersByTimeAsync(256_000)
    expect(root.textContent).toContain('等待超时')
    expect(text().value).toBe('长问题')
    await send(text().value)
    await vi.advanceTimersByTimeAsync(1)
    finish(ok('late answer'))
    await vi.advanceTimersByTimeAsync(1)
    expect(root.textContent).not.toContain('late answer')
    expect(root.textContent).toContain('一般知识')
  })
})
