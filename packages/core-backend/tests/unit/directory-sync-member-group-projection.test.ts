import { describe, expect, it, vi } from 'vitest'
import {
  __directorySyncInternalsForTests,
  buildDirectoryProjectedGovernanceGrantSet,
  buildDirectoryProjectedMemberGroupPlans,
  createDirectoryIntegration,
  updateDirectoryIntegration,
} from '../../src/directory/directory-sync'

const poolQuery = vi.hoisted(() => vi.fn())
vi.mock('../../src/db/pg', () => ({ query: poolQuery, transaction: vi.fn() }))
const mode = vi.hoisted(() => ({ strict: false }))
vi.mock('../../src/org/multi-org-mode', async (original) => ({
  ...await original<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))

describe('directory member-group projection', () => {
  it('refuses a YiDa operator role when creating or editing directory defaults', async () => {
    const input = {
      name: 'Test', corpId: 'test', appKey: 'test', appSecret: 'test', memberGroupDefaultRoleIds: ['sales_user'],
    }
    poolQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM directory_integrations')) return { rows: [{ corp_id: input.corpId, config: {} }] }
      if (sql.includes('FROM roles')) return { rows: [{ id: 'sales_user' }] }
      if (sql.includes('FROM role_permissions')) return { rows: [{ role_id: 'sales_user', permission_code: 'admin:yida-operate' }] }
      throw new Error('Unexpected write')
    })
    const refusal = { name: 'DirectoryValidationError', message: expect.stringContaining('YiDa') }
    await expect(createDirectoryIntegration(input)).rejects.toMatchObject(refusal)
    await expect(updateDirectoryIntegration('dir-1', input)).rejects.toMatchObject(refusal)
  })

  it('skips a default that gained YiDa authority and still applies the other role and admission', async () => {
    const assigned: unknown[] = []
    const admitted: unknown[] = []
    const query = async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM platform_member_groups')) return { rows: [{ id: 'group', description: 'marker' }] }
      if (sql.includes('FROM role_permissions')) {
        expect(params).toEqual([['sales_user', 'crm_user']])
        return { rows: [
          { role_id: 'sales_user', permission_code: ' admin:yida-operate\t' },
          { role_id: 'crm_user', permission_code: 'admin:other' },
        ] }
      }
      if (sql.includes('INSERT INTO user_roles')) {
        assigned.push(params[1])
        return { rows: [{ user_id: 'user' }] }
      }
      if (sql.includes('INSERT INTO user_namespace_admissions')) admitted.push(params[1])
      return { rows: [] }
    }
    const result = await __directorySyncInternalsForTests.syncProjectedDepartmentMemberGroupsInTransaction(
      { query }, [{ externalDepartmentId: 'dept', marker: 'marker', name: 'Test', memberUserIds: ['user'] }],
      { defaultRoleIds: ['sales_user', 'crm_user'], defaultNamespaces: ['crm'], heldUserIds: new Set(['user']) },
      'system:test',
    )
    expect(assigned).toEqual(['crm_user'])
    expect(admitted).toEqual([['crm']])
    expect(result).toMatchObject({
      memberGroupDefaultRolesSkippedCount: 1,
      memberGroupDefaultRoleAssignmentsCount: 1,
      memberGroupDefaultNamespaceAdmissionsCount: 1,
    })
  })

  it('names the organization of the connection when it makes a group, instead of leaving that to the database', async () => {
    const project = async () => {
      const made: Array<{ sql: string; params: unknown[] }> = []
      const query = async (sql: string, params: unknown[] = []) => {
        if (!sql.includes('INSERT INTO platform_member_groups')) return { rows: [] }
        made.push({ sql, params })
        return { rows: [{ id: 'group' }] }
      }
      await __directorySyncInternalsForTests.syncProjectedDepartmentMemberGroupsInTransaction(
        { query }, [{ externalDepartmentId: 'dept', marker: 'dingtalk-sync-group:dir-1:dept', name: 'Test', memberUserIds: [] }],
        { orgId: 'org-b', defaultRoleIds: [], defaultNamespaces: [], heldUserIds: new Set() }, 'system:test',
      )
      expect(made).toHaveLength(1)
      return made[0]!
    }
    mode.strict = true
    try {
      const { sql, params } = await project()
      expect(sql).toMatch(/updated_at, org_id\s*\)\s*VALUES \(.*, \$4\)/)
      expect(params).toHaveLength(4)
      expect(params[3]).toBe('org-b')
    } finally { mode.strict = false }
    const { sql, params } = await project()
    expect(sql).not.toContain('org_id')
    expect(params).toHaveLength(3)
  })

  it('projects a selected department subtree to linked local users', () => {
    const departments = new Map([
      ['dept-root', { id: 'dept-root', parentId: null, name: '总部' }],
      ['dept-sales', { id: 'dept-sales', parentId: 'dept-root', name: '销售' }],
      ['dept-sales-east', { id: 'dept-sales-east', parentId: 'dept-sales', name: '华东销售' }],
      ['dept-finance', { id: 'dept-finance', parentId: 'dept-root', name: '财务' }],
    ])

    const plans = buildDirectoryProjectedMemberGroupPlans({
      integrationId: 'dir-1',
      integrationName: 'DingTalk CN',
      memberGroupSyncMode: 'sync_scoped_departments',
      memberGroupDepartmentIds: ['dept-sales'],
      departments,
      departmentPathMap: new Map([
        ['dept-root', '总部'],
        ['dept-sales', '总部 / 销售'],
        ['dept-sales-east', '总部 / 销售 / 华东销售'],
        ['dept-finance', '总部 / 财务'],
      ]),
      userDepartmentIdsByExternalUserId: new Map([
        ['ext-1', ['dept-sales']],
        ['ext-2', ['dept-sales-east']],
        ['ext-3', ['dept-finance']],
      ]),
      linkedUserIdByExternalUserId: new Map([
        ['ext-1', 'user-1'],
        ['ext-2', 'user-2'],
        ['ext-3', 'user-3'],
      ]),
    })

    expect(plans).toEqual([
      {
        externalDepartmentId: 'dept-sales',
        marker: 'dingtalk-sync-group:dir-1:dept-sales',
        name: '钉钉同步 · DingTalk CN · 总部 / 销售',
        memberUserIds: ['user-1', 'user-2'],
      },
    ])
  })

  it('returns no plans when member-group projection is disabled', () => {
    const plans = buildDirectoryProjectedMemberGroupPlans({
      integrationId: 'dir-1',
      integrationName: 'DingTalk CN',
      memberGroupSyncMode: 'disabled',
      memberGroupDepartmentIds: ['dept-sales'],
      departments: new Map([
        ['dept-sales', { id: 'dept-sales', parentId: null, name: '销售' }],
      ]),
      departmentPathMap: new Map([
        ['dept-sales', '销售'],
      ]),
      userDepartmentIdsByExternalUserId: new Map([
        ['ext-1', ['dept-sales']],
      ]),
      linkedUserIdByExternalUserId: new Map([
        ['ext-1', 'user-1'],
      ]),
    })

    expect(plans).toEqual([])
  })

  it('builds a deduplicated governance grant set for projected member groups', () => {
    const grantSet = buildDirectoryProjectedGovernanceGrantSet({
      plans: [
        {
          externalDepartmentId: 'dept-sales',
          marker: 'marker-1',
          name: '销售',
          memberUserIds: ['user-1', 'user-2'],
        },
        {
          externalDepartmentId: 'dept-sales-east',
          marker: 'marker-2',
          name: '华东销售',
          memberUserIds: ['user-2', 'user-3'],
        },
      ],
      defaultRoleIds: ['crm_user', 'crm_user', 'sales_user'],
      defaultNamespaces: ['crm', 'crm', 'sales'],
    })

    expect(grantSet).toEqual({
      userIds: ['user-1', 'user-2', 'user-3'],
      roleIds: ['crm_user', 'sales_user'],
      namespaces: ['crm', 'sales'],
    })
  })
})
