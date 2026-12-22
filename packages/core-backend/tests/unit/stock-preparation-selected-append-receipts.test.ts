import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { getObjectFieldId, getObjectSheetId } from '../../src/multitable/provisioning'
import { readStockPreparationSelectedAppendReceipts as read } from '../../src/multitable/stock-preparation-selected-append-receipts'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const project = 'tenant:integration-core'
const objectId = 'plm_stock_preparation_sandbox_p_' + hash('tenant:P').slice(0, 24)
const sheetId = getObjectSheetId(project, objectId)
const field = (key: string) => getObjectFieldId(project, objectId, key)
const scope = { tenantId: 'tenant', projectNo: 'P', sheetId, registrationId: 'registration' }
const query = (...rows: unknown[]) => vi.fn(async () => ({ rows }))

function fixture(independent = false) {
  const line = independent ? 'another' : 'line'
  const suffix = hash(JSON.stringify(['tenant', 'P', sheetId, 'registration', 'batch', line]))
  const key = 'split:v1:' + suffix
  const operation = independent ? '1e0a0276-456c-42db-9524-c9ac24c79010' : 'd47bccca-54b3-4221-bf60-920237205e90'
  const material = {
    projectNo: 'P', componentSourceId: 'part', parentSourceId: 'root', componentCode: 'drawing', componentSpec: 'M2',
    sourceVersion: 'V1', path: '["root","part"]', depth: 1, lastPlmRefreshAt: '2026-12-19T06:30:00.000Z',
    lastPlmRefreshDecision: 'add', lastPlmConflictSummary: '', lastPlmRefreshRunId: operation, active: true,
    totalQuantity: independent ? 5 : 3, idempotencyKey: key, material: 'steel',
  }
  const snapshot = Object.fromEntries(Object.entries(material).map(([k, value]) => [field(k), value]))
  return {
    record_id: line, live_id: line, record_version: 1, current_version: 2, source_batch_id: 'batch', source_line_id: line,
    operation_id: operation, record_key: key, source_version: '2', source_quantity: '5', quantity: String(material.totalQuantity),
    prior_demand_id: 'demand', demand_id: independent ? 'demand:v1:' + suffix : 'demand',
    design_unit: 'piece', mode: independent ? 'independent' : 'supplement', snapshot,
    data: { ...snapshot, [field('notes')]: 'updated', [field('handoffStatus')]: 'completed' },
  }
}

describe('private selected append receipt evidence', () => {
  it('reads one complete registration and retains separate demand identities without inferring completion', async () => {
    const original = fixture(), separate = fixture(true)
    const run = query(original, separate)
    const result = await read(run, scope)
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith(expect.stringContaining("t.status = 'active'"),
      ['tenant', 'P', sheetId, 'registration', project, objectId, field('idempotencyKey')])
    expect(result).toEqual({ ok: true, receipts: [original, separate].map(row => ({
      ...scope, recordId: row.live_id, recordVersion: 1, currentVersion: 2, sourceVersion: 2, sourceBatchId: 'batch',
      sourceLineId: row.source_line_id, recordKey: row.record_key, quantity: Number(row.quantity), sourceQuantity: 5,
      operationId: row.operation_id, mode: row.mode, designUnit: 'piece', priorDemandId: 'demand', demandId: row.demand_id,
    })) })
  })

  it('distinguishes an empty registration from a missing, rebuilt or mismatched registration', async () => {
    expect(await read(query({ record_id: null, live_id: null }), scope)).toEqual({ ok: true, receipts: [] })
    expect(await read(query(), scope)).toEqual({ ok: false, code: 'TARGET_CHANGED' })
    const run = query(fixture())
    expect(await read(run, { ...scope, tenantId: 'foreign' })).toEqual({ ok: false, code: 'TARGET_CHANGED' })
    expect(run).not.toHaveBeenCalled()
  })

  it.each(['idempotencyKey', 'active', 'componentCode', 'componentSpec', 'material', 'path', 'projectNo', 'totalQuantity',
    'lastPlmRefreshRunId', 'designUnit'])('withholds the full result when %s drifts after a fill', async key => {
    const row = fixture()
    row.data[field(key)] = 'changed'
    expect(await read(query(fixture(true), row), scope)).toEqual({ ok: false, code: 'RECORD_CHANGED' })
  })

  it.each([{ current_version: 0 }, { current_version: '2' }, { record_version: 2 }, { snapshot: null }])(
    'refuses uncertain version evidence %j', async patch => {
      expect(await read(query({ ...fixture(), ...patch }), scope)).toEqual({ ok: false, code: 'VERSION_UNVERIFIED' })
    })

  it.each([{ demand_id: 'unrelated' }, { record_id: null }, { design_unit: ' ' }, { source_version: '09' },
    { source_line_id: 'different' }, { source_quantity: '3' }, { quantity: '9007199254740992' }])(
    'refuses an orphan or inconsistent receipt %j', async patch => {
      expect(await read(query({ ...fixture(), ...patch }), scope)).toEqual({ ok: false, code: 'RECEIPT_INVALID' })
    })

  it('rejects duplicate creation evidence and missing physical records', async () => {
    expect(await read(query(fixture(), fixture()), scope)).toEqual({ ok: false, code: 'RECEIPT_INVALID' })
    expect(await read(query({ ...fixture(), live_id: null }), scope)).toEqual({ ok: false, code: 'RECORD_CHANGED' })
  })
})
