import { describe, expect, it, vi } from 'vitest'
import { batchGroupRevision, pendingBatchOverlaps, planBatchGroups } from '../../src/multitable/batch-push'
import { loadBatchWorkflowTemplate } from '../../src/multitable/batch-workflow-template'
import { batchLabelFields, postSource } from '../../src/multitable/batch-posts'
import { BATCH_OWNER_FIELD, batchOwnerIds, supportsBatchOwners } from '../../src/multitable/batch-workflow'

const fields = [{ id: 'project', name: 'Project', type: 'string' }, { id: 'owner', name: 'Owner', type: 'person' }]
describe('batch workflow preview', () => {
  it('explains the missing workflow permission without blaming the records', async () => {
    const query = vi.fn(async () => ({ rows: [{ permission_code: 'multitable:submit-approval' }] }))
    await expect(loadBatchWorkflowTemplate(query, 'flow', 'reader')).rejects.toMatchObject({
      status: 403, code: 'FORBIDDEN', message: '当前账号没有查看审批流程的权限，请联系管理员开通。',
    })
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('looks up all groups together and returns only the distinct count and latest pending send time', async () => {
    const latestSentAt = '2026-12-25T13:39:00.000Z'
    const query = vi.fn(async () => ({ rows: [{ group_id: 'b', count: 2, latest_sent_at: new Date(latestSentAt), actor_id: 'other' }] }))
    const overlaps = await pendingBatchOverlaps(query, 'sheet', ['a', 'b'])
    expect([...overlaps]).toEqual([['b', { count: 2, latestSentAt }]])
    expect(query).toHaveBeenCalledTimes(1)
    expect(query).toHaveBeenCalledWith(expect.stringContaining('p.sheet_id=$1'), ['sheet', ['a', 'b']])
    for (const part of ["i.status='pending'", 's.group_id<>g.id', 'count(DISTINCT s.record_id)', 'max(i.created_at)']) {
      expect(query).toHaveBeenCalledWith(expect.stringContaining(part), expect.anything())
    }
  })

  it('excludes post answers even in the first column or a column named like a material', () => {
    const columns = ['Name', 'Project', 'Material code', '图号'].map(name => ({ id: name, name, type: 'string' }))
    const posts = ['Name', '图号'].map(id => ({ userId: id, nodeKey: 'check', label: id, fields: [{ id, type: 'string', required: true }] }))
    expect(batchLabelFields(columns, posts)).toEqual([columns[2]])
    expect(postSource(posts[0], posts, columns, []).fields).toEqual([columns[2], columns[0]])
  })
})

describe('batch owner routing contract', () => {
  it('canonicalizes joint owners but never unions different row owners', () => {
    expect(batchOwnerIds([['b', 'a'], ['a', 'b', 'a']])).toEqual(['a', 'b'])
    expect(batchOwnerIds([['a'], ['b']])).toEqual([])
    expect(batchOwnerIds([[], ['a']])).toEqual([])
    expect(batchOwnerIds([[{ id: 'a' }]])).toEqual([])
  })
  it('requires an immutable owner source and all-mode handler seats', () => {
    const schema = { fields: [{ id: BATCH_OWNER_FIELD, type: 'user', props: { selection: 'multi' } }] }
    const node = { type: 'handler', config: { handlerMode: 'all', assigneeSources: [{ kind: 'form_field_user', fieldId: BATCH_OWNER_FIELD }], fieldPermissions: [{ fieldId: BATCH_OWNER_FIELD, access: 'readonly' }] } }
    expect(supportsBatchOwners(schema, { nodes: [node] })).toBe(true)
    expect(supportsBatchOwners(schema, { nodes: [{ ...node, config: { ...node.config, handlerMode: 'any' } }] })).toBe(false)
    expect(supportsBatchOwners(schema, { nodes: [{ ...node, config: { ...node.config, fieldPermissions: [] } }] })).toBe(false)
    expect(supportsBatchOwners(schema, { nodes: [{ ...node, config: { ...node.config, fieldPermissions: [...node.config.fieldPermissions, { fieldId: BATCH_OWNER_FIELD, access: 'editable' }] } }] })).toBe(false)
    expect(supportsBatchOwners(schema, { nodes: [node], policy: { handlerDedup: 'auto' } })).toBe(false)
  })
})
const rows = [
  { id: 'a', version: 1, data: { project: 'A', owner: ['u2', 'u1'] } },
  { id: 'b', version: 2, data: { project: 'B', owner: ['u1'] } },
  { id: 'c', version: 3, data: { project: 'A', owner: ['u1', 'u2', 'u1'] } },
]
describe('manual batch grouping', () => {
  it('defaults to one group containing all selected records in original order', () => {
    expect(planBatchGroups(rows, fields, [])).toEqual([{ values: [], records: [{ id: 'a', version: 1 }, { id: 'b', version: 2 }, { id: 'c', version: 3 }] }])
  })
  it('groups by project or by multiple columns without duplicating multi-person records', () => {
    for (const grouping of [['project'], ['owner'], ['project', 'owner']]) {
      const groups = planBatchGroups(rows, fields, grouping)
      expect(groups.map(group => group.records.map(row => row.id))).toEqual([['a', 'c'], ['b']])
    }
    expect(rows[0].data.owner).toEqual(['u2', 'u1'])
  })
  it('keeps zero, false, text values and empty values separate', () => {
    const groups = planBatchGroups([0, false, '0', '', null, []].map((value, index) => ({ id: String(index), version: 1, data: { project: value } })), fields, ['project'])
    expect(groups.map(group => group.records.length)).toEqual([1, 1, 1, 3])
  })
  it('refuses duplicate rows, hidden/unavailable fields, complex values and oversized groups', () => {
    expect(() => planBatchGroups([...rows, rows[0]], fields, [])).toThrow()
    expect(() => planBatchGroups(rows, fields, ['absent'])).toThrow()
    expect(() => planBatchGroups(rows, fields, ['project', 'project'])).toThrow()
    expect(() => planBatchGroups([{ id: 'a', version: 1, data: { project: { arbitrary: 'data' } } }], fields, ['project'])).toThrow()
    expect(() => planBatchGroups(Array.from({ length: 101 }, (_, i) => ({ id: String(i), version: 1, data: { project: String(i) } })), fields, ['project'])).toThrow()
  })
})

describe('group revision', () => {
  const saved = [{ id: 'a', version: 1 }, { id: 'b', version: 2 }]
  const shown = (amount: unknown) => [{ id: 'a', version: 1, data: { amount, note: { text: 'x', tags: ['t2', 't1'] } } }, { id: 'b', version: 2, data: { amount: 0 } }]
  it('changes with a shown value even when no record version changed', () => {
    const revision = batchGroupRevision(saved, shown(10))
    expect(revision).toMatch(/^[0-9a-f]{64}$/)
    expect(batchGroupRevision(saved, shown(11))).not.toBe(revision)
    expect(batchGroupRevision(saved, shown('10'))).not.toBe(revision)
    expect(batchGroupRevision(saved, shown(null))).not.toBe(revision)
    expect(batchGroupRevision([{ id: 'a', version: 2 }, saved[1]], shown(10))).not.toBe(revision)
    // A deleted record has no values to show.
    expect(batchGroupRevision(saved, shown(10).slice(0, 1))).not.toBe(revision)
  })
  it('names unchanged data the same way on every read, whatever the order of keys and rows', () => {
    const revision = batchGroupRevision(saved, shown(10))
    const reordered = [{ id: 'b', version: 2, data: { amount: 0 } }, { id: 'a', version: 1, data: { note: { tags: ['t2', 't1'], text: 'x' }, amount: 10 } }]
    expect(batchGroupRevision(saved, reordered)).toBe(revision)
    expect(batchGroupRevision(saved, JSON.parse(JSON.stringify(shown(10))))).toBe(revision)
    // The order inside a value is part of the value.
    expect(batchGroupRevision(saved, [{ ...reordered[1], data: { amount: 10, note: { text: 'x', tags: ['t1', 't2'] } } }, reordered[0]])).not.toBe(revision)
  })
})
