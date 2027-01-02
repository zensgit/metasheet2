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
    await assertSheetReferences(query, { sheetId: 's1' }, ['s2'], ['s2'])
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

  it.each([
    ['sheet', assertSheetReferences, 'SELECT id FROM meta_sheets WHERE'],
    ['base', assertBaseReferences, 'SELECT id FROM meta_bases WHERE'],
  ] as const)('lets a stored %s stay only when nothing has its id any more', async (_kind, assertReferences, existence) => {
    strict.on = true
    let exists = false
    const read = async (sql: string, params?: unknown[]) => {
      asked.push({ sql, params })
      return { rows: sql.includes(existence) ? (exists ? [{ id: 'gone' }] : []) : [{ id: 'own' }] }
    }
    const check = (...stored: string[]) => assertReferences(read, { sheetId: 's1' }, ['own', 'gone', 'also gone'], stored)
    await check('gone', 'also gone')
    expect(asked[1]?.params).toEqual([['gone', 'also gone']])
    exists = true
    await expect(check('gone', 'also gone')).rejects.toBeInstanceOf(CrossOrgReferenceError)
    exists = false
    asked.length = 0
    await expect(check('gone')).rejects.toBeInstanceOf(CrossOrgReferenceError)
    expect(asked[1]?.params).toEqual([['gone']])
  })

  it('rejects a missing record on a local link, but leaves it out of the live targets on undelete', async () => {
    strict.on = true
    const link = { id: 'link', type: 'link', property: { foreignSheetId: 's2' } }
    const read = async (sql: string) => {
      if (sql.includes('FROM meta_fields')) return { rows: [link] }
      if (sql.includes('FROM meta_records')) return { rows: [] }
      return { rows: [{ id: 's2' }] }
    }
    const cells = [{ link: ['missing'] }]
    await expect(assertLinkValueReferences(read, 's1', cells)).rejects.toBeInstanceOf(CrossOrgReferenceError)
    await expect(assertLinkValueReferences(read, 's1', cells, ['link'], 'restored', cells)).resolves.toEqual({
      fields: [link], live: new Set(['restored']),
    })
    const mixed = [{ link: ['missing', 'added'] }]
    await expect(assertLinkValueReferences(read, 's1', mixed, [], undefined, cells)).rejects.toBeInstanceOf(CrossOrgReferenceError)
  })

  it('rejects unresolved field ids in strict formulas, including relation arguments, unless they were stored', async () => {
    const { resolveFormulaReferences } = await import('../../src/multitable/formula-references')
    strict.on = true
    for (const expression of ['={fld_missing}+1', '=RELVALUES("link","target","criteria","is",1)']) {
      await expect(resolveFormulaReferences(query, 's1', expression)).rejects.toBeInstanceOf(CrossOrgReferenceError)
      await expect(resolveFormulaReferences(query, 's1', expression, [], expression)).resolves.toEqual([])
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
  ['view', { filterInfo: { conditions: [{ conditions: [{ fieldId: 'gone' }] }] } }],
  ['view', { config: { aggregations: { gone: 'count' } } }],
  ['view', { config: { foreignSheetId: 'gone' } }],
  ['view', { config: { fieldOrder: ['gone'] } }],
  ['sheet_config', { conditionalReadRules: [{ fieldId: 'gone' }] }],
] as const)('restores %s settings that name something gone, but nothing of another organization, in %j', async (entity_type, before) => {
  const { applyConfigRevert } = await import('../../src/multitable/config-restore')
  let foreign = false
  const read = async (sql: string, params?: unknown[]) => {
    asked.push({ sql, params })
    if (/ meta_views /.test(sql)) return { rows: [{ id: 'v1' }] }
    if (!foreign) return { rows: [] }
    if (sql.startsWith('SELECT id FROM meta_sheets')) return { rows: [{ id: 'gone' }] }
    return { rows: sql.includes('FROM meta_fields') ? [{ id: 'gone', sheet_id: 's2' }] : [] }
  }
  const revert = () => applyConfigRevert(read, {
    id: 'revision', sheet_id: 's1', entity_type, entity_id: entity_type === 'view' ? 'v1' : 's1',
    action: 'update', before, after: {}, changed_keys: Object.keys(before),
  })
  const updates = () => asked.filter(({ sql }) => sql.startsWith('UPDATE'))
  strict.on = true
  await revert()
  expect(updates()).toHaveLength(1)
  asked.length = 0
  foreign = true
  await expect(revert()).rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE', status: 422 })
  expect(updates()).toHaveLength(0)
  strict.on = false
  asked.length = 0
  await revert()
  expect(asked).toHaveLength(1)
  expect(updates()).toHaveLength(1)
})

it('checks every person of a sharing list that a restored view brings back', async () => {
  const { applyConfigRevert } = await import('../../src/multitable/config-restore')
  strict.on = true
  // The group exists and is not one of this organization.
  const read = async (sql: string) => ({
    rows: sql.includes('FROM meta_views') ? [{}] : sql.includes('platform_member_groups') && !sql.includes('org_id') ? [{ id: 'foreign' }] : [],
  })
  await expect(applyConfigRevert(read, {
    id: 'revision', sheet_id: 's1', entity_type: 'view', entity_id: 'v1', action: 'update',
    before: { config: { publicForm: { allowedMemberGroupIds: ['foreign'] } } }, after: {}, changed_keys: ['config'],
  })).rejects.toMatchObject({ code: 'PRINCIPAL_NOT_IN_ORG', status: 422 })
})

describe('a refused reference where a route answers it itself', () => {
  const error = new CrossOrgReferenceError()

  it('is no failure of the learning results', async () => {
    const { default: express } = await import('express')
    const { default: request } = await import('supertest')
    const { createElearningAssignmentResultsRouter } = await import('../../src/routes/elearning-assignment-results')
    const router = createElearningAssignmentResultsRouter({
      db: { transaction: async () => { throw error } },
      env: { ELEARNING_ENABLED: 'true', ELEARNING_CONTENT_ENABLED: 'true', ELEARNING_ASSIGNMENT_ENABLED: 'true', ELEARNING_ASSIGNMENT_RESULTS_EXPORT_ENABLED: 'true' },
    })
    const reply = await request(express().use(router!)).get('/api/elearning/assignment-results/cohorts')
    expect([reply.status, reply.body]).toEqual([422, { error: 'CROSS_ORG_REFERENCE' }])
  })

  it('is no failure of the drafts of the assistant', async () => {
    const { assistantTableErrorResponse } = await import('../../src/routes/business-assistant-empty-table')
    const answered: unknown[] = []
    const res = { status: (code: number) => { answered.push(code); return res }, json: (body: unknown) => { answered.push(body); return res } }
    assistantTableErrorResponse(res as never, error)
    expect(answered).toEqual([422, { ok: false, error: { code: 'CROSS_ORG_REFERENCE', message: error.message } }])
  })
})
