import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const strict = vi.hoisted(() => ({ on: false }))
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => strict.on,
}))

import {
  actingForSheet, BASES_OF_ORG_SQL, fenceOrgOf, isBaseInsideFence, isSheetInsideFence, SHEETS_OF_ORG_SQL, sheetsInsideFence,
} from '../../src/org/object-org'

const asked: Array<{ sql: string; params?: unknown[] }> = []
let answer: unknown[] = []
const query = async (sql: string, params?: unknown[]): Promise<{ rows: unknown[] }> => {
  asked.push({ sql, params })
  return { rows: answer }
}

beforeEach(() => { asked.length = 0; answer = [] })
afterEach(() => { strict.on = false })

describe('the organization fence around multitable objects', () => {
  it('compatibility mode fences nothing and asks nothing', async () => {
    expect(fenceOrgOf({})).toBeUndefined()
    expect([...await sheetsInsideFence(query, ['s1', 's2'], {})]).toEqual(['s1', 's2'])
    expect(await isBaseInsideFence(query, 'b1', { authenticatedTenantId: 'org-b' })).toBe(true)
    expect(await actingForSheet(query, 's1')).toEqual({})
    expect(asked).toEqual([])
  })

  it('strict mode: an access that names no organization reaches nothing, and nothing is asked', async () => {
    strict.on = true
    expect(fenceOrgOf({})).toBeNull()
    expect(fenceOrgOf({ authenticatedTenantId: '' })).toBeNull()
    expect(await isSheetInsideFence(query, 's1', {})).toBe(false)
    expect(await isBaseInsideFence(query, 'b1', {})).toBe(false)
    expect(asked).toEqual([])
  })

  it('strict mode asks for the organization of the session, of the started work without one', async () => {
    strict.on = true
    answer = [{ id: 's1' }]
    expect([...await sheetsInsideFence(query, ['s1', 's2', 's1'], { authenticatedTenantId: 'org-a', actingOrgId: 'org-b' })]).toEqual(['s1'])
    expect(await isSheetInsideFence(query, 's2', { actingOrgId: 'org-b' })).toBe(false)
    answer = [{ id: 'b1' }]
    expect(await isBaseInsideFence(query, 'b1', { authenticatedTenantId: 'org-a' })).toBe(true)
    expect(asked).toEqual([
      { sql: SHEETS_OF_ORG_SQL, params: [['s1', 's2'], 'org-a'] },
      { sql: SHEETS_OF_ORG_SQL, params: [['s2'], 'org-b'] },
      { sql: BASES_OF_ORG_SQL, params: [['b1'], 'org-a'] },
    ])
  })

  it('work without a session acts for the organization of its sheet', async () => {
    strict.on = true
    answer = [{ org_id: 'org-a' }]
    expect(await actingForSheet(query, 's1')).toEqual({ actingOrgId: 'org-a' })
    answer = [{ org_id: null }]
    expect(await actingForSheet(query, 's1')).toEqual({})
    answer = []
    expect(await actingForSheet(query, 's1')).toEqual({})
  })
})
