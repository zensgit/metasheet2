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

  it('checks the exact published row, all source fields, active state and pull batch', () => {
    expect(matchesBomOccurrence(target, row, ids)).toBe(true)
    expect(matchesBomOccurrence(target, {...row, id:'right'}, ids)).toBe(false)
    for (const field of Object.values(ids)) {
      expect(matchesBomOccurrence(target, {...row, data:{...row.data, [field]:null}}, ids)).toBe(false)
    }
    expect(matchesBomOccurrence(target, row, {...ids, path:undefined})).toBe(false)
  })
})
