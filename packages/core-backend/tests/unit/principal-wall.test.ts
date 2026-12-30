import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const strict = vi.hoisted(() => ({ on: false }))
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => strict.on,
}))

import { orgGroupCondition, orgPeopleCondition, orgRosterCondition } from '../../src/org/org-directory-search'
import { assertPrincipals, keepPrincipals, PrincipalNotInOrgError } from '../../src/org/principal-wall'

const asked: Array<{ sql: string; params?: unknown[] }> = []
let members: string[] = []
let groups: string[] = []
const query = async (sql: string, params?: unknown[]): Promise<{ rows: unknown[] }> => {
  asked.push({ sql, params })
  const known = sql.includes('platform_member_groups') ? groups : members
  return { rows: (params?.[0] as string[]).filter(id => known.includes(id)).map(id => ({ id })) }
}

beforeEach(() => { asked.length = 0; members = []; groups = [] })
afterEach(() => { strict.on = false })

describe('the people an object of an organization may name', () => {
  it('compatibility mode refuses nobody and asks nothing', async () => {
    await assertPrincipals(query, { sheetId: 's1' }, { userIds: ['anybody'], groupIds: ['any-group'] })
    expect(await keepPrincipals(query, { baseId: 'b1' }, { userIds: ['anybody'] })).toEqual({ userIds: ['anybody'], groupIds: [] })
    expect(asked).toEqual([])
  })

  it('strict mode accepts members and groups of the owner\'s organization', async () => {
    strict.on = true
    members = ['u1', 'u2']
    groups = ['g1']
    await assertPrincipals(query, { sheetId: 's1' }, { userIds: ['u1', 'u2', 'u1'], groupIds: ['g1'] })
    await assertPrincipals(query, { baseId: 'b1' }, { userIds: ['u1'] })
    await assertPrincipals(query, { orgId: 'org-1' }, { userIds: ['u1'] })
    expect(asked.map(({ params }) => params)).toEqual([[['u1', 'u2'], 's1'], [['g1'], 's1'], [['u1'], 'b1'], [['u1'], 'org-1']])
    expect(asked[0].sql).toContain('os.id = $2')
    expect(asked[2].sql).toContain('own.id = $2')
    expect(asked[3].sql).toContain('uo.org_id = $2::text')
  })

  it('one person or group beside the organization refuses the whole write', async () => {
    strict.on = true
    members = ['u1']
    groups = ['g1']
    const refusal = { code: 'PRINCIPAL_NOT_IN_ORG', statusCode: 422, status: 422 }
    await expect(assertPrincipals(query, { sheetId: 's1' }, { userIds: ['u1', 'foreign'] })).rejects.toBeInstanceOf(PrincipalNotInOrgError)
    await expect(assertPrincipals(query, { sheetId: 's1' }, { userIds: ['u1'], groupIds: ['foreign'] })).rejects.toMatchObject(refusal)
  })

  it('keeps those that may stay, in their order', async () => {
    strict.on = true
    members = ['u1', 'u3']
    groups = ['g2']
    expect(await keepPrincipals(query, { sheetId: 's1' }, { userIds: ['u3', 'u2', 'u1'], groupIds: ['g1', 'g2'] }))
      .toEqual({ userIds: ['u3', 'u1'], groupIds: ['g2'] })
  })

  it('nobody named, no statement', async () => {
    strict.on = true
    await assertPrincipals(query, { sheetId: 's1' }, {})
    expect(asked).toEqual([])
  })
})

describe('the people and groups a list may offer', () => {
  it('compatibility mode leaves the statement and its values alone', () => {
    const params: unknown[] = ['%a%']
    expect(orgPeopleCondition({ authenticatedTenantId: 'org-1' }, 'u.id', params)).toBe('')
    expect(orgRosterCondition({ authenticatedTenantId: 'org-1' }, 'u.id', params)).toBe('')
    expect(orgGroupCondition({}, 'g.org_id', params)).toBe('')
    expect(params).toEqual(['%a%'])
  })

  it('strict mode offers the members of the acting organization, whatever alias the list uses', () => {
    strict.on = true
    const params: unknown[] = ['%a%']
    const people = orgPeopleCondition({ authenticatedTenantId: 'org-1' }, 'u.id', params)
    expect(people).toMatch(/^ AND u\.id IN \(SELECT uo\.user_id FROM user_orgs uo/)
    expect(people).toContain('uo.org_id = $2')
    expect(orgGroupCondition({ actingOrgId: 'org-2' }, 'g.org_id', params)).toBe(' AND g.org_id = $3')
    expect(params).toEqual(['%a%', 'org-1', 'org-2'])
  })

  it('a page that administers accounts asks for the membership, not for the state of the account', () => {
    strict.on = true
    const params: unknown[] = ['%a%']
    expect(orgRosterCondition({ actingOrgId: 'org-1' }, 'u.id', params))
      .toBe(' AND u.id IN (SELECT uo.user_id FROM user_orgs uo WHERE uo.is_active = true AND uo.org_id = $2)')
    expect(params).toEqual(['%a%', 'org-1'])
  })

  it('an access without an organization is offered nobody', () => {
    strict.on = true
    const params: unknown[] = []
    expect(orgPeopleCondition({}, 'u.id', params)).toBe(' AND FALSE')
    expect(orgRosterCondition({}, 'u.id', params)).toBe(' AND FALSE')
    expect(orgGroupCondition({}, 'g.org_id', params)).toBe(' AND FALSE')
    expect(params).toEqual([])
  })
})
