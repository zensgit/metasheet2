import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref } from 'vue'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import Assistant from '../src/components/integration/stockPreparation/StockPreparationBoardAssistant.vue'
import { BOARD_QUESTIONS } from '../src/services/integration/stockPreparation/boardAssistant'
import {
  readStockPreparationProjectBoard, type StockPreparationFillTarget, type StockPreparationProjectBoard,
} from '../src/services/integration/stockPreparation/projectBoard'

const center = vi.hoisted(() => vi.fn())
const analyze = vi.hoisted(() => vi.fn())
const brief = vi.hoisted(() => vi.fn())
const unexpectedRequest = vi.hoisted(() => vi.fn())
vi.mock('../src/utils/api', () => ({ apiFetch: unexpectedRequest }))
vi.mock('../src/multitable/api/client', () => ({
  multitableClient: {
    assistantModelCenter: center, analyzeAssistantPurchases: analyze,
    procurementBrief: brief, interpretStockPreparationAssistant: unexpectedRequest, listBases: unexpectedRequest,
  },
}))
vi.mock('../src/services/integration/stockPreparation/projectBoard', () => ({ readStockPreparationProjectBoard: vi.fn() }))
vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ locale: ref('zh-CN') }) }))
import { readChangeExplanation } from '../src/services/integration/stockPreparation/changeAssistant'
vi.mock('../src/services/integration/stockPreparation/changeAssistant', () => ({ readChangeExplanation: vi.fn() }))
import { readProcurementFollowUp, type FollowUpRow } from '../src/services/integration/stockPreparation/procurementAssistant'
vi.mock('../src/services/integration/stockPreparation/procurementAssistant', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/integration/stockPreparation/procurementAssistant')>(),
  readProcurementFollowUp: vi.fn(),
}))
const followUp = vi.mocked(readProcurementFollowUp)
const read = vi.mocked(readStockPreparationProjectBoard)
let dispose: (() => void) | undefined

async function openPanel(target?: StockPreparationFillTarget) {
  const project = ref('P1')
  const root = document.createElement('div')
  const app = createApp(defineComponent({ setup: () => () => h(Assistant, { projectNo: project.value, scope: {}, target }) }))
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

afterEach(() => {
  dispose?.()
  read.mockReset()
  followUp.mockReset()
  vi.mocked(readChangeExplanation).mockReset()
  unexpectedRequest.mockReset()
  brief.mockReset()
  center.mockReset()
  analyze.mockReset()
})
function board(): StockPreparationProjectBoard {
  return {
    assistantEnabled: true, tenantId: 'test-tenant', projectNo: 'P1', pullTargetReady: true,
    activePulledRowCount: 17, pulledRowCountBounded: false,
  } as StockPreparationProjectBoard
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
    expect(root.textContent).toContain('只支持当前项目')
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
    expect(followUp).toHaveBeenLastCalledWith('unanswered_purchases', 'P1', target, choice, expect.any(Function), {})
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
    await vi.waitFor(() => expect(followUp).toHaveBeenLastCalledWith('unanswered_purchases', 'P1', target, { ...source, value: '外购' }, expect.any(Function), {}))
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

  describe('spoken purchase field queries with a model-capable board target', () => {
    const target = { sheetId: 'test-sheet', viewId: 'fill' }
    const source = { ...target, projectFieldId: 'project', fieldId: 'make' }
    const choice = { ...source, value: '外购件' }
    const answer = { kind: 'answer' as const, choice, viewName: '备料填写', reviewed: 4, distinctMaterials: null }
    const pending = { id: 'a', label: '支架', manual: false, replyDate: null, group: 'unanswered_unfinished' as const }

    async function query(question: string, intent: 'unanswered_purchases' | 'unfinished_purchases', rows: FollowUpRow[]) {
      read.mockResolvedValue({ ...board(), fillTarget: target })
      followUp.mockResolvedValueOnce({ kind: 'choose', source, options: [choice.value, '自制'] })
        .mockResolvedValueOnce({ ...answer, matched: rows.length, rows })
      const { ask, root } = await openPanel(target)
      ask(question)
      const status = root.querySelector('[role=status]')!
      await vi.waitFor(() => expect(status.textContent).toContain('哪个选项代表外购'))
      expect(followUp).toHaveBeenCalledWith(intent, 'P1', target, undefined, expect.any(Function), {})
      Array.from(status.querySelectorAll('button')).find(button => button.textContent?.trim() === choice.value)!.click()
      await vi.waitFor(() => expect(status.textContent).toContain(pending.label))
      expect(followUp).toHaveBeenLastCalledWith(intent, 'P1', target, choice, expect.any(Function), {})
      const labels = () => Array.from(status.querySelectorAll('li button'), button => button.textContent?.trim())
      return { ask, status, labels }
    }

    it.each(['跨项目合并未完成采购有多少条？', '删除所有采购记录', '发送采购日报给供应商',
      'Should we reorder items with no purchasing response?', 'Show only the first nine unanswered purchases.',
    ])('answers unsupported scope locally without suggesting a broader query for %s', async question => {
      const { root, ask } = await openPanel(target)
      ask(question)
      await nextTick()
      expect(root.querySelector('[data-testid=purchase-limit]')).toBeTruthy()
      expect(read).not.toHaveBeenCalled()
      expect(followUp).not.toHaveBeenCalled()
      expect(unexpectedRequest).not.toHaveBeenCalled()
    })

    it('distinguishes missing replies from replied purchases without inventing causes', async () => {
      const { status } = await query('分析采购异常', 'unfinished_purchases', [
        pending, { ...pending, id: 'b', group: 'replied_unfinished' },
      ])
      const summary = status.querySelector('[data-testid=purchase-exceptions]')
      expect(summary?.textContent).toContain('未回复 1')
      expect(summary?.textContent).toContain('已回复未完成 1')
      expect(summary?.textContent).not.toContain('逾期')
    })

    it('labels partial status counts and distinguishes overdue evidence from a reason', async () => {
      read.mockResolvedValue({ ...board(), fillTarget: target })
      followUp.mockResolvedValueOnce({ ...answer, matched: 201, truncated: true, rows: [pending] })
      const { ask, root } = await openPanel(target)
      ask('Explain overdue purchases')
      await vi.waitFor(() => expect(root.querySelector('[data-testid=purchase-exceptions]')?.textContent).toContain('无法确认实际延误原因'))
      expect(root.textContent).toContain('仅统计已显示')
      expect(unexpectedRequest).not.toHaveBeenCalled()
    })

    it('answers the quantity question after choosing the purchase option and preserves the matching rows', async () => {
      const { status, labels } = await query('采购回复那一列，还有几行是空的？', 'unanswered_purchases', [
        { ...pending, group: 'unanswered' },
      ])
      expect(status.querySelector('[data-testid=purchase-count]')?.textContent).toMatch(/本次核对\s*4\s*行有效记录，命中\s*1\s*行/)
      expect(status.textContent).not.toContain('还有几条？')
      expect(status.textContent).toContain('首个读取窗口')
      expect(labels()).toEqual(['支架'])
      expect(followUp).toHaveBeenCalledTimes(2)
      expect(unexpectedRequest).not.toHaveBeenCalled()
    })

    it('shows zero matches after a spoken dictionary selection without counting uncertain rows', async () => {
      const purchased = { ...source, value: '外购' }
      read.mockResolvedValue({ ...board(), fillTarget: target })
      followUp.mockResolvedValueOnce({ kind: 'choose', source, options: [purchased.value, '自制'] })
        .mockResolvedValueOnce({
          ...answer, choice: purchased, matched: 0, rows: [{ ...pending, group: 'unknown_reply' }],
        })
      const { ask, root } = await openPanel(target)
      const status = root.querySelector('[role=status]')!
      ask('Count the purchase rows with a blank reply field.')
      await vi.waitFor(() => expect(status.textContent).toContain('哪个选项代表外购'))
      expect(status.querySelector('[data-testid=purchase-count]')).toBeNull()
      ask('只看外购')
      await vi.waitFor(() => expect(status.querySelector('[data-testid=purchase-count] strong')?.textContent).toBe('0'))
      expect(followUp).toHaveBeenLastCalledWith('unanswered_purchases', 'P1', target, purchased, expect.any(Function), {})
      expect(status.textContent).toContain('采购回复无法判定')
      expect(status.textContent).not.toContain('还有几条？')
      expect(unexpectedRequest).not.toHaveBeenCalled()
    })

    it('recounts on refresh and returns to a list for a new relative filter', async () => {
      const { ask, status, labels } = await query('帮我数下采购还没完成的有几条。', 'unfinished_purchases', [pending])
      const count = () => status.querySelector('[data-testid=purchase-count] strong')?.textContent
      expect(count()).toBe('1')
      followUp.mockResolvedValueOnce({
        ...answer, matched: 2, rows: [pending, { ...pending, id: 'b', label: '底板', group: 'replied_unfinished' }],
      })
      ask('Refresh results')
      await vi.waitFor(() => expect(count()).toBe('2'))
      expect(labels().sort()).toEqual(['底板', '支架'])
      expect(status.textContent).not.toContain('还有几条？')
      followUp.mockResolvedValueOnce({ ...answer, matched: 1, rows: [pending] })
      ask('Which of these have no reply?')
      await vi.waitFor(() => expect(status.textContent).toContain('未回复且未完成'))
      expect(count()).toBeUndefined()
      expect(status.textContent).toContain('还有几条？')
      expect(labels()).toEqual(['支架'])
      expect(unexpectedRequest).not.toHaveBeenCalled()
    })

    it('narrows an English unchecked completion query to the unanswered subset in Chinese', async () => {
      const { ask, status, labels } = await query('Which rows have the “Purchase complete” box unchecked?', 'unfinished_purchases', [
        pending, { ...pending, id: 'b', label: '底板', group: 'replied_unfinished' },
      ])
      expect(labels().sort()).toEqual(['底板', '支架'])
      expect(status.querySelector('[data-testid=purchase-count]')).toBeNull()
      followUp.mockResolvedValueOnce({ ...answer, matched: 1, rows: [pending] })
      ask('其中还有几条没回音？')
      await vi.waitFor(() => expect(status.querySelector('[data-testid=purchase-context]')?.textContent).toContain('未回复且未完成'))
      expect(followUp).toHaveBeenCalledTimes(3)
      expect(followUp).toHaveBeenLastCalledWith('unanswered_unfinished_purchases', 'P1', target, choice, expect.any(Function), {})
      expect(status.querySelector('[data-testid=purchase-count] strong')?.textContent).toBe('1')
      expect(status.textContent).not.toContain('还有几条？')
      expect(labels()).toEqual(['支架'])
      expect(unexpectedRequest).not.toHaveBeenCalled()
    })

    it('reuses only a short-lived proposed intent, rechecking board access on every turn', async () => {
      read.mockResolvedValue({ ...board(), fillTarget: target })
      unexpectedRequest.mockResolvedValue({ available: true, intent: 'unfinished_purchases' })
      const { ask, root } = await openPanel(target)
      const wait = async () => {
        await nextTick()
        await vi.waitFor(() => expect(root.querySelector('[data-testid=purchase-suggestion]')).toBeTruthy())
      }
      ask('show purchases needing attention')
      await wait()
      ask('Could you SHOW PURCHASES needing attention?')
      await wait()
      expect(read).toHaveBeenCalledTimes(2)
      expect(unexpectedRequest).toHaveBeenCalledTimes(1)
      ask('show purchases needing attention today')
      await wait()
      expect(unexpectedRequest).toHaveBeenCalledTimes(2)
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 130_000)
      try {
        ask('show purchases needing attention')
        await wait()
        expect(unexpectedRequest).toHaveBeenCalledTimes(3)
      } finally { clock.mockRestore() }
      read.mockRejectedValueOnce(new Error('revoked'))
      ask('show purchases needing attention')
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(5))
      expect(root.querySelector('[data-testid=purchase-suggestion]')).toBeNull()
      expect(followUp).not.toHaveBeenCalled()
    })

    it.each([
      'Which parts have we not flagged as purchased?',
      'How many items have not been marked as purchased yet?',
    ])('offers completion without a model call or an automatic read for %s', async (question) => {
      read.mockResolvedValue({ ...board(), fillTarget: target })
      const { ask, root } = await openPanel(target)
      ask(question)
      await vi.waitFor(() => expect(root.querySelector('[role=status]')?.textContent).toContain('建议查询 · 未完成'))
      expect(unexpectedRequest).not.toHaveBeenCalled()
      expect(followUp).not.toHaveBeenCalled()
    })

    it.each([
      ['How many procurement reminders have gone overdue?', '查看清单', '哪些采购还没完成？'],
      ['Which purchases still need attention?', '统计数量', '有几条采购还没完成？'],
    ])('uses the selected presentation instead of inferring it from "%s"', async (original, action, canonical) => {
      read.mockResolvedValue({ ...board(), fillTarget: target })
      unexpectedRequest.mockResolvedValueOnce({ available: true, intent: 'unfinished_purchases' })
      followUp.mockResolvedValueOnce({ ...answer, matched: 1, rows: [pending] })
      const { ask, root } = await openPanel(target)
      const status = root.querySelector('[role=status]')!
      ask(original)
      await vi.waitFor(() => expect(status.querySelector('[data-testid=purchase-suggestion]')).toBeTruthy())
      const options = [...status.querySelectorAll<HTMLButtonElement>('[data-testid=purchase-suggestion] button')]
      expect(options.map(option => option.textContent?.trim())).toEqual(['查看清单', '统计数量'])
      expect(status.textContent).not.toContain('按这个问题查询')
      expect(followUp).not.toHaveBeenCalled()
      options.find(option => option.textContent?.trim() === action)!.click()
      await vi.waitFor(() => expect(status.textContent).toContain(pending.label))
      expect(root.querySelector('input')?.value).toBe(canonical)
      expect(status.querySelector('[data-testid=purchase-count] strong')?.textContent).toBe(action === '统计数量' ? '1' : undefined)
      expect(status.textContent?.includes('还有几条？')).toBe(action === '查看清单')
      expect(followUp).toHaveBeenCalledOnce()
      expect(followUp).toHaveBeenCalledWith('unfinished_purchases', 'P1', target, undefined, expect.any(Function), {})
      expect(unexpectedRequest).toHaveBeenCalledOnce()
    })

    it('discards the previous purchase list if the refreshed board lacks a tenant', async () => {
      const { ask, status, labels } = await query('查未完成', 'unfinished_purchases', [pending])
      read.mockResolvedValueOnce({ ...board(), fillTarget: target, tenantId: '' })
      ask('其中哪些还没回复？')
      await vi.waitFor(() => expect(status.textContent).toContain('当前无法读取'))
      expect(labels()).toEqual([])
      expect(followUp).toHaveBeenCalledTimes(2)
      expect(unexpectedRequest).not.toHaveBeenCalled()
    })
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

describe('optional model advice', () => {
  const target = { sheetId: 's', viewId: 'v' }
  async function start() {
    const panel = await openPanel(target)
    read.mockResolvedValue({ ...board(), fillTarget: target })
    followUp.mockResolvedValue({
      kind: 'answer', choice: { ...target, projectFieldId: 'p', fieldId: 'm', value: '外购' },
      reviewed: 4, matched: 2, viewName: '采购', distinctMaterials: null, rows: [], projectTotal: true,
      report: {
        kind: 'daily', today: '2026-12-15', through: '2026-12-21', timeZone: 'Asia/Shanghai',
        totals: { total: 2, completed: 1, overdue: 0, dueSoon: 1, undated: 0, awaiting: 1, unclearReply: 0, unknown: 0 },
        tiers: { urgent: 0, attention: 1, routine: 0 }, suppliers: [],
      },
    })
    let resolve!: (r: { action: string | null }) => void
    let reject!: (error: Error) => void
    brief.mockImplementationOnce(() => new Promise((ok, fail) => { resolve = ok; reject = fail }))
    panel.ask('生成管理摘要')
    await vi.waitFor(() => expect(panel.root.textContent).toContain('正在生成辅助建议'))
    expect(panel.root.textContent).toContain('共 2 条外购，已完成 1 条')
    expect(brief.mock.calls).toEqual([['s', 'soon']])
    return { ...panel, resolve, reject }
  }

  it('shows verified counts first, with no duplicate model request', async () => {
    const { root, ask, resolve } = await start()
    ask('生成管理摘要')
    resolve({ action: '请先核对近期交付计划。' })
    await vi.waitFor(() => expect(root.textContent).toContain('模型辅助建议 · 请先核对近期交付计划。'))
    expect(brief).toHaveBeenCalledTimes(1)
  })

  it('keeps the daily report when inference is unavailable', async () => {
    const { root, resolve } = await start()
    resolve({ action: null })
    await vi.waitFor(() => expect(root.textContent).toContain('模型建议暂不可用'))
    expect(root.textContent).toContain('共 2 条外购')
    expect(root.textContent).toContain('今日待办')
  })

  it.each([401, 403, 404])('discards the report when advice access is refused with %i', async status => {
    const { root, reject, ask } = await start()
    reject(Object.assign(new Error('Access denied'), { status }))
    await vi.waitFor(() => expect(root.textContent).toContain('当前无法读取此项目的助理结果'))
    expect(root.textContent).not.toContain('共 2 条外购')
    expect(root.textContent).not.toContain('今日待办')
    ask('再查一次')
    await nextTick()
    expect(followUp).toHaveBeenCalledOnce()
  })

  it('removes a refused report even after a draft edit and keeps the new draft', async () => {
    const { root, reject } = await start()
    const input = root.querySelector('input')!
    input.value = '备料行数'
    input.dispatchEvent(new Event('input'))
    reject(Object.assign(new Error('Access denied'), { status: 403 }))
    await vi.waitFor(() => expect(root.textContent).not.toContain('共 2 条外购'))
    expect(input.value).toBe('备料行数')
  })

  it('keeps verified counts on temporary failure and ignores a late refusal after a new read', async () => {
    const { root, reject, ask } = await start()
    reject(Object.assign(new Error('Unavailable'), { status: 503 }))
    await vi.waitFor(() => expect(root.textContent).toContain('模型建议暂不可用'))
    expect(root.textContent).toContain('共 2 条外购')
    let deny!: (error: Error) => void
    brief.mockImplementationOnce(() => new Promise((_, fail) => { deny = fail }))
    ask('生成管理摘要')
    await vi.waitFor(() => expect(root.textContent).toContain('正在生成辅助建议'))
    ask(BOARD_QUESTIONS.find(q => q.id === 'active_rows')!.zh)
    const activeRowsAnswer = () => root.querySelector('[role=status] > p')?.textContent?.trim()
    const expectedAnswer = '当前项目有 17 行有效备料记录。'
    await vi.waitFor(() => expect(activeRowsAnswer()).toBe(expectedAnswer))
    deny(Object.assign(new Error('Access denied'), { status: 403 }))
    await expect(brief.mock.results[1].value).rejects.toMatchObject({ status: 403 })
    await nextTick()
    expect(activeRowsAnswer()).toBe(expectedAnswer)
  })

  it.each([true, false])('keeps analysis of the same report when advice arrives (analysis first %s)', async first => {
    const previous = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', 'synthetic-session')
    try {
      center.mockResolvedValueOnce({
        cloudChat: true, cloudModelId: 'a'.repeat(64), cloudHost: 'test.invalid', cloudResults: true,
      })
      const { root, resolve } = await start()
      let answer!: () => void
      analyze.mockImplementationOnce(() => new Promise(done => {
        answer = () => done({ available: true, answer: '建议核对到期记录' })
      }))
      root.querySelector<HTMLButtonElement>('[data-testid="qian-public-analysis"] button')!.click()
      if (first) {
        answer()
        await vi.waitFor(() => expect(root.textContent).toContain('建议核对到期记录'))
      }
      resolve({ action: null })
      await vi.waitFor(() => expect(root.textContent).toContain('模型建议暂不可用'))
      expect(analyze.mock.calls[0].at(-1).aborted).toBe(false)
      if (!first) answer()
      await vi.waitFor(() => expect(root.textContent).toContain('建议核对到期记录'))
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('drops delayed advice across a project change', async () => {
    const { root, project, resolve } = await start()
    project.value = 'P2'
    await nextTick()
    resolve({ action: '请先核对近期交付计划。' })
    await nextTick()
    expect(root.textContent).not.toContain('请先核对近期交付计划')
    expect(root.textContent).not.toContain('共 2 条外购')
  })
})

describe('weekly delivery breakdowns', () => {
  const target = { sheetId: 'sheet', viewId: 'fill' }
  const source = { ...target, projectFieldId: 'project', fieldId: 'make' }
  const choice = { ...source, value: '外购' }
  const row = { id: 'one', label: '导轨', group: 'unanswered_unfinished' as const, manual: false, replyDate: null }
  const total = {
    kind: 'answer' as const, choice, viewName: '备料', projectTotal: true, reviewed: 5, matched: 2, distinctMaterials: null,
    rows: [row, { ...row, id: 'two', label: '轴承' }],
  }
  const week = {
    ...total, matched: 1, rows: [row],
    deliveryPeriod: { today: '2026-12-15', from: '2026-12-14', to: '2026-12-20', timeZone: 'Asia/Shanghai' },
  }
  const question = '星河还有多少没交货？其中哪些会影响本周交付？'
  const noSupplier = '未完成的外购件有多少条，其中下周交货的有哪些？'

  it('checks both counts after confirmation and keeps the supplier on a week change', async () => {
    const { root, ask } = await openPanel(target)
    read.mockResolvedValue({ ...board(), fillTarget: target })
    followUp.mockResolvedValueOnce({ kind: 'choose', source, options: ['外购', '自制'] })
      .mockResolvedValueOnce(week).mockResolvedValueOnce(total)
    ask(question)
    const status = root.querySelector('[role=status]')!
    await vi.waitFor(() => expect(status.textContent).toContain('哪个选项代表外购'))
    Array.from(status.querySelectorAll('button')).find(b => b.textContent?.trim() === choice.value)!.click()
    await vi.waitFor(() => expect(status.textContent).toContain('未完成外购共 2 行'))
    expect(status.textContent).toContain('本周到期 1 行')
    expect(status.textContent).toContain('导轨')
    expect(status.textContent).not.toContain('轴承')
    expect(status.textContent).toContain('2026-12-14 – 2026-12-20')
    expect(followUp.mock.calls.slice(1).map(call => call[5])).toEqual([
      { supplier: '星河', deliveryWindow: 'thisWeek' }, { supplier: '星河' },
    ])
    const next = { ...week, deliveryPeriod: { ...week.deliveryPeriod, from: '2026-12-21', to: '2026-12-27' } }
    followUp.mockResolvedValueOnce({ ...next, matched: 0, rows: [] }).mockResolvedValueOnce(total)
    ask('那下周呢？')
    await vi.waitFor(() => expect(status.textContent).toContain('下周到期 0 行'))
    expect(status.textContent).not.toContain('导轨')
    expect(followUp.mock.calls.slice(-2).map(call => call[5])).toEqual([
      { supplier: '星河', deliveryWindow: 'nextWeek' }, { supplier: '星河' },
    ])
    followUp.mockResolvedValueOnce(total)
    ask('去掉交期条件')
    await vi.waitFor(() => expect(status.textContent).toContain('轴承'))
    expect(followUp).toHaveBeenLastCalledWith('unfinished_purchases', 'P1', target, choice, expect.any(Function), { supplier: '星河' })
    expect(status.textContent).not.toContain('下周到期')
    expect(unexpectedRequest).not.toHaveBeenCalled()
  })

  it('restores both weekly reads after clarification and checks the inferred supplier again', async () => {
    const { root, ask } = await openPanel(target)
    read.mockResolvedValue({ ...board(), fillTarget: target })
    followUp.mockResolvedValueOnce(week).mockResolvedValueOnce(total)
    ask(question)
    await vi.waitFor(() => expect(root.textContent).toContain('未完成外购共 2 行'))
    ask('Only supplier Unquoted')
    await nextTick()
    expect(root.textContent).not.toContain('导轨')
    followUp.mockResolvedValueOnce({ ...week, rows: [], matched: 0 })
      .mockResolvedValueOnce({ ...total, rows: [], matched: 0 })
    root.querySelector<HTMLButtonElement>('[data-testid=purchase-restore]')!.click()
    await vi.waitFor(() => expect(root.textContent).toContain('未能按这个名称核实'))
    expect(followUp.mock.calls.slice(2).map(call => call[5])).toEqual([
      { supplier: '星河', deliveryWindow: 'thisWeek' }, { supplier: '星河' },
    ])
    expect(root.querySelector('[data-testid=purchase-weekly]')).toBeNull()
    expect(root.querySelector('[data-testid=purchase-count]')).toBeNull()
  })

  it('retries a weekly read after a missing filter and restores its two counts on undo', async () => {
    const { root, ask } = await openPanel(target)
    read.mockResolvedValue({ ...board(), fillTarget: target })
    followUp.mockResolvedValueOnce({ kind: 'filter_unavailable' })
      .mockResolvedValueOnce(week).mockResolvedValueOnce(total)
    ask(question)
    await vi.waitFor(() => expect(root.querySelector('[data-testid=purchase-filter-unavailable]')).toBeTruthy())
    ask('再查一次')
    await vi.waitFor(() => expect(root.textContent).toContain('未完成外购共 2 行'))
    followUp.mockResolvedValueOnce(total)
    ask('去掉交期条件')
    await vi.waitFor(() => expect(root.textContent).toContain('轴承'))
    expect(root.querySelector('[data-testid=purchase-weekly]')).toBeNull()
    followUp.mockResolvedValueOnce(week).mockResolvedValueOnce({ ...total, rows: [row], matched: 1 })
    root.querySelector<HTMLButtonElement>('[data-testid=purchase-undo]')!.click()
    await vi.waitFor(() => expect(root.textContent).toContain('未完成外购共 1 行'))
    expect(root.textContent).toContain('本周到期 1 行')
    expect(followUp.mock.calls.slice(-2).map(call => call[5])).toEqual([
      { supplier: '星河', deliveryWindow: 'thisWeek' }, { supplier: '星河' },
    ])
  })

  it('uses the server count when the preview is truncated and undoes the window with a fresh read', async () => {
    read.mockResolvedValue({ ...board(), fillTarget: target })
    followUp.mockResolvedValueOnce(week).mockResolvedValueOnce({ ...total, reviewed: 5, truncated: true, matched: 4 })
    const { root, ask } = await openPanel(target)
    ask(noSupplier.replace('下周', '本周'))
    const status = root.querySelector('[role=status]')!
    await vi.waitFor(() => expect(status.textContent).toContain('未完成外购共 4 行'))
    expect(followUp.mock.calls.map(call => call[5])).toEqual([{ deliveryWindow: 'thisWeek' }, {}])
    followUp.mockResolvedValueOnce(total)
    status.querySelector<HTMLButtonElement>('[data-testid=purchase-undo]')!.click()
    await vi.waitFor(() => expect(status.textContent).toContain('轴承'))
    expect(followUp).toHaveBeenLastCalledWith('unfinished_purchases', 'P1', target, choice, expect.any(Function), {})
    expect(status.textContent).not.toContain('未完成外购共')
  })

  it.each([
    '另一个项目的星河还有多少没交货？其中哪些会影响本周交付？',
    '删除星河还有多少没交货？其中哪些会影响本周交付？',
    '星河和乙星还有多少没交货？其中哪些会影响本周交付？',
    '星河还有多少没交货？其中哪些会影响本周交付？帮我下单。',
    '星河还有多少没交货？其中哪些会影响本周和下周交付？',
    '星河还有多少没交货？其中哪些会影响本周交付并寄给我？',
    '星河还有多少没交货？其中哪些会影响本周交付，按金额排序？',
    '星河还有多少没交货？其中乙星有哪些下周交付？',
  ])('does not act on an unsupported clause in %s', async text => {
    const { root, ask } = await openPanel(target)
    ask(text)
    await nextTick()
    expect(root.querySelector('[data-testid=purchase-clarify],[data-testid=purchase-limit]')).toBeTruthy()
    expect(read).not.toHaveBeenCalled()
    expect(followUp).not.toHaveBeenCalled()
    expect(unexpectedRequest).not.toHaveBeenCalled()
  })

  it.each([
    { ...total, reviewed: 6 }, { ...total, matched: 0, rows: [] },
    { ...total, rows: [total.rows[1]] }, { ...total, projectTotal: false }, { kind: 'unavailable' as const },
  ])('discards both results if the total is inconsistent or cannot be verified %#', async base => {
    const { root, ask } = await openPanel(target)
    read.mockResolvedValue({ ...board(), fillTarget: target })
    followUp.mockResolvedValueOnce(week).mockResolvedValueOnce(base)
    ask(noSupplier.replace('下周', '本周'))
    await vi.waitFor(() => expect(root.textContent).toContain('当前无法读取'))
    expect(root.textContent).not.toContain('导轨')
    expect(followUp).toHaveBeenCalledTimes(2)
  })

  it('rejects an unverified unquoted name instead of returning a false zero', async () => {
    const { root, ask } = await openPanel(target)
    read.mockResolvedValue({ ...board(), fillTarget: target })
    followUp.mockResolvedValueOnce({ ...week, matched: 0, rows: [] }).mockResolvedValueOnce({ ...total, matched: 0, rows: [] })
    ask(question)
    await vi.waitFor(() => expect(root.textContent).toContain('未能按这个名称核实'))
    expect(root.querySelector('[data-testid=purchase-count]')).toBeNull()
    expect(root.querySelector('[data-testid=purchase-weekly]')).toBeNull()
    expect(unexpectedRequest).not.toHaveBeenCalled()
  })

  it('requires a server period for the requested week before counting', async () => {
    const { root, ask } = await openPanel(target)
    read.mockResolvedValue({ ...board(), fillTarget: target })
    followUp.mockResolvedValueOnce(week)
    ask(noSupplier)
    await vi.waitFor(() => expect(root.textContent).toContain('当前无法读取'))
    expect(followUp).toHaveBeenCalledTimes(1)
    expect(root.textContent).not.toContain('导轨')
  })

  it('does not publish a cross-project result during the second read', async () => {
    const { root, project, ask } = await openPanel(target)
    read.mockResolvedValue({ ...board(), fillTarget: target })
    let resolve!: (value: typeof total) => void
    followUp.mockResolvedValueOnce(week).mockImplementationOnce(() => new Promise(r => { resolve = r }))
    ask(question)
    await vi.waitFor(() => expect(followUp).toHaveBeenCalledTimes(2))
    expect(root.textContent).not.toContain('导轨')
    project.value = 'P2'
    await nextTick()
    resolve(total)
    await Promise.resolve()
    await nextTick()
    expect(root.querySelector('[role=status]')?.textContent?.trim()).toBe('')
  })
})

it.each([['归档快照', 'archive_changes'], ['现场拉取', 'live_changes']])('asks for a source before reading %s', async (source, intent) => {
  const { root, ask } = await openPanel()
  const query = vi.mocked(readChangeExplanation)
  read.mockResolvedValue({ ...board(), fillTarget: { sheetId: 'sheet', viewId: 'fill' } })
  query.mockResolvedValue({ source: { zh: source, en: source }, lines: [{ zh: '测试', en: 'Test' }], evidence: [] })
  ask('上一批呢？')
  await nextTick()
  const status = root.querySelector('[role=status]')!
  expect(status.textContent).toContain('归档快照还是现场拉取')
  expect(read).not.toHaveBeenCalled()
  Array.from(status.querySelectorAll('button')).find(b => b.textContent?.includes(source))!.click()
  await vi.waitFor(() => expect(query).toHaveBeenCalledWith(intent, expect.objectContaining({ projectNo: 'P1' }), {}, false, expect.any(Function)))
  expect(read).toHaveBeenCalledTimes(1)
})
