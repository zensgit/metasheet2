import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const strict = vi.hoisted(() => ({ on: false }))
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => strict.on,
}))

import { assertBaseReferences, assertSheetReferences, CrossOrgReferenceError } from '../../src/org/reference-wall'

const asked: Array<{ sql: string; params?: unknown[] }> = []
let answer: unknown[] = []
const query = async (sql: string, params?: unknown[]): Promise<{ rows: unknown[] }> => {
  asked.push({ sql, params })
  return { rows: answer }
}

beforeEach(() => { asked.length = 0; answer = [] })
afterEach(() => { strict.on = false })

describe('the wall between organizations in stored references', () => {
  it('compatibility mode refuses nothing and asks nothing', async () => {
    await assertSheetReferences(query, { sheetId: 's1' }, ['s2'])
    await assertBaseReferences(query, { baseId: 'b1' }, ['b2'])
    expect(asked).toEqual([])
  })

  it('strict mode lets a reference stand only beside its owner', async () => {
    strict.on = true
    answer = [{ id: 's2' }, { id: 's3' }]
    await assertSheetReferences(query, { sheetId: 's1' }, ['s2', 's3', 's2'])
    answer = [{ id: 's2' }]
    await expect(assertSheetReferences(query, { baseId: 'b1' }, ['s2', 's3'])).rejects.toBeInstanceOf(CrossOrgReferenceError)
    answer = []
    await expect(assertBaseReferences(query, { sheetId: 's1' }, ['b2'])).rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE', statusCode: 422 })
    expect(asked.map(({ params }) => params)).toEqual([[['s2', 's3'], 's1'], [['s2', 's3'], 'b1'], [['b2'], 's1']])
    expect(asked[0].sql).toContain('os.id = $2')
    expect(asked[1].sql).toContain('own.id = $2')
  })

  it('no reference, no statement', async () => {
    strict.on = true
    await assertSheetReferences(query, { sheetId: 's1' }, [])
    expect(asked).toEqual([])
  })
})

it('exposes the same refusal status to plugin and backend route handlers', () => {
  const refusal = new CrossOrgReferenceError()
  expect(refusal).toMatchObject({ code: 'CROSS_ORG_REFERENCE', statusCode: 422, status: 422 })
})
