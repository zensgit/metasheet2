import { describe, expect, it, vi } from 'vitest'
import { BatchStaleError, createBatchPlan, isSavedBatchPlan, submitBatchGroup } from '../../src/multitable/batch-push'

const manual = { id: 'plan', sheetId: 'sheet', actorId: 'creator', groupFieldIds: [], workflowConfig: { templateId: 'workflow' } }
const worker = {
  ...manual,
  workflowConfig: { ...manual.workflowConfig, automationOwned: true as const, definitionId: 'publication' },
}
const rows = ['a', 'b', 'c'].map((id, index) => ({ id, version: index + 1, data: {} }))

// Use the planner's own stored hash. The tests pin which changes can match a
// saved operation without depending on an implementation of its fingerprint.
async function savedPlan(input: typeof manual, instanceId: string | null = null) {
  const insert = vi.fn(async (_sql: string, _params?: unknown[]) => ({ rows: [] }))
  await createBatchPlan(insert, input, rows, [])
  const values = insert.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO multitable_batch_pushes('))![1]!
  const group = insert.mock.calls.find(([sql]) => sql.startsWith('INSERT INTO multitable_batch_push_groups('))![1]!
  const plan = { sheet_id: values[1], actor_id: values[2], selection_hash: values[3] }
  const stored = { id: group[0], records: JSON.parse(String(group[4])), instance_id: instanceId }
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    if (sql.startsWith('SELECT actor_id')) return { rows: [plan] }
    if (sql.includes('FROM multitable_batch_push_groups') && sql.includes('FOR UPDATE')) return { rows: [stored] }
    if (sql.startsWith('UPDATE multitable_batch_push_groups')) stored.records = JSON.parse(String(params![1]))
    if (sql.startsWith('UPDATE multitable_batch_pushes SET selection_hash')) plan.selection_hash = params![1]
    return { rows: [] }
  })
  return { query, stored }
}

describe('automation-owned native batch plans', () => {
  it('does not resume a manual operation as automation or vice versa, even for the same actor and rows', async () => {
    for (const [first, retry] of [[manual, worker], [worker, manual]]) {
      const { query } = await savedPlan(first)
      await expect(createBatchPlan(query, retry, rows, [])).rejects.toMatchObject({ code: 'BATCH_PLAN_CHANGED' })
      await expect(createBatchPlan(query, retry, rows.slice(1), [])).rejects.toMatchObject({ code: 'BATCH_PLAN_CHANGED' })
      expect(query.mock.calls.some(([sql]) => /^(INSERT|UPDATE)/.test(sql))).toBe(false)
    }
  })

  it('drops a deleted row and refreshes surviving versions in the same draft', async () => {
    const { query, stored } = await savedPlan(worker)
    const retained = [rows[0], { ...rows[2], version: 8 }]
    await createBatchPlan(query, worker, retained, [])
    const updates = query.mock.calls.filter(([sql]) => sql.startsWith('UPDATE multitable_batch_push_groups'))
    expect(updates).toHaveLength(1)
    expect(updates[0][1]).toEqual([stored.id, JSON.stringify([{ id: 'a', version: 1 }, { id: 'c', version: 8 }])])
    expect(await isSavedBatchPlan(query, worker, ['a', 'c'])).toBe(true)
    await createBatchPlan(query, worker, retained, [])
    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT'))).toBe(false)
  })

  it('leaves both manual previews and bound automation snapshots frozen on an edit', async () => {
    for (const [input, instanceId] of [[manual, null], [worker, 'instance']] as const) {
      const { query } = await savedPlan(input, instanceId)
      await createBatchPlan(query, input, rows.map(row => ({ ...row, version: 8 })), [])
      expect(query.mock.calls.some(([sql]) => /^(INSERT|UPDATE)/.test(sql))).toBe(false)
    }
  })

  it('does not let an expired worker clear the request now used by a replacement', async () => {
    const request = { templateId: 'workflow', definitionId: 'publication', formData: {} }
    const group = {
      id: 'group', push_id: worker.id, records: rows, group_values: [], position: 0,
      request: null, instance_id: null, error_code: null,
    }
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('saved_here')) return { rows: [{ saved_here: true, request }] }
      return { rows: [{ ...group, request }] }
    })
    const stale = new BatchStaleError(409, 'BATCH_SOURCE_CHANGED', 'expired')
    await expect(submitBatchGroup(query, group, request, {
      automationOwned: true, authorize: vi.fn(), createApproval: vi.fn().mockRejectedValue(stale),
    })).rejects.toBe(stale)
    expect(query.mock.calls.filter(([sql]) => sql.startsWith('UPDATE'))).toHaveLength(1)
  })

  it('never swaps rows, reorders a selection, substitutes a publication or shrinks a bound group', async () => {
    const { query } = await savedPlan(worker)
    const different = { ...worker, workflowConfig: { ...worker.workflowConfig, definitionId: 'new' } }
    const changed = { code: 'BATCH_PLAN_CHANGED' }
    await expect(createBatchPlan(query, worker, [{ ...rows[0], id: 'new' }], [])).rejects.toMatchObject(changed)
    await expect(createBatchPlan(query, worker, [rows[2], rows[0]], [])).rejects.toMatchObject(changed)
    await expect(createBatchPlan(query, different, rows.slice(1), [])).rejects.toMatchObject(changed)
    const bound = await savedPlan(worker, 'instance')
    await expect(createBatchPlan(bound.query, worker, rows.slice(1), [])).rejects.toMatchObject(changed)
    for (const q of [query, bound.query]) expect(q.mock.calls.some(([sql]) => /^(INSERT|UPDATE)/.test(sql))).toBe(false)
  })
})
