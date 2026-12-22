import { createApp, h, nextTick, shallowReactive } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MultitableApiClient } from '../src/multitable/api/client'
import type { AvailableExecutionCheck, ExecutionCheck, ExecutionCheckRecord, ExecutionCheckUpdate } from '../src/multitable/api/stock-prep-execution-checks'
import StockPrepLightFill from '../src/multitable/components/StockPrepLightFill.vue'
import type { StockPrepFillPage } from '../src/multitable/stockPrepLightFill'

const settle = () => new Promise<void>(done => setTimeout(done, 0))
const rows = [
  { id: 'row-a', version: 3, label: 'Synthetic A' },
  { id: 'row-b', version: 4, label: 'Synthetic B' },
]
function page(selected = true, selectedRows = [rows[0]]): StockPrepFillPage {
  return { selected, rows: selectedRows, fields: [{ id: 'f', name: 'Process' }] }
}
function detail(sheetId: string, { recordId, recordVersion }: ExecutionCheckRecord): AvailableExecutionCheck {
  return {
    available: true, sheetId, recordId, recordVersion, registrationId: 'reg', snapshotBatchId: 'batch-8',
    snapshotVersion: 8, revision: 2, componentSpec: 'Model S', totalQuantity: 5, designUnit: 'pcs',
    status: 'pending', roles: [
      { role: 'procurement', quantity: null, canConfirm: true, canWithdraw: false },
      { role: 'warehouse', quantity: 0, canConfirm: false, canWithdraw: false },
    ],
  }
}
const initial = detail('sheet-a', { recordId: 'row-a', recordVersion: 3 })
function clientFixture() {
  return {
    readStockPrepFillProgress: vi.fn(async (sheetId: string, ids: string[]) => ({
      available: true as const, executionCheckAvailable: true as true | undefined, sheetId, rows: rows.filter(row => ids.includes(row.id)),
      roles: [{ stepKey: 'process', mine: true, fieldIds: ['f'], pendingIds: [] }],
    })),
    readStockPrepExecutionChecks: vi.fn(async (id: string, row: ExecutionCheckRecord, _signal?: AbortSignal): Promise<ExecutionCheck> => detail(id, row)),
    updateStockPrepExecutionChecks: vi.fn(async (id: string, update: ExecutionCheckUpdate): Promise<ExecutionCheck> => {
      const next = detail(id, update)
      next.revision = update.expectedRevision + 1
      if (update.action === 'confirm') {
        next.roles[0] = { role: 'procurement', quantity: update.quantity, canConfirm: false, canWithdraw: true }
        next.status = update.quantity === 0 ? 'matched' : 'conflict'
      }
      return next
    }),
  }
}
async function panel(client = clientFixture(), fillPage = page()) {
  const root = document.createElement('div')
  const props = shallowReactive({ page: fillPage, sheetId: 'sheet-a', isZh: true })
  const app = createApp(() => h(StockPrepLightFill, { ...props, client }))
  app.mount(root)
  await settle()
  function button(label: string) {
    const found = Array.from(root.querySelectorAll('button')).find(el => el.textContent?.trim() === label)
    if (!found) throw new Error('Missing button: ' + label)
    return found
  }
  async function setQuantity(value: string) {
    const input = root.querySelector('input')!
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
  }
  async function open() {
    button('核实未执行数量').click()
    await settle()
  }
  return { app, root, props, button, open, client, setQuantity }
}
function deferred<T>() {
  let resolve!: (data: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

describe('stock preparation quantity checks', () => {
  it('requires exactly one selected eligible row and waits until opened', async () => {
    const { app, root, props, open, client } = await panel(clientFixture(), page(false))
    expect(root.textContent).not.toContain('核实未执行数量')
    props.page = page(true, rows)
    await settle()
    expect(root.textContent).not.toContain('核实未执行数量')
    props.page = page(true, [{ ...rows[0], version: 99 }])
    await settle()
    expect(root.textContent).not.toContain('核实未执行数量')
    props.page = page()
    await settle()
    expect(client.readStockPrepExecutionChecks).not.toHaveBeenCalled()
    await open()
    expect(client.readStockPrepExecutionChecks).toHaveBeenCalledWith('sheet-a', { recordId: 'row-a', recordVersion: 3 }, expect.any(AbortSignal))
    expect(root.textContent).toContain('第 8 批')
    expect(root.textContent).not.toContain('batch-8')
    expect(root.textContent).not.toContain('版本')
    expect(root.textContent).toContain('型号 Model S')
    expect(root.textContent).toContain('原总量 5 pcs')
    expect(root.querySelector('[data-check-role="warehouse"]')?.textContent).toContain('已核实 0 pcs')
    expect(root.querySelector('[data-check-role="warehouse"] button')).toBeNull()
    expect(client.updateStockPrepExecutionChecks).not.toHaveBeenCalled()
    app.unmount()
  })

  it('keeps the entry hidden for a legacy progress response', async () => {
    const client = clientFixture()
    const reply = await client.readStockPrepFillProgress('sheet-a', ['row-a'])
    const { executionCheckAvailable: _hint, ...legacy } = reply
    client.readStockPrepFillProgress.mockResolvedValueOnce(legacy as typeof reply)
    const { root, app } = await panel(client)
    expect(root.textContent).toContain('参与统计 1 行')
    expect(root.textContent).not.toContain('核实未执行数量')
    expect(client.readStockPrepExecutionChecks).not.toHaveBeenCalled()
    app.unmount()
  })

  it('refreshes peer progress and asks before discarding a draft', async () => {
    const { app, client, root, button, open, setQuantity } = await panel()
    await open()
    await setQuantity('4')
    button('刷新核实记录').click()
    await nextTick()
    expect(root.textContent).toContain('刷新将清空未登记的数量')
    button('保留草稿').click()
    await nextTick()
    expect(root.querySelector('input')?.value).toBe('4')
    expect(client.readStockPrepExecutionChecks).toHaveBeenCalledTimes(1)
    button('刷新核实记录').click()
    await nextTick()
    client.readStockPrepExecutionChecks.mockResolvedValueOnce({ ...initial, revision: 3,
      roles: [initial.roles[0], { ...initial.roles[1], quantity: 4 }] })
    button('清空并刷新').click()
    await settle()
    expect(root.querySelector('input')?.value).toBe('')
    expect(root.querySelector('[data-check-role="warehouse"]')?.textContent).toContain('已核实 4')
    button('刷新核实记录').click()
    await settle()
    expect(client.readStockPrepExecutionChecks).toHaveBeenCalledTimes(3)
    expect(client.updateStockPrepExecutionChecks).not.toHaveBeenCalled()
    app.unmount()
  })

  it('shows lost role access for equal quantities and allows the current user to withdraw their check', async () => {
    const { app, client, root, button, open, props } = await panel()
    client.readStockPrepExecutionChecks.mockResolvedValueOnce({ ...initial, status: 'unverified',
      roles: [{ ...initial.roles[0], quantity: 0, canConfirm: false, canWithdraw: true }, initial.roles[1]] })
    await open()
    expect(root.textContent).toContain('请联系岗位配置负责人核对经办人名单')
    expect(root.textContent).toContain('更新名单后，请采购和仓库刷新记录并重新登记')
    expect(root.querySelector('[data-check-role="warehouse"] button')).toBeNull()
    props.isZh = false
    await nextTick()
    expect(root.textContent).toContain('Ask the person who manages role assignments to check the roster.')
    expect(root.textContent).toContain('have procurement and warehouse refresh and record their checks again')
    button('Withdraw my check').click()
    await settle()
    expect(client.updateStockPrepExecutionChecks).toHaveBeenCalledWith('sheet-a', expect.objectContaining({ role: 'procurement', action: 'withdraw' }))
    app.unmount()
  })

  it.each<[(value: AvailableExecutionCheck) => void]>([
    [value => { value.status = 'matched' }],
    [value => { value.status = 'conflict' }],
    [value => { value.status = 'unverified' }],
    [value => { value.roles[0].quantity = 2 }],
    [value => { value.roles[0].canWithdraw = true }],
    [value => { value.roles[1].canConfirm = true }],
    [value => { value.roles[1].quantity = 6 }],
    [value => { value.roles[1].quantity = 0.5 }],
    [value => { value.totalQuantity = 3.5 }],
    [value => { value.roles[1].canWithdraw = true }],
  ])('rejects inconsistent role states and action permissions %#', async change => {
    const { app, client, root, open } = await panel()
    const reply = detail('sheet-a', { recordId: 'row-a', recordVersion: 3 })
    change(reply)
    client.readStockPrepExecutionChecks.mockResolvedValueOnce(reply)
    await open()
    expect(root.textContent).toContain('读取失败')
    expect(root.querySelector('[data-check-role]')).toBeNull()
    expect(client.updateStockPrepExecutionChecks).not.toHaveBeenCalled()
    app.unmount()
  })

  it('requires explicit in-range integer entry and permits withdrawal only after the server grants it', async () => {
    const { app, root, setQuantity, client, open, button } = await panel()
    await open()
    for (const value of ['', '-1', '6', '0.5', '1e0']) {
      await setQuantity(value)
      expect(button('登记数量').disabled).toBe(true)
    }
    for (const value of ['5', '0']) {
      await setQuantity(value)
      expect(button('登记数量').disabled).toBe(false)
    }
    expect(client.updateStockPrepExecutionChecks).not.toHaveBeenCalled()
    const base = { recordId: 'row-a', recordVersion: 3, registrationId: 'reg', snapshotBatchId: 'batch-8', snapshotVersion: 8, role: 'procurement' }
    button('登记数量').click()
    await settle()
    expect(client.updateStockPrepExecutionChecks).toHaveBeenCalledWith('sheet-a', { ...base, expectedRevision: 2, action: 'confirm', quantity: 0 })
    expect(root.querySelector('[role="status"]')?.textContent).toBe('两岗数量相符')
    button('撤回我的记录').click()
    await settle()
    expect(client.updateStockPrepExecutionChecks).toHaveBeenLastCalledWith('sheet-a', { ...base, expectedRevision: 3, action: 'withdraw' })
    expect(root.textContent).toContain('等待岗位核实')
    app.unmount()
  })

  it('discards old drafts and replies when changing rows or sheets', async () => {
    const { app, root, props, setQuantity, open, client, button } = await panel()
    const lateRead = deferred<ExecutionCheck>()
    client.readStockPrepExecutionChecks.mockReturnValueOnce(lateRead.promise)
    await open()
    props.page = page(true, [rows[1]])
    await settle()
    expect(client.readStockPrepExecutionChecks.mock.calls[0][2]?.aborted).toBe(true)
    lateRead.resolve(initial)
    await settle()
    expect(root.querySelector('input')).toBeNull()
    await open()
    await setQuantity('3')
    const lateWrite = deferred<ExecutionCheck>()
    client.updateStockPrepExecutionChecks.mockReturnValueOnce(lateWrite.promise)
    button('登记数量').click()
    props.sheetId = 'sheet-b'
    await settle()
    lateWrite.resolve({ ...initial, componentSpec: 'Previous sheet' })
    await settle()
    expect(root.textContent).not.toContain('Previous sheet')
    expect(root.querySelector('input')).toBeNull()
    await open()
    expect(root.querySelector('input')?.value).toBe('')
    expect(client.readStockPrepExecutionChecks).toHaveBeenLastCalledWith('sheet-b', { recordId: 'row-b', recordVersion: 4 }, expect.any(AbortSignal))
    app.unmount()
  })

  it('requires a fresh read after a write conflict and never replays the submission', async () => {
    const { app, root, setQuantity, open, client, button } = await panel()
    await open()
    await setQuantity('5')
    client.updateStockPrepExecutionChecks.mockRejectedValueOnce(Object.assign(new Error(), { status: 409 }))
    button('登记数量').click()
    await settle()
    expect(root.querySelector('input')).toBeNull()
    expect(root.textContent).toContain('提交结果待核对')
    client.readStockPrepExecutionChecks.mockResolvedValueOnce({ ...initial, revision: 8, status: 'conflict',
      roles: [{ ...initial.roles[0], quantity: 2, canConfirm: false }, initial.roles[1]] })
    button('重读岗位记录').click()
    await settle()
    expect(root.textContent).toContain('两岗数量不一致，请核对')
    expect(root.querySelector('input')).toBeNull()
    expect(client.updateStockPrepExecutionChecks).toHaveBeenCalledTimes(1)
    app.unmount()
  })

  it('hides results belonging to a different record and reports unavailable in English', async () => {
    const { app, root, props, open, client, button } = await panel()
    client.readStockPrepExecutionChecks.mockResolvedValueOnce({ ...initial, recordId: 'row-b' })
    await open()
    expect(root.textContent).not.toContain(initial.componentSpec)
    props.isZh = false
    await nextTick()
    client.readStockPrepExecutionChecks.mockResolvedValueOnce({ available: false })
    button('Reload role checks').click()
    await settle()
    expect(root.textContent).toContain('Quantity checks are unavailable for this material.')
    expect(root.querySelector('input')).toBeNull()
    app.unmount()
  })
})

describe('quantity check API transport', () => {
  afterEach(() => {
    localStorage.clear()
    vi.unstubAllGlobals()
  })
  it('posts the versioned read and write to the encoded sheet with the session guard', async () => {
    localStorage.setItem('auth_token', 'synthetic-a')
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json({ ok: true, data: initial }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new MultitableApiClient()
    const signal = new AbortController().signal
    const read = { recordId: 'row-a', recordVersion: 3 }
    const write: ExecutionCheckUpdate = { ...read, registrationId: 'reg', snapshotBatchId: 'batch-8',
      snapshotVersion: 8, expectedRevision: 2, role: 'procurement', action: 'withdraw' }
    await expect(api.readStockPrepExecutionChecks('sheet/a', read, signal)).resolves.toEqual(initial)
    await expect(api.updateStockPrepExecutionChecks('sheet/a', write)).resolves.toEqual(initial)
    const [[readUrl, readInit], [writeUrl, writeInit]] = fetchMock.mock.calls
    expect(String(readUrl)).toMatch(/\/api\/multitable\/sheets\/sheet%2Fa\/stock-prep-execution-checks\/read$/)
    expect(String(writeUrl)).toMatch(/\/api\/multitable\/sheets\/sheet%2Fa\/stock-prep-execution-checks$/)
    expect(readInit).toMatchObject({ method: 'POST', cache: 'no-store', signal })
    expect(writeInit?.method).toBe('POST')
    expect(JSON.parse(String(readInit?.body))).toEqual(read)
    expect(JSON.parse(String(writeInit?.body))).toEqual(write)
  })
})
