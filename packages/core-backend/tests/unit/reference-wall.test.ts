import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const strict = vi.hoisted(() => ({ on: false }))
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => strict.on,
}))

import { assertBaseReferences, assertSheetReferences, CrossOrgReferenceError } from '../../src/org/reference-wall'
import { assertLinkValueReferences } from '../../src/multitable/link-value-references'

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

  it('rejects a missing record on a local link, but leaves it out of the live targets on undelete', async () => {
    strict.on = true
    const read = async (sql: string) => {
      if (sql.includes('FROM meta_fields')) return { rows: [{ id: 'link', type: 'link', property: { foreignSheetId: 's2' } }] }
      if (sql.includes('FROM meta_records')) return { rows: [] }
      return { rows: [{ id: 's2' }] }
    }
    const cells = [{ link: ['missing'] }]
    await expect(assertLinkValueReferences(read, 's1', cells)).rejects.toBeInstanceOf(CrossOrgReferenceError)
    await expect(assertLinkValueReferences(read, 's1', cells, ['link'], 'restored')).resolves.toEqual(new Set(['restored']))
  })

  it('rejects unresolved field ids in strict formulas, including relation arguments', async () => {
    const { resolveFormulaReferences } = await import('../../src/multitable/formula-references')
    strict.on = true
    for (const expression of ['={fld_missing}+1', '=RELVALUES("link","target","criteria","is",1)']) {
      await expect(resolveFormulaReferences(query, 's1', expression)).rejects.toBeInstanceOf(CrossOrgReferenceError)
    }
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

it.each([
  ['view', { filterInfo: { conditions: [{ conditions: [{ fieldId: 'missing' }] }] } }],
  ['view', { config: { aggregations: { missing: 'count' } } }],
  ['view', { config: { foreignSheetId: 'missing' } }],
  ['view', { config: { publicForm: { allowedMemberGroupIds: ['missing'] } } }],
  ['view', { config: { fieldOrder: ['missing'] } }],
  ['sheet_config', { conditionalReadRules: [{ fieldId: 'missing' }] }],
] as const)('refuses to restore unavailable %s references in %j', async (entity_type, before) => {
  const { applyConfigRevert } = await import('../../src/multitable/config-restore')
  strict.on = true
  const revert = () => applyConfigRevert(query, {
    id: 'revision', sheet_id: 's1', entity_type, entity_id: entity_type === 'view' ? 'v1' : 's1',
    action: 'update', before, after: {}, changed_keys: Object.keys(before),
  })
  await expect(revert()).rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE', status: 422 })
  expect(asked.some(({ sql }) => sql.startsWith('UPDATE'))).toBe(false)
  strict.on = false
  asked.length = 0
  await revert()
  expect(asked).toHaveLength(1)
  expect(asked[0].sql).toMatch(/^UPDATE /)
})
