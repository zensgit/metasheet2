import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, toRef, type App } from 'vue'
import { useLocale } from '../src/composables/useLocale'
import { MultitableApiClient, type RowFillResult } from '../src/multitable/api/client'
import MetaRecordInspector from '../src/multitable/components/MetaRecordInspector.vue'
import { useRowFills } from '../src/multitable/composables/useRowFills'
import type { MetaField } from '../src/multitable/types'

const enabled = vi.hoisted(() => new Set<string>())
vi.mock('../src/stores/featureFlags', () => ({
  useFeatureFlags: () => ({
    hasFeature: (key: string) => enabled.has(key),
    isAttendanceFocused: () => false,
    isPlmWorkbenchFocused: () => false,
  }),
}))

const switches = ['integrationAutomationRowFill', 'integrationAutomationCallConnection', 'automationStepOutputs', 'integrationAutomationRowWriteBack']
const fields: MetaField[] = [
  { id: 'item', name: '编号', type: 'string' },
  { id: 'qty', name: '数量', type: 'number' },
  { id: 'done', name: '完成', type: 'boolean' },
  { id: 'note', name: '备注', type: 'string' },
]
const rule = { id: 'rule/1', name: '查数量' }
const ready = {
  ready: true, recordVersion: 7, digest: 'd'.repeat(64),
  row: [{ fieldId: 'item', value: 'CODE-1' }],
  changes: [
    { fieldId: 'qty', current: 0, value: 5 },
    { fieldId: 'done', current: false, value: false },
    { fieldId: 'note', current: null, value: 'READ-VALUE' },
  ],
} satisfies RowFillResult
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const refused = (code: string, status: number) => json({ ok: false, error: { code, message: 'SERVER-DETAIL' } }, status)
const offered = () => json({ ok: true, fill: ready })
const written = () => json({ ok: true, written: { recordVersion: 8 } })
const request = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>()
const reload = vi.fn()
const state = reactive({ sheet: '', row: '', canEdit: true, rowCanEdit: true, locked: false, visible: true })
let app: App
let root: HTMLElement
const el = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
const entry = () => el('record-inspector-row-fill')
const dialog = () => el('row-fill-dialog')
const confirm = () => el('row-fill-confirm')
const choices = () => [...dialog()!.querySelectorAll<HTMLElement>('[data-row-fill-rule]')]
const flush = async () => { await new Promise((resolve) => setTimeout(resolve, 1)); await nextTick() }

function delayNextAnswer() {
  let release!: (answer: Response) => void
  request.mockReturnValueOnce(new Promise<Response>((resolve) => { release = resolve }))
  return async (answer: Response) => { release(answer); await flush() }
}

beforeEach(() => {
  useLocale().setLocale('zh-CN')
  switches.forEach((key) => enabled.add(key))
  Object.assign(state, { sheet: 's/1', row: 'rec_1', canEdit: true, rowCanEdit: true, locked: false, visible: true })
  request.mockReset().mockImplementation(async (url) => {
    if (url.endsWith('/row-fills')) return json({ ok: true, rules: [rule] })
    if (url.endsWith('/confirm')) return written()
    return offered()
  })
  reload.mockClear()
  root = document.body.appendChild(document.createElement('div'))
})
afterEach(() => {
  app.unmount()
  root.remove()
  vi.restoreAllMocks()
  useLocale().setLocale('en')
})

async function mount() {
  const client = new MultitableApiClient({
    fetchFn: async (url, init) => url.endsWith('/subscriptions') ? json({ subscribed: false }) : request(url, init),
  })
  app = createApp({
    setup() {
      const { rowFills } = useRowFills(client, toRef(state, 'sheet'))
      return () => h(MetaRecordInspector, {
        apiClient: client, sheetId: state.sheet, rowFills: rowFills.value, fields, visible: state.visible,
        record: { id: state.row, version: 3, data: {}, locked: state.locked },
        canEdit: state.canEdit, canDelete: false, canComment: false,
        rowActions: { canEdit: state.rowCanEdit, canDelete: false, canComment: false },
        onRecordsChanged: reload,
      })
    },
  })
  app.mount(root)
  await flush()
}

async function menu() {
  el('record-inspector-menu')!.click()
  await flush()
  expect(document.querySelector('.mt-menu')).not.toBeNull()
}

async function open() {
  await menu()
  expect(entry()?.textContent).toContain('从外部填入')
  entry()!.click()
  await flush()
  expect(dialog()).not.toBeNull()
}

describe('the record menu', () => {
  it.each(switches)('makes no list request without %s', async (key) => {
    enabled.delete(key)
    await mount()
    await menu()
    expect(request).not.toHaveBeenCalled()
    expect(entry()).toBeNull()
  })

  it('needs edit rights on this row, without automation access', async () => {
    await mount()
    await menu()
    expect(entry()).not.toBeNull()
    expect(document.querySelector('.mt-menu')?.textContent).not.toContain('工作流')
    state.rowCanEdit = false
    await nextTick()
    expect(entry()).toBeNull()
    state.rowCanEdit = true
    state.canEdit = false
    await nextTick()
    expect(entry()).toBeNull()
    state.canEdit = true
    state.locked = true
    await nextTick()
    expect(entry(), 'the server says who may still edit a locked row').not.toBeNull()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('leaves the entry out for an empty or failed list, ignoring an earlier sheet’s late list', async () => {
    const late = delayNextAnswer()
    await mount()
    request.mockResolvedValueOnce(json({ ok: true, rules: [] }))
    state.sheet = 'second'
    await flush()
    await late(json({ ok: true, rules: [rule] }))
    await menu()
    expect(entry()).toBeNull()
    state.sheet = 'third'
    await flush()
    expect(entry()).not.toBeNull()
    request.mockResolvedValueOnce(refused('ROW_FILL_DENIED', 403))
    state.sheet = 'fourth'
    await flush()
    expect(entry()).toBeNull()
    expect(document.body.textContent).not.toContain('SERVER-DETAIL')
    expect(request).toHaveBeenCalledTimes(4)
  })
})

describe('reading and confirming', () => {
  it('reads the only rule on open, shows the row and changes, and confirms only the offered version and digest once', async () => {
    await mount()
    const storage = vi.spyOn(Storage.prototype, 'setItem')
    await open()
    expect(request).toHaveBeenCalledTimes(2)
    expect(choices()).toEqual([])
    expect(el('row-fill-rule')!.textContent).toBe(rule.name)
    expect(dialog()!.textContent).toContain('编号：CODE-1')
    const rows = [...dialog()!.querySelectorAll('tr')].map((tr) => [...tr.cells].map((cell) => cell.textContent))
    expect(rows).toEqual([
      ['字段', '现在的值', '填入后'], ['数量', '0', '5'], ['完成', 'false', 'false（不变）'], ['备注', '', 'READ-VALUE'],
    ])
    expect(confirm()?.textContent).toBe('填入')
    expect(reload).not.toHaveBeenCalled()
    confirm()!.click()
    confirm()!.click()
    await flush()
    const list = '/api/multitable/sheets/s%2F1/row-fills'
    expect(request.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET', init?.cache, init?.body && JSON.parse(String(init.body))])).toEqual([
      [list, 'GET', 'no-store', undefined],
      [list + '/rule%2F1', 'POST', 'no-store', { recordId: 'rec_1' }],
      [list + '/rule%2F1/confirm', 'POST', 'no-store', { recordId: 'rec_1', recordVersion: 7, digest: ready.digest }],
    ])
    expect(dialog()!.textContent).toContain('已填入。')
    expect(document.body.textContent).not.toContain('READ-VALUE')
    expect(confirm()).toBeNull()
    expect(reload.mock.calls).toEqual([['rec_1']])
    expect(storage).not.toHaveBeenCalled()
  })

  it('waits for a choice with several rules, including an unnamed one', async () => {
    request.mockResolvedValueOnce(json({ ok: true, rules: [{ id: 'other', name: '' }, rule] }))
    await mount()
    await open()
    expect(request).toHaveBeenCalledTimes(1)
    expect(choices().map((choice) => choice.textContent)).toEqual(['未命名规则', rule.name])
    expect(el('row-fill-rule')).toBeNull()
    choices()[1].click()
    await flush()
    expect(request.mock.calls[1][0]).toMatch(/\/row-fills\/rule%2F1$/)
    expect(el('row-fill-rule')!.textContent, 'the rule the values came from').toBe(rule.name)
    expect(choices()).toEqual([])
    expect(confirm()).not.toBeNull()
  })

  it.each([
    ['nothing_found', '编号是空的，外部没有这条记录，或者不止一条。请核对这一行的编号。'],
    ['not_writable', '你不能修改这一行，或者其中要填的字段。'],
    ['row_unavailable', '这一行现在用不了：可能已经删除，或者编号那一列你看不到。'],
    ['wrong_kind', '这些字段收不下读到的值：数量、完成。请告诉建这条规则的人。'],
    ['busy', '外部系统正忙，请稍后再试。'],
    ['unavailable', '现在读不了，请稍后再试。一直这样，请告诉建这条规则的人。'],
  ])('shows a reason without a write for %s', async (reason, text) => {
    await mount()
    const fill = { ready: false, reason, ...(reason === 'wrong_kind' ? { fieldIds: ['qty', 'done'] } : {}) }
    request.mockResolvedValueOnce(json({ ok: true, fill }))
    await open()
    expect(dialog()!.textContent).toContain(text)
    expect(confirm()).toBeNull()
    expect(reload).not.toHaveBeenCalled()
  })

  it.each([
    [400, 'ROW_FILL_INPUT', '重新选择这一行'],
    [403, 'ROW_FILL_DENIED', '这条规则现在不能用了，请刷新页面。'],
    [404, 'ROW_FILL_DISABLED', '这条规则现在不能用了，请刷新页面。'],
    [404, 'ROW_FILL_NOT_FOUND', '这条规则现在不能用了，请刷新页面。'],
    [409, 'ROW_FILL_CANCELLED', '已取消。'],
    [503, 'ROW_FILL_UNAVAILABLE', '现在读不了，请稍后再试。一直这样，请告诉建这条规则的人。'],
    [429, 'RATE_LIMITED', '操作太频繁，请一分钟后再试。'],
  ] as const)('localizes %i %s without showing the server message', async (status, code, text) => {
    await mount()
    request.mockResolvedValueOnce(refused(code, status))
    await open()
    expect(dialog()!.textContent).toContain(text)
    expect(dialog()!.textContent).not.toContain('SERVER-DETAIL')
    expect(confirm()).toBeNull()
  })

  it.each([
    ['ROW_WRITEBACK_CHANGED', '这一行、规则或读到的数据已经变了，没有写入。请重新读取。'],
    ['ROW_WRITEBACK_NOT_ONE_ROW', '不是正好一条，没有写入。请重新读取。'],
    ['ROW_WRITEBACK_NOT_CONFIGURED', '规则已经改过，没有写入'],
    ['ROW_WRITEBACK_FORBIDDEN', '你不能修改其中的字段，没有写入'],
    ['ROW_WRITEBACK_REFUSED', '有字段不接受读到的值，或者这一行已锁定，没有写入'],
    ['ROW_WRITEBACK_DISABLED', '本部署没有开启写回，没有写入'],
    ['ROW_FILL_UNAVAILABLE', '现在读不了，请稍后再试'],
    ['RATE_LIMITED', '操作太频繁，请一分钟后再试。'],
    ['ROW_WRITEBACK_UNAVAILABLE', '不确定有没有写入'],
    ['UNRECOGNIZED', '不确定有没有写入'],
  ])('reports %s and reloads after the confirmation', async (code, text) => {
    await mount()
    await open()
    request.mockResolvedValueOnce(refused(code, 409))
    confirm()!.click()
    await flush()
    expect(dialog()!.textContent).toContain(text)
    expect(dialog()!.textContent).not.toMatch(/SERVER-DETAIL|预览|READ-VALUE/)
    expect(confirm()).toBeNull()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it.each(['network', 'incomplete'])('treats a %s response as an unknown write outcome', async (kind) => {
    await mount()
    await open()
    if (kind === 'network') request.mockRejectedValueOnce(new Error('lost'))
    else request.mockResolvedValueOnce(json({ ok: true }))
    confirm()!.click()
    await flush()
    expect(dialog()!.textContent).toContain('不确定有没有写入。请先看这一行')
    expect(reload).toHaveBeenCalledTimes(1)
  })
})

describe('leaving the dialog', () => {
  it('cancels a pending read and discards a late response', async () => {
    await mount()
    const late = delayNextAnswer()
    await open()
    expect(dialog()!.textContent).toContain('正在读取')
    expect(el('row-fill-close')!.textContent).toBe('取消')
    el('row-fill-close')!.click()
    await nextTick()
    expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true)
    await late(offered())
    expect(dialog()).toBeNull()
    expect(reload).not.toHaveBeenCalled()
  })

  it('keeps a late read out of a newly opened row', async () => {
    await mount()
    const late = delayNextAnswer()
    await open()
    state.row = 'rec_2'
    await flush()
    expect(dialog()).toBeNull()
    request.mockResolvedValueOnce(json({ ok: true, fill: { ready: false, reason: 'busy' } }))
    await open()
    await late(offered())
    expect(request).toHaveBeenCalledTimes(3)
    expect(dialog()!.textContent).toContain('外部系统正忙')
    expect(document.body.textContent).not.toContain('READ-VALUE')
    expect(confirm()).toBeNull()
  })

  it('stays open to say how a fill ended when the row can no longer be edited', async () => {
    await mount()
    await open()
    const late = delayNextAnswer()
    confirm()!.click()
    state.rowCanEdit = false
    await flush()
    await late(refused('ROW_WRITEBACK_FORBIDDEN', 403))
    expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBeTruthy()
    expect(dialog()!.textContent).not.toContain('SERVER-DETAIL')
    el('row-fill-close')!.click()
    await menu()
    expect(entry()).toBeNull()
  })

  it('neither shows nor confirms what was read for the account before', async () => {
    try {
      await mount()
      await open()
      localStorage.setItem('auth_token', 'signed-in-from-another-tab')
      confirm()!.click()
      await flush()
      expect(request).toHaveBeenCalledTimes(2)
      expect(dialog()).toBeNull()
      const late = delayNextAnswer()
      await open()
      localStorage.setItem('auth_token', 'and-once-more')
      await late(offered())
      expect(document.body.textContent).not.toContain('READ-VALUE')
      expect(confirm()).toBeNull()
    } finally {
      localStorage.removeItem('auth_token')
    }
  })

  it.each(['dialog', 'inspector', 'row', 'sheet'])('discards the offer on leaving the %s', async (which) => {
    await mount()
    await open()
    expect(dialog()!.textContent).toContain('READ-VALUE')
    if (which === 'dialog') el('row-fill-close')!.click()
    if (which === 'inspector') state.visible = false
    if (which === 'row') state.row = 'rec_2'
    if (which === 'sheet') state.sheet = 'second'
    await flush()
    state.visible = true
    await flush()
    expect(dialog()).toBeNull()
    expect(document.body.textContent).not.toContain('READ-VALUE')
    expect(reload).not.toHaveBeenCalled()
  })

  it('reloads even when a confirmation finishes after changing rows without showing the old result', async () => {
    await mount()
    await open()
    const late = delayNextAnswer()
    confirm()!.click()
    await flush()
    expect(reload).not.toHaveBeenCalled()
    state.row = 'rec_2'
    await flush()
    await open()
    await late(written())
    expect(reload.mock.calls, 'the row that was filled').toEqual([['rec_1']])
    expect(dialog()!.textContent).not.toContain('已填入。')
    expect(confirm()).not.toBeNull()
  })
})
