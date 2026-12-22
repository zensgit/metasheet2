import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import StockPreparationReductionHistory from '../src/components/integration/stockPreparation/StockPreparationReductionHistory.vue'
import StockPreparationBatchDetails from '../src/components/integration/stockPreparation/StockPreparationBatchDetails.vue'
import { parseReductionHistory, readReductionHistory, recoverMyReductions } from '../src/services/integration/stockPreparation/reductionHistory'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../src/utils/api', async importOriginal => ({
  ...await importOriginal<typeof import('../src/utils/api')>(), apiFetch,
}))
vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ locale: ref('zh-CN') }) }))

const projectNo = 'SYN-A'
const registeredTarget = { projectNo, sheetId: 'syn-sheet', registrationId: 'syn-reg' }
const batch = { snapshotBatchId: 'syn-batch', snapshotVersion: 7 }
const query = { projectNo, index: 0 }

function receipt(i = 1) {
  return {
    ...batch, operationId: '12345678-1234-1234-abcd-' + String(i).padStart(12, '0'),
    committedAt: '2026-12-20T03:00:00.000Z', snapshotLineId: 'line-' + i,
    designUnit: '件', beforeQuantity: 14, requestedReduction: 3, afterQuantity: 11,
    allocations: [
      { recordId: 'changed', recordVersion: 2, afterVersion: 3, model: 'SYN-M1', beforeQuantity: 9, reduceBy: 3, afterQuantity: 6 },
      { recordId: 'kept', recordVersion: 4, afterVersion: 4, model: 'SYN-M2', beforeQuantity: 5, reduceBy: 0, afterQuantity: 5 },
    ],
  }
}

const page = (rows = [receipt()], index = 0, next: number | null = null) => ({
  registeredTarget, page: { index, next }, rows,
})
const first = page(Array.from({ length: 20 }, (_, i) => receipt(i + 1)), 0, 1)
const last = page([receipt(21)], 1)
const mine = (data = page()) => ({ ...data, view: 'my_reductions' })
const recoverPath = '/api/integration/stock-preparation/projects/SYN-A/refresh/change-plans/recover-my-reductions'
function success(data: unknown = page()) {
  return Response.json({ ok: true, data })
}
function refused(code = 'OPERATOR_SCOPE_TIER_REQUIRED', status = 403) {
  return Response.json({ ok: false, error: { code, message: 'PRIVATE ERROR' } }, { status })
}

beforeEach(() => { apiFetch.mockReset() })

describe('read-only reduction receipt contract', () => {
  it('binds each response to its project and optional batch, with an exact projection', () => {
    expect(parseReductionHistory(page(), { ...query, batch })).toEqual(page())
    expect(parseReductionHistory(page([]), query).rows).toEqual([])
    const row = receipt()
    for (const invalid of [
      { ...page(), extra: 1 },
      { ...page(), registeredTarget: { ...registeredTarget, projectNo: 'SYN-B' } },
      { ...page(), registeredTarget: { ...registeredTarget, sheetId: '' } },
      { ...page(), page: { index: 1, next: null } },
      { ...page(), page: { index: 0, next: 1 } },
      page([row, row]), page([receipt(2), receipt(1)]),
      page([row, { ...receipt(2), snapshotLineId: row.snapshotLineId }]),
      page([row, { ...receipt(2), snapshotVersion: 5 }]),
      page([row, { ...receipt(2), snapshotBatchId: 'other' }]),
    ]) expect(() => parseReductionHistory(invalid, query)).toThrow()
    for (const patch of [{ snapshotBatchId: 'other' }, { snapshotVersion: 5 }]) {
      expect(() => parseReductionHistory(page(), { ...query, batch: { ...batch, ...patch } })).toThrow()
    }
  })

  it('rejects the entire page on a malformed receipt, allocation or total, including retained rows', () => {
    const row = receipt()
    const [changed, kept] = row.allocations
    for (const patch of [
      { actorId: 'private' }, { operationId: 'invalid' }, { committedAt: '2026-02-31T03:00:00.000Z' },
      { snapshotLineId: '  ' }, { snapshotVersion: -1 }, { designUnit: '件\n' },
      { beforeQuantity: 15, afterQuantity: 12 }, { afterQuantity: 9 }, { requestedReduction: 0 },
      { allocations: [] }, { allocations: [changed] }, { allocations: [changed, { ...kept, afterVersion: 5 }] },
      { allocations: [changed, { ...kept, model: '' }] }, { allocations: [changed, { ...kept, proof: 'private' }] },
      { allocations: [changed, { ...kept, recordId: 'changed' }] },
      { allocations: [{ ...changed, afterVersion: 2 }, kept] },
      { allocations: [{ ...changed, reduceBy: 2.5, afterQuantity: 6.5 }, kept] },
      { allocations: [{ ...changed, reduceBy: 9, afterQuantity: 0 }, kept] },
    ]) expect(() => parseReductionHistory(page([{ ...row, ...patch }]), query)).toThrow()
  })

  it('enforces contiguous pages of the same registration and rejects page drift', () => {
    const nextQuery = { ...query, index: 1 }
    expect(parseReductionHistory(last, nextQuery, first)).toEqual(last)
    expect(parseReductionHistory(first, query, last)).toEqual(first)
    for (const invalid of [
      page([], 1), page([receipt(20)], 1),
      page([{ ...receipt(21), snapshotLineId: 'line-1' }], 1),
      page([{ ...receipt(21), snapshotBatchId: 'replaced-batch' }], 1),
      { ...last, registeredTarget: { ...registeredTarget, registrationId: 'recreated' } },
      { ...last, registeredTarget: { ...registeredTarget, sheetId: 'another-sheet' } },
    ]) expect(() => parseReductionHistory(invalid, nextQuery, first)).toThrow()
  })

  it('validates the exact operation before sending any personal lookup', async () => {
    const operationId = receipt().operationId
    for (const invalid of [
      { ...query, operationId: '' }, { ...query, operationId: ' ' }, { ...query, operationId: operationId.toUpperCase() },
      { ...query, operationId: operationId + '\n' }, { ...query, operationId, index: 1 },
      { ...query, projectNo: '..' }, { ...query, index: -1 }, { ...query, index: Number.MAX_SAFE_INTEGER },
    ]) await expect(recoverMyReductions({}, invalid, () => true)).rejects.toThrow()
    expect(apiFetch).not.toHaveBeenCalled()
    apiFetch.mockResolvedValueOnce(success(mine()))
    await expect(recoverMyReductions({}, { ...query, operationId }, () => true)).resolves.toEqual(page())
    const [url, init] = apiFetch.mock.calls[0]
    expect(url).toBe(recoverPath)
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ page: 0, operationId })
  })

  it('binds personal pages to the session view, project, registration and receipt proof', async () => {
    for (const invalid of [
      page(), { ...mine(), view: 'project' }, { ...mine(), actorId: 'syn-actor' },
      { ...mine(), registeredTarget: { ...registeredTarget, projectNo: 'SYN-B' } },
      mine(page([{ ...receipt(), afterQuantity: 10 }])),
    ]) {
      apiFetch.mockResolvedValueOnce(success(invalid))
      await expect(recoverMyReductions({}, query, () => true)).rejects.toThrow()
    }
    apiFetch.mockResolvedValueOnce(success({ ...mine(last), registeredTarget: { ...registeredTarget, registrationId: 'replaced' } }))
    await expect(recoverMyReductions({}, { ...query, index: 1 }, () => true, first)).rejects.toThrow()
    expect(() => parseReductionHistory(mine(), query)).toThrow()
  })

  it('never broadens invalid batch or page input into a project read', async () => {
    for (const invalid of [
      { ...query, projectNo: '..' }, { ...query, index: -1 }, { ...query, index: Number.MAX_SAFE_INTEGER },
      { ...query, batch: { ...batch, snapshotBatchId: '' } }, { ...query, batch: { ...batch, snapshotVersion: 0 } },
    ]) await expect(readReductionHistory({}, invalid, () => true)).rejects.toThrow()
    expect(apiFetch).not.toHaveBeenCalled()
  })
})

describe('project and registered batch reduction history', () => {
  let app: App
  let root: HTMLDivElement
  const active = ref(true)
  const project = ref(projectNo)
  const scope = ref({ tenantId: 'syn-tenant', workspaceId: 'syn-workspace' })
  const selected = ref(batch)
  const lost = vi.fn()
  const button = (suffix: string) => root.querySelector<HTMLButtonElement>(`[data-testid="stock-prep-reduction-history-${suffix}"]`)
  const recover = () => root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-reduction-recover-mine"]')
  const lookup = () => root.querySelector<HTMLInputElement>('[data-testid="stock-prep-reduction-recovery-id"]')
  const search = () => root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-reduction-recovery-search"]')
  const isCurrent = () => active.value
  function mount(view: 'project' | 'batch' | 'staging' = 'project') {
    app = createApp(() => view === 'project'
      ? h(StockPreparationReductionHistory, { scope: scope.value, projectNo: project.value, isCurrent, onAccessLost: lost })
      : h(StockPreparationBatchDetails, { batch: selected.value, scope: view === 'batch' ? { registeredProjectNo: project.value } : { projectId: 'stage' },
        fillProgressScope: scope.value, isCurrent, onAccessLost: lost }))
    app.mount(root)
  }
  async function typeId(value: string) {
    lookup()!.value = value
    lookup()!.dispatchEvent(new Event('input'))
    await nextTick()
  }
  async function press(target: string | HTMLButtonElement) {
    const control = typeof target === 'string' ? button(target)! : target
    control.click()
    await new Promise(resolve => setTimeout(resolve, 0))
    await nextTick()
  }

  beforeEach(() => {
    active.value = true
    project.value = projectNo
    selected.value = batch
    scope.value = { tenantId: 'syn-tenant', workspaceId: 'syn-workspace' }
    lost.mockReset()
    root = document.createElement('div')
    document.body.appendChild(root)
  })
  afterEach(() => {
    app.unmount()
    root.remove()
    localStorage.removeItem('workspaceId')
  })

  it('reads only on request, renders changed and retained quantities, and discards values on close', async () => {
    mount()
    expect(apiFetch).not.toHaveBeenCalled()
    apiFetch.mockResolvedValueOnce(success())
    await press('load')
    expect(apiFetch).toHaveBeenCalledTimes(1)
    const [url, options] = apiFetch.mock.calls[0]
    expect(url).toBe('/api/integration/stock-preparation/projects/SYN-A/refresh/reductions?page=0&tenantId=syn-tenant')
    expect(options.cache).toBe('no-store')
    expect(options.method ?? 'GET').toBe('GET')
    expect(options.body).toBeUndefined()
    const row = button('row')!
    expect(row.querySelector('time')?.dateTime).toBe(receipt().committedAt)
    for (const value of ['第 7 批', '14 → 11 件', '共扣减 3 件', 'SYN-M1', 'SYN-M2', '保留原量', receipt().operationId]) {
      expect(row.textContent).toContain(value)
    }
    expect(Array.from(row.querySelectorAll('td'), td => td.textContent)).toEqual(['9', '3', '6', '5', '保留原量', '5'])
    await press('close')
    expect(button('panel')).toBeNull()
    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it('finds personal receipts on demand, pages both ways and switches back to project history without mixing views', async () => {
    mount()
    expect(recover()?.dataset.capabilityControl).toBe('stock-prep-reduction-recover-mine')
    expect(apiFetch).not.toHaveBeenCalled()
    apiFetch.mockResolvedValueOnce(success(mine(first))).mockResolvedValueOnce(success(mine(last)))
      .mockResolvedValueOnce(success(mine(first))).mockResolvedValueOnce(success(page([receipt(30)])))
    await press(recover()!)
    expect(root.textContent).toContain('核实前请勿重复扣减')
    expect(lookup()?.autocomplete).toBe('off')
    await press('next')
    expect(button('row')?.textContent).toContain(receipt(21).operationId)
    await press('prev')
    expect(button('row')?.textContent).toContain(receipt().operationId)
    expect(apiFetch.mock.calls.map(([url, init]) => [url, init.method, JSON.parse(init.body)]))
      .toEqual([0, 1, 0].map(index => [recoverPath, 'POST', { page: index, tenantId: scope.value.tenantId }]))
    await typeId(receipt().operationId)
    expect(button('row')).toBeNull()
    await press('load')
    expect(lookup()).toBeNull()
    expect(button('row')?.textContent).toContain(receipt(30).operationId)
    expect(root.textContent).not.toContain(receipt().operationId)
    expect(apiFetch.mock.calls[3][0]).toContain('/refresh/reductions?page=0')
  })

  it('keeps the optional ID private, rejects malformed input and reads only a single matching receipt', async () => {
    mount()
    const { operationId } = receipt()
    apiFetch.mockResolvedValueOnce(success(mine(page([])))).mockResolvedValueOnce(success(mine()))
      .mockResolvedValueOnce(success(mine(page([receipt(2)]))))
    await press(recover()!)
    expect(button('empty')?.textContent).toContain('无法确认是否已扣减')
    for (const input of [' ', 'invalid', operationId.toUpperCase()]) {
      await typeId(input)
      expect(search()?.disabled).toBe(true)
      lookup()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    }
    expect(apiFetch).toHaveBeenCalledTimes(1)
    await typeId(operationId)
    await press(search()!)
    expect(button('row')?.textContent).toContain(operationId)
    expect(button('next')).toBeNull()
    expect(apiFetch.mock.calls[1][0]).toBe(recoverPath)
    expect(JSON.parse(apiFetch.mock.calls[1][1].body)).toEqual({ page: 0, tenantId: scope.value.tenantId, operationId })
    for (const storage of [localStorage, sessionStorage]) expect(JSON.stringify(storage)).not.toContain(operationId)
    expect(window.location.href).not.toContain(operationId)
    await typeId('')
    expect(button('row')).toBeNull()
    await press(search()!)
    expect(JSON.parse(apiFetch.mock.calls[2][1].body)).toEqual({ page: 0, tenantId: scope.value.tenantId })
    expect(button('row')?.textContent).toContain(receipt(2).operationId)
    await press('close')
    expect(lookup()).toBeNull()
    expect(document.activeElement).toBe(recover())
  })

  it('never claims an outcome or retries an unmatched, ambiguous or unverifiable personal lookup', async () => {
    mount()
    apiFetch.mockResolvedValueOnce(success(mine()))
    await press(recover()!)
    await typeId(receipt().operationId)
    for (const response of [
      success(mine(page([]))), success(mine(page([receipt(2)]))), success(mine(page([receipt(), receipt(2)]))),
      success(page()), Response.json({ ok: true, data: mine(), extra: 1 }),
      refused('STOCK_PREP_REDUCTION_RECEIPT_UNVERIFIED', 409), refused('PRIVATE_FAILURE', 500),
    ]) {
      apiFetch.mockResolvedValueOnce(response)
      const before = apiFetch.mock.calls.length
      await press(search()!)
      expect(apiFetch).toHaveBeenCalledTimes(before + 1)
      expect(apiFetch.mock.calls[before][0]).toBe(recoverPath)
      expect(button('row')).toBeNull()
      expect(button('empty')).toBeNull()
      expect(button('error')?.textContent).toContain('核实前请勿重复扣减')
      expect(root.textContent).not.toMatch(/未扣减|已经扣减|PRIVATE|SYN-M1/)
    }
    expect(lost).not.toHaveBeenCalled()
  })

  it.each([401, 403, 503])('removes the private lookup and every receipt on access loss (%i)', async status => {
    mount()
    apiFetch.mockResolvedValueOnce(success(mine())).mockResolvedValueOnce(refused(
      status === 503 ? 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE' : 'PRIVATE_FAILURE', status,
    ))
    await press(recover()!)
    await typeId(receipt().operationId)
    await press(search()!)
    expect(lost.mock.calls).toEqual([[{ status, code: status === 503 ? 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE'
      : status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN' }]])
    expect(button('panel')).toBeNull()
    expect(lookup()).toBeNull()
    expect(root.textContent).not.toMatch(/PRIVATE|SYN-M1/)
  })

  it.each(['project', 'tenant', 'account', 'close', 'permission'])('clears the lookup after %s and ignores a late result', async change => {
    mount()
    let finish!: (response: Response) => void
    apiFetch.mockResolvedValueOnce(success(mine())).mockImplementationOnce(() => new Promise<Response>(done => { finish = done }))
    await press(recover()!)
    await typeId(receipt().operationId)
    search()!.click()
    search()!.click()
    await nextTick()
    expect(apiFetch).toHaveBeenCalledTimes(2)
    if (change === 'project') project.value = 'SYN-B'
    if (change === 'tenant') scope.value.tenantId = 'other'
    if (change === 'account') notifyAuthPrincipalChange()
    if (change === 'permission') active.value = false
    if (change === 'close') await press('close')
    await nextTick()
    expect(lookup()).toBeNull()
    finish(change === 'project' ? refused() : success(mine()))
    await new Promise(done => setTimeout(done, 0))
    expect(lost).not.toHaveBeenCalled()
    expect(button('panel')).toBeNull()
    expect(root.textContent).not.toContain(receipt().operationId)
  })

  it('limits the batch entry to registered projects', () => {
    mount('staging')
    expect(button('load')).toBeNull()
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it('always sends both batch selectors, and hides the receipt when the batch changes', async () => {
    mount('batch')
    expect(recover()).toBeNull()
    apiFetch.mockResolvedValueOnce(success())
    await press('load')
    expect(apiFetch.mock.calls[0][0]).toBe('/api/integration/stock-preparation/projects/SYN-A/refresh/reductions?page=0&tenantId=syn-tenant&snapshotBatchId=syn-batch&snapshotVersion=7')
    expect(button('row')).not.toBeNull()
    selected.value = { snapshotBatchId: 'other', snapshotVersion: 8 }
    await nextTick()
    expect(button('panel')).toBeNull()
    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it('pages in both directions and withdraws every row on refusal', async () => {
    mount()
    apiFetch.mockResolvedValueOnce(success(first)).mockResolvedValueOnce(success(last))
      .mockResolvedValueOnce(success(first)).mockResolvedValueOnce(refused())
    await press('load')
    expect(button('prev')?.disabled).toBe(true)
    await press('next')
    expect(button('next')?.disabled).toBe(true)
    expect(button('row')?.textContent).toContain(receipt(21).operationId)
    await press('prev')
    expect(button('row')?.textContent).toContain(receipt(1).operationId)
    await press('next')
    expect(lost).toHaveBeenCalledWith({ status: 403, code: 'OPERATOR_SCOPE_TIER_REQUIRED' })
    expect(button('panel')).toBeNull()
    expect(root.textContent).not.toContain('PRIVATE ERROR')
  })

  it.each([
    ['project', 403, 'FORBIDDEN', 'FORBIDDEN'],
    ['project', 403, 'STOCK_PREP_SELECTED_APPEND_NOT_ALLOWED', 'FORBIDDEN'],
    ['project', 401, 'UNAUTHENTICATED', 'UNAUTHORIZED'],
    ['batch', 403, 'FORBIDDEN', 'FORBIDDEN'],
    ['batch', 403, 'STOCK_PREP_SELECTED_APPEND_NOT_ALLOWED', 'FORBIDDEN'],
    ['batch', 401, 'UNAUTHENTICATED', 'UNAUTHORIZED'],
    ['batch', 403, 'PRIVATE_REFUSAL', 'FORBIDDEN'],
  ] as const)('withdraws %s history on %i %s and passes only the safe refusal to its owner', async (view, status, code, safeCode) => {
    mount(view)
    apiFetch.mockResolvedValueOnce(success()).mockResolvedValueOnce(refused(code, status))
    await press('load')
    expect(button('row')).not.toBeNull()
    await press('load')
    expect(lost.mock.calls).toEqual([[{ status, code: safeCode }]])
    expect(button('panel')).toBeNull()
    expect(root.textContent).not.toContain('PRIVATE')
    expect(root.textContent).not.toContain(receipt().operationId)
  })

  it('distinguishes a verified empty result from a missing, refused or unverifiable response', async () => {
    mount()
    apiFetch.mockResolvedValueOnce(success(page([])))
    await press('load')
    expect(button('empty')?.textContent).toContain('暂无扣减回执')
    for (const response of [success(null), refused('PRIVATE_FAILURE', 500), refused('STOCK_PREP_REDUCTION_RECEIPT_UNVERIFIED', 409),
      Response.json({ data: page() }), Response.json({ ok: true, data: page(), private: 'extra' })]) {
      apiFetch.mockResolvedValueOnce(response)
      await press('load')
      expect(button('empty')).toBeNull()
      expect(button('error')?.textContent).toContain('暂时无法核实')
      expect(root.textContent).not.toContain('PRIVATE')
    }
    expect(lost).not.toHaveBeenCalled()
  })

  it.each(['project', 'tenant', 'workspace', 'account', 'permission', 'browser scope'])('clears rendered values on %s change', async change => {
    mount()
    apiFetch.mockResolvedValueOnce(success())
    await press('load')
    expect(button('row')).not.toBeNull()
    if (change === 'project') project.value = 'SYN-B'
    if (change === 'tenant') scope.value.tenantId = 'other'
    if (change === 'workspace') scope.value.workspaceId = 'other'
    if (change === 'account') notifyAuthPrincipalChange()
    if (change === 'permission') active.value = false
    if (change === 'browser scope') {
      localStorage.setItem('workspaceId', 'syn-changed')
      window.dispatchEvent(new Event('storage'))
    }
    await nextTick()
    expect(button('panel')).toBeNull()
    if (change === 'permission' || change === 'browser scope') expect(button('load')).toBeNull()
    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it.each(['project', 'batch', 'close', 'account'])('ignores late responses after %s, including stale refusals', async change => {
    mount(change === 'batch' ? 'batch' : 'project')
    let resolve!: (response: Response) => void
    apiFetch.mockImplementationOnce(() => new Promise<Response>(done => { resolve = done }))
    button('load')!.click()
    button('load')!.click()
    await nextTick()
    expect(apiFetch).toHaveBeenCalledTimes(1)
    if (change === 'project') project.value = 'SYN-B'
    if (change === 'batch') selected.value = { snapshotBatchId: 'other', snapshotVersion: 8 }
    if (change === 'close') await press('close')
    if (change === 'account') notifyAuthPrincipalChange()
    await nextTick()
    resolve(change === 'project' ? refused() : success())
    await new Promise(done => setTimeout(done, 0))
    expect(lost).not.toHaveBeenCalled()
    expect(button('panel')).toBeNull()
  })
})
