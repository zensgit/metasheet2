import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowReactive, type App } from 'vue'
import { MultitableApiClient } from '../src/multitable/api/client'
import { onMultitableBeforeSend } from '../src/multitable/api/beforeSend'
import type { StockPrepFillProgress } from '../src/multitable/api/stock-prep-row-handoffs'
import StockPrepRowHandoffs from '../src/multitable/components/StockPrepRowHandoffs.vue'
import { matchFillProgress, type StockPrepFillPage } from '../src/multitable/stockPrepLightFill'

const sheet = 'fixture-sheet'
type Available = Extract<StockPrepFillProgress, { available: true }>

function page(): StockPrepFillPage {
  return {
    selected: false,
    rows: [
      { id: 'r1', version: 3, label: '合成轴承' },
      { id: 'r2', version: 1, label: '合成套筒' },
      { id: 'other', version: 2, label: '非参与物料' },
    ],
    fields: [
      { id: 'f1', name: '工艺备注' }, { id: 'f2', name: '计划日期' }, { id: 'f3', name: '技术说明' },
    ],
  }
}

function progress(): Available {
  return {
    available: true, sheetId: sheet,
    rows: [{ id: 'r1', version: 3 }, { id: 'r2', version: 1 }],
    roles: [
      { stepKey: 'process', mine: true, fieldIds: ['f1'], pendingIds: ['r1'] },
      { stepKey: 'planning', mine: false, fieldIds: ['f2'], pendingIds: ['r1'] },
      { stepKey: 'technical', mine: false, fieldIds: ['f3'], pendingIds: [] },
    ],
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

describe('light fill matches current rows and visible role fields', () => {
  type ChangedReply = [string, (reply: Available) => void]
  const changes: ChangedReply[] = [
    ['different sheet', reply => { reply.sheetId = 'other-sheet' }],
    ['off-page record', reply => { reply.rows[0].id = 'elsewhere' }],
    ['outdated row version', reply => { reply.rows[0].version -= 1 }],
    ['duplicate eligible row', reply => { reply.rows.push(reply.rows[0]) }],
    ['hidden field', reply => { reply.roles[0].fieldIds.push('hidden-field') }],
    ['duplicate field across roles', reply => { reply.roles[1].fieldIds = ['f1'] }],
    ['pending outside eligible set', reply => { reply.roles[0].pendingIds = ['other'] }],
    ['duplicate pending row', reply => { reply.roles[0].pendingIds = ['r1', 'r1'] }],
    ['unknown role', reply => { reply.roles[0].stepKey = 'other-role' }],
    ['duplicate role', reply => { reply.roles[1].stepKey = 'process' }],
    ['no eligible records', reply => { reply.rows = [] }],
  ]
  it.each(changes)('discards the entire reply for %s', (_name, change) => {
    const reply = progress()
    change(reply)
    expect(matchFillProgress(sheet, page(), reply)).toBeNull()
  })
})

function fixtureClient() {
  return {
    listStockPrepHandoffs: vi.fn(async () => ({
      available: true, canCreate: true,
      batches: [{ id: 'batch', projectNo: '合成历史项目', stepKey: 'process', status: 'open' }],
    })),
    readStockPrepFillProgress: vi.fn(
      async (_sheetId: string, _ids: string[], _signal?: AbortSignal): Promise<StockPrepFillProgress> => progress(),
    ),
    createStockPrepHandoff: vi.fn(), updateStockPrepHandoffRow: vi.fn(),
    completeStockPrepHandoff: vi.fn(), retryStockPrepFlow: vi.fn(),
  }
}

describe('default material fill panel', () => {
  let app: App | undefined
  let root: HTMLElement
  const settle = () => new Promise<void>(done => setTimeout(done, 0))
  const byTestId = (id: string) => root.querySelector<HTMLElement>(`[data-testid="${id}"]`)
  function button(text: string) {
    const target = Array.from(root.querySelectorAll('button')).find(el => el.textContent?.trim() === text)
    expect(target, text).toBeDefined()
    return target!
  }
  async function mountPanel(client = fixtureClient(), fillPage = page()) {
    const openRecord = vi.fn()
    const props = shallowReactive({ fillPage, selectedIds: fillPage.selected ? fillPage.rows.map(row => row.id) : [] })
    app = createApp(() => h(StockPrepRowHandoffs, {
      ...props, sheetId: sheet, initialBatchId: '', labels: {},
      client: client as unknown as MultitableApiClient, isZh: true, onOpenRecord: openRecord,
    }))
    app.mount(root)
    await settle()
    return { props, client, openRecord }
  }
  beforeEach(() => {
    root = document.createElement('div')
    document.body.append(root)
    localStorage.setItem('auth_token', 'synthetic-a')
  })
  afterEach(() => {
    app?.unmount()
    app = undefined
    root.remove()
    localStorage.clear()
  })

  it('counts only eligible rows, deduplicates incomplete rows and opens their ordinary record', async () => {
    const { client, openRecord } = await mountPanel()
    expect(client.readStockPrepFillProgress).toHaveBeenCalledWith(sheet, ['r1', 'r2', 'other'], expect.any(AbortSignal))
    expect(byTestId('stock-prep-light-fill')?.textContent).toMatch(/本页.*参与统计 2 行，待填写 1 行/)
    const process = byTestId('stock-prep-fill-process')!
    const planning = byTestId('stock-prep-fill-planning')!
    expect(process.textContent).toContain('工艺（我）')
    expect(process.textContent).toContain('工艺备注')
    expect(process.textContent).toContain('1/2')
    expect(process.textContent).toContain('查看我的待填')
    expect(planning.textContent).toContain('查看待填')
    expect(planning.textContent).not.toContain('查看我的待填')
    expect(byTestId('stock-prep-fill-technical')?.textContent).toContain('2/2')
    expect(byTestId('stock-prep-fill-technical')?.hasAttribute('disabled')).toBe(true)
    expect(byTestId('stock-prep-fill-pending')).toBeNull()
    expect(byTestId('stock-prep-fill-role-fields')).toBeNull()
    process.click()
    await nextTick()
    expect(process.textContent).not.toContain('工艺备注')
    expect(byTestId('stock-prep-fill-role-fields')?.textContent).toBe('工艺岗位字段：工艺备注')
    expect(openRecord).not.toHaveBeenCalled()
    expect(byTestId('stock-prep-fill-pending')?.textContent).toBe('合成轴承')
    button('合成轴承').click()
    await nextTick()
    expect(openRecord.mock.calls).toEqual([['r1']])
    planning.click()
    await nextTick()
    expect(byTestId('stock-prep-fill-role-fields')?.textContent).toBe('计划岗位字段：计划日期')
    expect(process.textContent).toContain('工艺备注')
    expect(planning.textContent).not.toContain('计划日期')
    planning.click()
    await nextTick()
    expect(byTestId('stock-prep-fill-role-fields')).toBeNull()
    expect(openRecord.mock.calls).toEqual([['r1']])
    expect(client.readStockPrepFillProgress).toHaveBeenCalledTimes(1)
    for (const write of [client.createStockPrepHandoff, client.updateStockPrepHandoffRow,
      client.completeStockPrepHandoff, client.retryStockPrepFlow]) expect(write).not.toHaveBeenCalled()
  })

  it('keeps history and sequential creation folded while progress is loading and until explicitly opened', async () => {
    const client = fixtureClient()
    const pending = deferred<StockPrepFillProgress>()
    client.readStockPrepFillProgress.mockReturnValueOnce(pending.promise)
    await mountPanel(client, { ...page(), selected: true })
    expect(client.readStockPrepFillProgress).toHaveBeenCalledTimes(1)
    expect(root.textContent).not.toContain('交接选中行')
    expect(root.querySelector('select')).toBeNull()
    pending.resolve(progress())
    await settle()
    expect(byTestId('stock-prep-light-fill')?.textContent).toContain('选中行')
    expect(button('顺序交接与历史批次').getAttribute('aria-expanded')).toBe('false')
    expect(root.querySelector('select')).toBeNull()
    button('顺序交接与历史批次').click()
    await nextTick()
    expect(root.querySelector('select')?.textContent).toContain('合成历史项目')
    expect(root.textContent).toContain('交接选中行 (3)')
    button('收起顺序交接').click()
    await nextTick()
    expect(root.querySelector('select')).toBeNull()
    expect(client.createStockPrepHandoff).not.toHaveBeenCalled()
  })

  it('drops an abandoned request even when its result arrives after the next selection', async () => {
    const client = fixtureClient()
    const pending = deferred<StockPrepFillProgress>()
    const current = progress()
    current.rows = [current.rows[1]]
    current.roles = [{ stepKey: 'planning', mine: true, fieldIds: ['f2'], pendingIds: ['r2'] }]
    client.readStockPrepFillProgress.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(current)
    const { props } = await mountPanel(client)
    const signal = client.readStockPrepFillProgress.mock.calls[0][2]
    props.fillPage = { ...page(), selected: true, rows: [page().rows[1]] }
    await settle()
    expect(signal?.aborted).toBe(true)
    expect(client.readStockPrepFillProgress).toHaveBeenLastCalledWith(sheet, ['r2'], expect.any(AbortSignal))
    pending.resolve(progress())
    await settle()
    expect(byTestId('stock-prep-fill-process')).toBeNull()
    byTestId('stock-prep-fill-planning')!.click()
    await nextTick()
    expect(byTestId('stock-prep-fill-pending')?.textContent).toBe('合成套筒')
  })

  it.each(['auth_token', 'workspaceId'])('blocks an old record click before a %s change event arrives', async key => {
    const { openRecord, client } = await mountPanel()
    byTestId('stock-prep-fill-process')!.click()
    await nextTick()
    const record = button('合成轴承')
    localStorage.setItem(key, 'synthetic-b')
    record.click()
    await settle()
    expect(openRecord).not.toHaveBeenCalled()
    expect(root.textContent).not.toContain('合成轴承')
    expect(byTestId('stock-prep-light-fill')).toBeNull()
    expect(client.readStockPrepFillProgress).toHaveBeenCalledTimes(1)
  })

  it('requires a fresh grid after a workspace switch even if its authorized record IDs and versions overlap', async () => {
    const { openRecord, client } = await mountPanel()
    byTestId('stock-prep-fill-process')!.click()
    await nextTick()
    expect(button('合成轴承')).toBeDefined()
    localStorage.setItem('workspaceId', 'synthetic-b')
    window.dispatchEvent(new Event('storage'))
    await settle()
    expect(byTestId('stock-prep-light-fill')).toBeNull()
    button('刷新').click()
    await settle()
    expect(client.readStockPrepFillProgress).toHaveBeenCalledTimes(1)
    expect(byTestId('stock-prep-light-fill')).toBeNull()
    expect(root.textContent).not.toContain('合成轴承')
    expect(openRecord).not.toHaveBeenCalled()
  })

  it('keeps the existing sequence available for an ineligible page without displaying a zero count', async () => {
    const client = fixtureClient()
    client.readStockPrepFillProgress.mockResolvedValueOnce({ available: false })
    await mountPanel(client, { ...page(), selected: true })
    expect(byTestId('stock-prep-light-fill')).toBeNull()
    expect(root.textContent).not.toContain('填写进度暂不可用')
    expect(root.querySelector('select')?.textContent).toContain('合成历史项目')
    expect(root.textContent).toContain('交接选中行 (3)')
  })

  it('shows a generic failure for a stale version and removes prior labels and counts', async () => {
    const { props, client } = await mountPanel()
    byTestId('stock-prep-fill-process')!.click()
    await nextTick()
    expect(root.textContent).toContain('合成轴承')
    const freshPage = page()
    freshPage.rows[0].version += 1
    client.readStockPrepFillProgress.mockResolvedValueOnce(progress())
    props.fillPage = freshPage
    await settle()
    expect(byTestId('stock-prep-light-fill')).toBeNull()
    expect(root.textContent).toContain('填写进度暂不可用')
    expect(root.textContent).not.toContain('合成轴承')
    expect(root.querySelector('select')).toBeNull()
  })
})

describe('read-only fill progress API', () => {
  const client = new MultitableApiClient()
  const fetchMock = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()

  beforeEach(() => {
    localStorage.setItem('auth_token', 'synthetic-a')
    vi.stubGlobal('fetch', fetchMock.mockReset())
  })
  afterEach(() => {
    localStorage.clear()
    vi.unstubAllGlobals()
  })

  it('posts only the requested record IDs, bypassing the cache and preserving cancellation', async () => {
    const data = progress()
    const { signal } = new AbortController()
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true, data }))
    await expect(client.readStockPrepFillProgress('fixture/one', ['r2', 'r1'], signal)).resolves.toEqual(data)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toMatch(/\/api\/multitable\/sheets\/fixture%2Fone\/stock-prep-fill-progress$/)
    expect(init).toMatchObject({ method: 'POST', cache: 'no-store', signal })
    expect(JSON.parse(String(init?.body))).toEqual({ recordIds: ['r2', 'r1'] })
  })

  it('checks the session immediately before dispatching the projection', async () => {
    const unsubscribe = onMultitableBeforeSend(() => localStorage.setItem('auth_token', 'synthetic-b'))
    try {
      await expect(client.readStockPrepFillProgress(sheet, ['r1'])).rejects.toThrow('Handoff session changed')
      expect(fetchMock).not.toHaveBeenCalled()
    } finally { unsubscribe() }
  })

  it('discards data parsed after a workspace change', async () => {
    const response = new Response()
    vi.spyOn(response, 'text').mockImplementationOnce(async () => {
      localStorage.setItem('workspaceId', 'synthetic-workspace-b')
      return JSON.stringify({ ok: true, data: progress() })
    })
    fetchMock.mockResolvedValueOnce(response)
    await expect(client.readStockPrepFillProgress(sheet, ['r1'])).rejects.toThrow('Handoff session changed')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
