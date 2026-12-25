import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'
import { canonicalSheetFenceKey, SheetWriterBlockedError } from '../../src/multitable/canonical-sheet-fence'
import { getObjectSheetId } from '../../src/multitable/provisioning'
import { resolvePluginWriteFence } from '../../src/multitable/plugin-write-fence'
import type { MultitableRecordsQueryFn } from '../../src/multitable/query-service'
import { appendStockPreparationSelectedWithin, type StockPreparationSelectedAppendInput } from '../../src/multitable/stock-preparation-selected-append'
import {
  linkStockPreparationSelectedHoldReceipt, readStockPreparationSelectedHoldReceipts,
} from '../../src/multitable/stock-preparation-selected-hold-receipts'
import {
  reduceStockPreparationSelectedWithin, verifySelectedReductionCommit, type StockPreparationSelectedReductionInput,
} from '../../src/multitable/stock-preparation-selected-reduction'
import type { StockPreparationSelectedReductionReceipt } from '../../src/multitable/stock-preparation-selected-reduction-receipts'
import { createIntegrationSelectedAppendContext, createIntegrationSelectedDispatchContext } from '../../src/services/integration-selected-append-context'
import type { DatabaseAPI, DatabaseTransaction } from '../../src/types/plugin'

vi.mock('../../src/multitable/stock-preparation-selected-reduction', () => ({
  reduceStockPreparationSelectedWithin: vi.fn(), verifySelectedReductionCommit: vi.fn(),
}))
vi.mock('../../src/multitable/stock-preparation-selected-append', () => ({ appendStockPreparationSelectedWithin: vi.fn() }))
vi.mock('../../src/multitable/stock-preparation-selected-hold-receipts', () => ({
  linkStockPreparationSelectedHoldReceipt: vi.fn(), readStockPreparationSelectedHoldReceipts: vi.fn(),
}))
const { createDb } = createRequire(__filename)('../../../../plugins/plugin-integration-core/lib/db.cjs')
const plugin = 'plugin-integration-core'
const sheetId = 'synthetic-sheet'
const writeFence = resolvePluginWriteFence(plugin, {
  lock: 'integration_stock_prep_project_write_lock',
  scopeKey: 'spw2:' + createHash('sha256').update(JSON.stringify(['stock-prep/sheet-write/v2', sheetId])).digest('hex'),
  leaseId: 'lease', generationToken: 'generation', fencingEpoch: 1,
})!
const input = { sheetId, writeFence } as StockPreparationSelectedAppendInput
const required = { code: 'STOCK_PREP_SELECTED_APPEND_TRANSACTION_REQUIRED' }

function fixture() {
  const connections: DatabaseTransaction[] = []
  const host: DatabaseAPI = {
    query: vi.fn(), model: vi.fn(),
    async transaction<T>(callback: (tx: DatabaseTransaction) => Promise<T>) {
      const tx = { query: vi.fn(async () => [{}]), commit: vi.fn(), rollback: vi.fn() }
      connections.push(tx)
      return callback(tx)
    },
  }
  const authorize = vi.fn(async () => true)
  const selected = createIntegrationSelectedAppendContext(plugin, host, authorize)
  const db = selected.bindStructuredDatabase(createDb({ database: selected.database }))
  return { selected, db, host, connections, authorize }
}

describe('integration selected append transaction scope', () => {
  it('binds the structured DB callback to the original query and host authority', async () => {
    const { selected, db, host, connections, authorize } = fixture()
    let captured!: MultitableRecordsQueryFn
    const replacement = vi.fn()
    vi.mocked(appendStockPreparationSelectedWithin).mockImplementationOnce(async (query, raw, verify) => {
      captured = query
      expect(raw).toBe(input)
      expect(verify).toBe(authorize)
      expect(await query('SELECT 1', [])).toEqual({ rows: [{}] })
      return { recordId: 'row', recordVersion: 1, quantity: 3, replayed: false, operationId: 'op', demandId: 'd', recordKey: 'k' }
    })
    await db.transaction(async (tx: object) => {
      expect(tx).not.toHaveProperty('query')
      expect(tx).not.toHaveProperty('append')
      const original = connections[0].query
      connections[0].query = replacement
      await selected.lockWriteLeaseWithin(tx, input)
      await expect(selected.append(tx, input)).resolves.toMatchObject({ quantity: 3 })
      expect(original).toHaveBeenCalledTimes(2)
    })
    expect(connections).toHaveLength(1)
    expect(host.query).not.toHaveBeenCalled()
    expect(replacement).not.toHaveBeenCalled()
    await expect(captured('SELECT 1')).rejects.toMatchObject(required)
  })

  it('rejects foreign plugins, unbound and copied handles, and another checkout', async () => {
    const { host, selected, db, connections, authorize } = fixture()
    expect(() => createIntegrationSelectedAppendContext('other', host, authorize)).toThrow('NOT_ALLOWED')
    await expect(selected.append({}, input)).rejects.toMatchObject(required)
    await db.transaction(async (outer: object) => {
      await expect(selected.append({ ...outer }, input)).rejects.toMatchObject(required)
      await db.transaction(async (inner: object) => {
        await expect(selected.append(outer, input)).rejects.toMatchObject(required)
        await selected.lockWriteLeaseWithin(inner, input)
      })
      await selected.lockWriteLeaseWithin(outer, input)
    })
    expect(connections).toHaveLength(2)
    for (const tx of connections) expect(tx.query).toHaveBeenCalledTimes(1)
  })

  it('expires detached callbacks even when another checkout remains live', async () => {
    const { db, selected, connections } = fixture()
    let release!: () => void
    const wait = new Promise<void>(resolve => { release = resolve })
    let detached!: Promise<void>
    await db.transaction(async (tx: object) => {
      detached = wait.then(() => selected.lockWriteLeaseWithin(tx, input))
    })
    await db.transaction(async () => {
      release()
      await expect(detached).rejects.toMatchObject(required)
    })
    for (const tx of connections) expect(tx.query).not.toHaveBeenCalled()
  })

  it('fails the owning transaction even when the caller swallows a lease refusal', async () => {
    const { db, selected, connections } = fixture()
    await expect(db.transaction(async (tx: object) => {
      await expect(selected.lockWriteLeaseWithin(tx, { ...input, sheetId: 'other' }))
        .rejects.toMatchObject({ code: 'PLUGIN_WRITE_FENCE_NOT_ALLOWED' })
    })).rejects.toMatchObject(required)
    expect(connections[0].query).not.toHaveBeenCalled()
  })
})

const binding = {
  tenantId: 'tenant', projectNo: 'P', sheetId, registrationId: 'registration', actorId: 'actor',
  snapshotBatchId: 'batch', snapshotVersion: 1, stateId: 'state', stateVersion: 2, decisionVersion: 0,
  generationToken: 'generation', sourceContentDigest: 'digest', planFingerprint: 'plan', holdSetFingerprint: 'set',
  selectedHoldIds: ['h'], deferredHoldIds: ['d'], holds: [
    { id: 'h', fingerprint: 'fp', recordId: 'old', recordVersion: 2 },
    { id: 'd', fingerprint: 'other', recordId: 'deferred', recordVersion: 3 },
  ],
}
const request = { ...input, sourceBatchId: 'batch', sourceVersion: 1, sourceLineId: 'line' }
const receipt = { recordId: 'row', recordVersion: 1, quantity: 3, replayed: false, operationId: 'op', demandId: 'd', recordKey: 'k' }
const link = {
  tenantId: 'tenant', projectNo: 'P', sheetId, registrationId: 'registration', sourceBatchId: 'batch', sourceVersion: 1,
  sourceLineId: 'line', operationId: 'op', recordId: 'row', recordVersion: 1, stateId: 'state', stateVersion: 2,
  decisionVersion: 0, generationToken: 'generation', sourceContentDigest: 'digest', planFingerprint: 'plan',
  holdSetFingerprint: 'set', holdId: 'h', holdFingerprint: 'fp', priorRecordId: 'old', priorRecordVersion: 2,
}
const conflict = { code: 'STOCK_PREP_SELECTED_HOLD_RECEIPT_CONFLICT' }

function linkedFixture() {
  vi.mocked(appendStockPreparationSelectedWithin).mockResolvedValueOnce(receipt)
  vi.mocked(linkStockPreparationSelectedHoldReceipt).mockResolvedValueOnce({ replayed: false })
  vi.mocked(readStockPreparationSelectedHoldReceipts).mockResolvedValueOnce([link])
  return fixture()
}

describe('selected append and durable hold proof', () => {
  it('verifies only the same checkout and re-reads the durable proof before resolution', async () => {
    const { db, selected, authorize } = linkedFixture()
    vi.mocked(readStockPreparationSelectedHoldReceipts).mockResolvedValueOnce([link])
    await db.transaction(async (tx: object) => {
      await selected.lockWriteLeaseWithin(tx, request)
      const result = await selected.appendAndLink(tx, request, binding)
      expect(result).toEqual({ ...receipt, link })
      await db.transaction(async (inner: object) => {
        await expect(selected.verifyLinkWithin(tx, binding, result)).rejects.toMatchObject(required)
        expect(inner).not.toBe(tx)
      })
      expect(await selected.verifyLinkWithin(tx, binding, result)).toEqual(link)
      expect(authorize).toHaveBeenCalledOnce()
    })
    await expect(db.transaction((tx: object) => selected.verifyLinkWithin(tx, binding, receipt))).rejects.toMatchObject(conflict)
  })

  it.each(['missing', 'moved', 'revoked', 'substituted'])('rejects %s proof or authority', async reason => {
    const { db, selected, authorize } = linkedFixture()
    await expect(db.transaction(async (tx: object) => {
      await selected.lockWriteLeaseWithin(tx, request)
      const result = await selected.appendAndLink(tx, request, binding)
      if (reason === 'revoked') authorize.mockResolvedValueOnce(false)
      if (reason !== 'substituted') vi.mocked(readStockPreparationSelectedHoldReceipts).mockResolvedValueOnce(
        reason === 'missing' ? [] : [{ ...link, stateVersion: reason === 'moved' ? 3 : 2 }],
      )
      return selected.verifyLinkWithin(tx, binding, reason === 'substituted' ? { ...result, recordId: 'fake' } : result)
    })).rejects.toMatchObject(reason === 'revoked' ? { status: 403 } : conflict)
  })
})


describe('selected reduction transaction scope', () => {
  const reduction: StockPreparationSelectedReductionInput = {
    writeFence, binding, operationId: 'synthetic-operation', sourceLineId: 'line', requestDigest: 'a'.repeat(64),
    fingerprint: 'b'.repeat(64), demandId: 'demand', sourceQuantity: 3, basis: 4, designUnit: 'unit',
    allocations: [{ recordId: 'old', recordVersion: 2, idempotencyKey: 'key', componentSpec: 'M', totalQuantity: 4, reduceBy: 1 }],
  }
  const proof = { operationId: 'synthetic-operation', allocations: [{ afterQuantity: 3 }] } as StockPreparationSelectedReductionReceipt
  const rejected = { code: 'STOCK_PREP_SELECTED_REDUCTION_CONFLICT' }

  it('uses one checkout until the hold resolution check and isolates the saved proof from caller mutation', async () => {
    const { selected, db, host, connections } = fixture()
    vi.mocked(reduceStockPreparationSelectedWithin).mockImplementationOnce(async (query, raw) => {
      expect(raw.writeFence).toBe(writeFence)
      await query('SELECT 1')
      return proof
    })
    vi.mocked(verifySelectedReductionCommit).mockImplementationOnce(async (query, receipt) => {
      expect(receipt.allocations[0].afterQuantity).toBe(3)
      await query('SELECT 2')
    })
    await db.transaction(async (tx: object) => {
      await selected.lockWriteLeaseWithin(tx, input)
      const result = await selected.reduceWithin(tx, reduction)
      expect(result).toEqual({ ...proof, replayed: false })
      result.allocations[0].afterQuantity = 0
    })
    expect(connections).toHaveLength(1)
    expect(connections[0].query).toHaveBeenCalledTimes(3)
    expect(host.query).not.toHaveBeenCalled()
  })

  it('rejects a missing, copied or reused lease and aborts even if a second write error is swallowed', async () => {
    const { selected, db } = fixture()
    await expect(selected.reduceWithin({}, reduction)).rejects.toMatchObject(required)
    await expect(db.transaction((tx: object) => selected.reduceWithin(tx, reduction))).rejects.toMatchObject(rejected)
    await expect(db.transaction(async (tx: object) => {
      await selected.lockWriteLeaseWithin(tx, input)
      await selected.reduceWithin(tx, { ...reduction, writeFence: { ...writeFence } })
    })).rejects.toMatchObject(rejected)
    vi.mocked(reduceStockPreparationSelectedWithin).mockResolvedValueOnce(proof)
    await expect(db.transaction(async (tx: object) => {
      await selected.lockWriteLeaseWithin(tx, input)
      await selected.reduceWithin(tx, reduction)
      await expect(selected.reduceWithin(tx, reduction)).rejects.toMatchObject(rejected)
    })).rejects.toMatchObject(required)
  })

  it('aborts a swallowed fence refusal without exposing host details or accepting lookalike errors', async () => {
    const { selected, db } = fixture()
    const blocked = new SheetWriterBlockedError(sheetId, 'applying', 'private state')
    vi.mocked(reduceStockPreparationSelectedWithin).mockRejectedValueOnce(blocked)
    await expect(db.transaction(async (tx: object) => {
      await selected.lockWriteLeaseWithin(tx, input)
      await expect(selected.reduceWithin(tx, reduction)).rejects.toMatchObject({
        status: 409, code: 'RECOVERY_IN_PROGRESS', details: { partial: false },
        message: expect.not.stringContaining('private state'),
      })
    })).rejects.toMatchObject(required)
    const unknown = Object.assign(new Error('other failure'), { name: blocked.name, code: blocked.code })
    vi.mocked(reduceStockPreparationSelectedWithin).mockRejectedValueOnce(unknown)
    await expect(db.transaction(async (tx: object) => {
      await selected.lockWriteLeaseWithin(tx, input)
      return selected.reduceWithin(tx, reduction)
    })).rejects.toBe(unknown)
  })

  it('does not let a caller commit a deduction when the final decision is missing', async () => {
    const { selected, db } = fixture()
    vi.mocked(reduceStockPreparationSelectedWithin).mockResolvedValueOnce(proof)
    vi.mocked(verifySelectedReductionCommit).mockRejectedValueOnce(new Error('decision not advanced'))
    await expect(db.transaction(async (tx: object) => {
      await selected.lockWriteLeaseWithin(tx, input)
      return selected.reduceWithin(tx, reduction)
    })).rejects.toThrow('decision not advanced')
  })
})

describe('private selected dispatch runtime', () => {
  function runtime(codes: string[], tenantMember = true) {
    const run = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM users WHERE id') && sql.includes('activation_status')) {
        return [{ id: binding.actorId, role: 'user', is_active: true, activation_status: 'activated' }]
      }
      if (sql.includes('FROM user_orgs')) {
        expect(params).toEqual([binding.actorId, binding.tenantId])
        return tenantMember ? [{}] : []
      }
      if (sql.includes('SELECT DISTINCT permission_code')) return codes.map(code => ({ code }))
      if (sql.includes('FROM user_namespace_admissions')) return [{ namespace: 'stock-prep', enabled: true }]
      if (sql.includes('SELECT ur.role_id')) return codes.map(permission_code => ({ role_id: 'puller', permission_code }))
      if (sql.includes('FOR SHARE')) return [{}]
      return []
    })
    const host: DatabaseAPI = {
      query: vi.fn(), model: vi.fn(),
      transaction: callback => callback({ query: run, commit: vi.fn(), rollback: vi.fn() }),
    }
    const { database, port } = createIntegrationSelectedDispatchContext(plugin, host)
    const db = port.bindStructuredDatabase(createDb({ database }))
    return { host, run, port, db }
  }

  it('admits the full pull tier on the original structured checkout and omits standalone writes', async () => {
    const { host, port, db } = runtime(['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'])
    expect(Object.keys(port).sort()).toEqual([
      'appendAndLink', 'bindStructuredDatabase', 'findReductionWithin', 'listProjectBatches', 'lockWriteLeaseWithin',
      'readBatchHistory', 'readProjectWithin', 'readReductionHistory', 'readScopes', 'reduceWithin', 'resolveWriteFence', 'runArchiveWithin', 'verifyLinkWithin',
    ])
    expect(() => port.resolveWriteFence(undefined)).toThrow('NOT_ALLOWED')
    const { pluginName: _pluginName, ...raw } = writeFence
    const resolved = port.resolveWriteFence(raw)
    vi.mocked(appendStockPreparationSelectedWithin).mockImplementationOnce(async (query, input, verify) => {
      expect(await verify(query, input)).toBe(true)
      return receipt
    })
    vi.mocked(linkStockPreparationSelectedHoldReceipt).mockResolvedValueOnce({ replayed: false })
    vi.mocked(readStockPreparationSelectedHoldReceipts).mockResolvedValueOnce([link])
    const value = { ...request, ...binding, writeFence: resolved }
    await db.transaction(async (tx: object) => {
      await port.lockWriteLeaseWithin(tx, value)
      await expect(port.appendAndLink(tx, value, binding)).resolves.toEqual({ ...receipt, link })
    })
    expect(host.query).not.toHaveBeenCalled()
  })

  it('requires a live checkout and rechecks pull membership after indexing the registered source', async () => {
    const codes = ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull']
    const { db, port, host, run } = runtime(codes)
    const objectId = 'plm_stock_preparation_sandbox_p_' + createHash('sha256').update('tenant:P').digest('hex').slice(0, 24)
    const scope = { ...binding, page: 0, sheetId: getObjectSheetId('tenant:integration-core', objectId) }
    await expect(port.listProjectBatches({}, scope)).rejects.toMatchObject(required)
    const list = () => db.transaction((tx: object) => port.listProjectBatches(tx, scope))
    await expect(list()).resolves.toEqual({ batches: [], page: { index: 0, next: null } })
    expect(run.mock.calls.filter(([sql]) => sql.includes('SELECT DISTINCT permission_code'))).toHaveLength(2)
    const execute = run.getMockImplementation()!
    run.mockImplementation(async (sql, params) => {
      if (sql.includes('FROM public.integration_stock_prep_selected_source')) codes.pop()
      return execute(sql, params)
    })
    await expect(list()).rejects.toMatchObject({ status: 403 })
    expect(host.query).not.toHaveBeenCalled()
  })

  it('reads one batch only on its live checkout and rechecks the effective pull tier', async () => {
    const codes = ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull']
    const { db, port, host, run } = runtime(codes)
    const objectId = 'plm_stock_preparation_sandbox_p_' + createHash('sha256').update('tenant:P').digest('hex').slice(0, 24)
    const scope = { ...binding, sheetId: getObjectSheetId('tenant:integration-core', objectId) }
    await expect(port.readBatchHistory({}, scope)).rejects.toMatchObject(required)
    await expect(db.transaction((tx: object) => port.readBatchHistory(tx, scope))).resolves.toEqual([])
    expect(run.mock.calls.filter(([sql]) => sql.includes('SELECT DISTINCT permission_code'))).toHaveLength(2)
    const execute = run.getMockImplementation()!
    run.mockImplementation(async (sql, params) => {
      if (sql.includes('FROM public.integration_stock_prep_selected_append_receipt')) codes.pop()
      return execute(sql, params)
    })
    await expect(db.transaction((tx: object) => port.readBatchHistory(tx, scope))).rejects.toMatchObject({ status: 403 })
    expect(host.query).not.toHaveBeenCalled()
  })

  it.each(['history', 'recovery', 'mine', 'operation'])('checks the exact checkout and pull access again after the %s read', async kind => {
    const codes = ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull']
    const { db, port, host, run } = runtime(codes)
    const objectId = 'plm_stock_preparation_sandbox_p_' + createHash('sha256').update('tenant:P').digest('hex').slice(0, 24)
    const scope = { ...binding, sheetId: getObjectSheetId('tenant:integration-core', objectId) }
    const operationId = 'bc088e10-4690-4e37-9042-296f90c042ee'
    const read = async (tx: object) => {
      if (kind === 'recovery') return port.findReductionWithin(tx, { ...scope, operationId, requestDigest: 'b'.repeat(64) })
      if (kind === 'history') return port.readReductionHistory(tx, { ...scope, page: 0 })
      const { tenantId, projectNo, sheetId, registrationId, actorId } = scope
      return port.readReductionHistory(tx, {
        tenantId, projectNo, sheetId, registrationId, actorId, page: 0, mine: true,
        ...(kind === 'operation' ? { operationId } : {}),
      })
    }
    await expect(read({})).rejects.toMatchObject(required)
    await expect(db.transaction(read)).resolves.toEqual(kind === 'recovery' ? null : { rows: [], page: { index: 0, next: null } })
    const params = run.mock.calls.find(([sql]) => sql.includes('jsonb_to_recordset'))?.[1]
    if (kind === 'mine' || kind === 'operation') {
      expect(params?.at(-1)).toBe(binding.actorId)
      expect(params?.[1]).toBe(kind === 'operation' ? operationId : null)
    } else {
      expect(params).not.toContain(binding.actorId)
    }
    expect(run.mock.calls.filter(([sql]) => sql.includes('SELECT DISTINCT permission_code'))).toHaveLength(2)
    const execute = run.getMockImplementation()!
    run.mockImplementation(async (sql, params) => {
      if (sql.includes('jsonb_to_recordset')) codes.pop()
      return execute(sql, params)
    })
    await expect(db.transaction(read)).rejects.toMatchObject({ status: 403 })
    const write = /\b(?:INSERT\s+INTO|UPDATE\s+[\w.]+\s+SET|DELETE\s+FROM|pg_advisory_xact_lock)\b/i
    expect(run.mock.calls.filter(([sql]) => write.test(sql))).toEqual([])
    expect(host.query).not.toHaveBeenCalled()
  })

  function projectScope() {
    const objectId = 'plm_stock_preparation_sandbox_p_' + createHash('sha256').update('tenant:P').digest('hex').slice(0, 24)
    return { ...binding, sheetId: getObjectSheetId('tenant:integration-core', objectId) }
  }

  it.each(['true', 'false'])('rejects a lease for another sheet before touching the fence or target (archive=%s)', async archive => {
    const { db, port, run } = runtime(['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'])
    const scope = projectScope()
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', archive)
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', 'true')
    try {
      await expect(db.transaction(async (tx: object) => {
        await port.lockWriteLeaseWithin(tx, input)
        return port.readProjectWithin(tx, scope, async () => 'unexpected')
      })).rejects.toMatchObject({ code: 'PLUGIN_WRITE_FENCE_NOT_ALLOWED' })
      expect(run.mock.calls.filter(([sql]) => /pg_advisory_xact_lock|FROM integration_stock_prep_project_target/.test(sql))).toEqual([])
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it.each([
    { archive: 'true', fence: 'true', leased: true, state: null, fenced: true },
    { archive: 'true', fence: 'true', leased: true, state: 'archiving', fenced: true },
    { archive: 'true', fence: 'true', leased: false, state: null, fenced: false },
    { archive: 'false', fence: 'true', leased: true, state: null, fenced: true },
    { archive: 'false', fence: 'true', leased: false, state: null, fenced: false },
    { archive: 'TRUE', fence: 'true', leased: true, state: null, fenced: true },
    { archive: 'false', fence: 'false', leased: true, state: null, fenced: false },
    { archive: 'true', fence: 'TRUE', leased: true, state: null, fenced: true },
    { archive: 'true', fence: ' true ', leased: true, state: null, fenced: true },
    { archive: 'true', fence: 'false', leased: true, state: null, fenced: false },
  ])('orders the sheet fence before the project row lock (archive=$archive fence=$fence leased=$leased state=$state)', async ({
    archive, fence, leased, state, fenced,
  }) => {
    const { db, port, run } = runtime(['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'])
    const scope = projectScope()
    const scopeKey = 'spw2:' + createHash('sha256').update(JSON.stringify(['stock-prep/sheet-write/v2', scope.sheetId])).digest('hex')
    const { pluginName: _pluginName, ...raw } = writeFence
    const lease = port.resolveWriteFence({ ...raw, scopeKey })
    const execute = run.getMockImplementation()!
    run.mockImplementation(async (sql, params) => {
      if (sql === 'SHOW transaction_isolation') return [{ transaction_isolation: 'read committed' }]
      if (sql === 'SELECT pg_current_xact_id()::text AS xid') return [{ xid: '42' }]
      if (sql.startsWith('SELECT recovery_writer_state')) return [{ recovery_writer_state: state }]
      return execute(sql, params)
    })
    const observe = vi.fn(async () => 'observed')
    vi.stubEnv('MULTITABLE_RECOVERY_ARCHIVE_ENABLED', archive)
    vi.stubEnv('MULTITABLE_ENABLE_WRITER_FENCE', fence)
    try {
      const result = db.transaction(async (tx: object) => {
        if (leased) await port.lockWriteLeaseWithin(tx, { sheetId: scope.sheetId, writeFence: lease })
        return port.readProjectWithin(tx, scope, observe)
      })
      if (state) {
        await expect(result).rejects.toMatchObject({
          status: 409, code: 'RECOVERY_IN_PROGRESS', details: { partial: false },
        })
        expect(observe).not.toHaveBeenCalled()
      } else {
        await expect(result).resolves.toBe('observed')
      }
      const locks = run.mock.calls.filter(([sql]) => /pg_advisory_xact_lock|SELECT recovery_writer_state|FOR SHARE OF t, r, s/.test(sql))
      expect(locks.map(([sql]) => sql.trim().split('\n')[0])).toEqual([
        ...(fenced ? ['SELECT pg_advisory_xact_lock(hashtext($1))'] : []),
        ...(fenced && archive === 'true' && fence === 'true' ? ['SELECT recovery_writer_state FROM public.meta_sheets WHERE id = $1'] : []),
        ...(state ? [] : ['SELECT 1 FROM integration_stock_prep_project_target t']),
      ])
      if (fenced) expect(locks[0][1]).toEqual([canonicalSheetFenceKey(scope.sheetId)])
      if (archive !== 'true' || fence !== 'true' || !fenced) {
        expect(run.mock.calls.filter(([sql]) => /transaction_isolation|pg_current_xact_id|information_schema|recovery_writer_state/.test(sql))).toEqual([])
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('offers a read-only project records capability that expires with the exact checkout', async () => {
    const { db, port, host, run } = runtime(['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'])
    const objectId = 'plm_stock_preparation_sandbox_p_' + createHash('sha256').update('tenant:P').digest('hex').slice(0, 24)
    const scope = { ...binding, sheetId: getObjectSheetId('tenant:integration-core', objectId) }
    let expired: (() => Promise<unknown>) | undefined
    await expect(db.transaction((tx: object) => port.readProjectWithin(tx, scope, async reader => {
      expect(Object.keys(reader)).toEqual(['queryRecords'])
      await expect(reader.queryRecords({ sheetId: 'other' })).rejects.toMatchObject({ status: 403 })
      expired = () => reader.queryRecords({ sheetId: scope.sheetId })
      return 'scoped-result'
    }))).resolves.toBe('scoped-result')
    await expect(expired?.()).rejects.toMatchObject({ status: 403 })
    const target = run.mock.calls.find(([sql]) => sql.includes('FROM integration_stock_prep_project_target'))
    expect(target?.[1]).toEqual(['tenant', 'P', binding.registrationId, scope.sheetId, 'tenant:integration-core', objectId])
    expect(host.query).not.toHaveBeenCalled()
  })

  it.each([
    { codes: ['stock-prep:pull'], member: true },
    { codes: ['stock-prep:admin'], member: false },
    { codes: ['integration:write'], member: true },
  ])('refuses receipt access before any project read for $codes, member=$member', async ({ codes, member }) => {
    const { db, port, host, run } = runtime(codes, member)
    await expect(db.transaction((tx: object) => port.readScopes(tx, binding))).rejects.toMatchObject({ status: 403 })
    await expect(db.transaction((tx: object) => port.readReductionHistory(tx, { ...binding, page: 0 })))
      .rejects.toMatchObject({ status: 403 })
    const { tenantId, projectNo, sheetId, registrationId, actorId } = binding
    await expect(db.transaction((tx: object) => port.readReductionHistory(tx, {
      tenantId, projectNo, sheetId, registrationId, actorId, page: 0, mine: true,
    }))).rejects.toMatchObject({ status: 403 })
    await expect(db.transaction((tx: object) => port.findReductionWithin(tx, { ...binding, operationId: 'op', requestDigest: 'bad' })))
      .rejects.toMatchObject({ status: 403 })
    await expect(db.transaction((tx: object) => port.readBatchHistory(tx, binding))).rejects.toMatchObject({ status: 403 })
    await expect(db.transaction((tx: object) => port.listProjectBatches(tx, { ...binding, page: 0 }))).rejects.toMatchObject({ status: 403 })
    expect(run.mock.calls.some(([sql]) => sql.includes('integration_stock_prep'))).toBe(false)
    expect(host.query).not.toHaveBeenCalled()
  })
})
