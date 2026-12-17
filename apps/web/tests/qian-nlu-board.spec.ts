import { afterEach, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, ref } from 'vue'
import business from '../../../scripts/ops/fixtures/qian-nlu-business.json'
import dialogues from '../../../scripts/ops/fixtures/qian-nlu-board-dialogues.json'
import Assistant from '../src/components/integration/stockPreparation/StockPreparationBoardAssistant.vue'
import * as procurement from '../src/services/integration/stockPreparation/procurementAssistant'
import type { AssistantPurchaseFollowUpSource } from '../src/multitable/api/businessAssistantDrafts'

const api = vi.hoisted(() => ({
  session: vi.fn(), board: vi.fn(), apiFetch: vi.fn(), network: vi.fn(),
  client: {
    businessAssistantCapabilities: vi.fn(), loadAssistantView: vi.fn(),
    interpretStockPreparationAssistant: vi.fn(), listBases: vi.fn(),
  },
}))
vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ locale: ref('zh-CN') }) }))
vi.mock('../src/composables/authPrincipal', () => ({
  readAuthSessionSignature: api.session, onAuthSessionSwitch: () => () => {}, readStoredToken: () => null,
}))
vi.mock('../src/services/integration/stockPreparation/projectBoard', () => ({ readStockPreparationProjectBoard: api.board }))
vi.mock('../src/multitable/api/client', () => ({
  multitableClient: new Proxy(api.client, {
    get: (client, key) => Reflect.get(client, key) ?? api.network,
  }),
}))
vi.mock('../src/utils/api', () => ({ apiFetch: api.apiFetch }))

const scope = { workspaceId: 'workspace', tenantId: 'tenant' }
const previewPath = '/api/multitable/business-assistant/follow-up-drafts'
const options = [business.purchaseOption, '自制']
const bindings = {
  projectNo: 'project', active: 'active', makeOrBuy: 'choice', procurementReply: 'reply',
  procurementDone: 'done', procurementReplyDate: 'date', componentName: 'name',
}
const label = (id: string) => 'Part ' + id

// Keep the preview server independent of both the annotated turns and the component's selection.
async function draftResponse(path: string, request: RequestInit) {
  if (path !== previewPath) throw new Error('Unexpected draft endpoint')
  const { baseId, name, source } = JSON.parse(String(request.body)) as {
    baseId: string; name: string; source: AssistantPurchaseFollowUpSource
  }
  const items = business.purchases.filter(p => p.active && p.project === source.projectNo && p.choice === source.purchaseOption
    && (source.intent === 'unfinished_purchases' || !p.reply)
    && (source.intent === 'unanswered_purchases' || !p.done)).map(p => ({ label: label(p.id) }))
  const data = {
    draftId: 'draft', version: 1, baseId, name, baseName: 'Test Base',
    audience: 'source_and_target', recordCount: items.length, items,
  }
  return { ok: true, json: async () => ({ ok: true, data }) }
}

async function mountBoard() {
  const props = reactive({ projectNo: business.project, target: { sheetId: 'sheet', viewId: 'fill' } })
  const access = { assistant: true, view: true, reply: true, rowA: true }
  const opened = vi.fn()
  const query = vi.spyOn(procurement, 'readProcurementFollowUp')
  vi.stubGlobal('fetch', api.network)
  vi.stubGlobal('XMLHttpRequest', api.network)
  api.session.mockReturnValue('session-one')
  api.board.mockImplementation(async () => ({
    ...scope, projectNo: props.projectNo, assistantEnabled: true, pullTargetReady: true, fillTarget: { ...props.target },
  }))
  api.client.interpretStockPreparationAssistant.mockResolvedValue({ available: false })
  api.client.businessAssistantCapabilities.mockImplementation(async () => ({ enabled: access.assistant, mode: 'inherit' }))
  api.client.listBases.mockResolvedValue({ bases: [{ id: 'base', name: 'Test Base' }] })
  api.apiFetch.mockImplementation(draftResponse)
  // Return other projects and retired rows even for filtered reads to exercise the local checks too.
  api.client.loadAssistantView.mockImplementation(async ({ limit }: { limit: number }) => ({
    id: props.target.sheetId,
    view: { ...props.target, id: props.target.viewId, name: 'Fill' },
    fields: Object.values(bindings).map(id => ({ id, options: id === 'choice' ? options.map(value => ({ value })) : undefined })),
    rows: business.purchases.filter(p => access.rowA || p.id !== 'A').slice(0, limit)
      .map(p => ({ id: p.id, data: { ...p, name: label(p.id) } })),
    meta: {
      stockPreparationProcurementFields: bindings,
      permissions: {
        viewPermissions: { [props.target.viewId]: { canAccess: access.view, canConfigure: false } },
        fieldPermissions: Object.fromEntries(Object.values(bindings).map(id => [id, { visible: id !== 'reply' || access.reply }])),
      },
    },
  }))

  const root = document.createElement('div')
  const app = createApp({ render: () => h(Assistant, { ...props, scope, onOpenMultitable: opened }) })
  app.mount(root)
  const toggle = () => root.querySelector<HTMLButtonElement>('[data-testid="open-stock-prep-assistant"]')!.click()
  toggle()
  await nextTick()
  async function before(event: string) {
    switch (event) {
      case 'switch_project': props.projectNo = 'P2'; break
      case 'switch_view': props.target = { ...props.target, viewId: 'other' }; break
      case 'switch_session':
        api.session.mockReturnValue('session-two')
        window.dispatchEvent(new Event('focus'))
        break
      case 'reopen': toggle(); await nextTick(); toggle(); break
      case 'cancel_preview':
        root.querySelector<HTMLButtonElement>('[data-test=procurement-follow-up-table] form button[type=button]')!.click()
        break
      case 'revoke_assistant': access.assistant = false; break
      case 'revoke_view': access.view = false; break
      case 'hide_reply': access.reply = false; break
      case 'hide_a': access.rowA = false; break
      default: throw new Error('Unknown setup event')
    }
    await nextTick()
    if (event.startsWith('switch_') || event === 'reopen') {
      expect(root.querySelector('[role=status]')?.textContent?.trim()).toBe('')
      expect(root.querySelector('input')?.value).toBe('')
    }
  }
  return { app, root, props, opened, query, before }
}

type Turn = { question: string; expect: string; intent?: string; rows: string[]; select?: string; before?: string }
type Board = Awaited<ReturnType<typeof mountBoard>>
const hints: Record<string, string> = {
  choose: '哪个选项代表外购', choice: '请先选择代表外购的选项', query: '请先查询当前项目',
  write: '未执行修改或发送', batch: '归档快照还是现场拉取', disabled: '暂时无法解析输入的问题', unavailable: '当前无法读取此项目',
  missing: '无法读取所需字段 · 采购回复', permission: '需要视图配置权限', combined: '暂不能保存为共享筛选视图',
  empty: '只有确定命中的采购项', deadline: '逾期按跟进截止日判断',
}
const filters: Record<string, string> = {
  unanswered_purchases: '未回复', unfinished_purchases: '未完成', unanswered_unfinished_purchases: '未回复且未完成',
}

// All I/O is in-memory. Drain the promise chain and Vue render queue between user actions.
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

async function replay(board: Board, turn: Turn, number: number) {
  const { root, props, query, opened } = board
  let code = 'INPUT'
  try {
    vi.clearAllMocks()
    if (turn.before) await board.before(turn.before)
    const form = root.querySelector('form')!
    const input = form.querySelector('input')!
    expect(input.disabled).toBe(false)
    input.value = turn.question
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect(form.querySelector<HTMLButtonElement>('button')!.disabled).toBe(false)
    form.dispatchEvent(new Event('submit', { cancelable: true }))
    await settle()

    const status = root.querySelector<HTMLElement>('[role=status]')!
    const { projectNo, target } = props
    const { expect: action, intent, rows } = turn
    const choose = action === 'choose'
    const metadata = { ...target, limit: 1, offset: 0 }
    const read = ['list', 'count', 'unavailable', 'missing'].includes(action) || (action === 'deadline' && !!intent)
    const checks = Number(choose || !!turn.select) + Number(read)
    code = 'CHOICE'
    if (choose || turn.select) {
      const buttons = [...status.querySelectorAll<HTMLButtonElement>('.board-assistant__questions button')]
      expect(buttons.map(b => b.textContent?.trim())).toEqual(options)
      expect(status.querySelector('li')).toBeNull()
      expect(api.client.loadAssistantView.mock.calls).toEqual([[metadata]])
      if (turn.select) {
        buttons.find(b => b.textContent?.trim() === turn.select)!.click()
        await settle()
      }
    }

    code = 'BOARD_REQUEST'
    expect(api.board.mock.calls).toEqual(Array.from({ length: checks + Number(action === 'disabled') },
      () => [{ ...scope, projectNo }, { cache: 'no-store' }]))
    expect(api.client.interpretStockPreparationAssistant.mock.calls).toEqual(action === 'disabled' ? [[target.sheetId, turn.question]] : [])
    code = 'INTENT'
    expect(query.mock.calls.map(([id, project, source]) => [id, project, source]))
      .toEqual(Array.from({ length: checks }, () => [intent, projectNo, target]))
    const context = status.querySelector('[data-testid=purchase-context]')?.textContent?.split('·').map(v => v.trim())
    expect(context?.[1]).toBe(intent && action !== 'unavailable' ? filters[intent] : undefined)
    code = 'VIEW_REQUEST'
    expect(api.client.businessAssistantCapabilities.mock.calls).toEqual(Array.from({ length: checks }, () => [target.sheetId]))
    const page = {
      ...target, offset: 0, limit: 200,
      viewerFilter: JSON.stringify({ conditions: [{ fieldId: 'project', operator: 'is', value: projectNo }] }),
    }
    expect(api.client.loadAssistantView.mock.calls).toEqual([
      ...((choose || turn.select) ? [[metadata]] : []),
      ...(read && turn.before !== 'revoke_assistant' ? [[page]] : []),
    ])

    code = 'RESPONSE'
    const text = status.textContent?.trim()
    if (hints[action]) expect(text).toContain(hints[action])
    else if (action === 'reset') expect(text).toBe('')
    else expect(['list', 'count', 'preview']).toContain(action)
    if (read || choose) expect(!!status.querySelector('[data-testid=purchase-count]')).toBe(action === 'count')
    if (read && !['unavailable', 'missing'].includes(action)) expect(context?.[2]).toBe(business.purchaseOption)
    code = 'ROW_IDS'
    if (read) {
      const result: procurement.ProcurementFollowUp = await query.mock.results[checks - 1].value
      if (result.kind === 'answer') expect(result.rows.map(row => row.id).sort()).toEqual(rows)
      else expect(result.kind).toBe(action)
    }
    const labels = (selector: string) => [...status.querySelectorAll(selector)].map(el => el.textContent?.trim()).sort()
    expect(labels('section li button')).toEqual(rows.map(label))
    if (rows.length || action === 'list' || action === 'count') expect(text).toMatch(new RegExp('命中\\s*' + rows.length + '\\s*行'))

    code = 'PREVIEW'
    const preview = action === 'preview'
    expect(api.client.listBases.mock.calls).toEqual(preview ? [[{ force: true }]] : [])
    expect(api.apiFetch).not.toHaveBeenCalled()
    if (preview) {
      const draft = status.querySelector('[data-test=procurement-follow-up-table] form')!
      const base = draft.querySelector('select')!
      base.value = 'base'
      base.dispatchEvent(new Event('change'))
      await nextTick()
      expect(draft.querySelector<HTMLButtonElement>('button')!.disabled).toBe(false)
      draft.dispatchEvent(new Event('submit', { cancelable: true }))
      await settle()
      expect(api.apiFetch).toHaveBeenCalledOnce()
      const [path, request] = api.apiFetch.mock.calls[0]
      expect([path, request.method]).toEqual([previewPath, 'POST'])
      expect(JSON.parse(request.body)).toEqual({
        baseId: 'base', name: draft.querySelector('input')!.value,
        source: { projectNo, ...target, purchaseOption: business.purchaseOption, intent },
      })
      expect(labels('details li')).toEqual(rows.map(label))
      expect(status.textContent).toContain('确认创建并打开跟进表')
    }
    code = 'SIDE_EFFECT'
    expect(opened).not.toHaveBeenCalled()
    expect(api.network).not.toHaveBeenCalled()
  } catch (cause) {
    throw Object.assign(new Error('TURN_' + number + '_' + code), { cause })
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

for (const row of dialogues) {
  it(row.id, async () => {
    const board = await mountBoard()
    try {
      for (const [index, turn] of row.turns.entries()) await replay(board, turn, index + 1)
    } finally {
      board.app.unmount()
    }
  })
}
