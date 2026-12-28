import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef, type App } from 'vue'
import StockPreparationPushHistory from '../src/components/integration/stockPreparation/StockPreparationPushHistory.vue'
import { createYidaOwnerClient, type YidaHistoryItem, type YidaOwnerClient } from '../src/services/integration/yidaOwner'
import { fields, id, ok, setting, token } from './fixtures/yidaTargetSettings'

const scope = { sheetId: 'sheet1', targetRef: id(1), version: 1 }
const recordId = 'record1', ledgerId = id(41), reviewToken = 'a'.repeat(64)
const query = { ...scope, recordIds: [recordId] }
const review = { ...scope, recordId, ledgerId, reviewToken, confirmReviewed: true as const }
const changed: YidaHistoryItem = {
  recordId, sourceKind: 'plm', ledgerId, status: 'acknowledged', updatedAt: '2026-12-12T13:30:00.000Z', settingVersion: 1,
  comparison: 'changed', changes: [{ fieldId: 'column7', before: 10, after: 12 }], reviewToken, reviewedAt: null,
}
const reviewed: YidaHistoryItem = { ...changed, comparison: 'reviewed', reviewToken: null, reviewedAt: '2026-12-14T10:14:50.000Z' }
const unsent: YidaHistoryItem = {
  recordId, sourceKind: 'sheet', ledgerId: null, status: 'unsubmitted', updatedAt: null, settingVersion: 1,
  comparison: 'none', changes: [], reviewToken: null, reviewedAt: null,
}
const grantId = id(51)
const failed: YidaHistoryItem = {
  recordId, sourceKind: 'plm', ledgerId, status: 'prepared', updatedAt: '2026-12-24T08:00:00.000Z', settingVersion: 1,
  comparison: 'none', changes: [], reviewToken: null, reviewedAt: null, grantId,
}
const grant = (status = 'prepared', expiresAt = Date.now() + 600000) => ({
  approval: { grantId, operationId: id(52), rowKey: id(53), targetRef: id(1), approvedAt: expiresAt - 900000, expiresAt,
    maxAttempts: 1, remainingAttempts: 0, status: 'admitted', revoked: false, admissionId: id(54), ledgerId,
    canSend: false, externalWriteAttempted: false },
  delivery: { id: ledgerId, status, durable: true },
})
const history = (items: YidaHistoryItem[], slot = 1) => ok({ ...scope, targetRef: id(slot), items })
const fetchSpy = vi.fn()
let client: YidaOwnerClient
beforeEach(() => {
  localStorage.setItem('auth_token', token)
  vi.stubGlobal('fetch', fetchSpy)
  client = createYidaOwnerClient()
})
afterEach(() => {
  client.dispose()
  localStorage.removeItem('auth_token')
  vi.unstubAllGlobals()
  fetchSpy.mockReset()
})

describe('owner push history transport', () => {
  it('allows only a bounded selection and an explicit review of one revision', () => {
    for (const recordIds of [[], [recordId, recordId], Array.from({ length: 21 }, (_, i) => 'r' + i), ['']]) {
      expect(() => client.history({ ...scope, recordIds })).toThrow('YIDA_OWNER_INPUT_INVALID')
    }
    for (const invalid of [{ confirmReviewed: false }, { reviewToken: 'x' }, { ledgerId: '' }, { send: true }]) {
      expect(() => client.reviewChange({ ...review, ...invalid } as typeof review)).toThrow('YIDA_OWNER_INPUT_INVALID')
    }
    expect(fetchSpy).not.toHaveBeenCalled()
  })
  it('rejects wrong table/target/version, missing rows and conflicting or duplicate results', async () => {
    for (const data of [
      { sheetId: 'sheet2' }, { targetRef: id(2) }, { version: 2 }, { items: [] },
      { items: [{ ...changed, recordId: 'record2' }] }, { items: [changed, unsent] },
      { items: [unsent, changed] }, { items: [changed, changed] }, { externalWriteAttempted: true },
    ]) {
      fetchSpy.mockResolvedValueOnce(ok({ ...scope, items: [changed], ...data }))
      await expect(client.history(query)).rejects.toThrow('YIDA_OWNER_RESPONSE_INVALID')
    }
  })
  it('rejects inconsistent delivery evidence and refuses a cross-row or unconfirmed review response', async () => {
    for (const item of [
      { ...changed, status: 'outcome_unknown' }, { ...changed, sourceKind: 'customer' },
      { ...changed, changes: [] }, { ...changed, changes: [...changed.changes, ...changed.changes] },
      { ...changed, changes: [{ fieldId: 'column7', before: 10, after: {} }] },
      { ...changed, comparison: 'unchanged' }, { ...changed, updatedAt: 'yesterday' }, { ...changed, settingVersion: 3 },
      { ...reviewed, reviewToken }, { ...reviewed, reviewedAt: null }, { ...unsent, ledgerId },
      { ...changed, grantId: id(51) }, { ...unsent, grantId: id(51) }, { ...failed, grantId: 'x' }, { ...failed, grantId: null },
      { ...failed, sourceChanged: false }, { ...changed, sourceChanged: true },
      { ...unsent, comparison: 'unavailable' }, { ...unsent, sourceKind: 'plm', status: 'filtered' },
    ]) {
      fetchSpy.mockResolvedValueOnce(ok({ ...scope, items: [item] }))
      await expect(client.history(query)).rejects.toThrow('YIDA_OWNER_RESPONSE_INVALID')
    }
    for (const item of [changed, { ...reviewed, recordId: 'record2' }, { ...reviewed, ledgerId: id(42) }]) {
      fetchSpy.mockResolvedValueOnce(ok({ ...scope, item }))
      await expect(client.reviewChange(review)).rejects.toThrow('YIDA_OWNER_RESPONSE_INVALID')
    }
  })
})

describe('stock preparation material changes (synthetic HTTP)', () => {
  let app: App, root: HTMLElement
  const rows = shallowRef<{ id: string; label: string }[]>([])
  const hidden = vi.fn()
  const busy = vi.fn()
  beforeEach(() => {
    root = document.createElement('div')
    document.body.append(root)
    rows.value = [{ id: recordId, label: '模拟齿轮' }]
    hidden.mockReset()
    busy.mockReset()
  })
  afterEach(() => { app.unmount(); root.remove() })
  const find = (name: string) => root.querySelector<HTMLInputElement>(`[data-testid="sp-history-${name}"]`)
  const sent = () => fetchSpy.mock.calls.map(([url, request]) => [url.split('/').pop(), JSON.parse(request.body)])
  async function flush() { for (let i = 0; i < 100; i++) await Promise.resolve(); await nextTick() }
  async function click(name: string) { find(name)!.click(); await flush() }
  async function select(name: string, value: string) {
    const select = find(name)!
    select.value = value
    select.dispatchEvent(new Event('change'))
    await flush()
  }
  async function mount(settings = [setting(1)], sendEnabled = true) {
    app = createApp({ render: () => h(StockPreparationPushHistory, {
      client, sheetId: scope.sheetId, fields, settings, availableRows: rows.value, sendEnabled,
      onHideLabel: hidden, onBusy: busy,
    }) })
    app.mount(root)
    await flush()
  }
  it('compares a PLM row separately per target and records only an explicitly confirmed material change', async () => {
    fetchSpy.mockResolvedValueOnce(history([changed])).mockResolvedValueOnce(history([unsent], 2))
    await mount([setting(1), setting(2, { enabled: false })])
    expect(sent()).toEqual([['history', query], ['history', { ...query, targetRef: id(2) }]])
    expect(fetchSpy.mock.calls[0][1]).toMatchObject({ method: 'POST', cache: 'no-store', mode: 'same-origin', credentials: 'omit' })
    expect(root.textContent).toContain('模拟齿轮 → 目标1')
    expect(root.textContent).toContain('PLM 物料')
    expect(root.textContent).toContain('当前已停用')
    expect(root.textContent).toContain('物料变更待核对')
    expect(Array.from(root.querySelectorAll('tbody th, tbody td'), node => node.textContent)).toEqual(['数量', '10', '12'])
    expect(root.innerHTML).not.toContain(reviewToken)
    expect(find('review')!.disabled).toBe(true)
    await click('confirm')
    await select('filter', 'unsent')
    expect(root.querySelector('article')!.textContent).toContain('未推送')
    expect(find('review')).toBeNull()
    await select('filter', 'pending')
    expect(find('review')!.disabled).toBe(true)
    await click('confirm')
    fetchSpy.mockResolvedValueOnce(ok({ ...scope, item: reviewed }))
      .mockResolvedValueOnce(history([reviewed])).mockResolvedValueOnce(history([unsent], 2))
    await click('review')
    expect(sent().slice(2)).toEqual([['review', review], ['history', query], ['history', { ...query, targetRef: id(2) }]])
    expect(root.textContent).toContain('已保存本次核对')
    expect(find('review')).toBeNull()
    await select('filter', 'reviewed')
    expect(root.textContent).toContain('物料变更已核对')
    fetchSpy.mockResolvedValueOnce(history([{ ...changed, reviewToken: 'b'.repeat(64),
      changes: [{ fieldId: 'column7', before: 10, after: 13 }] }]))
    await select('target', id(1))
    await select('filter', 'changed')
    expect(root.querySelector('td:last-child')!.textContent).toBe('13')
    expect(find('review')!.disabled).toBe(true)
    expect(fetchSpy.mock.calls.every(([url]) => /^\/api\/integration\/yida-owner-send\/target-settings\/(history|review)$/u.test(url))).toBe(true)
    expect(localStorage.getItem('auth_token')).toBe(token)
  })
  it('shows separate ledger entries and keeps uncertain outcomes out of the not-pushed and review filters', async () => {
    const uncertain: YidaHistoryItem = { ...changed, status: 'outcome_unknown', comparison: 'none', reviewToken: null, changes: [] }
    const prior: YidaHistoryItem = { ...uncertain, ledgerId: id(42), status: 'not_sent' }
    fetchSpy.mockResolvedValueOnce(history([uncertain, prior]))
    await mount()
    expect(root.querySelectorAll('article')).toHaveLength(2)
    expect(root.textContent).toContain('勿重发')
    expect(find('confirm')).toBeNull()
    await select('filter', 'unsent')
    expect(root.querySelectorAll('article')).toHaveLength(1)
    expect(root.querySelector('article')!.textContent).toContain('本次未发送')
    await select('filter', 'pending')
    expect(root.querySelectorAll('article')).toHaveLength(0)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })
  it('leaves evidence without a comparable delivery snapshot read-only', async () => {
    fetchSpy.mockResolvedValueOnce(history([
      { ...changed, comparison: 'unavailable', changes: [], reviewToken: null },
      { ...changed, ledgerId: id(43), comparison: 'unchanged', changes: [], reviewToken: null },
      { ...changed, ledgerId: id(44), status: 'reconciled_existing', comparison: 'none', changes: [], reviewToken: null },
    ]))
    await mount()
    expect(root.textContent).toContain('无法可靠对比')
    expect(root.textContent).toContain('推送字段未变化')
    expect(root.textContent).toContain('已核对到已有记录')
    expect(find('confirm')).toBeNull()
    await select('filter', 'unavailable')
    expect(root.querySelectorAll('article')).toHaveLength(1)
    expect(root.querySelector('article')!.textContent).toContain(ledgerId)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })
  it('paginates only visible records, never defaults to a full read and clears on scope change', async () => {
    rows.value = []
    await mount()
    expect(fetchSpy).not.toHaveBeenCalled()
    const records = Array.from({ length: 21 }, (_, i) => ({ id: 'r' + i, label: '物料' + i }))
    fetchSpy.mockResolvedValueOnce(history(records.slice(0, 20).map(r => ({ ...unsent, recordId: r.id }))))
      .mockResolvedValueOnce(history([{ ...unsent, recordId: 'r20', status: 'filtered' }]))
    rows.value = records
    await flush()
    expect(root.querySelectorAll('article')).toHaveLength(20)
    await click('next')
    expect(sent()[1][1].recordIds).toEqual(['r20'])
    expect(root.querySelector('article')!.textContent).toContain('不在目标范围')
    rows.value = []
    await flush()
    expect(root.querySelector('article')).toBeNull()
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })
  it('finds a changed material beyond page one using only visible ids and offers a direct pending filter', async () => {
    rows.value = [...Array.from({ length: 20 }, (_, i) => ({ id: 'r' + i, label: '物料' + i })), ...rows.value]
    const firstPage = rows.value.slice(0, 20).map(r => ({ ...unsent, recordId: r.id }))
    fetchSpy.mockResolvedValueOnce(history(firstPage)).mockResolvedValueOnce(history([changed]))
      .mockResolvedValueOnce(history(firstPage))
    await mount()
    const field = find('keyword')!
    field.value = '齿轮'
    field.dispatchEvent(new Event('input'))
    expect(sent()).toHaveLength(1)
    await click('search')
    expect(sent()[1]).toEqual(['history', query])
    expect(root.querySelectorAll('article')).toHaveLength(1)
    await click('pending')
    expect(find('filter')!.value).toBe('pending')
    await click('clear')
    expect(sent()[2]).toEqual(sent()[0])
    expect(find('review')).toBeNull()
  })
  it('ignores late responses even if the transport ignores abort', async () => {
    let resolve!: (value: Response) => void
    fetchSpy.mockImplementationOnce(() => new Promise<Response>(done => { resolve = done }))
    await mount()
    rows.value = []
    await flush()
    expect(fetchSpy.mock.calls[0][1].signal.aborted).toBe(true)
    resolve(history([changed]))
    await flush()
    expect(root.textContent).not.toContain(recordId)
    expect(find('review')).toBeNull()
  })
  it('clears stale details on a conflicting review and never retries it implicitly', async () => {
    fetchSpy.mockResolvedValueOnce(history([changed]))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: { code: 'YIDA_INITIALIZATION_CONFLICT' } }),
        { status: 409, headers: { 'Content-Type': 'application/json' } }))
    await mount()
    await click('confirm')
    await click('review')
    expect(hidden).toHaveBeenCalledWith(recordId)
    expect(root.textContent).toContain('重新核对')
    expect(root.textContent).not.toContain('模拟齿轮')
    expect(find('review')).toBeNull()
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })
  it('does not double-submit or retain a receipt when the user navigates during confirmation', async () => {
    let resolve!: (value: Response) => void
    fetchSpy.mockResolvedValueOnce(history([changed]))
      .mockImplementationOnce(() => new Promise<Response>(done => { resolve = done }))
    await mount()
    await click('confirm')
    find('review')!.click()
    find('review')!.click()
    await flush()
    expect(find('review')!.disabled).toBe(true)
    rows.value = []
    await flush()
    resolve(ok({ ...scope, item: reviewed }))
    await flush()
    expect(fetchSpy.mock.calls[1][1].signal.aborted).toBe(true)
    expect(root.textContent).not.toContain('已保存')
    expect(sent()).toEqual([['history', query], ['review', review]])
  })
  const paths = () => fetchSpy.mock.calls.map(([url]) => url.replace('/api/integration/yida-owner-send', ''))
  it('offers one explicit retry of a failed delivery after a reload, only once the server confirms it', async () => {
    fetchSpy.mockResolvedValueOnce(history([failed]))
    await mount()
    expect(root.innerHTML).not.toContain(grantId)
    expect(find('retry')).toBeNull()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    fetchSpy.mockResolvedValueOnce(ok({ ...grant(), retryAvailable: true }))
    await click('retry-check')
    expect(paths()[1]).toBe('/approvals/' + grantId)
    expect(find('retry')!.disabled).toBe(true)
    await click('retry')
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    await click('retry-confirm')
    let resolve!: (value: Response) => void
    fetchSpy.mockImplementationOnce(() => new Promise<Response>(done => { resolve = done }))
      .mockResolvedValueOnce(history([{ ...changed, comparison: 'unchanged', changes: [], reviewToken: null }]))
    const button = find('retry')!
    button.click(); button.click()
    await flush()
    expect(busy.mock.calls).toEqual([[true]])
    resolve(ok({ ...grant('acknowledged'), reused: false, status: 'acknowledged', externalWriteAttempted: true,
      businessVerified: false, durable: true }))
    await flush()
    expect(paths().slice(2)).toEqual(['/submissions/retry', '/target-settings/history'])
    expect(JSON.parse(fetchSpy.mock.calls[2][1].body)).toEqual({ grantId, acknowledgeOnce: true,
      submissionId: expect.stringMatching(/^[0-9a-f-]{36}$/u) })
    expect(busy.mock.calls).toEqual([[true], [false]])
    expect(root.textContent).toContain('重试已收到宜搭应答')
    expect(find('retry-check')).toBeNull()
  })
  it('offers no retry without server proof, after expiry, for another delivery, or when sending is not possible', async () => {
    fetchSpy.mockResolvedValue(history([failed]))
    await mount([setting(1)], false)
    expect(root.textContent).toContain('发送开关未开启，不能重试')
    expect(find('retry-check')).toBeNull()
    app.unmount()
    fetchSpy.mockResolvedValue(history([failed]))
    await mount([setting(1, { enabled: false })])
    expect(find('retry-check')).toBeNull()
    app.unmount()
    const authorized = setting(1)
    fetchSpy.mockResolvedValue(ok({ ...scope, version: 2, items: [failed] }))
    await mount([{ ...authorized, version: 2 }])
    expect(root.textContent).toContain('配置已变化')
    expect(find('retry-check')).toBeNull()
    app.unmount()
    fetchSpy.mockResolvedValue(history([{ ...failed, sourceChanged: true }]))
    await mount()
    expect(root.textContent).toContain('授权后已变化，不能按原授权重试')
    expect(find('retry-check')).toBeNull()
    app.unmount()
    for (const reply of [grant(), { ...grant('prepared', Date.now() - 1), retryAvailable: true }, grant('outcome_unknown'),
      { ...grant(), delivery: { id: id(99), status: 'prepared', durable: true }, retryAvailable: true,
        approval: { ...grant().approval, ledgerId: id(99) } },
      { ...grant(), retryAvailable: true, approval: { ...grant().approval, targetRef: id(2) } }]) {
      fetchSpy.mockResolvedValueOnce(history([failed]))
      await mount()
      fetchSpy.mockResolvedValueOnce(ok(reply))
      await click('retry-check')
      expect(find('retry')).toBeNull()
      app.unmount()
    }
    await mount()
    expect(paths().filter(path => path.startsWith('/submissions'))).toEqual([])
  })
  it('explains the approver rule when retry is unavailable or refused after the history check', async () => {
    fetchSpy.mockResolvedValueOnce(history([failed])).mockResolvedValueOnce(ok(grant()))
    await mount()
    await click('retry-check')
    expect(find('retry')).toBeNull()
    expect(root.textContent).toContain('只有批准此行的人才能提交或重试')
    fetchSpy.mockResolvedValueOnce(ok({ ...grant(), retryAvailable: true }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, error: { code: 'YIDA_SEND_APPROVAL_APPROVER_MISMATCH' } }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(history([failed]))
    await click('retry-check')
    await click('retry-confirm')
    await click('retry')
    expect(root.textContent).toContain('只有批准此行的人才能提交或重试')
    expect(root.textContent).not.toContain('重试结果未确认')
    expect(find('retry')).toBeNull()
  })
  it('never repeats a retry whose answer was lost and falls back to the recorded state', async () => {
    fetchSpy.mockResolvedValueOnce(history([failed])).mockResolvedValueOnce(ok({ ...grant(), retryAvailable: true }))
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(history([{ ...failed, status: 'outcome_unknown', grantId: undefined }].map(({ grantId: _, ...item }) => item)))
    await mount()
    await click('retry-check')
    await click('retry-confirm')
    await click('retry')
    expect(paths().filter(path => path === '/submissions/retry')).toHaveLength(1)
    expect(root.textContent).toContain('重试结果未确认')
    expect(root.textContent).toContain('勿重发')
    expect(find('retry')).toBeNull()
    expect(find('retry-check')).toBeNull()
  })
  it('keeps the outcome of a retry visible when the list cannot be read again, and releases the dialog', async () => {
    fetchSpy.mockResolvedValueOnce(history([failed])).mockResolvedValueOnce(ok({ ...grant(), retryAvailable: true }))
      .mockRejectedValue(new TypeError('offline'))
    await mount()
    await click('retry-check')
    await click('retry-confirm')
    await click('retry')
    expect(paths().filter(path => path === '/submissions/retry')).toHaveLength(1)
    expect(root.querySelector('[role="alert"]')!.textContent).toMatch(/重试结果未确认.*勿在宜搭重新创建.*无法读取/u)
    expect(busy.mock.calls).toEqual([[true], [false]])
    expect(find('refresh')!.disabled).toBe(false)
  })
  it('keeps the list when a check fails, and drops the tick when the filter or the deadline changes', async () => {
    fetchSpy.mockResolvedValueOnce(history([failed])).mockRejectedValueOnce(new TypeError('offline'))
    await mount()
    await click('retry-check')
    expect(root.textContent).toContain('未能核对原授权，尚未重试')
    expect(root.textContent).toContain('模拟齿轮')
    expect(hidden).not.toHaveBeenCalled()
    fetchSpy.mockResolvedValueOnce(ok({ ...grant(), retryAvailable: true }))
    await click('retry-check')
    expect(root.querySelector('[role="alert"]')).toBeNull()
    await click('retry-confirm')
    await select('filter', 'sent')
    await select('filter', 'all')
    expect(find('retry')).toBeNull()
    fetchSpy.mockResolvedValueOnce(ok({ ...grant('prepared', Date.now() + 5000), retryAvailable: true }))
    await click('retry-check')
    await click('retry-confirm')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000)
    try { await click('retry') } finally { clock.mockRestore() }
    expect(root.textContent).toContain('原授权已过期，未发送')
    expect(paths().filter(path => path.startsWith('/submissions'))).toEqual([])
  })
  it('asks for the retry locator by header, so an older page never receives an unknown key', async () => {
    fetchSpy.mockResolvedValueOnce(history([unsent]))
    await mount()
    expect(fetchSpy.mock.calls[0][1].headers).toMatchObject({ 'X-MetaSheet-Yida-History-Version': '2' })
  })
  it('rejects changes for an unavailable field without displaying values', async () => {
    fetchSpy.mockResolvedValueOnce(history([{ ...changed, changes: [{ fieldId: 'unknown', before: null, after: '不可见' }] }]))
    await mount()
    expect(root.textContent).not.toContain('不可见')
    expect(root.textContent).toContain('无法读取')
    expect(find('review')).toBeNull()
  })
})
