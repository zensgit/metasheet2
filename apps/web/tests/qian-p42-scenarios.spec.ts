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

async function openPanel() {
  const root = document.createElement('div')
  const app = createApp({ render: () => h(Assistant, { projectNo, scope: {}, target }) })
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
