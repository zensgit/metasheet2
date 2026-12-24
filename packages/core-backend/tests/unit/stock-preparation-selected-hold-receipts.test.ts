import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import { getObjectFieldId } from '../../src/multitable/provisioning'
import { down, up } from '../../src/db/migrations/zzzz20261219072000_stock_prep_selected_hold_receipt'
import {
  linkStockPreparationSelectedHoldReceipt, readStockPreparationSelectedHoldReceipts,
  type StockPreparationSelectedHoldLinkInput,
} from '../../src/multitable/stock-preparation-selected-hold-receipts'

const scope = { tenantId: 'tenant', projectNo: 'project', sheetId: 'sheet', registrationId: 'registration' }
function input(): StockPreparationSelectedHoldLinkInput {
  const actorId = 'actor'
  const selected = { id: 'selected', fingerprint: 'fingerprint', recordId: 'old', recordVersion: 5 }
  const common = { operationId: '11111111-2222-3333-4444-555555555555', recordKey: 'split', demandId: 'demand', quantity: 3 }
  return {
    binding: { ...scope, actorId, snapshotBatchId: 'batch', snapshotVersion: 4, stateId: 'state', stateVersion: 3,
      decisionVersion: 0, generationToken: 'generation', sourceContentDigest: 'source', planFingerprint: 'plan',
      holdSetFingerprint: 'holdSet', selectedHoldIds: [selected.id], deferredHoldIds: ['other'],
      holds: [selected, { ...selected, id: 'other', fingerprint: 'other-fp', recordId: 'other-record' }] },
    append: { ...scope, ...common, actorId, sourceBatchId: 'batch', sourceVersion: 4, sourceLineId: 'line',
      mode: 'supplement', priorDemandId: 'demand', designUnit: 'pc', sourceQuantity: 5, fieldIdMap: {}, data: {},
      checks: [{ recordId: 'old', recordVersion: 5, idempotencyKey: 'old-key', componentSpec: 'M1', totalQuantity: 2 }] },
    receipt: { ...common, recordId: 'new', recordVersion: 1, replayed: false },
  }
}

describe('selected hold receipts', () => {
  it.each([{ tenantId: 'wrong' }, { projectNo: 'wrong' }, { sheetId: 'wrong' }, { registrationId: 'wrong' },
    { actorId: 'wrong' }, { actorId: '' }, { selectedHoldIds: [] }, { selectedHoldIds: ['unknown'] }, { snapshotVersion: 9 }, { snapshotBatchId: 'wrong' }, { selectedHoldIds: ['other'] },
    { deferredHoldIds: [] }, { selectedHoldIds: ['selected', 'other'] }, { stateVersion: 0 }, { decisionVersion: -1 },
  ])('rejects mismatched binding %j before SQL', async patch => {
    const data = input()
    Object.assign(data.binding, patch)
    const query = vi.fn()
    await expect(linkStockPreparationSelectedHoldReceipt(query, data)).rejects.toMatchObject({ status: 409 })
    expect(query).not.toHaveBeenCalled()
  })

  it.each([{ fingerprint: '' }, { recordId: '' }, { recordVersion: 0 }, { recordVersion: 1.5 }])(
    'rejects incomplete deferred proof %j before SQL', async patch => {
      const data = input()
      Object.assign(data.binding.holds[1], patch)
      const query = vi.fn()
      await expect(linkStockPreparationSelectedHoldReceipt(query, data)).rejects.toMatchObject({ status: 409 })
      expect(query).not.toHaveBeenCalled()
    },
  )

  it.each([false, true])('checks the full open partition for a last hold, replay=%s', async replayed => {
    const data = input()
    data.binding.holds = data.binding.holds.slice(0, 1)
    data.binding.deferredHoldIds = []
    data.receipt.replayed = replayed
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [{ replayed }] }))
    await expect(linkStockPreparationSelectedHoldReceipt(query, data)).resolves.toEqual({ replayed })
    const [sql, params] = query.mock.calls[0]
    expect(sql).toContain('jsonb_object_agg')
    expect(JSON.parse(String(params?.at(-1)))).toEqual({ selected: ['fingerprint', 'old', 5] })
    await expect(linkStockPreparationSelectedHoldReceipt(async () => ({ rows: [] }), data)).rejects.toMatchObject({ status: 409 })
  })

  it('rejects a changed original or creation version and an unrelated receipt', async () => {
    const query = vi.fn()
    for (const r of [{ recordId: 'old' }, { recordVersion: 2 }, { operationId: 'wrong' }, { quantity: 9 }]) {
      const data = input()
      Object.assign(data.receipt, r)
      await expect(linkStockPreparationSelectedHoldReceipt(query, data)).rejects.toMatchObject({ status: 409 })
    }
    const data = input()
    data.binding.holds[0].recordVersion++
    await expect(linkStockPreparationSelectedHoldReceipt(query, data)).rejects.toMatchObject({ status: 409 })
    expect(query).not.toHaveBeenCalled()
  })

  it('rejects a missing verification, missing insert result or ambiguous proof', async () => {
    for (const rows of [[], [{}], [{ replayed: true }, { replayed: false }]]) {
      await expect(linkStockPreparationSelectedHoldReceipt(async () => ({ rows }), input())).rejects.toMatchObject({ status: 409 })
    }
  })

  it.each([true, false])('uses the verified database result for replay=%s', async replayed => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [{ replayed }] }))
    await expect(linkStockPreparationSelectedHoldReceipt(query, input())).resolves.toEqual({ replayed })
    const [sql, params] = query.mock.calls[0]
    expect(sql).toContain('a.xmin = pg_current_xact_id()::xid')
    expect(sql).toContain('FROM verified WHERE fresh AND NOT EXISTS')
    expect(sql).not.toMatch(/UPDATE|DELETE|ON CONFLICT/i)
    expect(params).toContain('selected')
    expect(JSON.parse(String(params?.at(-1)))).toEqual({ selected: ['fingerprint', 'old', 5], other: ['other-fp', 'other-record', 5] })
  })

  it('scopes history to the append receipt without depending on the current hold status', async () => {
    const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [] }))
    await expect(readStockPreparationSelectedHoldReceipts(query, scope)).resolves.toEqual([])
    expect(query.mock.calls[0][1]).toEqual(['registration', 'tenant', 'project', 'sheet'])
    expect(query.mock.calls[0][0]).not.toContain('refresh_hold')
    await expect(readStockPreparationSelectedHoldReceipts(query, { ...scope, registrationId: '' })).rejects.toMatchObject({ status: 409 })
  })

  it('allows one hold per actual append, protects history on downgrade', async () => {
    const statements: string[] = []
    const db = new Kysely<unknown>({
      dialect: {
        createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
        createIntrospector: database => new PostgresIntrospector(database), createQueryCompiler: () => new PostgresQueryCompiler(),
      },
      log(event) { if (event.level === 'query') statements.push(event.query.sql.replace(/\s+/g, ' ')) },
    })
    try { await up(db); await down(db) } finally { await db.destroy() }
    expect(statements[0]).toContain('PRIMARY KEY (registration_id, hold_id)')
    expect(statements[0]).toContain('UNIQUE (registration_id, operation_id)')
    expect(statements[0]).toContain('REFERENCES public.integration_stock_prep_selected_append_receipt (registration_id, operation_id)')
    expect(statements[1]).toMatch(/ACCESS EXCLUSIVE MODE; IF EXISTS .* RAISE EXCEPTION .* DROP TABLE/)
  })
})

function alternate() {
  const data = input()
  const demand = 'demand:v1:' + 'a'.repeat(64)
  const split = 'split:v1:' + 'a'.repeat(64)
  const path = ['parent', 'child']
  const key = JSON.stringify({ projectNo: scope.projectNo, componentSourceId: 'child', parentSourceId: 'parent', path })
  const cells = { projectNo: scope.projectNo, componentSourceId: 'child', parentSourceId: 'parent', path: JSON.stringify(path),
    componentCode: 'P', componentSpec: 'M1', sourceVersion: 'V1', depth: 1, totalQuantity: 3, active: true, idempotencyKey: 'split' }
  data.append.fieldIdMap = Object.fromEntries(Object.keys(cells).map(k => [k, k]))
  data.append.data = cells
  data.append.priorDemandId = data.append.demandId = data.receipt.demandId = demand
  Object.assign(data.append.checks[0], { recordId: 'independent', idempotencyKey: split, recordVersion: 2 })
  const line = (qty: number) => Object.fromEntries(Object.entries({ pathKey: cells.path, designUnit: 'pc',
    childDrawingNo: 'P', childVersion: 'V1', spec: 'M1', totalQuantity: qty }).map(([k, v]) => [
    getObjectFieldId('tenant:integration-core', 'plm_stock_preparation_bom_snapshot_line', k), v,
  ]))
  const common = { source_binding: 'same-source', original: { ...cells, idempotencyKey: key } }
  const earlier = { ...common, line: line(2), operation_id: 'first', mode: 'independent', prior_demand_id: 'original',
    record_id: 'independent', live_version: 2, record_key: split, quantity: 2, source_quantity: 2, anchor_version: 4,
    prior_record_version: 4, archived_record_version: 4, archived_state_version: 2, archived_decision_version: 0,
    archived_generation_token: 'old-generation', link_state_version: 2, link_decision_version: 0,
    link_generation_token: 'old-generation', source_version: '3' }
  const current = { ...common, line: line(5), operation_id: data.append.operationId, mode: 'supplement', prior_demand_id: demand,
    quantity: 3, source_quantity: 5, source_version: '4', source_batch_id: 'batch', source_line_id: 'line',
    hold_id: 'selected', fingerprint: 'fingerprint', anchor_version: 5, source_content_digest: 'source',
    archived_record_version: 5, archived_state_version: 3, archived_decision_version: 0, archived_generation_token: 'generation' }
  const proof = [earlier, current]
  const query = vi.fn(async (sql: string, _params?: unknown[]) => ({
    rows: sql.includes('selected_source_member') ? proof : [{ replayed: false }],
  }))
  return { data, key, earlier, current, proof, query }
}

describe('linking a supplement compared against a distinct receipted group', () => {
  it('binds the actual original separately and consumes only the independent group quantity', async () => {
    const f = alternate()
    await expect(linkStockPreparationSelectedHoldReceipt(f.query, f.data)).resolves.toEqual({ replayed: false })
    const [[sql, params], [, linked]] = f.query.mock.calls
    expect(sql).toContain("h.resolution = 'selected_append_applied'")
    expect(sql).toContain('l.source_content_digest = s.source_content_digest')
    expect(sql).toContain("'id', h.id, 'fingerprint', h.fingerprint, 'recordId', $7::text, 'key', $10::text)")
    expect(sql).toContain('FOR SHARE OF a, s, sm, h, m, line, split')
    expect(params?.slice(6, 10)).toEqual(['old', 5, 'state', f.key])
    expect(linked?.[28]).toBe(f.key)
  })

  it('validates re-observed versions using the state of the current or historical decision', async () => {
    const f = alternate()
    f.data.binding.stateVersion = 8
    f.data.binding.decisionVersion = 3
    f.current.archived_record_version = 4
    f.current.archived_state_version = 6
    f.current.archived_decision_version = 2
    f.earlier.archived_record_version = 3
    f.earlier.link_state_version = 4
    f.earlier.link_decision_version = 1
    await expect(linkStockPreparationSelectedHoldReceipt(f.query, f.data)).resolves.toEqual({ replayed: false })
  })

  it('refuses a lost anchor, reversed version or an advance unsupported at the time of that decision', async () => {
    for (const mutate of [
      (f: ReturnType<typeof alternate>) => { Reflect.deleteProperty(f.current, 'archived_record_version') },
      (f: ReturnType<typeof alternate>) => { f.current.archived_record_version = 6 },
      (f: ReturnType<typeof alternate>) => { f.current.archived_record_version = 4 },
      (f: ReturnType<typeof alternate>) => {
        f.current.archived_record_version = 4
        f.current.archived_state_version = 2
        f.data.binding.decisionVersion = 1
      },
      (f: ReturnType<typeof alternate>) => {
        f.current.archived_record_version = 4
        f.current.archived_state_version = 2
        f.current.archived_generation_token = 'other-generation'
      },
      (f: ReturnType<typeof alternate>) => {
        f.earlier.archived_record_version = 3
        f.earlier.link_state_version = 3
        f.earlier.link_decision_version = 1
        f.data.binding.stateVersion = 9
      },
    ]) {
      const f = alternate()
      mutate(f)
      await expect(linkStockPreparationSelectedHoldReceipt(f.query, f.data)).rejects.toMatchObject({ status: 409 })
      expect(f.query.mock.calls.every(([sql]) => !sql.includes('INSERT INTO'))).toBe(true)
    }
  })

  it('refuses unreceipted replacement, wrong scope, wrong versions, incomplete or ambiguous groups', async () => {
    for (const mutate of [
      (f: ReturnType<typeof alternate>) => { f.proof.shift() },
      (f: ReturnType<typeof alternate>) => { f.proof.push(f.current) },
      (f: ReturnType<typeof alternate>) => { f.earlier.live_version++ },
      (f: ReturnType<typeof alternate>) => { f.data.append.checks[0].componentSpec = 'changed' },
      (f: ReturnType<typeof alternate>) => { f.earlier.mode = 'supplement' },
      (f: ReturnType<typeof alternate>) => { f.earlier.source_binding = 'other' },
      (f: ReturnType<typeof alternate>) => { f.earlier.prior_record_version++ },
      (f: ReturnType<typeof alternate>) => { f.earlier.line = {} },
      (f: ReturnType<typeof alternate>) => {
        const material = getObjectFieldId('tenant:integration-core', 'plm_stock_preparation_bom_snapshot_line', 'material')
        f.earlier.line[material] = 'different'
      },
      (f: ReturnType<typeof alternate>) => { f.current.original.idempotencyKey = 'other' },
      (f: ReturnType<typeof alternate>) => { f.current.source_content_digest = 'other' },
      (f: ReturnType<typeof alternate>) => { f.current.source_line_id = 'different' },
      (f: ReturnType<typeof alternate>) => { f.current.source_quantity++ },
      (f: ReturnType<typeof alternate>) => { f.data.append.checks[0].idempotencyKey = 'other' },
    ]) {
      const f = alternate()
      mutate(f)
      await expect(linkStockPreparationSelectedHoldReceipt(f.query, f.data)).rejects.toMatchObject({ status: 409 })
      expect(f.query.mock.calls.every(([sql]) => !sql.includes('INSERT INTO'))).toBe(true)
    }
  })
})
