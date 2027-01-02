import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const strict = vi.hoisted(() => ({ on: false }))
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => strict.on,
}))

import { hasApprovalInstance, lockApprovalInstance } from '../../src/services/approval-instance-org-loader'

const ACTIVE = `SELECT 1 FROM orgs WHERE org_id = $1 AND status = 'active' FOR SHARE`
const instance = { id: 'i1', org_id: 'org-a' }
const asked: Array<{ sql: string; params?: unknown[] }> = []
let found: unknown[]
let active: unknown[]
const client = {
  query: async (sql: string, params?: unknown[]) => {
    asked.push({ sql, params })
    return { rows: sql === ACTIVE ? active : found }
  },
}

beforeEach(() => { asked.length = 0; found = [instance]; active = [{}] })
afterEach(() => { strict.on = false })

describe('the row lock of an approval', () => {
  it.each(['platform', 'any', 'batchHandler', 'bridge', 'route', 'remind'] as const)('%s: the statement of compatibility mode, and the organization in strict mode', async (statement) => {
    expect(await lockApprovalInstance(client, statement, 'i1', { authenticatedTenantId: 'org-a' })).toBe(instance)
    expect(asked).toEqual([{ sql: expect.stringMatching(/^SELECT (?!.*org_id)[^;]*\sFOR UPDATE$/s), params: ['i1'] }])
    const [{ sql }] = asked.splice(0)
    strict.on = true
    expect(await lockApprovalInstance(client, statement, 'i1', { authenticatedTenantId: 'org-a', actingOrgId: 'org-b' })).toBe(instance)
    expect(asked).toEqual([
      { sql: sql!.replace(/\s+FOR UPDATE$/, lock => ` AND approval_instances.org_id = $2${lock}`), params: ['i1', 'org-a'] },
      { sql: ACTIVE, params: ['org-a'] },
    ])
  })

  it('strict mode finds nothing without an organization, and asks nothing', async () => {
    strict.on = true
    for (const access of [{}, { authenticatedTenantId: '' }, { actingOrgId: undefined }]) {
      expect(await lockApprovalInstance(client, 'any', 'i1', access)).toBeUndefined()
    }
    expect(asked).toEqual([])
  })

  it('strict mode finds nothing while the organization is not active', async () => {
    strict.on = true
    active = []
    expect(await lockApprovalInstance(client, 'any', 'i1', { actingOrgId: 'org-a' })).toBeUndefined()
    found = []
    asked.length = 0
    expect(await lockApprovalInstance(client, 'any', 'i2', { actingOrgId: 'org-a' })).toBeUndefined()
    expect(asked).toHaveLength(1)
  })
})

describe('whether there is such an approval', () => {
  it('is not asked in compatibility mode', async () => {
    found = []
    expect(await hasApprovalInstance(client, 'i1', {})).toBe(true)
    expect(asked).toEqual([])
  })

  it('is asked for the organization in strict mode', async () => {
    strict.on = true
    expect(await hasApprovalInstance(client, 'i1', { authenticatedTenantId: 'org-a' })).toBe(true)
    expect(asked).toEqual([{ sql: 'SELECT 1 FROM approval_instances WHERE id = $1 AND approval_instances.org_id = $2', params: ['i1', 'org-a'] }])
    found = []
    expect(await hasApprovalInstance(client, 'i1', { authenticatedTenantId: 'org-b' })).toBe(false)
  })
})
