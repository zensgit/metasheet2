import { describe, expect, it } from 'vitest'
import { normalizeWorkflowPosts, workflowLinksSchema } from '../../src/multitable/batch-workflow-links'
import { checkSelectedBatch, isBusinessPullBatch } from '../../src/multitable/batch-workflow-selection'

const fields = [{ id: 'purchase', type: 'string' }, { id: 'warehouse', type: 'boolean' }]
const posts = [
  { nodeKey: 'collect', userId: 'buyer', label: '采购', fields: [{ id: 'purchase', required: true }] },
  { nodeKey: 'collect', userId: 'store', label: '仓库', fields: [{ id: 'warehouse', required: false }] },
]
const seats = { kind: 'static_user', userIds: ['store', 'buyer'] }
const config = { handlerMode: 'all', handlerWorkMode: 'independent', assigneeSources: [seats] }
const step = { key: 'collect', name: 'Collection', type: 'handler', config }
const start = { key: 'start', name: 'Start', type: 'start' }
const end = { key: 'end', name: 'End', type: 'end' }
const edges = [{ source: 'start', target: 'collect' }, { source: 'collect', target: 'end' }]
const templateId = '87f02000-1917-4a83-bd65-5d976afbc9ff'
const definitionId = '87f12000-1917-4a83-bd65-5d976afbc9ff'
const link = { templateId, definitionId, posts }
const fieldPermissions = Object.fromEntries(fields.map(({ id }) => [id, { visible: true, readOnly: false }]))
const picker = { fieldId: 'pull', value: '第1批' }

describe('published templates linked to a sheet', () => {
  it('uses stable user IDs, not template order, and leaves unrelated steps alone', () => {
    const graph = { nodes: [start, { ...step, key: 'other' }, step, end], edges, policy: { handlerDedup: 'none' } }
    expect(normalizeWorkflowPosts(posts, graph, fields, { readableEchoFields: fields, fieldPermissions })).toEqual([
      { ...posts[0], fields: [{ ...posts[0].fields[0], type: 'string' }] },
      { ...posts[1], fields: [{ ...posts[1].fields[0], type: 'boolean' }] },
    ])
    expect(normalizeWorkflowPosts([], { nodes: [] }, [])).toEqual([])
  })

  it.each([
    { ...step, key: 'replaced' },
    { ...step, type: 'approval' },
    { ...step, config: { ...config, handlerWorkMode: 'shared' } },
    { ...step, config: { ...config, handlerMode: 'any' } },
    { ...step, config: { ...config, assigneeSources: [{ kind: 'static_role' }] } },
    { ...step, config: { ...config, assigneeSources: [seats, seats] } },
    { ...step, config: { ...config, assigneeSources: [{ ...seats, userIds: ['buyer', 'new'] }] } },
    { ...step, config: { ...config, assigneeSources: [{ ...seats, userIds: ['buyer', 'buyer'] }] } },
  ])('rejects an incompatible republish %#', changed => {
    expect(() => normalizeWorkflowPosts(posts, { nodes: [start, changed, end], edges }, fields)).toThrow()
  })

  it('allows conditions converging on all mapped posts, refusing a bypass via branch or timeout jump', () => {
    const check = { key: 'check', type: 'approval', name: 'Check' }
    const branch = { key: 'branch', type: 'condition', name: 'Branch' }
    const graph = {
      nodes: [start, branch, check, step, end],
      edges: [
        { source: 'start', target: 'branch' }, { source: 'branch', target: 'check' },
        { source: 'check', target: 'collect' }, { source: 'branch', target: 'collect' },
        { source: 'collect', target: 'end' },
      ],
    }
    expect(normalizeWorkflowPosts(posts, graph, fields)).toHaveLength(2)
    expect(() => normalizeWorkflowPosts(posts, {
      ...graph, edges: [...graph.edges, { source: 'branch', target: 'end' }],
    }, fields)).toThrow(/每条流程路径/)
    const jump = { ...check, config: { timeout: { effect: 'jump', jumpToNodeKey: 'final' } } }
    expect(() => normalizeWorkflowPosts(posts, {
      nodes: [start, branch, jump, step, { ...check, key: 'final' }, end],
      edges: [...graph.edges, { source: 'final', target: 'end' }],
    }, fields)).toThrow(/每条流程路径/)
  })

  it('rejects a partial, repeated, overlapping or auto-handled assignment', () => {
    const graph = { nodes: [start, step, end], edges }
    expect(() => normalizeWorkflowPosts(posts.slice(0, 1), graph, fields)).toThrow()
    expect(() => normalizeWorkflowPosts([posts[0], posts[0]], graph, fields)).toThrow()
    expect(() => normalizeWorkflowPosts([posts[0], { ...posts[1], fields: posts[0].fields }], graph, fields)).toThrow()
    expect(() => normalizeWorkflowPosts(posts, { ...graph, policy: { handlerDedup: 'historical' } }, fields)).toThrow()
  })

  it('refuses deleted, type-changed, calculated, hidden and read-only columns', () => {
    const graph = { nodes: [start, step, end], edges }
    expect(() => normalizeWorkflowPosts(posts, graph, [fields[0]])).toThrow()
    const frozen = normalizeWorkflowPosts(posts, graph, fields)
    expect(() => normalizeWorkflowPosts(frozen, graph, [fields[0], { ...fields[1], type: 'string' }])).toThrow()
    expect(() => normalizeWorkflowPosts(posts, graph, [fields[0], { ...fields[1], type: 'formula' }])).toThrow()
    for (const permission of [{ visible: false, readOnly: false }, { visible: true, readOnly: true }]) {
      expect(() => normalizeWorkflowPosts(posts, graph, fields, {
        readableEchoFields: fields, fieldPermissions: { ...fieldPermissions, purchase: permission },
      })).toThrow()
    }
  })

  it('normalizes template IDs to reject aliases, rejects empty post fields, accepts plain templates', () => {
    const valid = (links: unknown[]) => workflowLinksSchema.safeParse({ version: 1, links }).success
    expect(valid([{ templateId, definitionId }])).toBe(true)
    expect(valid([link, { ...link, templateId: templateId.toUpperCase() }])).toBe(false)
    expect(valid([{ ...link, posts: [{ ...posts[0], fields: [] }] }])).toBe(false)
    expect(valid([{ ...link, posts: [{ ...posts[0], label: '   ' }] }])).toBe(false)
    expect(valid([{ ...link, groupFieldIds: ['other'] }])).toBe(false)
  })
})

describe('business pull batch membership', () => {
  it('only recognizes numbered system labels, never fallback labels or a user-entered date', () => {
    for (const label of ['第1批', '第2批（推定）', '第3批（推定，2026-12-13）', 'Batch 4', 'Batch 5 (inferred)', 'Batch 6 (2026-12-13)']) {
      expect(isBusinessPullBatch(label)).toBe(true)
    }
    for (const label of ['人工补充', 'Manual row', '未知批次', 'Batch 0', '2026-12-13', 'Batch 1 (2026-02-29)', '第2批（推定，2026-09-31）', '第10000000000000000批', '第1批 extra', '']) {
      expect(isBusinessPullBatch(label)).toBe(false)
    }
  })

  it('does not confuse equal counts with the same visible material set', () => {
    const available = [{ ...picker, recordIds: ['a', 'b'] }]
    expect(() => checkSelectedBatch(picker, available, ['b', 'a'])).not.toThrow()
    expect(() => checkSelectedBatch(picker, available, ['a', 'c'])).toThrow()
    expect(() => checkSelectedBatch(picker, available, ['a', 'a'])).toThrow()
    expect(() => checkSelectedBatch({ ...picker, fieldId: 'first' }, available, ['a', 'b'])).toThrow()
    expect(() => checkSelectedBatch({ ...picker, value: '第2批' }, available, ['a', 'b'])).toThrow()
  })
})
