import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '../src/utils/api'
import type { StockPrepFillProgress } from '../src/multitable/api/stock-prep-row-handoffs'
import type { StockPreparationSnapshotDispatchHistory } from '../src/services/integration/stockPreparation/bomSnapshotDiff'
import { defaultPlan } from '../src/services/integration/stockPreparation/materialDisposition'
import {
  canReadStockPreparationBatchFillProgress, readStockPreparationBatchFillProgress,
} from '../src/services/integration/stockPreparation/batchFillProgress'

vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))
const fetch = vi.mocked(apiFetch)
const binding = { projectNo: 'SYN/A #1', sheetId: 'sheet:a', registrationId: 'registration-a' }
const rules = {
  projectNo: binding.projectNo, targetId: binding.registrationId, sheetId: binding.sheetId, status: 'active',
  version: 7, may: { set: false }, rules: { active: defaultPlan('std'), saved: [] },
}
function history(count = 3): StockPreparationSnapshotDispatchHistory {
  return {
    registeredTarget: { ...binding }, snapshotBatchId: 'batch-2', snapshotVersion: 2, dispatchedCount: count,
    rows: Array.from({ length: count }, (_, i) => ({
      snapshotLineId: 'line-' + i, recordId: 'r' + i, componentCode: 'private-code', designUnit: 'unit',
      mode: 'independent', dispatchedQuantity: 5, receivedQuantity: 5, comparisonQuantity: null,
    })),
  }
}
type Available = Extract<StockPrepFillProgress, { available: true }>
function progress(): Available {
  return {
    available: true, sheetId: binding.sheetId, rows: [{ id: 'r2', version: 19 }, { id: 'r0', version: 0 }],
    roles: [
      { stepKey: 'process', mine: true, fieldIds: ['column-a'], pendingIds: ['r2'] },
      { stepKey: 'planning', mine: false, fieldIds: ['column-b'], pendingIds: [] },
    ],
  }
}

const ok = (data: unknown) => Response.json({ ok: true, data })
function enqueue(...data: unknown[]) {
  for (const item of data) fetch.mockResolvedValueOnce(ok(item))
}
const read = (batch = history()) => readStockPreparationBatchFillProgress({}, batch, () => true)
beforeEach(() => { fetch.mockReset() })
afterEach(() => { localStorage.clear() })

describe('registered dispatch batch fill progress', () => {
  it('requests exactly the receipt IDs once between two guarded registration reads and counts only eligible records', async () => {
    enqueue(rules, progress(), rules)
    const scope = { tenantId: 'tenant', workspaceId: 'space' }
    const summary = await readStockPreparationBatchFillProgress(scope, history(), () => true)
    expect(summary).toEqual({
      recordCount: 3, visibleCount: 2, visibleIds: ['r2', 'r0'],
      roles: [
        { key: 'process', title: { zh: '工艺', en: 'Process engineering' }, mine: true, filled: 1, pendingIds: ['r2'] },
        { key: 'planning', title: { zh: '计划', en: 'Production planning' }, mine: false, filled: 2, pendingIds: [] },
      ],
    })
    const path = '/api/integration/stock-preparation/projects/SYN%2FA%20%231/target'
    const query = '?tenantId=tenant&workspaceId=space'
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      path + '/material-change-rules' + query,
      '/api/multitable/sheets/sheet%3Aa/stock-prep-fill-progress',
      path + '/material-change-rules' + query,
    ])
    fetch.mock.calls.forEach(([, init], index) => {
      expect(init?.assertSession).toEqual(expect.any(Function))
      if (index === 1) {
        expect(init?.method).toBe('POST')
        expect(JSON.parse(String(init?.body))).toEqual({ recordIds: ['r0', 'r1', 'r2'] })
      } else {
        expect(init?.method ?? 'GET').toBe('GET')
        expect(init?.cache).toBe('no-store')
      }
    })
  })

  it('accepts the native upper bound without silently paging or truncating', async () => {
    enqueue(rules, progress(), rules)
    expect(await read(history(200))).toMatchObject({ recordCount: 200, visibleCount: 2, visibleIds: ['r2', 'r0'] })
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body)).recordIds).toHaveLength(200)
  })

  it('keeps only the rows confirmed by the native read when the shown role has no pending fields', async () => {
    const reply = progress()
    reply.roles = [reply.roles[1]]
    enqueue(rules, reply, rules)
    expect(await read()).toMatchObject({
      visibleIds: ['r2', 'r0'],
      roles: [{ key: 'planning', mine: false, filled: 2, pendingIds: [] }],
    })
  })

  type HistoryChange = [string, (batch: StockPreparationSnapshotDispatchHistory) => void]
  const invalidInputs: HistoryChange[] = [
    ['missing registration', batch => { delete batch.registeredTarget }],
    ['unsafe sheet', batch => { batch.registeredTarget!.sheetId = '../sheet' }],
    ['unsafe registration', batch => { batch.registeredTarget!.registrationId = '.' }],
    ['unsafe project', batch => { batch.registeredTarget!.projectNo = '..' }],
    ['wrong count', batch => { batch.dispatchedCount++ }],
    ['duplicate receipt', batch => { batch.rows[2].snapshotLineId = 'line-0' }],
    ['duplicate record', batch => { batch.rows[2].recordId = 'r0' }],
    ['unusable record', batch => { batch.rows[1].recordId = '' }],
    ['unsafe record', batch => { batch.rows[2].recordId = 'other%2Fid' }],
    ['dot segment', batch => { batch.rows[2].recordId = '..' }],
    ['empty batch', batch => { Object.assign(batch, history(0)) }],
    ['over 200', batch => { Object.assign(batch, history(201)) }],
  ]
  it.each(invalidInputs)('makes no request for %s', async (_name, mutate) => {
    const batch = history()
    mutate(batch)
    expect(canReadStockPreparationBatchFillProgress(batch)).toBe(false)
    expect(await read(batch)).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })

  type ReplyChange = [string, (reply: Available) => void]
  const invalidReplies: ReplyChange[] = [
    ['foreign sheet', reply => { reply.sheetId = 'other-sheet' }],
    ['foreign row', reply => { reply.rows[1].id = 'other-record' }],
    ['foreign pending row', reply => { reply.roles[0].pendingIds = ['other'] }],
    ['pending row omitted by ACL', reply => { reply.roles[0].pendingIds = ['r1'] }],
    ['duplicate row with a different version', reply => { reply.rows.push({ id: 'r0', version: 3 }) }],
    ['invalid version', reply => { reply.rows[0].version = -1 }],
    ['fractional version', reply => { reply.rows[0].version = 3.5 }],
    ['duplicate pending ID', reply => { reply.roles[0].pendingIds.push('r2') }],
    ['duplicate role', reply => { reply.roles[1].stepKey = 'process' }],
    ['unknown role', reply => { reply.roles[1].stepKey = 'other' }],
    ['inherited role name', reply => { reply.roles[1].stepKey = 'constructor' }],
    ['overlapping columns', reply => { reply.roles[1].fieldIds.push('column-a') }],
    ['no assigned columns', reply => { reply.roles[1].fieldIds = [] }],
    ['malformed role', reply => { Object.assign(reply.roles[0], { mine: 'false' }) }],
    ['no eligible records', reply => { reply.rows = [] }],
    ['no roles', reply => { reply.roles = [] }],
  ]
  it.each(invalidReplies)('discards the entire result for %s', async (_name, mutate) => {
    const reply = progress()
    mutate(reply)
    enqueue(rules, reply, rules)
    expect(await read()).toBeNull()
  })

  it.each([
    { available: false }, {}, { available: true, roles: [], rows: [] },
  ])('does not infer completion for an unavailable or empty result %#', async body => {
    enqueue(rules, body)
    expect(await read()).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('requires explicit envelope success and never retries a failed POST', async () => {
    enqueue(rules)
    fetch.mockResolvedValueOnce(Response.json({ data: progress() }))
    enqueue(rules)
    fetch.mockRejectedValueOnce(new TypeError('network unavailable'))
    expect(await read()).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(await read()).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it.each([0, 1, 2])('withdraws a stale selection during request %i, including JSON parsing', async index => {
    let current = true
    const replies = [rules, progress(), rules]
    enqueue(...replies.slice(0, index))
    const response = ok(replies[index])
    vi.spyOn(response, 'json').mockImplementation(async () => {
      current = false
      return { ok: true, data: replies[index] }
    })
    fetch.mockResolvedValueOnce(response)
    expect(await readStockPreparationBatchFillProgress({}, history(), () => current)).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(index + 1)
  })

  it.each(['owner', 'browser', 'session', 'workspace', 'receipt', 'registration'])('rejects a changed %s before POST', async kind => {
    const batch = history()
    const scope = { workspaceId: 'workspace' }
    fetch.mockImplementationOnce(async () => {
      if (kind === 'browser') localStorage.setItem('tenantId', 'next')
      if (kind === 'session') localStorage.setItem('auth_token', 'synthetic-next')
      if (kind === 'workspace') scope.workspaceId = 'replacement'
      if (kind === 'receipt') batch.rows[0].recordId = 'replacement'
      if (kind === 'registration') batch.registeredTarget!.registrationId = 'replacement'
      return ok(rules)
    })
    expect(await readStockPreparationBatchFillProgress(scope, batch, () => kind !== 'owner')).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(kind === 'owner' ? 0 : 1)
  })

  it.each([
    { targetId: 'replacement' }, { sheetId: 'new-sheet' }, { projectNo: 'other-project' }, { status: 'archived' },
  ])('checks the exact live registration before and after the read for %j', async replacement => {
    enqueue({ ...rules, ...replacement })
    expect(await read()).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(1)
    enqueue(rules, progress(), { ...rules, ...replacement })
    expect(await read()).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it('allows a new rules revision on the same registration and preserves shared pending records across roles', async () => {
    const reply = progress()
    reply.roles[1].pendingIds = ['r2', 'r0']
    enqueue(rules, reply, { ...rules, version: rules.version + 1 })
    expect((await read())?.roles).toMatchObject([
      { key: 'process', pendingIds: ['r2'], filled: 1 },
      { key: 'planning', pendingIds: ['r2', 'r0'], filled: 0 },
    ])
  })

  it.each([0, 1, 2])('preserves a refusal at request %i without exposing response values', async index => {
    for (const status of [401, 403]) {
      fetch.mockReset()
      enqueue(...[rules, progress(), rules].slice(0, index))
      fetch.mockResolvedValueOnce(new Response('private reply', { status }))
      await expect(read()).rejects.toMatchObject({ status, code: 'BATCH_FILL_UNAVAILABLE', field: null })
      expect(fetch).toHaveBeenCalledTimes(index + 1)
    }
  })
})
