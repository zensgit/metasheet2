import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowReactive, type App } from 'vue'
import type { MultitableApiClient } from '../src/multitable/api/client'
import type { HandoffBatch, HandoffUpdate } from '../src/multitable/api/stock-prep-row-handoffs'
import StockPrepRowHandoffs from '../src/multitable/components/StockPrepRowHandoffs.vue'

const sheet = 'fixture-sheet'
const original = 'fixture-original'
const incoming = 'fixture-incoming'
const draft = '合成物料已核对'

function detail(sheetId: string, id: string, result: string | null = null): HandoffBatch {
  return {
    sheetId, id, projectNo: id, stepKey: 'process', status: 'open', version: 8,
    canComplete: !!result, notification: { status: 'not_configured', stepKey: null },
    rows: [{
      recordId: 'shared-row', displayName: '物料 ' + id, version: 2, recordVersion: 1,
      status: 'active', missing: false, canHandle: true, canCorrect: false, canVoid: false,
      canWithdraw: false, editableFields: [], correctableSteps: [], audit: [],
      steps: [{ stepKey: 'process', status: result ? 'saved' : 'pending', result }],
    }],
  }
}

function fixtureApi() {
  return {
    listStockPrepHandoffs: vi.fn(async () => ({ available: true, canCreate: true, batches: [] })),
    getStockPrepHandoff: vi.fn(async (sheetId: string, id: string) => detail(sheetId, id)),
    updateStockPrepHandoffRow: vi.fn(async (sheetId: string, id: string, _row: string, update: HandoffUpdate) =>
      detail(sheetId, id, update.result)),
    createStockPrepHandoff: vi.fn(async () => detail(sheet, 'fixture-created')),
    completeStockPrepHandoff: vi.fn(async () => ({ ...detail(sheet, original), status: 'completed' as const })),
  }
}

let app: App
let root: HTMLDivElement
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0))

async function mountHandoffs(client = fixtureApi()) {
  root = document.createElement('div')
  document.body.append(root)
  const props = shallowReactive({
    sheetId: sheet, initialBatchId: original, client, selectedIds: ['selected-1'],
    labels: { 'selected-1': '第一件合成物料', 'selected-2': '第二件合成物料' },
  })
  const changed = vi.fn()
  app = createApp(() => h(StockPrepRowHandoffs, {
    ...props, client: props.client as unknown as MultitableApiClient, isZh: true, onChanged: changed,
  }))
  app.mount(root)
  await flush()
  return { client, props, changed }
}

afterEach(() => {
  app?.unmount()
  root?.remove()
  localStorage.removeItem('auth_token')
})

const notice = () => root.querySelector('[data-testid="handoff-pending-link"]')
const openPending = () => root.querySelector<HTMLButtonElement>('[data-testid="handoff-open-pending"]')
const currentRow = () => root.querySelector('.handoffs__row')?.textContent
const editor = () => root.querySelector<HTMLTextAreaElement>('form textarea')

function visible(element: Element | null): boolean {
  for (let node = element; node; node = node.parentElement) {
    if (node.hasAttribute('hidden') || getComputedStyle(node).display === 'none') return false
  }
  return !!element
}

function pendingLocked() {
  expect(visible(notice())).toBe(true)
  expect(notice()?.textContent?.trim()).toBeTruthy()
  const button = openPending()
  expect(!visible(button) || button?.matches(':disabled')).toBe(true)
}

async function openNotification() {
  const button = openPending()
  expect(visible(button)).toBe(true)
  expect(button?.matches(':disabled')).toBe(false)
  button!.click()
  await flush()
  expect(visible(notice())).toBe(false)
}

async function click(text: string) {
  const button = [...root.querySelectorAll('button')].find(item => item.textContent?.trim() === text)
  expect(button, text).toBeDefined()
  expect(button!.matches(':disabled'), text).toBe(false)
  button!.click()
  await nextTick()
}

async function startEditor() {
  await click('保存办理结果')
  const input = editor()!
  input.value = draft
  input.dispatchEvent(new Event('input'))
  await nextTick()
}

describe('material handoff notification links', () => {
  it('guides a recipient to their actionable rows without submitting anything', async () => {
    const { client } = await mountHandoffs()
    expect(root.querySelector('[data-testid="handoff-linked-summary"]')?.textContent).toContain('你可办理 1 行')
    await click('只看我可办理')
    expect(root.querySelector<HTMLSelectElement>('[data-testid="stock-prep-row-handoff-filter"]')?.value).toBe('mine')
    expect(client.updateStockPrepHandoffRow).not.toHaveBeenCalled()
  })

  it('reports an unavailable link without attempting detail or showing another handoff', async () => {
    const client = fixtureApi()
    client.listStockPrepHandoffs.mockResolvedValueOnce({ available: false, canCreate: false, batches: [] })
    await mountHandoffs(client)
    expect(client.getStockPrepHandoff).not.toHaveBeenCalled()
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('权限')
    expect(root.textContent).not.toContain(original)
    expect(currentRow()).toBeUndefined()
  })

  it.each([401, 403, 404, 410])('clears denied work on HTTP %s without losing the incoming notification', async status => {
    const { props, client, changed } = await mountHandoffs()
    await startEditor()
    props.initialBatchId = incoming
    await flush()
    client.updateStockPrepHandoffRow.mockRejectedValueOnce({ status, message: 'synthetic-private-error' })
    await click('确认保存办理结果')
    await flush()
    expect(changed).not.toHaveBeenCalled()
    expect(editor()).toBeNull()
    expect(currentRow()).toBeUndefined()
    expect(root.textContent).not.toContain(draft)
    expect(root.textContent).not.toContain('synthetic-private-error')
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('权限')
    await openNotification()
    expect(currentRow()).toContain('物料 ' + incoming)
    expect(client.updateStockPrepHandoffRow).toHaveBeenCalledTimes(1)
  })

  it('keeps a new notification accessible after a failed refresh of the outgoing batch', async () => {
    const { props, client } = await mountHandoffs()
    await startEditor()
    props.initialBatchId = incoming
    await flush()
    await click('取消')
    client.getStockPrepHandoff.mockRejectedValueOnce({ status: 403 })
    await click('刷新')
    await flush()
    expect(currentRow()).toBeUndefined()
    expect(client.getStockPrepHandoff).toHaveBeenLastCalledWith(sheet, original)
    await openNotification()
    expect(client.getStockPrepHandoff).toHaveBeenLastCalledWith(sheet, incoming)
  })

  it('retains the editor until cancelled and fetches the new link only when opened', async () => {
    const { props, client } = await mountHandoffs()
    await startEditor()
    props.initialBatchId = incoming
    await flush()

    expect(editor()?.value).toBe(draft)
    expect(currentRow()).toContain('物料 ' + original)
    pendingLocked()
    await click('取消')
    await flush()
    expect(editor()).toBeNull()
    expect(client.getStockPrepHandoff.mock.calls).toEqual([[sheet, original]])
    await openNotification()
    expect(client.getStockPrepHandoff.mock.calls).toEqual([[sheet, original], [sheet, incoming]])
    expect(currentRow()).toContain('物料 ' + incoming)
    expect(client.updateStockPrepHandoffRow).not.toHaveBeenCalled()
  })

  it('saves the draft to its original handoff even when the next handoff shares the row ID', async () => {
    const { props, client, changed } = await mountHandoffs()
    await startEditor()
    props.initialBatchId = incoming
    await flush()
    await click('确认保存办理结果')
    await flush()

    expect(client.updateStockPrepHandoffRow.mock.calls).toEqual([[
      sheet, original, 'shared-row', { action: 'save', expectedVersion: 2, recordVersion: 1, result: draft, operationId: expect.any(String) },
    ]])
    expect(changed).toHaveBeenCalledTimes(1)
    expect(editor()).toBeNull()
    expect(currentRow()).toContain(draft)
    expect(client.getStockPrepHandoff.mock.calls).toEqual([[sheet, original]])
    await openNotification()
    expect(currentRow()).toContain('物料 ' + incoming)
    expect(currentRow()).not.toContain(draft)
  })

  it('keeps the rows being confirmed for creation when both selection and notification change', async () => {
    const { props, client, changed } = await mountHandoffs()
    await click('交接选中行 (1)')
    props.selectedIds = ['selected-2']
    props.initialBatchId = incoming
    await flush()

    pendingLocked()
    expect(root.querySelector('.handoffs__confirm li')?.textContent).toBe('第一件合成物料')
    await click('确认发起交接')
    await flush()
    expect(client.createStockPrepHandoff.mock.calls).toEqual([[sheet, expect.any(String), ['selected-1']]])
    expect(currentRow()).toContain('物料 fixture-created')
    expect(changed).toHaveBeenCalledTimes(1)
    expect(client.getStockPrepHandoff.mock.calls).toEqual([[sheet, original]])
    await openNotification()
    expect(currentRow()).toContain('物料 ' + incoming)
  })

  it('preserves an in-flight whole-handoff submission without an editor', async () => {
    const client = fixtureApi()
    client.getStockPrepHandoff.mockResolvedValueOnce(detail(sheet, original, draft))
    let finish!: () => void
    client.completeStockPrepHandoff.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ...detail(sheet, original, draft), status: 'completed' })
    }))
    const { props, changed } = await mountHandoffs(client)
    await click('完成本步交接')
    props.initialBatchId = incoming
    await flush()

    expect(editor()).toBeNull()
    expect(client.completeStockPrepHandoff.mock.calls).toEqual([[sheet, original, expect.any(String), 8]])
    pendingLocked()
    finish()
    await flush()
    expect(changed).toHaveBeenCalledTimes(1)
    expect(root.querySelector('.handoffs__summary')?.textContent).toContain('已完成')
    expect(client.getStockPrepHandoff.mock.calls).toEqual([[sheet, original]])
    await openNotification()
    expect(currentRow()).toContain('物料 ' + incoming)
  })

  it.each(['editing', 'awaiting a click'])('replaces a queued notification with the newest target while %s', async state => {
    const { props, client } = await mountHandoffs()
    await startEditor()
    props.initialBatchId = incoming
    await flush()
    pendingLocked()
    if (state === 'awaiting a click') await click('取消')
    props.initialBatchId = 'fixture-newest'
    await flush()
    expect(client.getStockPrepHandoff.mock.calls).toEqual([[sheet, original]])
    if (state === 'editing') await click('取消')
    await openNotification()
    expect(client.getStockPrepHandoff.mock.calls).toEqual([[sheet, original], [sheet, 'fixture-newest']])
    expect(currentRow()).toContain('物料 fixture-newest')
  })

  it('withdraws a queued notification when the latest link points to the active handoff', async () => {
    const { props, client } = await mountHandoffs()
    await startEditor()
    props.initialBatchId = incoming
    await flush()
    pendingLocked()
    props.initialBatchId = original
    await flush()
    expect(editor()?.value).toBe(draft)
    expect(visible(notice())).toBe(false)
    await click('取消')
    expect(visible(openPending())).toBe(false)
    expect(client.getStockPrepHandoff.mock.calls).toEqual([[sheet, original]])
  })

  it('discards the previous account’s queued link, including after manual refresh', async () => {
    localStorage.setItem('auth_token', 'synthetic-notice-account-a')
    const { props, client } = await mountHandoffs()
    await startEditor()
    props.initialBatchId = incoming
    await flush()
    pendingLocked()

    localStorage.setItem('auth_token', 'synthetic-notice-account-b')
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    await flush()
    expect(visible(notice())).toBe(false)
    expect(editor()).toBeNull()
    expect(currentRow()).toBeUndefined()
    localStorage.setItem('auth_token', 'synthetic-notice-account-c')
    window.dispatchEvent(new Event('focus'))
    await flush()
    await click('刷新')
    await flush()
    expect(client.getStockPrepHandoff).not.toHaveBeenCalledWith(sheet, incoming)
    expect(client.updateStockPrepHandoffRow).not.toHaveBeenCalled()
  })

  it.each([
    ['sheet', false], ['client', false], ['sheet', true], ['client', true],
  ] as const)('discards the outgoing notification when changing %s (new link supplied: %s)', async (scope, newLink) => {
    const { props, client } = await mountHandoffs()
    await startEditor()
    props.initialBatchId = incoming
    await flush()
    pendingLocked()

    if (scope === 'sheet') props.sheetId = 'another-sheet'
    else props.client = fixtureApi()
    if (newLink) props.initialBatchId = 'fixture-new-context'
    await flush()
    expect(visible(notice())).toBe(false)
    expect(editor()).toBeNull()
    if (newLink) {
      expect(currentRow()).toContain('物料 fixture-new-context')
      expect(props.client.getStockPrepHandoff).toHaveBeenCalledWith(props.sheetId, 'fixture-new-context')
    }
    expect(props.client.getStockPrepHandoff).not.toHaveBeenCalledWith(props.sheetId, incoming)
    expect(client.getStockPrepHandoff).not.toHaveBeenCalledWith(sheet, incoming)
  })

  it('follows a new link immediately when the current handoff has no draft or submission', async () => {
    const { props, client } = await mountHandoffs()
    props.initialBatchId = incoming
    await flush()
    expect(client.getStockPrepHandoff.mock.calls).toEqual([[sheet, original], [sheet, incoming]])
    expect(currentRow()).toContain('物料 ' + incoming)
    expect(visible(notice())).toBe(false)
  })
})
