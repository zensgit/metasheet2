import { describe, expect, it, vi } from 'vitest'
import { batchResultChanges, prepareBatchResultReceipt, resultSaveSchema } from '../../src/multitable/batch-result-receipts'
import { batchResultsComplete, completedBatchResults, personalBatchResults } from '../../src/multitable/batch-results'

const step = { operationId: '20000000-0000-4000-8000-000000000001', nodeKey: 'check', entryEpoch: 4 }
const previous = '20000000-0000-4000-8000-000000000002'
const row = { id: 'one', version: 2, data: {} }
const group = {
  id: 'group', sheet_id: 'sheet', records: [{ id: 'two' }, { id: 'one' }], result_fields: [],
  handler_results: { definitionId: 'definition', byNode: { check: [
    { id: 'qty', type: 'number', required: true },
    { id: 'memo', type: 'string', required: false },
    { id: 'old', type: 'boolean', required: false },
  ] } },
}
const readable = [{ id: 'qty', type: 'number' }, { id: 'old', type: 'string' }, { id: 'sibling', type: 'string' }]
const receipts = [
  { record_id: 'one', operation_id: previous, request: { data: { qty: 0, memo: 'hidden', old: true, sibling: 'wrong node' } } },
  { record_id: 'two', operation_id: step.operationId, request: { skip: true, data: {} } },
  { record_id: 'outside', operation_id: previous, request: { data: { qty: 10 } } },
]

describe('independent batch inputs', () => {
  it('keeps the mode and actor server-owned and accepts only explicit skips and UUID predecessors', () => {
    const parse = (changes: object) => resultSaveSchema.safeParse({ ...step, rows: [{ ...row, ...changes }] }).success
    expect(parse({ skip: true, previousOperationId: previous })).toBe(true)
    expect(parse({ skip: true, data: JSON.parse('{"__proto__": {"qty": 42}}') })).toBe(false)
    for (const input of [{ skip: false }, { skip: 1 }, { previousOperationId: 'x' }, { actorId: 'other' }, { independent: true }]) {
      expect(parse(input)).toBe(false)
    }
  })

  it('requires an empty payload for skips and rejects foreign fields, stale metadata on shared nodes and invalid values', () => {
    const fields = group.handler_results.byNode.check
    const check = (data: Record<string, unknown>, extra = {}, independent = true) =>
      batchResultChanges({ ...row, data, ...extra }, fields, independent, new Map())
    const valid = { qty: 0, memo: '', old: false }
    expect(check(valid).get(row.id)).toHaveLength(3)
    expect(check({}, { skip: true }).get(row.id)).toEqual([])
    expect(batchResultChanges(row, [], true, new Map()).get(row.id)).toEqual([])
    expect(() => check(valid, { skip: true })).toThrowError(expect.objectContaining({ code: 'BATCH_RESULT_SCOPE' }))
    expect(() => check({}, { skip: true }, false)).toThrowError(expect.objectContaining({ code: 'BATCH_RESULT_SCOPE' }))
    expect(() => check(valid, { previousOperationId: previous }, false)).toThrowError(expect.objectContaining({ code: 'BATCH_RESULT_SCOPE' }))
    expect(() => check({ ...valid, surprise: true })).toThrowError(expect.objectContaining({ code: 'BATCH_RESULT_SCOPE' }))
    expect(() => check({ ...valid, qty: null })).toThrowError(expect.objectContaining({ code: 'BATCH_RESULT_REQUIRED' }))
    expect(() => check({ ...valid, qty: '3' })).toThrowError(expect.objectContaining({ code: 'BATCH_RESULT_TYPE' }))
  })

  it.each([
    ['date', '2026-02-29'], ['dateTime', 'invalid'], ['multiSelect', [' ']], ['multiSelect', [42]], ['number', Infinity],
  ] as const)('rejects malformed personal %s data', (type, value) => {
    expect(() => batchResultChanges({ ...row, data: { f: value } }, [{ id: 'f', type, required: true }], true, new Map()))
      .toThrowError(expect.objectContaining({ code: 'BATCH_RESULT_TYPE' }))
  })
})

describe('independent receipt lifecycle', () => {
  it('scopes replacements to the previous actor operation even when the source version did not advance', async () => {
    const query = vi.fn(async () => ({ rows: [{ operation_id: previous, saved_at: '2026-12-14 08:00:00+00' }] }))
    const stale = prepareBatchResultReceipt('instance', group.id, 'actor', step, row)
    await expect(stale.insert(query, true)).rejects.toMatchObject({ code: 'BATCH_PERSONAL_RESULT_CHANGED' })
    expect(query).toHaveBeenCalledTimes(1)
    expect(query).toHaveBeenCalledWith(expect.stringContaining('actor_id=$4'), [group.id, step.nodeKey, step.entryEpoch, 'actor', row.id])
    const update = prepareBatchResultReceipt('instance', group.id, 'actor', step, { ...row, skip: true, previousOperationId: previous })
    await update.insert(query, true)
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('INSERT INTO multitable_batch_results'),
      [step.operationId, row.id, group.id, step.nodeKey, step.entryEpoch, 'actor', expect.stringContaining(previous), '2026-12-14 08:00:00+00'])
  })

  it('only recovers a matching request from the same actor and group', async () => {
    const receipt = prepareBatchResultReceipt('instance', group.id, 'actor', step, row)
    const prior = { actor_id: 'actor', group_id: group.id, matches: true }
    expect(await receipt.replay(async () => ({ rows: [prior] }))).toBe(true)
    expect(await receipt.replay(async () => ({ rows: [] }))).toBe(false)
    for (const change of [{ actor_id: 'other' }, { group_id: 'other' }, { matches: false }]) {
      await expect(receipt.replay(async () => ({ rows: [{ ...prior, ...change }] }))).rejects.toMatchObject({ code: 'BATCH_RESULT_REQUEST_CHANGED' })
    }
  })

  it('requires personal receipts even without mapped fields while leaving shared checks unchanged', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [group] }).mockResolvedValueOnce({ rows: [receipts[0]] })
      .mockResolvedValueOnce({ rows: [{ id: 'two' }] })
    expect(await batchResultsComplete(query, 'instance', 'empty', 4, 'actor')).toBe(false)
    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('actor_id=$4'), [group.id, 'empty', 4, 'actor'])
    query.mockResolvedValueOnce({ rows: [group] }).mockResolvedValueOnce({ rows: receipts })
    expect(await batchResultsComplete(query, 'instance', 'empty', 4, 'actor')).toBe(true)
    query.mockResolvedValueOnce({ rows: [group] })
    expect(await batchResultsComplete(query, 'instance', 'empty', 4)).toBe(true)
    expect(query).toHaveBeenCalledTimes(6)
  })

  it.each([undefined, 'actor'])('requires every live row even if hidden, but no deleted rows (actor %s)', async actor => {
    const complete = async (live: string[], saved: string[]) => {
      const query = vi.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM multitable_batch_push_groups')) return { rows: [group] }
        if (sql.includes('FROM multitable_batch_results')) return { rows: saved.map(record_id => ({ record_id })) }
        expect(sql).toContain('FROM meta_records WHERE sheet_id=$1 AND id=ANY($2::text[])')
        expect(params[0]).toBe(group.sheet_id)
        return { rows: live.filter(id => (params[1] as string[]).includes(id)) }
      })
      return batchResultsComplete(query, 'instance', 'check', 4, actor)
    }
    expect(await complete(['one', 'two'], ['one'])).toBe(false)
    expect(await complete(['one'], ['one'])).toBe(true)
    expect(await complete([], [])).toBe(true)
    expect(await complete(['two'], ['one'])).toBe(false)
  })

  it('returns current personal operations and skips while masking hidden, retyped and unrelated fields', async () => {
    const query = vi.fn(async () => ({ rows: receipts }))
    expect(await personalBatchResults(query, group, readable, 'check', 4, 'actor')).toEqual({
      independent: true, savedRecordIds: ['one'], skippedRecordIds: ['two'], personalResults: { one: { qty: 0 } },
      personalOperationIds: { one: previous, two: step.operationId },
    })
    expect(query).toHaveBeenCalledWith(expect.stringContaining('actor_id=$4'), [group.id, 'check', 4, 'actor'])
  })

  it('groups completed results by seat and activation in source order without exposing receipt metadata', async () => {
    const seat = { node_key: 'check', entry_epoch: 4, actor_id: 'actor' }
    const query = vi.fn().mockResolvedValueOnce({ rows: [
      ...receipts.map(receipt => ({ ...receipt, ...seat })),
      { ...receipts[1], ...seat, actor_id: 'peer' }, { ...receipts[0], ...seat, entry_epoch: 5 },
    ] }).mockResolvedValueOnce({ rows: [{ key: 'check', name: 'Check' }] })
    const expected = { nodeKey: 'check', nodeName: 'Check', entryEpoch: 4, actorId: 'actor' }
    const one = { id: 'one', data: { qty: 0 } }
    const two = { id: 'two', skip: true, data: {} }
    expect(await completedBatchResults(query, 'instance', group, readable)).toEqual([
      { ...expected, rows: [two, one] }, { ...expected, actorId: 'peer', rows: [two] }, { ...expected, entryEpoch: 5, rows: [one] },
    ])
    expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining("a.metadata->>'handlerWorkMode'='independent'"), [group.id, 'instance'])
    expect(await completedBatchResults(async () => ({ rows: [] }), 'instance', group, readable)).toEqual([])
  })
})
