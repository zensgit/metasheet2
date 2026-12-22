import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolvePluginWriteFence } from '../../src/multitable/plugin-write-fence'
import { getObjectFieldId, getObjectSheetId } from '../../src/multitable/provisioning'
import { patchRecord, type MultitableRecordsQueryFn } from '../../src/multitable/records'
import { projectExecutionReader } from '../../src/multitable/stock-preparation-execution-scope'
import { readStockPreparationSelectedAppendReceipts } from '../../src/multitable/stock-preparation-selected-append-receipts'
import { readStockPreparationSelectedHoldReceipts } from '../../src/multitable/stock-preparation-selected-hold-receipts'
import {
  reduceStockPreparationSelectedWithin, verifySelectedReductionCommit, type StockPreparationSelectedReductionInput,
} from '../../src/multitable/stock-preparation-selected-reduction'
import {
  findStockPreparationSelectedReduction, readStockPreparationSelectedReductionHistory, readStockPreparationSelectedReductionReceipts,
} from '../../src/multitable/stock-preparation-selected-reduction-receipts'

vi.mock('../../src/multitable/records', () => ({ patchRecord: vi.fn() }))
vi.mock('../../src/multitable/stock-preparation-execution-scope', () => ({ projectExecutionReader: vi.fn() }))
vi.mock('../../src/multitable/stock-preparation-selected-append-receipts', () => ({ readStockPreparationSelectedAppendReceipts: vi.fn() }))
vi.mock('../../src/multitable/stock-preparation-selected-hold-receipts', () => ({ readStockPreparationSelectedHoldReceipts: vi.fn() }))

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const project = 'tenant:integration-core', object = 'plm_stock_preparation_sandbox_p_' + hash('tenant:P').slice(0, 24)
const sheetId = getObjectSheetId(project, object)
const field = (key: string) => getObjectFieldId(project, object, key)
const line = (key: string) => getObjectFieldId(project, 'plm_stock_preparation_bom_snapshot_line', key)
const scope = { tenantId: 'tenant', projectNo: 'P', registrationId: 'registration', sheetId }
const operationId = 'bc088e10-4690-4e37-9042-296f90c042ee'
const demandId = 'original:v1:' + hash(JSON.stringify(['tenant', 'P', sheetId, 'registration', 'original', 'A']))
const persist = 'MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED'
const conflict = { code: 'STOCK_PREP_SELECTED_REDUCTION_CONFLICT', status: 409 }

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubEnv(persist, 'true')
})
afterEach(() => { vi.unstubAllEnvs() })

function fixture() {
  const binding = {
    ...scope, actorId: 'puller', snapshotBatchId: 'batch-4', snapshotVersion: 4, stateId: 'state', stateVersion: 7,
    decisionVersion: 2, generationToken: 'generation', sourceContentDigest: 'a'.repeat(32),
    planFingerprint: 'plan', holdSetFingerprint: 'set', selectedHoldIds: ['h'], deferredHoldIds: [],
    holds: [{ id: 'h', fingerprint: 'fp', recordId: 'A', recordVersion: 2 }],
  }
  const proof = (id: string) => ({ determinationId: 'check-' + id, determinationVersion: 2, unexecutedQuantity: 2 })
  const allocations: StockPreparationSelectedReductionInput['allocations'][number][] = [
    { recordId: 'A', recordVersion: 2, idempotencyKey: 'original', totalQuantity: 4, componentSpec: 'M1', reduceBy: 0 },
    { recordId: 'B', recordVersion: 3, idempotencyKey: 'split:b', totalQuantity: 3, componentSpec: 'M2', reduceBy: 1, ...proof('B') },
    { recordId: 'C', recordVersion: 1, idempotencyKey: 'split:c', totalQuantity: 4, componentSpec: 'M3', reduceBy: 2, ...proof('C') },
  ]
  const input: StockPreparationSelectedReductionInput = {
    binding, operationId, sourceLineId: 'line-4', demandId, designUnit: 'unit', sourceQuantity: 8, basis: 11,
    fingerprint: 'a'.repeat(64), requestDigest: 'b'.repeat(64), allocations,
    writeFence: resolvePluginWriteFence('plugin-integration-core', {
      lock: 'integration_stock_prep_project_write_lock', leaseId: 'lease', fencingEpoch: 4, generationToken: 'generation',
      scopeKey: 'spw2:' + hash(JSON.stringify(['stock-prep/sheet-write/v2', sheetId])),
    })!,
  }
  const records = allocations.map(a => ({
    id: a.recordId, version: a.recordVersion, created_by: null, locked: false,
    data: {
      [field('active')]: true, [field('projectNo')]: 'P', [field('componentCode')]: 'part', [field('sourceVersion')]: 'V1',
      [field('path')]: 'path', [field('totalQuantity')]: a.totalQuantity, [field('componentSpec')]: a.componentSpec,
      [field('idempotencyKey')]: a.idempotencyKey, [field('procurementDone')]: a.recordId === 'A', [field('notes')]: 'retain',
    } as Record<string, unknown>,
  }))
  const fields = ['idempotencyKey', 'totalQuantity'].map(key => ({
    id: field(key), type: key === 'totalQuantity' ? 'number' : 'string',
    property: { humanWriteLock: 'plm_system', stockPreparation: { ownership: 'plm_system', key: key === 'idempotencyKey' } },
  }))
  const facts = allocations.slice(1).map(a => ({
    ...scope, demandId, designUnit: 'unit', recordId: a.recordId, recordVersion: a.recordVersion, totalQuantity: a.totalQuantity,
    componentSpec: a.componentSpec, snapshotBatchId: 'batch-4', snapshotLineId: 'line-4', snapshotVersion: 4, state: 'open', ...proof(a.recordId),
  }))
  const reader = vi.fn(async () => facts)
  vi.mocked(projectExecutionReader).mockReturnValue(reader)
  const receipts = allocations.slice(1).map((a, i) => ({
    ...scope, operationId: 'op-' + i, recordId: a.recordId, recordVersion: 1, currentVersion: a.recordVersion,
    recordKey: a.idempotencyKey, designUnit: 'unit', sourceVersion: i + 2, sourceBatchId: 'batch-' + (i + 2),
    sourceLineId: 'line-' + (i + 2), sourceQuantity: i ? 11 : 7, quantity: a.totalQuantity, priorDemandId: demandId,
    demandId, mode: 'supplement' as const,
  }))
  vi.mocked(readStockPreparationSelectedAppendReceipts).mockResolvedValue({ ok: true, receipts })
  vi.mocked(readStockPreparationSelectedHoldReceipts).mockResolvedValue(receipts.map((r, i) => ({
    ...binding, ...r, holdId: 'former-' + i, holdFingerprint: 'former-fp', priorRecordId: 'A', priorRecordVersion: 1,
  })))
  const state = { save: true, resolved: true, target: true, stored: [] as object[], inserts: [] as unknown[][], locks: [] as unknown[] }
  const query: MultitableRecordsQueryFn = async (sql, params = []) => {
    if (sql.includes('FROM integration_stock_prep_project_write_lock')) return { rows: [{}] }
    if (sql.includes('SELECT txid_current()')) return { rows: state.target ? [{ xid: '42', line: {
      [line('designUnit')]: 'unit', [line('totalQuantity')]: 8, [line('pathKey')]: 'path',
      [line('childDrawingNo')]: 'part', [line('childVersion')]: 'V1',
    } }] : [] }
    if (sql.includes('pg_advisory_xact_lock')) { state.locks.push(params[0]); return { rows: [] } }
    if (sql.includes('FROM meta_sheets')) return { rows: [{ deleted_at: null }] }
    if (sql.includes('FROM meta_fields')) return { rows: fields }
    if (sql.includes('ORDER BY id FOR UPDATE NOWAIT')) return { rows: records }
    if (sql.includes('INSERT INTO public.integration_stock_prep_selected_reduction_receipt')) {
      state.inserts.push(params)
      return { rows: state.save ? [{ operation_id: operationId }] : [] }
    }
    if (sql.includes('s.decision_version=a.decision_version+1')) return { rows: state.resolved ? [{}] : [] }
    if (sql.includes('FROM public.integration_stock_prep_selected_reduction_receipt')) return { rows: state.stored }
    throw new Error('Unexpected SQL')
  }
  vi.mocked(patchRecord).mockImplementation(async args => {
    const m = records.find(item => item.id === args.recordId)!
    return { sheetId, id: m.id, version: m.version + 1, data: { ...m.data, ...args.changes },
      locked: false, lockedBy: null, lockedAt: null }
  })
  const authorize = vi.fn(async () => true)
  const run = () => reduceStockPreparationSelectedWithin(query, input, authorize)
  return { run, input, query, state, authorize, allocations, facts, binding, fields, records, receipts, reader }
}

describe('selected reduction on a single guarded checkout', () => {
  it('rechecks every physical row, applies only the two quantity patches and retains the explicit zero', async () => {
    const { run, input, state, query, allocations, reader, authorize } = fixture()
    const promised = run()
    allocations[1].reduceBy = 2
    const receipt = await promised
    expect(receipt.allocations.map(a => [a.recordId, a.reduceBy, a.afterVersion, a.afterQuantity]))
      .toEqual([['A', 0, 2, 4], ['B', 1, 4, 2], ['C', 2, 2, 2]])
    expect(receipt).toMatchObject({ basis: 11, sourceQuantity: 8, requestedReduction: 3, operationId })
    expect(projectExecutionReader).toHaveBeenCalledWith(query, { ...scope, actorId: 'puller' }, 'lease')
    expect(reader).toHaveBeenCalledWith(expect.objectContaining({ lockForReview: true, records: expect.arrayContaining([
      { recordId: 'A', demandId, recordVersion: 2 },
    ]) }))
    expect(state.locks).toHaveLength(4)
    expect(patchRecord).toHaveBeenCalledTimes(2)
    for (const [recordId, expectedVersion] of [['B', 3], ['C', 1]]) {
      expect(patchRecord).toHaveBeenCalledWith({ query, sheetId, recordId, expectedVersion, changes: { [field('totalQuantity')]: 2 } })
    }
    expect(state.inserts).toHaveLength(1)
    expect(JSON.parse(String(state.inserts[0][27]))).toEqual(receipt.allocations)
    expect(JSON.parse(String(state.inserts[0][28]))).toHaveLength(2)
    expect(JSON.stringify(receipt)).not.toContain('determinationId')
    await verifySelectedReductionCommit(query, receipt, authorize)
    state.resolved = false
    await expect(verifySelectedReductionCommit(query, receipt, authorize)).rejects.toMatchObject(conflict)
    expect(input.writeFence.leaseId).toBe('lease')
  })

  it('retains a directly verified zero without requiring a department checkbox', async () => {
    const { run, records, allocations, facts, state } = fixture()
    records[0].data[field('procurementDone')] = false
    const proof = { determinationId: 'check-A', determinationVersion: 2, unexecutedQuantity: 0 }
    Object.assign(allocations[0], proof)
    facts.push({ ...facts[0], ...proof, recordId: 'A', recordVersion: 2, totalQuantity: 4, componentSpec: 'M1', state: 'completed' })
    const receipt = await run()
    expect(receipt.allocations[0]).toMatchObject({ reduceBy: 0, afterQuantity: 4, afterVersion: 2 })
    expect(patchRecord).toHaveBeenCalledTimes(2)
    expect(JSON.parse(String(state.inserts[0][28]))).toContainEqual({ recordId: 'A', ...proof })
  })

  it.each([['completed', 0], ['completed', 2], ['open', 0], ['unknown', 2]] as const)(
    'refuses to deduct from a %s determination of %s', async (status, quantity) => {
      const { run, allocations, facts, state } = fixture()
      facts[0].state = status
      facts[0].unexecutedQuantity = allocations[1].unexecutedQuantity = quantity
      await expect(run()).rejects.toMatchObject(conflict)
      expect(patchRecord).not.toHaveBeenCalled()
      expect(state.inserts).toHaveLength(0)
    })

  it.each(['missing zero', 'stale zero', 'locked', 'duplicate', 'missing sibling', 'wrong target', 'approval trace',
    'stale proof', 'over limit', 'retired', 'withdrawn', 'forged data', 'schema', 'generation', 'wrong quantity'])(
    'refuses %s before any record update', async reason => {
      const { run, input, allocations, records, facts, fields, receipts, state, binding } = fixture()
      if (reason === 'missing zero') allocations.shift()
      if (reason === 'stale zero') records[0].version++
      if (reason === 'locked') records[1].locked = true
      if (reason === 'duplicate') allocations[2].recordId = 'B'
      if (reason === 'missing sibling') receipts.pop()
      if (reason === 'wrong target') state.target = false
      if (reason === 'approval trace') records[1].data[field('issueConfirmDate')] = '2026-12-21'
      if (reason === 'stale proof') facts[0].determinationVersion++
      if (reason === 'over limit') facts[1].unexecutedQuantity = allocations[2].unexecutedQuantity = 1
      if (reason === 'retired') { allocations[1].reduceBy = 3; allocations[2].reduceBy = 0 }
      if (reason === 'withdrawn') facts.pop()
      if (reason === 'forged data') Object.assign(allocations[1], { patch: { notes: 'override' } })
      if (reason === 'schema') fields[1].type = 'string'
      if (reason === 'generation') binding.generationToken = 'changed'
      if (reason === 'wrong quantity') input.sourceQuantity++
      await expect(run()).rejects.toMatchObject(conflict)
      expect(patchRecord).not.toHaveBeenCalled()
      expect(state.inserts).toHaveLength(0)
    })

  it('enforces the exact persistence gate and rechecks current pull authority after the waits', async () => {
    const { run, authorize } = fixture()
    vi.stubEnv(persist, 'TRUE')
    await expect(run()).rejects.toMatchObject({ status: 403 })
    vi.stubEnv(persist, 'true')
    authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    await expect(run()).rejects.toMatchObject({ status: 403 })
    expect(patchRecord).not.toHaveBeenCalled()
  })

  it('propagates failure on the second patch and refuses a missing receipt after both patches', async () => {
    const { run, state } = fixture()
    vi.mocked(patchRecord).mockImplementationOnce(vi.mocked(patchRecord).getMockImplementation()!)
      .mockRejectedValueOnce(new Error('second patch'))
    await expect(run()).rejects.toThrow('second patch')
    expect(state.inserts).toHaveLength(0)
    state.save = false
    await expect(run()).rejects.toMatchObject(conflict)
    expect(state.inserts).toHaveLength(1)
  })

  it('requires a verified, scoped revision chain and validates the immutable allocation arithmetic again', async () => {
    const { run, state, query } = fixture()
    const receipt = await run()
    const read = () => readStockPreparationSelectedReductionReceipts(query, scope, operationId)
    state.stored = [{ ...receipt, verified: true }]
    await expect(read()).resolves.toEqual([receipt])
    for (const change of [{ verified: false }, { sheetId: 'other' }, { requestedReduction: 0 }, { operationId: 'not-the-request' }]) {
      state.stored = [{ ...receipt, verified: true, ...change }]
      await expect(read()).rejects.toMatchObject(conflict)
    }
    for (const bad of [{ afterVersion: 3 }, { afterQuantity: 0 }, { reduceBy: -1 }, { recordId: 'B' }]) {
      const copy = structuredClone(receipt)
      Object.assign(copy.allocations[0], bad)
      state.stored = [{ ...copy, verified: true }]
      await expect(read()).rejects.toMatchObject(conflict)
    }
  })
})

describe('verified reduction reads', () => {
  const committedAt = new Date('2026-12-21T05:00:00.123Z')
  const filter = { snapshotBatchId: 'batch-4', snapshotVersion: 4 }
  const personal = { ...scope, page: 0, mine: true, actorId: 'puller' } as const

  async function archive(count = 1) {
    const receipt = await fixture().run()
    vi.mocked(patchRecord).mockClear()
    const stored = Array.from({ length: count }, (_, i) => ({
      ...structuredClone(receipt), operationId: operationId.slice(0, -4) + i.toString(16).padStart(4, '0'),
      holdId: 'hold-' + i, sourceLineId: 'line-' + i, verified: true, committedAt,
    }))
    const state = { active: true, stored, error: undefined as Error | undefined }
    const query = vi.fn<Parameters<MultitableRecordsQueryFn>, ReturnType<MultitableRecordsQueryFn>>(async (sql, params = []) => {
      if (sql.includes('FOR SHARE OF t,r,l')) return { rows: state.active ? [{}] : [] }
      if (!sql.includes('jsonb_to_recordset')) throw new Error('Unexpected query')
      if (state.error) throw state.error
      const offset = Number(params[18] ?? 0)
      return { rows: state.stored.slice(offset, offset + Number(params[17] ?? state.stored.length)) }
    })
    const read = (page = 0) => readStockPreparationSelectedReductionHistory(query, { ...scope, page })
    const lookup = { ...scope, actorId: receipt.actorId, requestDigest: receipt.requestDigest, operationId: stored[0]?.operationId }
    return { state, stored, query, read, lookup }
  }

  it('limits revision reconstruction to the selected page and one lookahead, even with persistence disabled', async () => {
    const { query, read, stored } = await archive(21)
    vi.stubEnv(persist, 'false')
    const page = await read()
    expect(page.page).toEqual({ index: 0, next: 1 })
    expect(page.rows).toHaveLength(20)
    expect(page.rows[0]).toMatchObject({ operationId: stored[0].operationId, committedAt: committedAt.toISOString(),
      allocations: [{ reduceBy: 0 }, { reduceBy: 1 }, { reduceBy: 2 }] })
    expect(page.rows[0]).not.toHaveProperty('verified')
    const last = await read(1)
    expect(last.page).toEqual({ index: 1, next: null })
    expect(last.rows.map(r => r.operationId)).toEqual([stored[20].operationId])
    const [target, first, , second] = query.mock.calls
    expect(target[0]).toContain("h.resolution='selected_reduction_applied'")
    expect(target[1]).toEqual(['registration', 'tenant', 'P', sheetId, project, object, null, null, true])
    expect(first[0]).toMatch(/ORDER BY d.source_version DESC, d.operation_id LIMIT \$18 OFFSET \$19[\s\S]+jsonb_to_recordset/)
    expect(first[0]).toContain('h.resolved_by=a.actor_id')
    expect(first[0]).not.toContain("h.status='open'")
    expect(first[0]).toContain('count(*)=1 AND bool_and(line.data')
    expect(first[1]?.slice(-4)).toEqual([null, null, 21, 0])
    expect(second[1]?.slice(-4)).toEqual([null, null, 21, 20])
    expect(query).toHaveBeenCalledTimes(4)
    expect(patchRecord).not.toHaveBeenCalled()
  })

  it('filters the original actor and registration before pagination and verifies even the lookahead', async () => {
    const { stored, query } = await archive(21)
    vi.stubEnv(persist, 'false')
    const read = (page: number) => readStockPreparationSelectedReductionHistory(query, { ...personal, page })
    expect((await read(0)).page).toEqual({ index: 0, next: 1 })
    expect((await read(1)).rows.map(r => r.operationId)).toEqual([stored[20].operationId])
    const [, [sql, first], , [, next]] = query.mock.calls
    expect(sql).toMatch(/WHERE d\.registration_id=\$1 AND d\.actor_id=\$20[\s\S]+ORDER BY d\.source_version DESC, d\.operation_id LIMIT \$18 OFFSET \$19/)
    expect(first?.slice(0, 2)).toEqual([scope.registrationId, null])
    expect(first?.slice(-5)).toEqual([null, null, 21, 0, personal.actorId])
    expect(next?.slice(-5)).toEqual([null, null, 21, 20, personal.actorId])
    stored[20].actorId = 'other'
    await expect(read(0)).rejects.toMatchObject(conflict)
    expect(patchRecord).not.toHaveBeenCalled()
  })

  it('finds one personal operation without a request digest and returns an empty page only for an active target', async () => {
    const { stored: [row], query, state } = await archive()
    vi.stubEnv(persist, 'false')
    const read = () => readStockPreparationSelectedReductionHistory(query, { ...personal, operationId: row.operationId })
    await expect(read()).resolves.toMatchObject({
      page: { index: 0, next: null }, rows: [{ operationId: row.operationId, actorId: personal.actorId, committedAt: committedAt.toISOString() }],
    })
    const [sql, params] = query.mock.calls[1]
    expect(sql).toMatch(/d\.actor_id=\$20 AND \(\$2::uuid IS NULL OR d\.operation_id=\$2::uuid\)[\s\S]+LIMIT \$18 OFFSET \$19/)
    expect(params?.slice(0, 2)).toEqual([scope.registrationId, row.operationId])
    expect(params?.at(-1)).toBe(personal.actorId)
    expect(sql).toContain('h.resolved_by=a.actor_id')
    expect(sql).toContain('count(*)=1 AND bool_and(line.data')
    expect(sql).toContain('m.version >= x."afterVersion"')
    expect(sql).not.toContain("h.status='open'")
    state.stored = []
    await expect(read()).resolves.toEqual({ rows: [], page: { index: 0, next: null } })
    state.active = false
    await expect(read()).rejects.toMatchObject(conflict)
    expect(patchRecord).not.toHaveBeenCalled()
  })

  it.each([
    { mine: 'true' }, { mine: false }, { actorId: undefined }, { actorId: ' puller' }, { actorId: 'puller\0' },
    { ...filter }, { snapshotBatchId: 'batch-4' }, { snapshotVersion: 4 }, { operationId, mine: undefined },
    { operationId, page: 1 }, { operationId: '' }, { operationId: operationId.toUpperCase() }, { operationId: operationId + ' ' },
  ])('refuses an invalid personal selector %j before accessing any archive', async change => {
    const query = vi.fn()
    await expect(readStockPreparationSelectedReductionHistory(query, Object.assign({}, personal, change))).rejects.toMatchObject(conflict)
    expect(query).not.toHaveBeenCalled()
  })

  it.each(['actor', 'operation', 'registration', 'original', 'version', 'revision', 'duplicate'])(
    'revalidates the %s on personal operation lookup', async cause => {
      const { stored: [row], query, state } = await archive()
      const selector = { ...personal, operationId: row.operationId }
      if (cause === 'actor') row.actorId = 'other'
      if (cause === 'operation') row.operationId = operationId
      if (cause === 'registration') row.registrationId = 'other'
      if (cause === 'original') row.priorRecordId = 'missing'
      if (cause === 'version') row.allocations[0].afterVersion++
      if (cause === 'revision') row.verified = false
      if (cause === 'duplicate') state.stored.push(structuredClone(row))
      await expect(readStockPreparationSelectedReductionHistory(query, selector)).rejects.toMatchObject(conflict)
      expect(patchRecord).not.toHaveBeenCalled()
    })

  it('locks the target and the exact requested source before returning an empty page', async () => {
    const { query, state } = await archive(0)
    const read = () => readStockPreparationSelectedReductionHistory(query, { ...scope, page: 0, ...filter })
    await expect(read()).resolves.toEqual({ rows: [], page: { index: 0, next: null } })
    expect(query.mock.calls[0][1]?.slice(6)).toEqual(['batch-4', 4, true])
    expect(query.mock.calls[1][1]?.slice(-4)).toEqual(['batch-4', 4, 21, 0])
    state.active = false
    await expect(read()).rejects.toMatchObject(conflict)
    expect(query).toHaveBeenCalledTimes(3)
  })

  it.each([{ page: -1 }, { page: 1.5 }, { page: Number.MAX_SAFE_INTEGER }, { snapshotBatchId: 'batch-4' },
    { snapshotVersion: 4 }, { ...filter, snapshotVersion: 0 }, { ...filter, snapshotBatchId: ' batch-4' }, { sheetId: 'other' }])(
    'rejects an invalid history selector %j before querying', async change => {
      const query = vi.fn()
      await expect(readStockPreparationSelectedReductionHistory(query, { ...scope, page: 0, ...change })).rejects.toMatchObject(conflict)
      expect(query).not.toHaveBeenCalled()
    })

  it.each(['wrong batch', 'wrong version', 'missing original', 'second original', 'wrong tenant', 'missing revision',
    'duplicate hold', 'duplicate line', 'wrong order', 'wrong source order', 'bad timestamp', 'malformed amount', 'extra field'])(
    'rejects a partial page on %s', async cause => {
      const { stored: [first, bad], query, read } = await archive(2)
      if (cause === 'wrong batch') bad.sourceBatchId = 'other'
      if (cause === 'wrong version') bad.sourceVersion = 3
      if (cause === 'missing original') bad.priorRecordId = 'unknown'
      if (cause === 'second original') bad.allocations[1].idempotencyKey = 'unrelated'
      if (cause === 'wrong tenant') bad.tenantId = 'other'
      if (cause === 'missing revision') bad.verified = false
      if (cause === 'duplicate hold') bad.holdId = first.holdId
      if (cause === 'duplicate line') bad.sourceLineId = first.sourceLineId
      if (cause === 'wrong order') first.operationId = operationId
      if (cause === 'wrong source order') bad.sourceVersion = 5
      if (cause === 'bad timestamp') bad.committedAt = new Date(NaN)
      if (cause === 'malformed amount') bad.allocations[2].afterQuantity++
      if (cause === 'extra field') Object.assign(bad.allocations[1], { patch: 'untrusted' })
      const result = cause === 'wrong batch' || cause === 'wrong version'
        ? readStockPreparationSelectedReductionHistory(query, { ...scope, ...filter, page: 0 }) : read()
      await expect(result).rejects.toMatchObject(conflict)
    })

  it('treats malformed stored allocation values as conflicts and preserves unrelated database errors', async () => {
    const { read, state } = await archive()
    state.error = Object.assign(new Error('out of range'), { code: '22003' })
    await expect(read()).rejects.toMatchObject(conflict)
    state.error = new Error('connection closed')
    await expect(read()).rejects.toBe(state.error)
  })

  it('recovers only an exact same-actor submission and keeps the write verification shape unchanged', async () => {
    const { stored, query, lookup, state } = await archive()
    const find = (change = {}) => findStockPreparationSelectedReduction(query, { ...lookup, ...change })
    const { verified: _verified, committedAt: _committedAt, ...expected } = stored[0]
    await expect(find()).resolves.toEqual(expected)
    expect(query.mock.calls[0][1]?.slice(6)).toEqual([null, null, false])
    const [check, params] = query.mock.calls[1]
    expect(params?.[1]).toBe(expected.operationId)
    expect(params?.slice(-4)).toEqual([line('snapshotBatchId'), line('snapshotLineId'), line('designUnit'), line('totalQuantity')])
    expect(check).toContain('count(*)=1 AND bool_and(line.data')
    expect(check).toContain('m.version >= x."afterVersion"')
    state.stored = [{ ...stored[0], verified: false }]
    await expect(find()).rejects.toMatchObject(conflict)
    state.stored = stored
    for (const change of [{ actorId: 'other' }, { requestDigest: 'f'.repeat(64) }, { requestDigest: '' },
      { operationId }, { registrationId: 'other' }]) await expect(find(change)).rejects.toMatchObject(conflict)
    state.stored = []
    await expect(find()).resolves.toBeNull()
    state.active = false
    await expect(find()).rejects.toMatchObject(conflict)
    expect(patchRecord).not.toHaveBeenCalled()
  })
})
