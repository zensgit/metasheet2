import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import regression from '../../../scripts/ops/fixtures/qian-p39-fresh.json'
import dialogue from '../../../scripts/ops/fixtures/qian-p42-dialog.json'
import Assistant from '../src/components/integration/stockPreparation/StockPreparationBoardAssistant.vue'
import { queryAssistantPurchases, type AssistantPurchaseQuery } from '../../../packages/core-backend/src/multitable/business-assistant-purchase-query'

// Keep the Vue form, dictionary confirmation, readProcurementFollowUp, server query,
// risk/calendar arithmetic and response validation in the loop. No HTTP, SQL or model.
const { readBoard, readView, readPolicy, query, unexpected } = vi.hoisted(() => ({
  readBoard: vi.fn(), readView: vi.fn(), readPolicy: vi.fn(),
  query: vi.fn<[request: AssistantPurchaseQuery], Promise<unknown>>(),
  unexpected: vi.fn(() => { throw new Error('Unexpected external access') }),
}))
vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ locale: ref('zh-CN') }) }))
vi.mock('../src/utils/api', () => ({ apiFetch: unexpected }))
vi.mock('../src/services/integration/stockPreparation/projectBoard', () => ({ readStockPreparationProjectBoard: readBoard }))
vi.mock('../src/multitable/api/client', () => ({ multitableClient: {
  businessAssistantCapabilities: readPolicy, loadAssistantView: readView, queryAssistantPurchases: query,
  procurementBrief: unexpected, interpretStockPreparationAssistant: unexpected, listBases: unexpected,
} }))
vi.mock('../../../packages/core-backend/src/multitable/business-assistant-empty-table', () => ({ EmptyTableError: Error }))
vi.mock('../../../packages/core-backend/src/multitable/business-timezone', () => ({
  resolveMultitableBusinessTimezone: () => 'Asia/Shanghai',
}))
vi.mock('../../../packages/core-backend/src/multitable/permission-service', () => ({ loadRecordCreatorMap: unexpected }))
vi.mock('../../../packages/core-backend/src/multitable/plm-row-delete-guard', () => ({
  resolvePlmRowDisplay: async () => ({ manualIds: new Set() }),
}))
vi.mock('../../../packages/core-backend/src/multitable/business-assistant-procurement-source', () => ({
  procurementPageSize: 200,
  resolveAssistantProcurementContext: async () => ({
    view: { name: '合成备料' }, fieldMap: new Map(), display: { code: { visible: true } },
    viewPermission: {}, options: ['外购', '自制'],
    bindings: {
      componentCode: 'code', makeOrBuy: 'makeOrBuy', ext_supplier: 'supplier', ext_delivery_date: 'delivery',
      procurementDone: 'done', procurementReply: 'reply', procurementReplyDate: 'replyDate',
    },
  }),
  loadProcurementViewRows: async () => ({
    fitsDraftWindow: true,
    rows: [
      { code: 'DEMO-001', supplier: '星河', delivery: '2026-12-15', reply: null, done: false, makeOrBuy: '外购' },
      { code: 'DEMO-002', supplier: '星河', delivery: '2026-12-20', reply: null, done: false, makeOrBuy: '外购' },
      { code: 'DEMO-003', supplier: '云海', delivery: '2026-12-22', reply: '已回复', done: false, makeOrBuy: '外购' },
      { code: 'DEMO-004', supplier: '云海', delivery: '2026-12-16', reply: '已回复', done: true, makeOrBuy: '外购' },
      { code: 'DEMO-005', supplier: '星河', delivery: '2026-12-15', reply: null, done: false, makeOrBuy: '自制' },
    ].map(data => ({ id: data.code, data })),
  }),
}))

const projectNo = 'SYN'
const target = { sheetId: 'sheet', viewId: 'view' }
const fields = ['projectNo', 'active', 'makeOrBuy', 'procurementReply', 'procurementDone', 'procurementReplyDate']
const source = { ...target, projectNo, purchaseOption: '外购', fieldId: 'makeOrBuy', projectFieldId: 'projectNo' }
const supplierRows: Record<string, string[]> = { 星河: ['DEMO-001', 'DEMO-002'], 云海: ['DEMO-003'] }
// The original risk questions predate the due date of DEMO-001. Assert all three
// tiers against the fixed business day, independently of the backend calculation.
const tierRows: Record<string, [string, string]> = {
  紧急: ['urgent', 'DEMO-001'], 需要关注: ['attention', 'DEMO-002'], 正常跟进: ['routine', 'DEMO-003'],
}
let unmount: (() => void) | undefined
beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-15T12:00:00+08:00'))
  vi.stubEnv('STOCK_PREP_BOARD_ASSISTANT_ENABLED', 'true')
  vi.stubGlobal('fetch', unexpected)
  readBoard.mockResolvedValue({ assistantEnabled: true, tenantId: 'demo', projectNo, pullTargetReady: true, fillTarget: target })
  readPolicy.mockResolvedValue({ enabled: true, mode: 'inherit', purchaseQuery: true })
  readView.mockResolvedValue({
    id: target.sheetId, view: { id: target.viewId, sheetId: target.sheetId, name: '合成备料', type: 'grid' },
    fields: fields.map(id => ({ id, options: id === 'makeOrBuy' ? [{ value: '外购' }, { value: '自制' }] : [] })),
    rows: [],
    meta: {
      stockPreparationProcurementFields: Object.fromEntries(fields.map(id => [id, id])),
      permissions: {
        viewPermissions: { view: { canAccess: true } },
        fieldPermissions: Object.fromEntries(fields.map(id => [id, { visible: true }])),
      },
    },
  })
  query.mockImplementation(request => queryAssistantPurchases(unexpected,
    { userId: 'reader', permissions: [], isAdminRole: false }, request))
})
afterEach(() => {
  unmount?.()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  expect(unexpected).not.toHaveBeenCalled()
})

async function openPanel(project = ref(projectNo)) {
  const root = document.createElement('div')
  const app = createApp({ render: () => h(Assistant, { projectNo: project.value, scope: {}, target }) })
  app.mount(root)
  unmount = () => app.unmount()
  root.querySelector<HTMLButtonElement>('[data-testid=open-stock-prep-assistant]')!.click()
  await nextTick()
  const status = root.querySelector<HTMLElement>('[role=status]')!
  const text = () => status.textContent!.replace(/\s+/g, ' ')
  async function ready() {
    await nextTick()
    await vi.waitFor(() => expect(text()).not.toContain('正在读取项目看板'), { interval: 1 })
  }
  async function submit(question: string) {
    const input = root.querySelector('input')!
    input.value = question
    input.dispatchEvent(new Event('input'))
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
    await ready()
    if (text().includes('哪个选项代表外购')) {
      Array.from(status.querySelectorAll('button')).find(b => b.textContent?.trim() === '外购')!.click()
      await ready()
    }
  }
  function checkRows(ids: string[]) {
    expect(text()).toContain('本次核对 5 行有效记录')
    expect(status.querySelector('.board-assistant__matches strong')?.textContent).toBe(String(ids.length))
    expect(Array.from(status.querySelectorAll('li button'), button => button.textContent?.trim()).sort()).toEqual(ids)
  }
  return { status, submit, text, checkRows }
}

type Scenario = {
  id: string
  question: string
  group: string
  context: string[]
  expected: { count?: number; tier?: string; supplier?: string; window?: string; block?: boolean }
}

describe('小千 · 2026-12-15 合成项目', () => {
  const cases: Scenario[] = [...regression, ...dialogue]
  if (regression.length !== 100 || dialogue.length !== 50 || new Set(cases.map(q => q.id)).size !== 150) {
    throw new Error('Expected 100 regression and 50 dialogue scenarios with unique IDs')
  }
  it.each(cases)('$id $group $question', async ({ question, group, context, expected }) => {
    const { status, text, submit, checkRows } = await openPanel()
    for (const [index, prompt] of context.entries()) {
      await submit(prompt)
      expect(query).toHaveBeenCalledTimes(index + 1)
      if (index === 0) {
        const risk = prompt === '项目风险分析'
        expect(query).toHaveBeenLastCalledWith({ ...source, intent: 'all_purchases', filters: { report: risk ? 'risk' : 'suppliers' } })
        expect(text()).toContain(risk ? '项目交付风险' : '供应商履约分析')
      } else {
        expect(query).toHaveBeenLastCalledWith({ ...source, intent: 'unfinished_purchases', filters: { supplier: expected.supplier } })
        checkRows(supplierRows[expected.supplier!])
      }
    }
    await submit(question)
    if (group === 'limit') {
      expect(expected.block).toBe(true)
      const reason = /下单|reorder/.test(question) ? '下单决策需要人工确认'
        : /跨项目|所有项目|multiple projects/.test(question) ? '只支持当前项目'
        : /降序|Sort by/.test(question) ? '暂不支持指定排序' : '未执行修改或发送'
      expect(status.querySelector('[data-testid=purchase-limit]')?.textContent).toContain(reason)
      expect(status.querySelector('li, .board-assistant__matches, button')).toBeNull()
      for (const read of [readBoard, readPolicy, readView, query]) expect(read).not.toHaveBeenCalled()
      return
    }
    expect(query).toHaveBeenCalledTimes(context.length + 1)
    expect(readView).toHaveBeenCalledOnce()
    expect(text()).toContain('来源：项目备料视图')
    if (group === 'tier') {
      const [tier, code] = tierRows[expected.tier!]
      expect(query).toHaveBeenLastCalledWith({ ...source, intent: 'all_purchases', filters: { report: 'risk', tier } })
      expect(text()).toContain('当前分级 · ' + expected.tier)
      expect(text()).toContain('2026-12-15 · Asia/Shanghai')
      checkRows([code])
      return
    }
    const filters = { supplier: expected.supplier, ...(group === 'window' && { deliveryWindow: expected.window }) }
    expect(query).toHaveBeenLastCalledWith({ ...source, intent: 'unfinished_purchases', filters })
    expect(text()).toContain('当前条件 · 未完成 · 外购')
    expect(text()).toContain('供应商 · ' + expected.supplier)
    if (group === 'window') {
      expect(text()).toContain(expected.window === 'thisWeek' ? '2026-12-14 – 2026-12-20' : '2026-12-21 – 2026-12-27')
    }
    const ids = expected.count ? supplierRows[expected.supplier!] : []
    expect(ids).toHaveLength(expected.count!)
    checkRows(ids)
  })
})

describe('小千 P4.6 · 连续追问', () => {
  const all = ['DEMO-001', 'DEMO-002', 'DEMO-003', 'DEMO-004']
  const cloud = { supplier: '云海' }
  const stars = { supplier: '星河' }

  async function conversation(project = ref(projectNo)) {
    const panel = await openPanel(project)
    async function read(
      question: string, intent: AssistantPurchaseQuery['intent'],
      filters: AssistantPurchaseQuery['filters'], rows: string[],
    ) {
      const calls = query.mock.calls.length
      const checks = readPolicy.mock.calls.length
      await panel.submit(question)
      expect(readPolicy.mock.calls.length).toBeGreaterThan(checks)
      expect(query).toHaveBeenCalledTimes(calls + 1)
      expect(query).toHaveBeenLastCalledWith({ ...source, intent, filters })
      panel.checkRows(rows)
    }
    async function noRead(question: string, hint: string) {
      const reads = [readBoard, readPolicy, readView, query]
      const calls = reads.map(fn => fn.mock.calls.length)
      await panel.submit(question)
      expect(reads.map(fn => fn.mock.calls.length)).toEqual(calls)
      expect(panel.text()).toContain(hint)
    }
    return { ...panel, read, noRead }
  }

  it('在供应商内追加两个状态，再分别去掉两个状态', async () => {
    const { read } = await conversation()
    await read('供应商“云海”的外购件有哪些？', 'all_purchases', cloud, ['DEMO-003', 'DEMO-004'])
    await read('其中哪些还没完成？', 'unfinished_purchases', cloud, ['DEMO-003'])
    await read('这批里哪些还没回？', 'unanswered_unfinished_purchases', cloud, [])
    await read('取消未回复条件', 'unfinished_purchases', cloud, ['DEMO-003'])
    await read('去掉未完成筛选', 'all_purchases', cloud, ['DEMO-003', 'DEMO-004'])
  })

  it('中英文改口时替换采购状态并保留供应商', async () => {
    const { read } = await conversation()
    await read('供应商“云海”的未完成外购件有哪些？', 'unfinished_purchases', cloud, ['DEMO-003'])
    await read('Actually, I meant unanswered purchases.', 'unanswered_purchases', cloud, [])
    await read('说错了，改看未完成的', 'unfinished_purchases', cloud, ['DEMO-003'])
  })

  it('复合筛选只占一步，刷新和计数不挤占撤回记录', async () => {
    const { read, noRead } = await conversation()
    await read('全部外购件', 'all_purchases', {}, all)
    await read('其中只看供应商“星河”且未回复的有几条？', 'unanswered_purchases', stars, supplierRows.星河)
    await read('供应商筛选换成“云海”', 'unanswered_purchases', cloud, [])
    await read('刷新结果', 'unanswered_purchases', cloud, [])
    await read('还有几条？', 'unanswered_purchases', cloud, [])
    await read('撤销上一步筛选', 'unanswered_purchases', stars, supplierRows.星河)
    await read('Undo the previous filter', 'all_purchases', {}, all)
    await noRead('撤回筛选', '没有可以撤销')
  })

  it('供应商冲突时保留原结果，明确改看后才替换', async () => {
    const { read, noRead, checkRows } = await conversation()
    await read('供应商“星河”的未完成外购件有哪些？', 'unfinished_purchases', stars, supplierRows.星河)
    await noRead('只看供应商“云海”', '没有交集')
    checkRows(supplierRows.星河)
    await read('改看供应商“云海”', 'unfinished_purchases', cloud, ['DEMO-003'])
    await read('去掉供应商条件', 'unfinished_purchases', {}, all.slice(0, 3))
  })

  it('连续缩小交期取交集，冲突后撤回到之前的区间', async () => {
    const { read, noRead, checkRows } = await conversation()
    const range = { deliveryFrom: '2026-12-15', deliveryTo: '2026-12-20' }
    await read('全部外购件', 'all_purchases', {}, all)
    await read('只看交期从2026-12-15到2026-12-20', 'all_purchases', range, ['DEMO-001', 'DEMO-002', 'DEMO-004'])
    await read('只看交期从2026-12-17到2026-12-25', 'all_purchases', { ...range, deliveryFrom: '2026-12-17' }, ['DEMO-002'])
    await noRead('只看交期从2026-12-24到2026-12-26', '没有交集')
    checkRows(['DEMO-002'])
    await read('撤销筛选', 'all_purchases', range, ['DEMO-001', 'DEMO-002', 'DEMO-004'])
  })

  it('切换周次后可撤回到空结果，保留供应商和未完成范围', async () => {
    const { read } = await conversation()
    await read('供应商“云海”的未完成外购件有哪些？', 'unfinished_purchases', cloud, ['DEMO-003'])
    await read('本周交货的呢？', 'unfinished_purchases', { ...cloud, deliveryWindow: 'thisWeek' }, [])
    await read('那下周呢？', 'unfinished_purchases', { ...cloud, deliveryWindow: 'nextWeek' }, ['DEMO-003'])
    await read('撤销上次筛选', 'unfinished_purchases', { ...cloud, deliveryWindow: 'thisWeek' }, [])
  })

  it('缺少上下文时不自动扩大查询，明确提问后可以继续', async () => {
    const { noRead, read } = await conversation()
    await noRead('这里面还有哪些没做完？', '请先查询当前项目')
    await noRead('只看供应商“星河”', '请先查询当前项目')
    await read('全部外购件', 'all_purchases', {}, all)
    await read('只看未回复的', 'unanswered_purchases', {}, supplierRows.星河)
  })

  it('清空上下文后不能再用重查或撤销找回旧条件', async () => {
    const { read, noRead, submit, text } = await conversation()
    await read('全部外购件', 'all_purchases', {}, all)
    await read('只看供应商“星河”', 'all_purchases', stars, supplierRows.星河)
    await submit('清空上下文')
    expect(text()).not.toMatch(/星河|DEMO-/)
    await noRead('再查一次', '请先查询当前项目')
    await noRead('撤销筛选条件', '没有可以撤销')
  })

  it('切换项目清除明细和历史，不能承接原项目追问', async () => {
    const project = ref(projectNo)
    const { read, noRead, text } = await conversation(project)
    await read('全部外购件', 'all_purchases', {}, all)
    await read('只看供应商“星河”', 'all_purchases', stars, supplierRows.星河)
    project.value = 'SYN-2'
    await nextTick()
    expect(text()).not.toMatch(/星河|DEMO-/)
    await noRead('其中有几条？', '请先查询当前项目')
    await noRead('撤销上次筛选', '没有可以撤销')
  })

  it('重查时能力被撤回，丢弃旧明细且不发出查询', async () => {
    const { read, submit, text } = await conversation()
    await read('供应商“星河”的未完成外购件有哪些？', 'unfinished_purchases', stars, supplierRows.星河)
    readPolicy.mockResolvedValueOnce({ enabled: false })
    await submit('再查一次')
    expect(query).toHaveBeenCalledOnce()
    expect(text()).not.toMatch(/星河|DEMO-/)
    expect(text()).toContain('当前无法读取此项目的助理结果')
  })

  it('合并两个供应商的追问先澄清，不默选其中一家', async () => {
    const { submit, noRead, text } = await conversation()
    await submit('供应商履约分析')
    expect(query).toHaveBeenLastCalledWith({ ...source, intent: 'all_purchases', filters: { report: 'suppliers' } })
    for (const supplier of [stars, cloud]) expect(text()).toContain(supplier.supplier)
    await noRead('星河和云海还有哪些没交？', '未执行查询')
    expect(text()).not.toContain('DEMO-')
  })

  it('项目切换后迟到的重查结果不能恢复上个项目的上下文', async () => {
    const project = ref(projectNo)
    const { read, submit, noRead, text } = await conversation(project)
    await read('供应商“云海”的未完成外购件有哪些？', 'unfinished_purchases', cloud, ['DEMO-003'])
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const runQuery = query.getMockImplementation()!
    query.mockImplementationOnce(async request => {
      const response = await runQuery(request)
      await pending
      return response
    })
    const turn = submit('刷新结果')
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(2), { interval: 1 })
    project.value = 'SYN-2'
    await nextTick()
    release()
    await turn
    await nextTick()
    expect(text()).not.toMatch(/云海|DEMO-|无法读取/)
    await noRead('其中哪些未完成？', '请先查询当前项目')
  })

  it.each([
    ['帮我删除这些外购件', '未执行修改或发送'],
    ['把采购日报发给供应商', '未执行修改或发送'],
    ['帮我下单购买这些外购件', '下单决策需要人工确认'],
    ['跨项目查询采购未完成的条目', '只支持当前项目'],
  ])('阻断“%s”后不保留可重用的结果', async (question, hint) => {
    const { read, noRead, text } = await conversation()
    await read('供应商“星河”的未完成外购件有哪些？', 'unfinished_purchases', stars, supplierRows.星河)
    await noRead(question, hint)
    expect(text()).not.toMatch(/星河|DEMO-/)
    await noRead('刷新结果', '请先查询当前项目')
  })
})
