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
/** Accounts and groups that exist and never belonged to the owner's organization. */
let elsewhere: string[] = []
const query = async (sql: string, params?: unknown[]): Promise<{ rows: unknown[] }> => {
  asked.push({ sql, params })
  const never = sql.includes('NOT EXISTS') || (sql.includes('platform_member_groups') && !sql.includes('org_id'))
  const known = never ? elsewhere : sql.includes('platform_member_groups') ? groups : members
  return { rows: (params?.[0] as string[]).filter(id => known.includes(id)).map(id => ({ id })) }
}

beforeEach(() => { asked.length = 0; members = []; groups = []; elsewhere = [] })
afterEach(() => { strict.on = false })

describe('the people an object of an organization may name', () => {
  it('compatibility mode refuses nobody and asks nothing', async () => {
    const named = { userIds: ['anybody'], groupIds: ['any-group'] }
    expect(await assertPrincipals(query, { sheetId: 's1' }, named)).toEqual(named)
    expect(await assertPrincipals(query, { sheetId: 's1' }, named, named)).toEqual(named)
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

  it('what was stored may name who left and what is gone, and the answer tells who is here now', async () => {
    strict.on = true
    members = ['u1']
    groups = ['g1']
    const named = { userIds: ['left', 'u1', 'left'], groupIds: ['g1', 'gone'] }
    expect(await assertPrincipals(query, { sheetId: 's1' }, named, named)).toEqual({ userIds: ['u1'], groupIds: ['g1'] })
    expect(asked.slice(2).map(({ params }) => params)).toEqual([[['left'], 's1'], [['gone']]])
    expect(asked[2].sql).toContain('NOT EXISTS')
    expect(asked[2].sql).toContain('os.id = $2')
  })

  it.each(['userIds', 'groupIds'] as const)('of the stored %s none may belong to another organization, and no other id may be added', async kind => {
    strict.on = true
    elsewhere = ['foreign']
    const check = (named: string[], stored: string[]) => assertPrincipals(query, { orgId: 'org-1' }, { [kind]: named }, { [kind]: stored })
    await expect(check(['left'], ['left', 'other'])).resolves.toEqual({ userIds: [], groupIds: [] })
    await expect(check(['left', 'foreign'], ['left', 'foreign'])).rejects.toBeInstanceOf(PrincipalNotInOrgError)
    asked.length = 0
    await expect(check(['left', 'added'], ['left'])).rejects.toBeInstanceOf(PrincipalNotInOrgError)
    expect(asked.map(({ params }) => params?.[0])).toEqual([['left', 'added'], ['left']])
  })

  it('nothing more is asked when everybody stored is still here', async () => {
    strict.on = true
    members = ['u1']
    groups = ['g1']
    const named = { userIds: ['u1'], groupIds: ['g1'] }
    expect(await assertPrincipals(query, { sheetId: 's1' }, named, named)).toEqual(named)
    expect(asked).toHaveLength(2)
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
