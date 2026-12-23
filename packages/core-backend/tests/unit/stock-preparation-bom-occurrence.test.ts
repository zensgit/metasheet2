import { afterEach, describe, expect, it, vi } from 'vitest'
import { findBomOccurrenceTarget, matchesBomOccurrence } from '../../src/multitable/stock-preparation-bom-occurrence'

const target = { key: 'a'.repeat(32), tenantId: 'T', projectNo: 'P', sheetId: 'sheet', viewId: 'view',
  recordId: 'left', componentSourceId: 'bolt', parentSourceId: 'assembly', path: 'root/assembly/bolt',
  sourceVersion: 'V2', lastPlmRefreshRunId: 'run-B' }
const ids = { projectNo: 'p', active: 'enabled', componentSourceId: 'c', parentSourceId: 'a', path: 'path',
  sourceVersion: 'version', lastPlmRefreshRunId: 'run' }
const row = { id: 'left', data: {p:'P', enabled:true, c:'bolt', a:'assembly', path:target.path, version:'V2', run:'run-B'} }

afterEach(() => vi.unstubAllEnvs())
describe('registered BOM occurrence', () => {
  it('requires a unique complete mapping', () => {
    vi.stubEnv('QIAN_STOCK_REVIEW_TARGETS', JSON.stringify([target]))
    expect(findBomOccurrenceTarget(target.key)).toEqual(target)
    for (const entries of [[target, target], [{...target, path:''}], []]) {
      vi.stubEnv('QIAN_STOCK_REVIEW_TARGETS', JSON.stringify(entries))
      expect(findBomOccurrenceTarget(target.key)).toBeNull()
    }
  })

  it('requires a frozen source and one registered position for an automatic receipt', () => {
    const { recordId, lastPlmRefreshRunId, ...scope } = target
    const rule = { ...scope, sourceContentDigest: 'b'.repeat(32), externalSystemId: 'source' }
    vi.stubEnv('QIAN_STOCK_REVIEW_TARGETS', JSON.stringify([rule]))
    expect(findBomOccurrenceTarget(target.key)).toEqual(rule)
    for (const entries of [[{ ...rule, recordId }], [{ ...rule, lastPlmRefreshRunId }],
      [{ ...rule, sourceContentDigest: 'unknown' }], [rule, { ...rule, key: 'c'.repeat(32), viewId: 'other' }]]) {
      vi.stubEnv('QIAN_STOCK_REVIEW_TARGETS', JSON.stringify(entries))
      expect(findBomOccurrenceTarget(target.key)).toBeNull()
    }
  })

  it('binds the navigation reference to the source relationship verified by PLM', () => {
    const { recordId, lastPlmRefreshRunId, ...scope } = target
    const rule = { ...scope, sourceContentDigest: 'b'.repeat(32), externalSystemId: 'plm', sourceLineId: '左侧', sourceLineConfig: 'line-1' }
    const fromPlm = '909ea16eaae0f260a954bfae5d154d74'
    vi.stubEnv('QIAN_STOCK_REVIEW_TARGETS', JSON.stringify([rule]))
    expect(findBomOccurrenceTarget(fromPlm)).toEqual(rule)
    expect(findBomOccurrenceTarget(target.key)).toBeNull()
    for (const change of [{ sourceLineId: '右侧' }, { sourceLineConfig: 'line-2' }, { recordId, lastPlmRefreshRunId }]) {
      vi.stubEnv('QIAN_STOCK_REVIEW_TARGETS', JSON.stringify([{ ...rule, ...change }]))
      expect(findBomOccurrenceTarget(fromPlm)).toBeNull()
    }
  })

  it('checks the exact published row, all source fields, active state and pull batch', () => {
    expect(matchesBomOccurrence(target, row, ids)).toBe(true)
    expect(matchesBomOccurrence(target, {...row, id:'right'}, ids)).toBe(false)
    for (const field of Object.values(ids)) {
      expect(matchesBomOccurrence(target, {...row, data:{...row.data, [field]:null}}, ids)).toBe(false)
    }
    expect(matchesBomOccurrence(target, row, {...ids, path:undefined})).toBe(false)
  })
})
