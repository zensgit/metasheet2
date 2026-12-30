import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resolvePluginWriteFence } from '../../src/multitable/plugin-write-fence'
import { getObjectFieldId, getObjectSheetId } from '../../src/multitable/provisioning'
import { createRecord, type MultitableRecordsQueryFn } from '../../src/multitable/records'
import { appendStockPreparationSelectedWithin, type StockPreparationSelectedAppendInput } from '../../src/multitable/stock-preparation-selected-append'

vi.mock('../../src/multitable/records', () => ({ createRecord: vi.fn() }))

const project = 'tenant:integration-core'
const object = 'plm_stock_preparation_sandbox_p_' + createHash('sha256').update('tenant:P').digest('hex').slice(0, 24)
const sheetId = getObjectSheetId(project, object)
const id = (logical: string) => getObjectFieldId(project, object, logical)
const hash = (values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const order: string[] = []

function fence(sheet = sheetId, token = 'generation-1') {
  return resolvePluginWriteFence('plugin-integration-core', {
    lock: 'integration_stock_prep_project_write_lock', leaseId: 'lease', fencingEpoch: 4,
    scopeKey: 'spw2:' + hash(['stock-prep/sheet-write/v2', sheet]), generationToken: token,
  })!
}

function fixture(mode: 'supplement' | 'independent' = 'supplement', named = false) {
  const operationId = 'f8135771-e342-4109-a23e-fe7d87ad4865'
  const suffix = hash(['tenant', 'P', sheetId, 'registration', 'batch', 'line'])
  const recordKey = 'split:v1:' + suffix
  const quantity = mode === 'supplement' ? 3 : 5
  const path = ['assembly', 'part']
  const position = { projectNo: 'P', componentSourceId: 'part', parentSourceId: 'assembly' }
  const originalKey = JSON.stringify({ ...position, path, ...(named ? { relationshipConfigs: ['option-A'] } : {}) })
  const logical = {
    ...position, idempotencyKey: recordKey, path: JSON.stringify(path), depth: 1, componentCode: 'drawing',
    componentName: 'part-name', material: 'steel', componentSpec: 'M2', sourceVersion: 'v2',
    active: true, totalQuantity: quantity, lastPlmRefreshRunId: operationId, lastPlmRefreshAt: '2026-12-19T04:00:00.000Z',
    lastPlmRefreshDecision: 'add', lastPlmConflictSummary: '',
  }
  const fieldIdMap = Object.fromEntries(Object.keys(logical).map(key => [key, id(key)]))
  const data = Object.fromEntries(Object.entries(logical).map(([key, value]) => [id(key), value]))
  const stamps = { lastPlmRefreshRunId: 'original-run', lastPlmRefreshAt: '2026-12-09T04:00:00.000Z' }
  const check = { recordId: 'existing', recordVersion: 5, idempotencyKey: originalKey, totalQuantity: 2, componentSpec: 'M1',
    ...(named ? stamps : {}) }
  const input: StockPreparationSelectedAppendInput = {
    writeFence: fence(), registrationId: 'registration', operationId, tenantId: 'tenant', projectNo: 'P', sheetId,
    actorId: 'actor', sourceBatchId: 'batch', sourceLineId: 'line', sourceVersion: 3, mode, priorDemandId: 'demand',
    demandId: mode === 'supplement' ? 'demand' : 'demand:v1:' + suffix,
    recordKey, quantity, sourceQuantity: 5, designUnit: 'piece', checks: [check], fieldIdMap, data,
  }
  const original: Record<string, unknown> = {
    ...data, [id('totalQuantity')]: 2, [id('componentSpec')]: 'M1', [id('idempotencyKey')]: originalKey,
    [id('lastPlmRefreshRunId')]: stamps.lastPlmRefreshRunId, [id('lastPlmRefreshAt')]: stamps.lastPlmRefreshAt,
    [id('stockPreparationStatus')]: 'completed', [id('notes')]: 'retained',
  }
  const records = [{ id: check.recordId, version: 5, created_by: null as string | null, data: original }]
  const fields = Object.keys(logical).map(key => ({
    id: id(key), type: key === 'lastPlmRefreshDecision' ? 'select' : key === 'lastPlmRefreshAt' ? 'date' : typeof logical[key],
    property: { humanWriteLock: 'plm_system', stockPreparation: { ownership: 'plm_system', key: key === 'idempotencyKey' } },
  }))
  const state = { project, object, lease: true, xid: '7', isolation: 'read committed', live: true, registered: true, allowed: true,
    save: true, receipt: null as Record<string, unknown> | null }
  const members: Record<string, unknown>[] = []
  const reductions: Record<string, unknown>[] = []
  const query: MultitableRecordsQueryFn = async (sql, params = []) => {
    if (sql.includes('FROM integration_stock_prep_project_write_lock')) {
      order.push('fence')
      expect(sql).toContain('FOR SHARE')
      return { rows: state.lease ? [{}] : [] }
    }
    if (sql.includes('transaction_isolation')) return { rows: [{ xid: '7', isolation: state.isolation }] }
    if (sql.includes('FROM public.integration_stock_prep_selected_reduction_receipt')) return { rows: reductions }
    if (sql.includes('WITH target AS')) {
      order.push('members')
      expect(params.slice(0, 4)).toEqual(['tenant', 'P', sheetId, 'registration'])
      return { rows: members.length ? members : [state.receipt ?? { record_id: null, live_id: null }] }
    }
    if (sql.includes('FROM integration_stock_prep_project_target')) {
      order.push('registry')
      expect(params).toEqual(['tenant', 'P', 'registration', sheetId])
      expect(sql).toContain('FOR SHARE OF t, r')
      return { rows: state.registered ? [{ project_id: state.project, object_id: state.object, xid: state.xid }] : [] }
    }
    if (sql.includes('pg_advisory_xact_lock')) {
      order.push('sheet')
      expect(params).toEqual(['meta:auto-number:sheet:' + sheetId])
      return { rows: [] }
    }
    if (sql.includes('information_schema.columns') || sql.includes('recovery_writer_state')) return { rows: [] }
    if (sql.includes('FROM meta_sheets')) return { rows: [{ deleted_at: state.live ? null : 'gone' }] }
    if (sql.includes('FROM meta_fields')) {
      order.push('fields')
      expect(sql).toContain('FOR SHARE')
      return { rows: fields }
    }
    if (sql.includes('FROM public.integration_stock_prep_selected_append_receipt')) {
      order.push('replay')
      const row = state.receipt
      expect(sql).toContain('FOR SHARE')
      const relevant = row && row.registration_id === params[0] && (row.operation_id === params[1]
        || (row.source_batch_id === params[2] && row.source_line_id === params[3]))
      return { rows: relevant ? [row] : [] }
    }
    if (sql.includes('FROM meta_records')) {
      order.push('rows')
      expect(sql).toContain('ORDER BY id FOR UPDATE')
      expect(params).toEqual([sheetId, input.checks.map(item => item.recordId), id('idempotencyKey'),
        [input.recordKey, ...input.checks.map(item => item.idempotencyKey)]])
      return { rows: records }
    }
    if (sql.includes('INSERT INTO public.integration_stock_prep_selected_append_receipt')) {
      order.push('receipt')
      if (!state.save) return { rows: [] }
      const names = sql.split('(')[1].split(')')[0].split(',').map(name => name.trim())
      state.receipt = Object.fromEntries(names.map((name, index) => [name, params[index]]))
      return { rows: [{ record_id: state.receipt.record_id }] }
    }
    throw new Error('Unexpected SQL')
  }
  const authorize = vi.fn(async (tx: MultitableRecordsQueryFn, value: StockPreparationSelectedAppendInput) => {
    order.push('authority')
    expect(tx).toBe(query)
    expect(Object.isFrozen(value.data) && Object.isFrozen(value.checks)).toBe(true)
    return state.allowed
  })
  const run = () => appendStockPreparationSelectedWithin(query, input, authorize)
  return { input, state, members, reductions, check, records, original, data, fields, fieldIdMap, authorize, query, run }
}

beforeEach(() => {
  order.length = 0
  vi.mocked(createRecord).mockReset().mockImplementation(async ({ sheetId, data }) => {
    order.push('create')
    return { id: 'created', version: 1, sheetId, data }
  })
})

describe('host-private selected stock preparation append', () => {
  it.each(['supplement', 'independent'] as const)('locks then adds exactly one %s row and records its receipt', async mode => {
    const { run, original, input, state, query } = fixture(mode)
    const before = structuredClone(original)
    expect(await run()).toEqual({ operationId: input.operationId, recordKey: input.recordKey, recordId: 'created',
      recordVersion: 1, demandId: input.demandId, quantity: mode === 'supplement' ? 3 : 5, replayed: false })
    expect(order).toEqual(['fence', 'registry', 'sheet', 'authority', 'fields', 'replay', 'members', 'rows', 'create', 'receipt', 'authority'])
    expect(createRecord).toHaveBeenCalledWith({ sheetId, data: input.data, query })
    expect(state.receipt).toMatchObject({ registration_id: 'registration', operation_id: input.operationId,
      source_batch_id: 'batch', source_line_id: 'line', source_version: 3, record_key: input.recordKey,
      actor_id: 'actor', mode, quantity: input.quantity, source_quantity: 5, design_unit: 'piece',
      demand_id: input.demandId, prior_demand_id: 'demand', request_fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) })
    expect(original).toEqual(before)
  })

  it.each([true, false])('writes the verified unit only when the physical column exists (installed=%s)', async installed => {
    const { run, fieldIdMap, fields, input, data, state } = fixture()
    const unit = id('designUnit')
    fieldIdMap.designUnit = unit
    data[unit] = input.designUnit
    if (installed) fields.push({ ...fields[0], id: unit, type: 'string' })
    await run()
    const created = vi.mocked(createRecord).mock.calls[0][0].data
    expect(Object.hasOwn(created, unit)).toBe(installed)
    if (installed) expect(created[unit]).toBe(input.designUnit)
    expect(state.receipt?.design_unit).toBe(input.designUnit)
    delete fieldIdMap.designUnit
    delete data[unit]
    await expect(run()).resolves.toMatchObject({ replayed: true })
    expect(createRecord).toHaveBeenCalledTimes(1)
  })

  it('rechecks authority before replay, ignoring renewed lease and planning clock but binding actor, unit and payload', async () => {
    const { input, run, records, data, state } = fixture()
    const first = await run()
    records[0].version++
    input.writeFence = fence(sheetId, 'generation-2')
    data[id('lastPlmRefreshAt')] = '2026-12-19T05:00:00.000Z'
    expect(await run()).toEqual({ ...first, replayed: true })
    state.allowed = false
    await expect(run()).rejects.toMatchObject({ code: 'STOCK_PREP_SELECTED_APPEND_AUTHORITY_REVOKED' })
    state.allowed = true
    input.actorId = 'different'
    await expect(run()).rejects.toMatchObject({ code: 'STOCK_PREP_SELECTED_APPEND_CONFLICT' })
    input.actorId = 'actor'
    input.designUnit = 'other'
    await expect(run()).rejects.toMatchObject({ code: 'STOCK_PREP_SELECTED_APPEND_CONFLICT' })
    input.designUnit = 'piece'
    data[id('componentSpec')] = 'M3'
    await expect(run()).rejects.toMatchObject({ code: 'STOCK_PREP_SELECTED_APPEND_CONFLICT' })
    expect(createRecord).toHaveBeenCalledTimes(1)
  })

  it('refuses an unbranded, missing or cross-sheet lease before SQL and an expired holder before other locks', async () => {
    const { input, run, state } = fixture()
    for (const value of [undefined, { ...fence() }, fence('another-sheet')]) {
      input.writeFence = value!
      await expect(run()).rejects.toMatchObject({ code: 'PLUGIN_WRITE_FENCE_NOT_ALLOWED' })
    }
    expect(order).toEqual([])
    input.writeFence = fence()
    state.lease = false
    await expect(run()).rejects.toMatchObject({ code: 'PLUGIN_WRITE_FENCE_REJECTED' })
    expect(order).toEqual(['fence'])
  })

  it('validates the original named occurrence including the pinned run and timestamp', async () => {
    const { run, original, check } = fixture('supplement', true)
    original[id('lastPlmRefreshRunId')] = 'different'
    await expect(run()).rejects.toMatchObject({ code: 'STOCK_PREP_SELECTED_APPEND_RECORD_CHANGED' })
    original[id('lastPlmRefreshRunId')] = check.lastPlmRefreshRunId
    await expect(run()).resolves.toMatchObject({ replayed: false })
  })

  it('uses a private immutable snapshot across asynchronous lock waits', async () => {
    const { run, data, check, fieldIdMap } = fixture()
    const pending = run()
    data[id('totalQuantity')] = 999
    fieldIdMap.componentSpec = id('notes')
    check.recordVersion++
    await expect(pending).resolves.toMatchObject({ quantity: 3 })
    expect(vi.mocked(createRecord).mock.calls[0][0].data[id('totalQuantity')]).toBe(3)
  })

  const refusals: [string, string, (value: ReturnType<typeof fixture>) => void][] = [
    ['autocommit', 'TRANSACTION_REQUIRED', f => { f.state.xid = '8' }],
    ['a stale snapshot isolation', 'TRANSACTION_REQUIRED', f => { f.state.isolation = 'repeatable read' }],
    ['a replacement registration', 'TARGET_CHANGED', f => { f.state.registered = false }],
    ['a foreign tenant namespace', 'TARGET_CHANGED', f => { f.state.project = 'foreign:integration-core' }],
    ['a foreign tenant object', 'TARGET_CHANGED', f => { f.state.object = 'plm_stock_preparation_sandbox_p_' + 'b'.repeat(24) }],
    ['a soft-deleted sheet', 'SHEET_DELETED', f => { f.state.live = false }],
    ['a forbidden mode', 'INVALID', f => { Object.assign(f.input, { mode: 'reduce' }) }],
    ['arbitrary top-level changes', 'INVALID', f => { Object.assign(f.input, { patch: {} }) }],
    ['a forged key', 'INVALID', f => { f.input.recordKey = 'split:v1:' + 'b'.repeat(64) }],
    ['a partial key', 'INVALID', f => { f.check.idempotencyKey += '::duplicate' }],
    ['an altered BOM path', 'INVALID', f => { f.data[id('path')] = '["other","part"]' }],
    ['a nonpositive quantity', 'INVALID', f => { f.input.quantity = 0 }],
    ['unaccounted quantity', 'RECORD_CHANGED', f => { f.input.sourceQuantity++ }],
    ['a missing reference', 'INVALID', f => { f.input.checks = [] }],
    ['a duplicate reference', 'INVALID', f => { f.input.checks = [f.check, f.check] }],
    ['unapproved columns', 'INVALID', f => { f.data[id('notes')] = 'no' }],
    ['a mapped manual column', 'INVALID', f => { f.fieldIdMap.notes = id('notes'); f.data[id('notes')] = 'no' }],
    ['a unit different from the receipt', 'INVALID', f => {
      f.fieldIdMap.designUnit = id('designUnit')
      f.data[id('designUnit')] = 'other'
    }],
    ['a unit mapped to another column', 'SCHEMA_CHANGED', f => {
      f.fieldIdMap.designUnit = id('notes')
      f.data[id('notes')] = f.input.designUnit
    }],
    ['a retyped unit column', 'SCHEMA_CHANGED', f => {
      f.fieldIdMap.designUnit = id('designUnit')
      f.data[id('designUnit')] = f.input.designUnit
      f.fields.push({ ...f.fields[0], id: id('designUnit'), type: 'number' })
    }],
    ['physical aliasing', 'SCHEMA_CHANGED', f => {
      f.fieldIdMap.componentSpec = id('notes')
      f.data[id('notes')] = 'M2'
      delete f.data[id('componentSpec')]
    }],
    ['a link field retype', 'SCHEMA_CHANGED', f => { f.fields[0].type = 'link' }],
    ['a missing human lock', 'SCHEMA_CHANGED', f => { f.fields[0].property.humanWriteLock = '' }],
    ['a human-preserved field', 'SCHEMA_CHANGED', f => { f.fields[0].property.stockPreparation.ownership = 'human_preserved' }],
    ['a deleted original', 'RECORD_CHANGED', f => { f.records.length = 0 }],
    ['a conflicting row', 'RECORD_CHANGED', f => { f.records.push({ ...f.records[0], id: 'copy' }) }],
    ['a changed version', 'RECORD_CHANGED', f => { f.records[0].version++ }],
    ['a person-created row', 'RECORD_CHANGED', f => { f.records[0].created_by = 'person' }],
    ['ambiguous data', 'RECORD_CHANGED', f => { f.original.totalQuantity = 2 }],
    ...['idempotencyKey', 'projectNo', 'componentSpec', 'path', 'depth', 'totalQuantity', 'sourceVersion', 'componentName',
      'material', 'active', 'componentCode'].map((key): [string, string, (f: ReturnType<typeof fixture>) => void] =>
      ['a different ' + key, 'RECORD_CHANGED', f => { f.original[id(key)] = 'changed' }]),
  ]
  it.each(refusals)('refuses %s before create', async (_label, reason, mutate) => {
    const f = fixture()
    mutate(f)
    await expect(f.run()).rejects.toMatchObject({ code: reason === 'SHEET_DELETED' ? reason : 'STOCK_PREP_SELECTED_APPEND_' + reason })
    expect(createRecord).not.toHaveBeenCalled()
  })

  it.each([false, true])('rechecks the actor before returning a receipt (replay=%s)', async replay => {
    const { authorize, run } = fixture()
    if (replay) await run()
    authorize.mockClear().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    order.length = 0
    await expect(run()).rejects.toMatchObject({ code: 'STOCK_PREP_SELECTED_APPEND_AUTHORITY_REVOKED' })
    expect(authorize).toHaveBeenCalledTimes(2)
    expect(order.at(-1)).toBe(replay ? 'replay' : 'receipt')
    expect(createRecord).toHaveBeenCalledTimes(1)
  })

  it('refuses a different operation for a previously consumed source or supplemented demand', async () => {
    const { run, input, data, state } = fixture()
    await run()
    input.operationId = '17b5630c-45c2-482d-94c1-fdeefe364f17'
    data[id('lastPlmRefreshRunId')] = input.operationId
    await expect(run()).rejects.toMatchObject({ code: 'STOCK_PREP_SELECTED_APPEND_CONFLICT' })
    input.sourceBatchId = 'another-batch'
    input.recordKey = 'split:v1:' + hash(['tenant', 'P', sheetId, 'registration', input.sourceBatchId, 'line'])
    data[id('idempotencyKey')] = input.recordKey
    expect(state.receipt?.demand_id).toBe(input.demandId)
    await expect(run()).rejects.toMatchObject({ code: 'STOCK_PREP_SELECTED_APPEND_CONFLICT' })
    expect(createRecord).toHaveBeenCalledTimes(1)
  })

  function laterBatch(mode: 'independent' | 'supplement' = 'supplement', named = false) {
    const f = fixture('supplement', named)
    const { input, records, members, data, check } = f
    const splitKey = 'split:v1:' + hash(['tenant', 'P', sheetId, 'registration', 'previous', 'line'])
    const operation = 'a891cac5-9497-44bd-952c-a43fa757a226'
    const quantity = mode === 'independent' ? 5 : 3
    if (mode === 'independent') {
      input.demandId = input.priorDemandId = splitKey.replace('split:', 'demand:')
      records.length = 0
    }
    const split = { recordId: 'split', recordVersion: 2, idempotencyKey: splitKey, totalQuantity: quantity,
      componentSpec: 'M2', ...(named ? { lastPlmRefreshRunId: operation, lastPlmRefreshAt: '2026-12-19T03:00:00.000Z' } : {}) }
    const snapshot = { ...data, [id('idempotencyKey')]: splitKey, [id('totalQuantity')]: quantity,
      [id('lastPlmRefreshRunId')]: operation, [id('lastPlmRefreshAt')]: '2026-12-19T03:00:00.000Z' }
    const live = { ...snapshot, [id('notes')]: 'retained' }
    records.push({ id: 'split', version: 2, created_by: null, data: live })
    members.push({ operation_id: operation, source_batch_id: 'previous', source_line_id: 'line', source_version: 2,
      record_id: 'split', live_id: 'split', record_key: splitKey, record_version: 1, current_version: 2,
      prior_demand_id: 'demand', demand_id: input.demandId, design_unit: 'piece', mode, source_quantity: 5, quantity,
      data: live, snapshot })
    input.checks = mode === 'independent' ? [split] : [check, split]
    input.sourceQuantity = 6
    input.quantity = data[id('totalQuantity')] = 1
    return { ...f, split }
  }

  it.each(['supplement', 'independent'] as const)('adds only one after a prior %s and verifies the replay', async mode => {
    const { run, split, records } = laterBatch(mode)
    const before = structuredClone(records)
    const first = await run()
    expect(first).toMatchObject({ replayed: false, quantity: 1 })
    expect(await run()).toEqual({ ...first, replayed: true })
    expect(records).toEqual(before)
    split.recordVersion++
    await expect(run()).rejects.toMatchObject({ code: 'STOCK_PREP_SELECTED_APPEND_CONFLICT' })
    expect(createRecord).toHaveBeenCalledTimes(1)
  })

  function afterReduction() {
    const f = laterBatch()
    const { input, records, members, reductions, check, split } = f
    const allocations = [{ ...check, reduceBy: 0, afterQuantity: 2, afterVersion: 5 },
      { ...split, reduceBy: 1, afterQuantity: 2, afterVersion: 3 }]
    reductions.push({ verified: true, tenantId: 'tenant', projectNo: 'P', sheetId, registrationId: 'registration',
      operationId: '1346a925-7fb3-45bb-ab59-04864d84440e', holdId: 'held', holdFingerprint: 'hold', priorRecordId: 'existing',
      priorRecordVersion: 5, stateId: 'state', stateVersion: 7, decisionVersion: 1, generationToken: 'generation',
      sourceContentDigest: 'a'.repeat(32), sourceBatchId: 'reduction', sourceLineId: 'reduced', sourceVersion: 3,
      actorId: 'actor', requestDigest: 'c'.repeat(64), fingerprint: 'b'.repeat(64), planFingerprint: 'plan',
      holdSetFingerprint: 'set', demandId: 'demand', designUnit: 'piece', basis: 5, requestedReduction: 1,
      sourceQuantity: 4, allocations })
    input.sourceQuantity = 5
    input.sourceVersion = 4
    split.totalQuantity = 2
    records[1].data[id('totalQuantity')] = 2
    records[1].version = split.recordVersion = 3
    members[0].current_version = 3
    return { ...f, allocations }
  }

  it('counts a prior deduction once and appends the net increment without editing the creation receipt', async () => {
    const f = afterReduction()
    const before = structuredClone(f.members)
    const receipt = await f.run()
    expect(receipt).toMatchObject({ replayed: false, quantity: 1 })
    expect(await f.run()).toEqual({ ...receipt, replayed: true })
    expect(f.members).toEqual(before)
    expect(createRecord).toHaveBeenCalledTimes(1)
  })

  const broken: [string, (f: ReturnType<typeof afterReduction>) => void][] = [
    ['missing receipt', f => { f.reductions.length = 0 }],
    ['wrong source order', f => { f.reductions[0].sourceVersion = f.input.sourceVersion }],
    ['stale version', f => { f.members[0].current_version = 2 }],
    ['changed model', f => { f.allocations[1].componentSpec = 'wrong' }],
    ['unverified revision', f => { f.reductions[0].verified = false }],
    ['cross-demand receipt', f => { f.reductions[0].demandId = 'wrong' }],
    ['absent retained row', f => { f.allocations.shift() }],
    ['foreign split', f => { f.allocations[1].recordId = 'other' }],
    ['wrong creation amount', f => { f.members[0].quantity = 2 }],
  ]
  it.each(broken)('refuses the next supplement on a broken reduction chain: %s', async (_reason, mutate) => {
    const f = afterReduction()
    mutate(f)
    await expect(f.run()).rejects.toMatchObject({ status: 409 })
    expect(createRecord).not.toHaveBeenCalled()
  })

  it('validates split stamps at named positions', async () => {
    const { run, split } = laterBatch('supplement', true)
    split.lastPlmRefreshRunId = 'different'
    await expect(run()).rejects.toMatchObject({ status: 409 })
    expect(createRecord).not.toHaveBeenCalled()
  })

  const stale: [string, (f: ReturnType<typeof laterBatch>) => void][] = [
    ['omitted split with adjusted amount', f => {
      f.input.checks = [f.check]
      f.input.quantity = f.data[id('totalQuantity')] = 4
    }],
    ['same version', f => { f.input.sourceVersion = 2 }],
    ['older version', f => { f.input.sourceVersion = 1 }],
    ['another demand', f => { f.input.demandId = f.input.priorDemandId = 'other' }],
    ['changed unit', f => { f.input.designUnit = 'box' }],
    ['unreceipted split', f => { f.members.length = 0 }],
    ['different key', f => { f.split.idempotencyKey = 'split:v1:' + 'b'.repeat(64) }],
    ['different id', f => { f.split.recordId = 'foreign' }],
    ['old record version', f => { f.split.recordVersion = 1 }],
    ['missing creation revision', f => { f.members[0].snapshot = null }],
  ]
  it.each(stale)('refuses %s on repeat supplement', async (_label, change) => {
    const f = laterBatch()
    change(f)
    await expect(f.run()).rejects.toMatchObject({ status: 409 })
    expect(createRecord).not.toHaveBeenCalled()
  })

  it('replays reordered checks without substituting either original or ignoring stored receipt changes', async () => {
    const { run, input, state, check, records, original } = fixture()
    const second = { ...check, recordId: 'second', idempotencyKey: check.idempotencyKey + '::duplicate:sourceDetail:sha16:' + 'b'.repeat(16) }
    check.idempotencyKey += '::duplicate:sourceDetail:sha16:' + 'a'.repeat(16)
    original[id('idempotencyKey')] = check.idempotencyKey
    records.push({ ...records[0], id: second.recordId, data: { ...original, [id('idempotencyKey')]: second.idempotencyKey } })
    input.checks = [second, check]
    input.sourceQuantity = 7
    const first = await run()
    input.checks = [check, second]
    expect(await run()).toEqual({ ...first, replayed: true })
    state.receipt!.source_version = '4'
    await expect(run()).rejects.toMatchObject({ code: 'STOCK_PREP_SELECTED_APPEND_CONFLICT' })
    expect(createRecord).toHaveBeenCalledTimes(1)
  })

  it('supports a new independent requirement without existing records', async () => {
    const { records, run, input } = fixture('independent')
    records.length = 0
    input.checks = []
    await expect(run()).resolves.toMatchObject({ replayed: false, quantity: 5 })
  })

  it('propagates creation failure without attempting a receipt, and refuses a failed receipt', async () => {
    const { run, state } = fixture()
    vi.mocked(createRecord).mockRejectedValueOnce(new Error('synthetic create failure'))
    await expect(run()).rejects.toThrow('synthetic create failure')
    expect(order).not.toContain('receipt')
    state.save = false
    await expect(run()).rejects.toMatchObject({ code: 'STOCK_PREP_SELECTED_APPEND_RECEIPT_FAILED' })
  })
})
