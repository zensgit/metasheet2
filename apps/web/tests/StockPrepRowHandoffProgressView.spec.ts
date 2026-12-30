import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import type { HandoffBatch, HandoffFlow, HandoffRow, HandoffSummary } from '../src/multitable/api/stock-prep-row-handoffs'
import type { MultitableApiClient } from '../src/multitable/api/client'
import StockPrepRowHandoffs from '../src/multitable/components/StockPrepRowHandoffs.vue'

function row(recordId: string, overrides: Partial<HandoffRow> = {}): HandoffRow {
  return {
    recordId, displayName: '样件' + recordId, missing: false, status: 'active', version: 3, recordVersion: 7,
    canHandle: false, canWithdraw: false, canCorrect: false, canVoid: false,
    editableFields: [], correctableSteps: [], audit: [],
    steps: [
      { stepKey: 'process', status: 'saved', result: '已核对' },
      { stepKey: 'planning', status: 'pending', result: null },
      { stepKey: 'production', status: 'pending', result: null },
    ],
    ...overrides,
  }
}
function batch(rows: HandoffRow[], changes: Partial<HandoffBatch> = {}): HandoffBatch {
  return {
    rows, id: 'handoff-1', sheetId: 'sheet', projectNo: '演示单', status: 'open', version: 5, stepKey: 'planning',
    canComplete: false, notification: { status: 'sent', stepKey: 'process' }, ...changes,
  }
}

let app: App
let root: HTMLDivElement
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0))
async function render(initial: HandoffBatch, summaries: HandoffSummary[] = [], isZh = true) {
  const client = {
    listStockPrepHandoffs: vi.fn().mockResolvedValue({ available: true, canCreate: true, batches: summaries }),
    getStockPrepHandoff: vi.fn().mockResolvedValue(initial),
    getStockPrepHandoffMaterial: vi.fn(),
    updateStockPrepHandoffRow: vi.fn(),
    completeStockPrepHandoff: vi.fn(),
    retryStockPrepFlow: vi.fn(),
  }
  const changed = vi.fn()
  const open = vi.fn()
  root = document.createElement('div')
  document.body.append(root)
  app = createApp(StockPrepRowHandoffs, {
    client: client as unknown as MultitableApiClient, isZh, sheetId: 'sheet', initialBatchId: initial.id,
    selectedIds: ['A'], labels: {}, onChanged: changed, onOpenRecord: open,
  })
  app.mount(root)
  await flush()
  return { client, changed, open }
}
afterEach(() => { app.unmount(); root.remove() })

const filter = () => root.querySelector<HTMLSelectElement>('[data-testid="stock-prep-row-handoff-filter"]')!
const materials = () => [...root.querySelectorAll('.handoffs__row > button:first-child')].map(el => el.textContent?.trim())
const cells = (key: string) => [...root.querySelectorAll('[data-step-key="' + key + '"] > *')].map(el => el.textContent?.trim())
const button = (name: string) => [...root.querySelectorAll('button')].find(el => el.textContent?.trim() === name)
async function select(value: string, input = filter()) {
  input.value = value
  input.dispatchEvent(new Event('change'))
  await flush()
}
function inputValue(field: HTMLTextAreaElement | HTMLInputElement, value: string) {
  field.value = value
  field.dispatchEvent(new Event('input'))
}

describe('material handoff progress and actions', () => {
  const notices: Array<[HandoffBatch['notification']['status'], string | null, string, string]> = [
    ['pending', 'process', '仍有通知待发送', 'At least one notification is pending'],
    ['failed', 'process', '有通知发送失败或结果未确认', 'At least one notification failed or its status is unknown'],
    ['not_configured', 'process', '有通知因缺少配置未发送', 'At least one notification was skipped due to missing settings'],
    ['sent', 'process', '通知已发送', 'Notification sent'],
    ['not_configured', null, '暂无岗位通知', 'No step notifications yet'],
  ]
  for (const isZh of [true, false]) {
    it.each(notices)(`shows the aggregate notification status in ${isZh ? 'Chinese' : 'English'} for %s at %s`, async (status, stepKey, zh, en) => {
      await render(batch([row('A')], { notification: { status, stepKey } }), [], isZh)
      const label = root.querySelector('.handoffs__summary span')?.textContent?.trim().replace(/\s+/g, ' ')
      const parts = [isZh ? '最近通知' : 'Latest notification']
      if (stepKey) parts.push(isZh ? '工艺' : 'Process engineering')
      expect(label).toBe([...parts, isZh ? zh : en].join(' · '))
      expect(cells('planning').slice(2)).toEqual(['0', '0', '1'])
    })
  }

  it('separates the notified step from the current one and filters visible records without refetching', async () => {
    const saved = row('C')
    saved.steps[1].status = 'saved'
    const skipped = row('D')
    skipped.steps[1].status = 'skipped'
    const { client, open } = await render(batch([
      row('A', { canHandle: true }), row('B'), saved, skipped, row('E', { missing: true }),
      row('F', { status: 'withdrawn' }), row('G', { status: 'voided' }),
    ]))
    const summary = root.querySelector('.handoffs__summary')!
    expect(summary.textContent).toContain('计划 · 办理中')
    expect(summary.textContent).toMatch(/最近通知\s*·\s*工艺\s*·\s*通知已发送/)
    expect(root.querySelector('.progress__heading')?.textContent).toContain('当前可见 7 行，其中 4 行有效')
    expect(cells('process')).toEqual(['工艺', '已交接', '4', '0', '—'])
    expect(cells('planning')).toEqual(['计划', '当前步骤', '1', '1', '2'])
    expect(cells('production')).toEqual(['生产', '未轮到', '0', '0', '—'])
    expect([...filter().options].map(opt => opt.text)).toEqual([
      '全部可见行 (7)', '我可办理 (1)', '本步待办理 (2)', '本步已保存 (1)', '本步无需填写 (1)', '原物料已失效 (1)', '已撤回 (1)', '已作废 (1)',
    ])
    await select('pending')
    expect(materials()).toEqual(['样件A', '样件B'])
    await select('mine')
    expect(materials()).toEqual(['样件A'])
    button('样件A')!.click()
    expect(open).toHaveBeenCalledWith('A')
    for (const [key, label] of [['saved', 'C'], ['skipped', 'D'], ['withdrawn', 'F'], ['voided', 'G']]) {
      await select(key)
      expect(materials()).toEqual(['样件' + label])
      expect(button('保存办理结果')).toBeUndefined()
    }
    await select('missing')
    expect(button('样件E')).toBeUndefined()
    expect(root.querySelector('.handoffs__row')?.textContent).toContain('不计入进度')
    button('清除筛选')!.click()
    await nextTick()
    expect(root.querySelectorAll('.handoffs__row')).toHaveLength(7)
    expect(client.getStockPrepHandoff).toHaveBeenCalledTimes(1)
    expect(client.updateStockPrepHandoffRow).not.toHaveBeenCalled()
  })

  it('keeps the filter during a save, then advances the entire handoff only with the server grant', async () => {
    const { client, changed } = await render(batch([row('A', { canHandle: true })]))
    await select('mine')
    const saved = row('A')
    saved.steps[1].status = 'saved'
    client.updateStockPrepHandoffRow.mockResolvedValue(batch([saved], { version: 6, canComplete: true }))
    button('保存办理结果')!.click()
    await nextTick()
    expect(filter().disabled).toBe(true)
    expect(button('清除筛选')?.disabled).toBe(true)
    expect(button('刷新')?.disabled).toBe(true)
    inputValue(root.querySelector('textarea')!, '已核对')
    await nextTick()
    button('确认保存办理结果')!.click()
    await flush()
    expect(client.updateStockPrepHandoffRow).toHaveBeenCalledWith('sheet', 'handoff-1', 'A', {
      action: 'save', expectedVersion: 3, recordVersion: 7, operationId: expect.any(String), result: '已核对',
    })
    expect(filter().value).toBe('mine')
    expect(materials()).toEqual([])
    expect(root.querySelector('[role="status"]')?.textContent).toContain('本步没有你可办理的物料')
    expect(root.querySelector('[data-testid="handoff-linked-summary"]')?.textContent).toContain('完成本步交接')
    expect(root.textContent).toContain('作用于整批')
    expect(client.completeStockPrepHandoff).not.toHaveBeenCalled()
    client.completeStockPrepHandoff.mockResolvedValue(batch([saved], {
      version: 7, stepKey: 'production', notification: { stepKey: 'production', status: 'failed' },
    }))
    button('完成本步交接')!.click()
    await flush()
    expect(client.completeStockPrepHandoff).toHaveBeenCalledWith('sheet', 'handoff-1', expect.any(String), 6)
    expect(changed).toHaveBeenCalledTimes(2)
    expect(filter().value).toBe('all')
    expect(materials()).toEqual(['样件A'])
    expect(cells('production')).toEqual(['生产', '当前步骤', '0', '0', '1'])
    expect(root.textContent).toContain('通知发送失败')
    expect(button('完成本步交接')).toBeUndefined()
  })

  it('asks for a correction if a material changes before completion', async () => {
    const saved = row('A')
    saved.steps[1].status = 'saved'
    const { client, changed } = await render(batch([saved], { canComplete: true }))
    client.completeStockPrepHandoff.mockRejectedValueOnce({ status: 409, code: 'STOCK_PREP_HANDOFF_MATERIAL_CHANGED' })
    button('完成本步交接')!.click()
    await flush()
    expect(root.textContent).toContain('更正结果后再完成交接')
    expect(changed).not.toHaveBeenCalled()
  })

  it('keeps a stale result until the handler reviews the latest material and explicitly resubmits', async () => {
    const { client, changed } = await render(batch([row('A', { canHandle: true })]))
    client.updateStockPrepHandoffRow.mockRejectedValueOnce({
      status: 409, code: 'STOCK_PREP_HANDOFF_MATERIAL_CHANGED', message: 'private-error',
    })
    client.getStockPrepHandoffMaterial.mockRejectedValueOnce(new Error('private-error')).mockResolvedValueOnce({
      sheet: { id: 'sheet' }, record: { id: 'A', version: 8, data: {} }, fields: [],
    }).mockResolvedValueOnce({
      sheet: { id: 'sheet' }, record: { id: 'A', version: 8, data: { qty: 20, hidden: 'private-value' } },
      fields: [{ id: 'qty', name: '总用量', type: 'number' }, { id: 'hidden', name: '隐藏列', type: 'string' }],
      fieldPermissions: { hidden: { visible: false } },
    })
    button('保存办理结果')!.click()
    await nextTick()
    const result = () => root.querySelector<HTMLTextAreaElement>('form textarea')!
    inputValue(result(), '已核对 10 件')
    await nextTick()
    button('确认保存办理结果')!.click()
    await flush()
    expect(client.updateStockPrepHandoffRow.mock.calls[0][3]).toMatchObject({ recordVersion: 7, result: '已核对 10 件' })
    expect(root.textContent).toContain('物料已变化')
    expect(result().value).toBe('已核对 10 件')
    expect(button('确认保存办理结果')!.disabled).toBe(true)
    expect(changed).not.toHaveBeenCalled()
    expect(button('完成本步交接')).toBeUndefined()
    button('重新读取物料')!.click()
    await flush()
    expect(root.querySelector('form input[type=checkbox]')).toBeNull()
    expect(button('确认保存办理结果')!.disabled).toBe(true)
    button('重新读取物料')!.click()
    await flush()
    expect(client.getStockPrepHandoffMaterial).toHaveBeenLastCalledWith('A', { sheetId: 'sheet' })
    expect(root.querySelector('form')?.textContent).toMatch(/总用量\s*20/)
    expect(root.textContent).not.toContain('private-')
    expect(result().value).toBe('已核对 10 件')
    expect(client.updateStockPrepHandoffRow).toHaveBeenCalledTimes(1)
    expect(button('确认保存办理结果')!.disabled).toBe(true)
    root.querySelector<HTMLInputElement>('form input[type=checkbox]')!.click()
    inputValue(result(), '已核对 20 件')
    client.updateStockPrepHandoffRow.mockResolvedValueOnce(batch([row('A')]))
    await nextTick()
    button('确认保存办理结果')!.click()
    await flush()
    const [before, after] = client.updateStockPrepHandoffRow.mock.calls
    expect(after[3]).toMatchObject({ action: 'save', expectedVersion: 3, recordVersion: 8, result: '已核对 20 件' })
    expect(after[3].operationId).not.toBe(before[3].operationId)
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('asks for a refresh when the material version is unavailable', async () => {
    const { client } = await render(batch([row('A', { canHandle: true, recordVersion: null })]))
    button('本步无需填写')!.click()
    await nextTick()
    expect(root.querySelector('form [role="alert"]')?.textContent).toContain('刷新')
    expect(button('确认本步无需填写')!.disabled).toBe(true)
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
    await flush()
    expect(client.updateStockPrepHandoffRow).not.toHaveBeenCalled()
  })

  it('also binds a skip to the material that was opened', async () => {
    const { client } = await render(batch([row('A', { canHandle: true })]))
    client.updateStockPrepHandoffRow.mockResolvedValueOnce(batch([row('A')]))
    button('本步无需填写')!.click()
    await nextTick()
    button('确认本步无需填写')!.click()
    await flush()
    expect(client.updateStockPrepHandoffRow.mock.calls[0][3]).toEqual({
      action: 'skip', expectedVersion: 3, recordVersion: 7, operationId: expect.any(String),
    })
  })

  it('displays a retired choice without submitting it when only the result changes', async () => {
    const { client } = await render(batch([row('A', { canHandle: true, editableFields: [
      { id: 'status', type: 'select', name: '备料状态', options: ['待备料', '已备料'], value: '旧状态' },
    ] })]))
    client.updateStockPrepHandoffRow.mockResolvedValueOnce(batch([row('A')]))
    button('保存办理结果')!.click()
    await nextTick()
    const status = root.querySelector<HTMLSelectElement>('form select')!
    expect(status.value).toBe('旧状态')
    expect(status.selectedOptions[0].disabled).toBe(true)
    expect([...status.options].filter(o => !o.disabled).map(o => o.value)).toEqual(['', '待备料', '已备料'])
    inputValue(root.querySelector<HTMLTextAreaElement>('form textarea')!, '已核对')
    await nextTick()
    button('确认保存办理结果')!.click()
    await flush()
    expect(client.updateStockPrepHandoffRow.mock.calls[0][3]).toEqual({
      action: 'save', expectedVersion: 3, recordVersion: 7, operationId: expect.any(String), result: '已核对',
    })
  })

  it.each(['已备料', ''])('submits a replacement or an explicit empty string for a retired choice (%#)', async value => {
    const { client } = await render(batch([row('A', { canHandle: true, editableFields: [
      { id: 'status', type: 'select', name: '备料状态', options: ['已备料'], value: '旧状态' },
    ] })]))
    client.updateStockPrepHandoffRow.mockResolvedValueOnce(batch([row('A')]))
    button('保存办理结果')!.click()
    await nextTick()
    const status = root.querySelector<HTMLSelectElement>('form select')!
    await select(value, status)
    expect(status.value).toBe(value)
    button('确认保存办理结果')!.click()
    await flush()
    expect(client.updateStockPrepHandoffRow.mock.calls[0][3]).toMatchObject({ data: { status: value } })
  })

  it('retains physical drafts, including explicit empty, false and zero, when the result changes or retry is needed', async () => {
    const material = row('A', { canHandle: true, editableFields: [
      { id: 'days', type: 'number', name: '提前周期', value: 10 },
      { id: 'date', type: 'date', name: '需求日期', value: '2026-12-25' },
      { id: 'note', type: 'longText', name: '备注', value: '原备注' },
      { id: 'check', type: 'boolean', name: '核对', value: true },
      { id: 'tag', type: 'string', name: '分组', value: '旧组' },
    ] })
    const { client } = await render(batch([material]))
    client.updateStockPrepHandoffRow.mockRejectedValueOnce(new Error('failed')).mockResolvedValueOnce(batch([row('A')]))
    button('保存办理结果')!.click()
    await nextTick()
    const [days, date, check, tag] = root.querySelectorAll<HTMLInputElement>('form input')
    const [note, result] = root.querySelectorAll<HTMLTextAreaElement>('form textarea')
    inputValue(days, '0')
    inputValue(date, '')
    inputValue(note, '新备注')
    check.click()
    inputValue(tag, '新组')
    await nextTick()
    inputValue(result, '已检查')
    await nextTick()
    button('确认保存办理结果')!.click()
    await flush()
    expect(root.textContent).toContain('提交未确认')
    expect([days.value, date.value, note.value, check.checked, tag.value]).toEqual(['0', '', '新备注', false, '新组'])
    button('确认保存办理结果')!.click()
    await flush()
    expect(client.updateStockPrepHandoffRow.mock.calls[0]).toEqual(client.updateStockPrepHandoffRow.mock.calls[1])
    expect(client.updateStockPrepHandoffRow.mock.calls[0][3]).toEqual({
      action: 'save', operationId: expect.any(String), expectedVersion: 3, recordVersion: 7, result: '已检查',
      data: { days: 0, date: null, note: '新备注', check: false, tag: '新组' },
    })
  })

  it('distinguishes withdrawal from resubmission after a returned selection changes', async () => {
    const waiting = row('A', { canWithdraw: true })
    waiting.steps[0].status = 'pending'
    await render(batch([waiting, { ...waiting, recordId: 'B', status: 'withdrawn', canWithdraw: false }], {
      stepKey: 'process', flows: { entry: {
        phase: 'entry', id: 'gate', templateId: 'review', attemptNo: 1, releaseOn: 'human_approved',
        nodeKey: 'gate', status: 'returned', instanceId: 'returned-instance', errorCode: null,
      }, completionCc: null }, canRetryEntryFlow: false,
    }))
    expect(cells('process')).toEqual(['工艺', '流程已退回', '0', '0', '—'])
    expect(root.querySelector('.handoffs__flow')?.textContent).toContain('不能重新送审')
    expect(root.querySelector('.handoffs__flow')?.textContent).not.toContain('可重新发起')
    expect(button('重试本流程')).toBeUndefined()
    expect(button('撤回本行')).toBeDefined()
    expect(button('保存办理结果')).toBeUndefined()
    expect(root.querySelector('.handoffs__row')?.textContent).not.toContain('待办理')
    await select('mine')
    expect(materials()).toEqual([])
  })

  it('warns before breaking the original selection and preserves resubmission when cancelled', async () => {
    const material = row('A', { canWithdraw: true })
    material.steps[0].status = 'pending'
    const { client } = await render(batch([material], {
      stepKey: 'process', flows: { entry: {
        phase: 'entry', id: 'gate', templateId: 'review', attemptNo: 1, releaseOn: 'human_approved',
        nodeKey: 'gate', status: 'returned', instanceId: 'returned-instance', errorCode: null,
      }, completionCc: null }, canRetryEntryFlow: true,
    }))
    button('撤回本行')!.click()
    await nextTick()
    expect(root.querySelector('form')?.textContent).toContain('撤回后，本批不能按原清单重新送审')
    expect(button('重试本流程')?.disabled).toBe(true)
    button('取消')!.click()
    await nextTick()
    expect(button('重试本流程')?.disabled).toBe(false)
    expect(client.updateStockPrepHandoffRow).not.toHaveBeenCalled()
    expect(client.retryStockPrepFlow).not.toHaveBeenCalled()
  })

  it.each([
    ['pending', '等待放行'], ['returned', '流程已退回'], ['blocked', '流程受阻'],
  ] as const)('uses the %s gate for summary, row, filter and step without offering unavailable actions', async (status, label) => {
    const material = row('A', { canHandle: true, canCorrect: true, canVoid: true })
    material.steps[0].status = 'pending'
    const entry: HandoffFlow = {
      phase: 'entry', id: 'gate', templateId: 'review', attemptNo: 1, releaseOn: 'handler_completed',
      nodeKey: 'gate', status, instanceId: 'bound', errorCode: 'untrusted-error-text',
    }
    // A stale capability must not override a closed entry gate.
    const { client } = await render(batch([material], {
      stepKey: 'process', flows: { entry, completionCc: null }, canComplete: true, canRetryEntryFlow: false,
    }))
    expect(cells('process')).toEqual(['工艺', label, '0', '0', '—'])
    expect(filter().options[2].text).toBe(label + ' (1)')
    expect(root.querySelector('.handoffs__summary strong')?.textContent).toContain(label)
    expect(root.querySelector('.handoffs__row > span')?.textContent).toContain(label)
    expect(root.querySelector('.handoffs__flow')?.textContent).not.toMatch(/可重新发起|撤回|后重试|untrusted-error-text/)
    for (const action of ['保存办理结果', '本步无需填写', '撤回本行', '完成本步交接', '更正', '作废本行', '重试本流程']) {
      expect(button(action)).toBeUndefined()
    }
    expect(client.retryStockPrepFlow).not.toHaveBeenCalled()
    expect(client.completeStockPrepHandoff).not.toHaveBeenCalled()
    if (status === 'pending') expect(root.querySelector('.handoffs__flow')?.textContent).toContain('指定办理节点')
  })

  it('keeps a failed completion notice separate from row work and rechecks retry access after a conflict', async () => {
    const notice: HandoffFlow = {
      phase: 'completion_cc', id: 'notice', templateId: 'cc', attemptNo: 1, releaseOn: null,
      nodeKey: null, status: 'blocked', instanceId: null, errorCode: 'private-detail',
    }
    const saved = row('A')
    saved.steps.pop()
    saved.steps[1].status = 'saved'
    saved.audit.push(...['entry_release', 'flow_retry'].map(action => ({
      action, actorId: 'actor', at: '2026-12-18T08:00:00Z', stepKey: 'process', reason: null, result: null, changes: [],
    })))
    const done = batch([saved], { status: 'completed', flows: { entry: null, completionCc: notice }, canRetryCompletionCc: true })
    const { client } = await render(done)
    const summary = () => root.querySelector('.handoffs__summary strong')?.textContent
    expect(summary()).toContain('已完成 · 知会受阻')
    expect(root.querySelector('.handoffs__flow')?.textContent).toContain('无需重新填写')
    expect(root.querySelector('.handoffs__flow')?.textContent).not.toContain('撤回')
    expect(root.textContent).not.toMatch(/entry_release|flow_retry|private-detail/)
    expect(root.querySelector('.handoffs__row details')?.textContent).toContain('流程放行')
    expect(root.querySelector('.handoffs__row details')?.textContent).toContain('重试流程')
    client.retryStockPrepFlow.mockRejectedValueOnce({ status: 409 })
    client.getStockPrepHandoff.mockResolvedValueOnce({ ...done, canRetryCompletionCc: false })
    button('重试本流程')!.click()
    await flush()
    expect(client.retryStockPrepFlow).toHaveBeenCalledWith('sheet', done.id, expect.any(String), done.version, 'completion_cc', notice.id)
    expect(summary()).toContain('已完成 · 知会受阻')
    expect(button('重试本流程')).toBeUndefined()
    expect(root.querySelector('.handoffs__flow')?.textContent).not.toMatch(/撤回|后重试/)
    expect(cells('planning')).toEqual(['计划', '本步结束', '1', '0', '—'])
    expect(client.completeStockPrepHandoff).not.toHaveBeenCalled()
    expect(client.updateStockPrepHandoffRow).not.toHaveBeenCalled()
  })

  it('follows one batch from entry approval through both roles to a blocked completion notice', async () => {
    const first: HandoffFlow = {
      phase: 'entry', id: 'entry-1', templateId: 'entry-template', attemptNo: 1,
      releaseOn: 'human_approved', nodeKey: 'approve', status: 'pending', instanceId: 'approval-1', errorCode: null,
    }
    const initialRow = row('A', { steps: [
      { stepKey: 'process', status: 'pending', result: null },
      { stepKey: 'planning', status: 'pending', result: null },
    ] })
    const waiting = batch([initialRow], {
      stepKey: 'process', flows: { entry: first, completionCc: null },
      notification: { status: 'not_configured', stepKey: null },
    })
    const { client } = await render(waiting)
    const refresh = async (snapshot: HandoffBatch) => {
      client.getStockPrepHandoff.mockResolvedValueOnce(snapshot)
      button('刷新')!.click()
      await flush()
      expect(client.getStockPrepHandoff).toHaveBeenLastCalledWith('sheet', waiting.id)
    }
    const entryLink = () => root.querySelector('.handoffs__flow a')?.getAttribute('href')
    const expectWaiting = (label = '等待放行') => {
      expect(cells('process')).toEqual(['工艺', label, '0', '0', '—'])
      expect(button('保存办理结果')).toBeUndefined()
      expect(button('完成本步交接')).toBeUndefined()
    }
    expectWaiting()
    expect(root.textContent).toContain('等待流程处理')
    expect(root.querySelector('.handoffs__summary')?.textContent).toContain('尚未通知首岗')
    expect(root.textContent).not.toContain('未配置通知')
    expect(root.querySelector('.handoffs__flow')?.textContent).toContain('指定审批节点')
    expect(entryLink()).toBe('/approvals/approval-1')

    await refresh({ ...waiting, canRetryEntryFlow: true, flows: {
      entry: { ...first, status: 'returned' }, completionCc: null,
    } })
    expectWaiting('流程已退回')
    expect(root.textContent).toContain('已退回')
    const retry: HandoffFlow = { ...first, id: 'entry-2', attemptNo: 2, instanceId: 'approval-2' }
    client.retryStockPrepFlow.mockResolvedValueOnce({ ...waiting, flows: { entry: retry, completionCc: null } })
    button('重试本流程')!.click()
    await flush()
    expect(client.retryStockPrepFlow).toHaveBeenCalledWith('sheet', waiting.id, expect.any(String), waiting.version, 'entry', first.id)
    expectWaiting()
    expect(entryLink()).toBe('/approvals/approval-2')
    expect(button('重试本流程')).toBeUndefined()

    const released: HandoffFlow = { ...retry, status: 'released' }
    const open = batch([{ ...initialRow, canHandle: true }], {
      stepKey: 'process', version: 6, flows: { entry: released, completionCc: null },
    })
    await refresh(open)
    expect(root.textContent).toContain('已放行交接')
    expect(root.querySelector('.handoffs__summary')?.textContent).toMatch(/工艺\s*·\s*通知已发送/)
    expect(cells('process')).toEqual(['工艺', '当前步骤', '0', '0', '1'])
    expect(button('完成本步交接')).toBeUndefined()

    const saveResult = async (result: string, response: HandoffBatch) => {
      client.updateStockPrepHandoffRow.mockResolvedValueOnce(response)
      button('保存办理结果')!.click()
      await nextTick()
      inputValue(root.querySelector('textarea')!, result)
      await nextTick()
      button('确认保存办理结果')!.click()
      await flush()
      expect(client.updateStockPrepHandoffRow).toHaveBeenLastCalledWith('sheet', waiting.id, 'A',
        expect.objectContaining({ action: 'save', result }))
    }
    const processSaved = { ...initialRow, version: 4, steps: [
      { ...initialRow.steps[0], status: 'saved' as const, result: '工艺已核对' }, initialRow.steps[1],
    ] }
    await saveResult('工艺已核对', { ...open, rows: [processSaved], version: 7, canComplete: true })
    expect(cells('process')).toEqual(['工艺', '当前步骤', '1', '0', '0'])
    expect(cells('planning')[1]).toBe('未轮到')
    const planning: HandoffBatch = { ...open, stepKey: 'planning', version: 8,
      rows: [{ ...processSaved, canHandle: true }], notification: { stepKey: 'planning', status: 'sent' } }
    client.completeStockPrepHandoff.mockResolvedValueOnce(planning)
    button('完成本步交接')!.click()
    await flush()
    expect(client.completeStockPrepHandoff).toHaveBeenLastCalledWith('sheet', waiting.id, expect.any(String), 7)
    expect(cells('process')[1]).toBe('已交接')
    expect(cells('planning')).toEqual(['计划', '当前步骤', '0', '0', '1'])
    expect(root.querySelector('.handoffs__summary')?.textContent).toMatch(/计划\s*·\s*通知已发送/)
    expect(button('完成本步交接')).toBeUndefined()

    const bothSaved = { ...processSaved, version: 5, steps: [
      processSaved.steps[0], { ...processSaved.steps[1], status: 'saved' as const, result: '计划已核对' },
    ] }
    await saveResult('计划已核对', { ...planning, version: 9, canComplete: true, rows: [bothSaved] })
    const cc: HandoffFlow = { id: 'cc-1', phase: 'completion_cc', attemptNo: 1, templateId: 'cc-template',
      releaseOn: null, nodeKey: null, status: 'blocked', instanceId: null, errorCode: 'HANDOFF_FLOW_NO_CC_RECIPIENT' }
    client.completeStockPrepHandoff.mockResolvedValueOnce({ ...planning, status: 'completed', version: 10,
      rows: [bothSaved], flows: { entry: released, completionCc: cc }, canRetryCompletionCc: true })
    button('完成本步交接')!.click()
    await flush()
    expect(client.completeStockPrepHandoff).toHaveBeenLastCalledWith('sheet', waiting.id, expect.any(String), 9)
    expect(cells('planning')).toEqual(['计划', '本步结束', '1', '0', '—'])
    expect(root.querySelector('.handoffs__summary strong')?.textContent).toContain('计划 · 已完成')
    expect(root.querySelector('.handoffs__summary span')?.textContent).toMatch(/计划\s*·\s*通知已发送/)
    const [entry, completion] = root.querySelectorAll('.handoffs__flow')
    expect(entry.querySelector('a')?.getAttribute('href')).toBe('/approvals/approval-2')
    expect(entry.querySelector('button')).toBeNull()
    expect(completion.textContent).toContain('完工知会 · 需要处理')
    expect(completion.querySelector('a')).toBeNull()
    expect(completion.querySelector('button')?.textContent).toContain('重试本流程')
    expect(button('保存办理结果')).toBeUndefined()
    expect(button('完成本步交接')).toBeUndefined()
    const recovered: HandoffFlow = {
      ...cc, id: 'cc-2', attemptNo: 2, instanceId: 'cc-instance', status: 'completed', errorCode: null,
    }
    client.retryStockPrepFlow.mockResolvedValueOnce({ ...planning, status: 'completed', version: 11,
      rows: [bothSaved], flows: { entry: released, completionCc: recovered }, canRetryCompletionCc: false })
    button('重试本流程')!.click()
    await flush()
    expect(client.retryStockPrepFlow).toHaveBeenLastCalledWith('sheet', waiting.id, expect.any(String), 10, 'completion_cc', cc.id)
    expect(root.querySelector('.handoffs__summary strong')?.textContent).not.toContain('知会受阻')
    expect(root.querySelectorAll('.handoffs__flow')[1].textContent).toContain('完工知会 · 已发起')
    expect(root.querySelectorAll('.handoffs__flow')[1].textContent).toContain('不代表收件人已读')
    expect(cells('planning')).toEqual(['计划', '本步结束', '1', '0', '—'])
    expect(client.completeStockPrepHandoff).toHaveBeenCalledTimes(2)
    expect(client.updateStockPrepHandoffRow).toHaveBeenCalledTimes(2)
    expect(button('重试本流程')).toBeUndefined()
  })

  it('keeps a closed batch distinct from visible saved work and still allows authorized correction', async () => {
    const material = row('A', { canCorrect: true, correctableSteps: [{ stepKey: 'planning', editableFields: [] }] })
    material.steps[1].status = 'saved'
    const { client } = await render(batch([material]))
    expect(cells('planning')).toEqual(['计划', '当前步骤', '1', '0', '0'])
    expect(root.textContent).toContain('整批尚未交接')
    expect(button('完成本步交接')).toBeUndefined()
    await select('saved')
    client.getStockPrepHandoff.mockResolvedValueOnce(batch([material], { status: 'completed' }))
    button('刷新')!.click()
    await flush()
    expect(filter().value).toBe('all')
    expect(cells('planning')[1]).toBe('本步结束')
    expect(cells('production')[1]).toBe('未进入')
    expect(button('更正')).toBeDefined()
    expect(button('保存办理结果')).toBeUndefined()
  })

  it('shows a safe empty state when the viewer has no readable rows', async () => {
    await render(batch([]), [], false)
    expect(root.textContent).toContain('No materials are visible to you')
    expect(root.querySelector('table')).toBeNull()
    expect(button('Complete this step')).toBeUndefined()
  })

  it('uses full ids for lookalike references and resets the filter on a new batch', async () => {
    const first = batch([row('A')])
    const next = batch([row('B')], { id: 'handoff-2' })
    const { client } = await render(first, [first, next])
    await select('mine')
    const list = root.querySelector<HTMLSelectElement>('.handoffs__bar select')!
    expect(list.options[1].text).toContain('handoff-1')
    expect(list.options[2].text).toContain('handoff-2')
    client.getStockPrepHandoff.mockResolvedValueOnce(next)
    await select('handoff-2', list)
    expect(client.getStockPrepHandoff).toHaveBeenLastCalledWith('sheet', 'handoff-2')
    expect(filter().value).toBe('all')
    expect(materials()).toEqual(['样件B'])
  })

  it('withholds progress and actions for a duplicate response row', async () => {
    await render(batch([row('A'), row('A')]))
    expect(root.querySelector('[role="alert"]')).not.toBeNull()
    expect(filter()).toBeNull()
    expect(button('交接选中行 (1)')).toBeUndefined()
    expect(button('保存办理结果')).toBeUndefined()
  })
})
