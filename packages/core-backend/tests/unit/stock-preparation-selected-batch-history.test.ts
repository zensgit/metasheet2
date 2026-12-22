import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { getObjectSheetId } from '../../src/multitable/provisioning'
import { listStockPreparationProjectBatches as list, readStockPreparationSelectedBatchHistory as read } from '../../src/multitable/stock-preparation-selected-batch-history'

const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const project = 'tenant:integration-core'
const objectId = 'plm_stock_preparation_sandbox_p_' + digest('tenant:P').slice(0, 24)
const sheetId = getObjectSheetId(project, objectId)
const scope = { tenantId: 'tenant', projectNo: 'P', sheetId, registrationId: 'reg', snapshotBatchId: 'batch', snapshotVersion: 2 }
const failed = { code: 'STOCK_PREP_SELECTED_BATCH_HISTORY_CONFLICT', status: 409 }

function fixture(id = 'one') {
  return {
    operation_id: 'op-' + id, source_line_id: id, design_unit: 'piece', source_quantity: 5, quantity: 3, mode: 'supplement',
    record_id: 'row-' + id, record_version: 1, hold_id: 'hold-' + id, matches: true,
    record_key: 'split:v1:' + digest(JSON.stringify(['tenant', 'P', sheetId, 'reg', 'batch', id])),
    committed_at: new Date('2026-12-19T07:00:00.000Z'), actor_id: 'private',
  }
}

function reader(rows: unknown[], targets: unknown[] = [{}]) {
  return vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows })).mockResolvedValueOnce({ rows: targets })
}

describe('registered intake index', () => {
  const input = { ...scope, page: 1 }
  const row = (v: number) => ({ source_batch_id: 'batch-' + v, source_version: String(v), payload: 'private' })

  it('selects two columns on the exact registration with one lookahead and a stable descending order', async () => {
    const query = reader(Array.from({ length: 21 }, (_, i) => row(55 - i)))
    const page = await list(query, input)
    expect(page).toEqual({
      batches: Array.from({ length: 20 }, (_, i) => ({ snapshotBatchId: 'batch-' + (55 - i), snapshotVersion: 55 - i })),
      page: { index: 1, next: 2 },
    })
    expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining('FOR SHARE OF t, r, s'),
      ['tenant', 'P', 'reg', sheetId, project, objectId])
    const [sql, params] = query.mock.calls[1]
    expect(sql).toContain('SELECT source_batch_id, source_version')
    expect(sql).toContain('FROM public.integration_stock_prep_selected_source')
    expect(sql).toContain('WHERE tenant_id = $1 AND project_no = $2 AND registration_id = $3 AND sheet_id = $4')
    expect(sql).toContain('ORDER BY source_version DESC LIMIT $5 OFFSET $6')
    expect(sql).not.toMatch(/payload|\*|INSERT|UPDATE|DELETE|meta_records/i)
    expect(params).toEqual(['tenant', 'P', 'reg', sheetId, 21, 20])
  })

  it('accepts empty and terminal pages with gaps, including bigint and numeric source versions', async () => {
    expect(await list(reader([]), { ...scope, page: 0 })).toEqual({ batches: [], page: { index: 0, next: null } })
    expect(await list(reader([row(12), { ...row(2), source_version: 2 }]), input)).toEqual({
      batches: [{ snapshotBatchId: 'batch-12', snapshotVersion: 12 }, { snapshotBatchId: 'batch-2', snapshotVersion: 2 }],
      page: { index: 1, next: null },
    })
    const last = await list(reader(Array.from({ length: 20 }, (_, i) => row(20 - i))), input)
    expect(last.page.next).toBeNull()
    expect(last.batches).toHaveLength(20)
  })

  it('refuses a missing, ambiguous or wrong target and an unsafe offset before reading receipts', async () => {
    for (const targets of [[], [{}, {}]]) {
      const query = reader([row(2)], targets)
      await expect(list(query, input)).rejects.toMatchObject(failed)
      expect(query).toHaveBeenCalledTimes(1)
    }
    for (const patch of [{ page: -1 }, { page: 1.5 }, { page: Number.MAX_SAFE_INTEGER }, { registrationId: '' },
      { sheetId: 'other' }, { tenantId: 'other' }, { projectNo: 'another' }]) {
      const query = reader([row(2)])
      await expect(list(query, { ...input, ...patch })).rejects.toMatchObject(failed)
      expect(query).not.toHaveBeenCalled()
    }
  })

  it('rejects malformed, duplicated, unordered and overlong results including the lookahead', async () => {
    for (const bad of [null, row(0), row(3), row(4), row(Number.MAX_SAFE_INTEGER + 1),
      { ...row(1), source_version: '02' }, { ...row(1), source_batch_id: ' ' }, { ...row(1), source_batch_id: 'batch-3' }]) {
      await expect(list(reader([row(3), bad]), input)).rejects.toMatchObject(failed)
    }
    const full = Array.from({ length: 20 }, (_, i) => row(22 - i))
    await expect(list(reader([...full, row(3)]), input)).rejects.toMatchObject(failed)
    await expect(list(reader([...full, row(2), row(1)]), input)).rejects.toMatchObject(failed)
  })
})

describe('selected physical batch history', () => {
  it('locks the live registration and projects only linked historical dispatch fields', async () => {
    const query = reader([fixture(), { ...fixture('two'), mode: 'independent', quantity: 5 }])
    expect(await read(query, scope)).toEqual(['one', 'two'].map(id => ({
      operationId: 'op-' + id, sourceBatchId: 'batch', sourceVersion: 2, sourceLineId: id,
      designUnit: 'piece', sourceQuantity: 5, quantity: id === 'one' ? 3 : 5,
      mode: id === 'one' ? 'supplement' : 'independent', recordId: 'row-' + id, recordVersion: 1,
      committedAt: '2026-12-19T07:00:00.000Z',
    })))
    expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining('FOR SHARE OF t, r, s'),
      ['tenant', 'P', 'reg', sheetId, project, objectId])
    const [sql, params] = query.mock.calls[1]
    expect(params).toEqual(['reg', 'batch', 'tenant', 'P', sheetId, 2])
    expect(sql).toContain('LEFT JOIN public.integration_stock_prep_selected_hold_receipt l USING (registration_id, operation_id)')
    expect(sql).toContain('a.registration_id = $1 AND a.source_batch_id = $2')
    expect(sql).toContain('a.source_version = $6')
    expect(sql).not.toMatch(/actor_id|meta_records|UPDATE|INSERT|DELETE/i)
  })

  it('reports the immutable origin when a supplement targets an independent demand', async () => {
    const row = { ...fixture(), independent_basis: true, comparison_basis_version: 1 }
    expect(await read(reader([row]), scope)).toMatchObject([{ comparisonBasisBatchVersion: 1 }])
    await expect(read(reader([{ ...row, comparison_basis_version: null }]), scope)).rejects.toMatchObject(failed)
    await expect(read(reader([{ ...row, comparison_basis_version: 2 }]), scope)).rejects.toMatchObject(failed)
  })

  it('reports the archived model change only for a supplement to the original basis', async () => {
    const row = { ...fixture(), model_change: { before: 'M1', after: 'M2' } }
    expect(await read(reader([row]), scope)).toMatchObject([{ modelChange: { priorModel: 'M1', receivedModel: 'M2' } }])
    const alternative = await read(reader([{ ...row, independent_basis: true, comparison_basis_version: 1 }]), scope)
    expect(alternative[0].modelChange).toBeUndefined()
    const independent = await read(reader([{ ...row, mode: 'independent', quantity: 5 }]), scope)
    expect(independent[0].modelChange).toBeUndefined()
    const unsafe = await read(reader([{ ...row, model_change: { before: 'M1', after: ' M2 ' } }]), scope)
    expect(unsafe[0].modelChange).toBeUndefined()
  })

  it('distinguishes no dispatch from a missing or rebuilt registration', async () => {
    expect(await read(reader([]), scope)).toEqual([])
    const missing = reader([], [])
    await expect(read(missing, scope)).rejects.toMatchObject(failed)
    expect(missing).toHaveBeenCalledTimes(1)
    await expect(read(reader([], [{}, {}]), scope)).rejects.toMatchObject(failed)
  })

  it.each([{ tenantId: 'other' }, { snapshotVersion: 0 }, { snapshotBatchId: ' ' }, { sheetId: 'other' }])(
    'refuses an invalid batch scope %j before querying', async patch => {
      const query = reader([])
      await expect(read(query, { ...scope, ...patch })).rejects.toMatchObject(failed)
      expect(query).not.toHaveBeenCalled()
    },
  )

  it.each([
    { matches: false }, { design_unit: ' ' }, { hold_id: null }, { quantity: 5 }, { quantity: 0 }, { mode: 'independent' },
    { committed_at: null }, { record_version: 2 }, { record_key: 'wrong' }, { operation_id: 'op-one' },
    { record_id: 'row-one' }, { hold_id: 'hold-one' }, { source_line_id: 'one', record_key: fixture().record_key },
  ])('refuses the whole batch on incomplete, wrong-version or duplicated evidence %j', async patch => {
    await expect(read(reader([fixture(), { ...fixture('two'), ...patch }]), scope)).rejects.toMatchObject(failed)
  })
})
