import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowReactive, type App } from 'vue'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import * as browserScope from '../src/utils/stockPrepBrowserScope'
import type { MultitableApiClient } from '../src/multitable/api/client'
import type { HandoffBatch, HandoffList } from '../src/multitable/api/stock-prep-row-handoffs'
import StockPrepRowHandoffs from '../src/multitable/components/StockPrepRowHandoffs.vue'

function detail(label: string | null, sheetId = 'sheet-a', id = 'batch-a'): HandoffBatch {
  return {
    sheetId, id, projectNo: 'fixture-project', stepKey: 'process', status: 'open', version: 1,
    canComplete: false, notification: { status: 'not_configured', stepKey: null },
    rows: [{
      recordId: 'same-record', displayName: label, status: 'active', missing: false, version: 2, recordVersion: 1,
      canHandle: true, canCorrect: false, canVoid: false, canWithdraw: false,
      editableFields: [], correctableSteps: [], audit: [],
      steps: [{ stepKey: 'process', status: 'pending', result: null }],
    }],
  }
}

function api(label = '旧批次样件') {
  return {
    listStockPrepHandoffs: vi.fn(async (): Promise<HandoffList> => ({
      available: true, canCreate: true,
      batches: [{ id: 'batch-a', projectNo: '列表项目', stepKey: 'process', status: 'open' }],
    })),
    getStockPrepHandoff: vi.fn(async (sheetId: string, id: string) => detail(label, sheetId, id)),
    updateStockPrepHandoffRow: vi.fn(async () => detail('提交回包')),
    createStockPrepHandoff: vi.fn(async () => detail('新批次样件', 'sheet-a', 'new-batch')),
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

let app: App
let root: HTMLDivElement
const originalUrl = window.location.href
const flush = () => new Promise<void>(done => setTimeout(done, 0))

async function render(client = api()) {
  const props = shallowReactive({
    client, sheetId: 'sheet-a', initialBatchId: 'batch-a',
    selectedIds: ['same-record'], labels: { 'same-record': '甲账号勾选标题' },
  })
  const changed = vi.fn()
  app = createApp(() => h(StockPrepRowHandoffs, {
    ...props, client: props.client as unknown as MultitableApiClient,
    isZh: true, onChanged: changed,
  }))
  app.mount(root)
  await flush()
  return { props, changed }
}

function click(label: string) {
  const button = [...root.querySelectorAll('button')].find(b => b.textContent?.trim() === label)
  expect(button, label).toBeDefined()
  expect(button!.disabled, label).toBe(false)
  button!.click()
}

async function edit() {
  click('保存办理结果')
  await nextTick()
  const input = root.querySelector('form textarea') as HTMLTextAreaElement
  input.value = '未提交的结果'
  input.dispatchEvent(new Event('input'))
  await nextTick()
}

async function save() {
  await edit()
  click('确认保存办理结果')
  await flush()
}

function expectCleared() {
  expect(root.querySelector('.handoffs__detail')).toBeNull()
  expect(root.querySelector('.handoffs__bar select')).toBeNull()
  expect(root.querySelector('form')).toBeNull()
  expect(root.textContent).not.toMatch(/交接选中行|列表项目|旧批次样件|错配物料|内部异常/)
}

beforeEach(() => {
  root = document.createElement('div')
  document.body.append(root)
  localStorage.setItem('auth_token', 'synthetic-account-a')
})
afterEach(() => {
  app?.unmount()
  root.remove()
  localStorage.removeItem('auth_token')
  localStorage.removeItem('tenantId')
  localStorage.removeItem('workspaceId')
  window.history.replaceState(null, '', originalUrl)
})

describe('stock preparation handoff isolation', () => {
  it('opens an authorized deep link even when its batch is not in the list', async () => {
    const client = api()
    client.listStockPrepHandoffs.mockResolvedValue({ available: true, canCreate: false, batches: [] })
    await render(client)
    expect(client.getStockPrepHandoff).toHaveBeenCalledWith('sheet-a', 'batch-a')
    expect(root.textContent).toContain('旧批次样件')
  })

  it.each([false, true])('keeps selection labels out of unnamed detail rows (missing=%s)', async missing => {
    const client = api()
    const unnamed = detail(null)
    unnamed.rows[0].missing = missing
    unnamed.rows[0].canHandle = !missing
    client.getStockPrepHandoff.mockResolvedValueOnce(unnamed)
    await render(client)
    const row = root.querySelector('.handoffs__row')
    expect(row?.textContent).toContain('same-record')
    expect(row?.textContent).not.toContain('甲账号勾选标题')
  })

  it('keeps confirmation labels local to the account that selected those rows', async () => {
    const client = api()
    const { props } = await render(client)
    click('交接选中行 (1)')
    await nextTick()
    expect(root.querySelector('.handoffs__confirm')?.textContent).toContain('甲账号勾选标题')

    notifyAuthPrincipalChange()
    localStorage.setItem('auth_token', 'synthetic-account-b')
    await flush()
    expect(root.querySelector('.handoffs__confirm')).toBeNull()
    client.getStockPrepHandoff.mockResolvedValueOnce(detail(null))
    click('刷新')
    await flush()
    expect(root.textContent).not.toContain('甲账号勾选标题')
    expect(root.textContent).not.toContain('交接选中行')
    expect(client.createStockPrepHandoff).not.toHaveBeenCalled()

    props.selectedIds = []
    await nextTick()
    props.labels = { 'same-record': '乙账号勾选标题' }
    props.selectedIds = ['same-record']
    await nextTick()
    click('交接选中行 (1)')
    await nextTick()
    expect(root.querySelector('.handoffs__confirm')?.textContent).toContain('乙账号勾选标题')
    expect(root.querySelector('.handoffs__row')?.textContent).not.toContain('乙账号勾选标题')
  })

  it.each(['list', 'detail'])('drops stale summaries and create rights when refreshing %s fails', async phase => {
    const client = api()
    await render(client)
    expect(root.textContent).toContain('列表项目')
    expect(root.textContent).toContain('交接选中行')
    const read = phase === 'list' ? client.listStockPrepHandoffs : client.getStockPrepHandoff
    read.mockRejectedValueOnce(new Error('内部异常'))
    click('刷新')
    await flush()
    expectCleared()
    expect(root.querySelector('[role="alert"]')).not.toBeNull()
  })

  it.each([
    ['read', 'sheet-b', 'batch-a'], ['read', 'sheet-a', 'batch-b'],
    ['save', 'sheet-b', 'batch-a'], ['save', 'sheet-a', 'batch-b'],
    ['create', 'sheet-b', 'new-batch'],
  ])('rejects a mismatched %s reply for %s / %s', async (operation, sheet, id) => {
    const client = api()
    const mismatch = detail('错配物料', sheet, id)
    if (operation === 'read') client.getStockPrepHandoff.mockResolvedValueOnce(mismatch)
    if (operation === 'save') client.updateStockPrepHandoffRow.mockResolvedValueOnce(mismatch)
    if (operation === 'create') client.createStockPrepHandoff.mockResolvedValueOnce(mismatch)
    const { changed } = await render(client)
    if (operation === 'save') await save()
    if (operation === 'create') {
      click('交接选中行 (1)')
      await nextTick()
      click('确认发起交接')
      await flush()
    }
    expectCleared()
    expect(root.querySelector('[role="alert"]')).not.toBeNull()
    expect(changed).not.toHaveBeenCalled()
  })

  it.each(['sheet', 'batch', 'client'])('ignores the old detail after switching %s', async scope => {
    const pending = deferred<HandoffBatch>()
    const client = api('新批次样件')
    client.getStockPrepHandoff.mockReturnValueOnce(pending.promise)
    const { props } = await render(client)
    expect(client.getStockPrepHandoff).toHaveBeenCalledTimes(1)
    if (scope === 'sheet') props.sheetId = 'sheet-b'
    if (scope === 'batch') props.initialBatchId = 'batch-b'
    if (scope === 'client') props.client = api('新批次样件')
    await flush()
    expect(root.textContent).toContain('新批次样件')
    pending.resolve(detail('旧批次样件'))
    await flush()
    expect(root.textContent).toContain('新批次样件')
    expect(root.textContent).not.toContain('旧批次样件')
  })

  it('discards an editor even for identical row ids and versions on a replacement client', async () => {
    const { props } = await render()
    await edit()
    props.client = api('新批次样件')
    await flush()
    expect(root.textContent).toContain('新批次样件')
    expect(root.querySelector('form')).toBeNull()
    click('保存办理结果')
    await nextTick()
    expect(root.querySelector<HTMLTextAreaElement>('form textarea')!.value).toBe('')
  })

  it.each(['same-tab', 'storage'])('clears drafts on a %s account switch and allows a fresh read', async channel => {
    const client = api()
    await render(client)
    await edit()
    notifyAuthPrincipalChange()
    await flush()
    expect(root.querySelector<HTMLTextAreaElement>('form textarea')?.value).toBe('未提交的结果')
    if (channel === 'same-tab') notifyAuthPrincipalChange()
    localStorage.setItem('auth_token', 'synthetic-account-b')
    if (channel === 'storage') window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    await flush()
    expectCleared()
    client.getStockPrepHandoff.mockResolvedValueOnce(detail('新批次样件'))
    click('刷新')
    await flush()
    expect(root.textContent).toContain('新批次样件')
    expect(root.querySelector('form')).toBeNull()
    expect(client.updateStockPrepHandoffRow).not.toHaveBeenCalled()
  })

  it.each(['storage', 'focus'])('clears the second account after a %s switch followed by a same-tab return', async source => {
    const client = api()
    await render(client)
    localStorage.setItem('auth_token', 'synthetic-account-b')
    window.dispatchEvent(new Event(source))
    await flush()
    expectCleared()
    client.getStockPrepHandoff.mockResolvedValueOnce(detail('乙账号物料'))
    click('刷新')
    await flush()
    await edit()
    expect(root.textContent).toContain('乙账号物料')
    notifyAuthPrincipalChange()
    localStorage.setItem('auth_token', 'synthetic-account-a')
    await flush()
    expectCleared()
    expect(root.textContent).not.toContain('乙账号物料')
    expect(client.getStockPrepHandoff).toHaveBeenCalledTimes(2)
    expect(client.updateStockPrepHandoffRow).not.toHaveBeenCalled()
  })

  it('does not fetch the outgoing deep link with a different account after waiting for the list', async () => {
    const client = api()
    const pending = deferred<HandoffList>()
    client.listStockPrepHandoffs.mockReturnValueOnce(pending.promise)
    await render(client)
    expect(client.listStockPrepHandoffs).toHaveBeenCalledTimes(1)
    localStorage.setItem('auth_token', 'synthetic-account-b')
    pending.resolve({ available: true, canCreate: true, batches: [] })
    await flush()
    expect(client.getStockPrepHandoff).not.toHaveBeenCalled()
    expectCleared()
  })

  it.each(['storage', 'focus', 'popstate', 'same tab'])('clears a draft on a scope-only %s switch and waits for a fresh read', async source => {
    const client = api()
    await render(client)
    await edit()
    if (source === 'same tab') notifyAuthPrincipalChange()
    if (source === 'popstate') window.history.replaceState(null, '', '?workspaceId=workspace-b')
    else localStorage.setItem('tenantId', 'tenant-b')
    if (source !== 'same tab') window.dispatchEvent(new Event(source))
    await flush()
    expectCleared()
    expect(client.listStockPrepHandoffs).toHaveBeenCalledTimes(1)
    client.getStockPrepHandoff.mockResolvedValueOnce(detail('另一组织物料'))
    click('刷新')
    await flush()
    expect(root.textContent).toContain('另一组织物料')
    expect(root.querySelector('form')).toBeNull()
    expect(root.textContent).not.toContain('交接选中行')
    expect(client.updateStockPrepHandoffRow).not.toHaveBeenCalled()
  })

  it('keeps the view closed during unreadable scope and requires a fresh read after recovery', async () => {
    const client = api()
    const unreadable = vi.spyOn(browserScope, 'readStockPrepBrowserScope').mockReturnValue(null)
    try {
      await render(client)
      expectCleared()
      click('刷新')
      await flush()
      expect(client.listStockPrepHandoffs).not.toHaveBeenCalled()
    } finally {
      unreadable.mockRestore()
    }
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(client.listStockPrepHandoffs).not.toHaveBeenCalled()
    click('刷新')
    await flush()
    expect(client.listStockPrepHandoffs).toHaveBeenCalledTimes(1)
  })

  it.each(['input', 'change', 'submit'])('invalidates the old form on %s before the cross-tab event arrives', async action => {
    const client = api()
    await render(client)
    await edit()
    localStorage.setItem('workspaceId', 'workspace-b')
    const control = root.querySelector(action === 'submit' ? 'form' : 'form textarea')!
    control.dispatchEvent(new Event(action, { bubbles: true, cancelable: true }))
    await flush()
    expect(client.updateStockPrepHandoffRow).not.toHaveBeenCalled()
    expectCleared()
  })

  it('stops a click on an old material before popstate arrives', async () => {
    await render()
    const label = root.querySelector('.handoffs__row button')!
    const entered = vi.fn()
    label.addEventListener('click', entered)
    window.history.replaceState(null, '', '?tenantId=tenant-b')
    label.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await flush()
    expect(entered).not.toHaveBeenCalled()
    expectCleared()
  })

  it('discards a submitted result after a scope-only change without a storage event', async () => {
    const client = api()
    const pending = deferred<HandoffBatch>()
    client.updateStockPrepHandoffRow.mockReturnValueOnce(pending.promise)
    const { changed } = await render(client)
    await save()
    localStorage.setItem('tenantId', 'tenant-b')
    pending.resolve(detail('提交回包'))
    await flush()
    expectCleared()
    expect(changed).not.toHaveBeenCalled()
    expect(client.updateStockPrepHandoffRow).toHaveBeenCalledTimes(1)
  })

  it('does not send the previous account’s draft before a storage event arrives', async () => {
    const client = api()
    const { changed } = await render(client)
    await edit()
    localStorage.setItem('auth_token', 'synthetic-account-b')
    click('确认保存办理结果')
    await flush()
    expect(client.updateStockPrepHandoffRow).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
    expectCleared()
  })

  it('checks the session before accepting a write even before a storage event arrives', async () => {
    const client = api()
    const pending = deferred<HandoffBatch>()
    client.updateStockPrepHandoffRow.mockReturnValueOnce(pending.promise)
    const { changed } = await render(client)
    await save()
    expect(client.updateStockPrepHandoffRow).toHaveBeenCalledTimes(1)
    localStorage.setItem('auth_token', 'synthetic-account-b')
    pending.resolve(detail('提交回包'))
    await flush()
    expectCleared()
    expect(changed).not.toHaveBeenCalled()
  })

  it('does not publish a late 409 reload or its warning into the next batch', async () => {
    const client = api()
    const { props, changed } = await render(client)
    const pending = deferred<HandoffBatch>()
    client.updateStockPrepHandoffRow.mockRejectedValueOnce({ status: 409 })
    client.getStockPrepHandoff.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(detail('新批次样件', 'sheet-a', 'batch-b'))
    await save()
    expect(client.getStockPrepHandoff).toHaveBeenCalledTimes(2)
    props.initialBatchId = 'batch-b'
    await flush()
    expect(root.textContent).toContain('新批次样件')
    pending.resolve(detail('旧批次样件'))
    await flush()
    expect(root.textContent).toContain('新批次样件')
    expect(root.textContent).not.toContain('旧批次样件')
    expect(root.querySelector('[role="alert"]')).toBeNull()
    expect(changed).not.toHaveBeenCalled()
  })
})
