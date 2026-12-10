import express from 'express'
import request from 'supertest'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { configRevisionNoop } from './config-revision-mock'

type QueryResult = {
  rows: any[]
  rowCount?: number
}

type QueryHandler = (sql: string, params?: unknown[]) => QueryResult | Promise<QueryResult>

function unlockedRecordFixture<T extends Record<string, unknown>>(row: T) {
  return {
    ...row,
    locked: false,
    locked_by: null,
    locked_at: null,
  }
}

function createMockPool(
  queryHandler: QueryHandler,
  userPermissionMap: Record<string, string[]> = {},
) {
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    // SHEET LIVENESS (soft delete). `resolveSheetCapabilities` now reads `meta_sheets.deleted_at`
    // before any sheet-addressed work, and these fixtures predate that query — they answer only the
    // EXISTENCE form. Rather than enumerate sheet ids here (which would let a fixture drift out of
    // sync with what its own handler declares), translate the liveness read into the existence read
    // each test already answers, so every test keeps EXACTLY its original notion of which sheets are
    // there — including the cases that deliberately declare a sheet ABSENT and expect a 404.
    //
    // A handler that answers neither is treated as live: that is precisely the pre-change behaviour
    // (the routes did not ask), so those tests keep their original intent too.
    if (sql.includes('SELECT deleted_at FROM meta_sheets WHERE id = $1')) {
      try {
        const existing = await queryHandler('SELECT id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL', params)
        const found = (existing?.rows ?? []).length > 0
        return { rows: found ? [{ deleted_at: null }] : [], rowCount: found ? 1 : 0 }
      } catch {
        return { rows: [{ deleted_at: null }], rowCount: 1 }
      }
    }
    if (
      sql.includes('FROM meta_view_permissions')
      && !(sql.includes('FROM meta_view_permissions vp') && sql.includes('LEFT JOIN platform_member_groups g'))
    ) {
      return { rows: [], rowCount: 0 }
    }
    if (
      sql.includes('FROM field_permissions')
      && !(sql.includes('FROM field_permissions fp') && sql.includes('LEFT JOIN platform_member_groups g'))
    ) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('FROM record_permissions') && !sql.includes('FROM record_permissions rp')) return { rows: [], rowCount: 0 }
    if (sql.includes('SELECT id, sheet_id FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
      return { rows: [{ id: String(params?.[0] ?? ''), sheet_id: String(params?.[1] ?? '') }], rowCount: 1 }
    }
    if (sql.includes('SELECT pg_advisory_xact_lock(hashtext($1))')) {
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes('SELECT 1 FROM meta_sheets WHERE id = $1 FOR UPDATE')) {
      return { rows: [{}], rowCount: 1 }
    }
    if (sql.includes('DELETE FROM meta_links WHERE foreign_record_id IN (SELECT id FROM meta_records WHERE sheet_id = $1)')) {
      return { rows: [], rowCount: 0 }
    }
    if (
      sql.includes('SELECT perm_code FROM spreadsheet_permissions')
      && sql.includes('subject_type = $2')
      && sql.includes('subject_id = $3')
      && sql.includes('perm_code = ANY($4::text[])')
    ) {
      return { rows: [], rowCount: 0 }
    }
    if (
      sql.includes('FROM user_permissions up')
      && sql.includes('JOIN role_permissions rp ON rp.role_id = ur.role_id')
      && sql.includes('WHERE up.user_id = ANY($1::text[])')
    ) {
      const userIds = Array.isArray(params?.[0]) ? params[0].map(String) : []
      return {
        rows: userIds.flatMap((userId) =>
          (userPermissionMap[userId] ?? []).map((permissionCode) => ({
            user_id: userId,
            permission_code: permissionCode,
          })),
        ),
      }
    }
    if (sql.includes('FROM user_roles') && sql.includes('WHERE user_id = ANY($1::text[])') && sql.includes('role_id = $2')) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('SELECT role_id, permission_code FROM role_permissions WHERE role_id = ANY($1::text[])')) {
      const roleIds = Array.isArray(params?.[0]) ? params[0].map(String) : []
      const rows: Array<{ role_id: string; permission_code: string }> = []
      for (const roleId of roleIds) {
        const result = await queryHandler('SELECT permission_code FROM role_permissions WHERE role_id = $1', [roleId])
        for (const row of result.rows) {
          if (typeof row.permission_code === 'string') rows.push({ role_id: roleId, permission_code: row.permission_code })
        }
      }
      return { rows }
    }
    if (sql.includes('INSERT INTO meta_record_revisions')) {
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes('SELECT DISTINCT field_id FROM formula_dependencies')) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('FROM meta_record_subscriptions')) {
      return { rows: [], rowCount: 0 }
    }
    if (sql.includes('SELECT id, permissions') && sql.includes('FROM users') && sql.includes('WHERE id = ANY($1::text[])')) {
      const userIds = Array.isArray(params?.[0]) ? params[0].map(String) : []
      return {
        rows: userIds.map((userId) => ({
          id: userId,
          permissions: userPermissionMap[userId] ?? [],
        })),
      }
    }
    return queryHandler(sql, params)
  })
  const transaction = vi.fn(async (fn: (client: { query: typeof query }) => Promise<unknown>) => fn({ query }))
  return { query, transaction }
}

async function createApp(args: {
  tokenPerms?: string[]
  tokenRoles?: string[]
  requestPermissions?: string[]
  requestRole?: string
  userPermissionMap?: Record<string, string[]>
  queryHandler: QueryHandler
}) {
  vi.resetModules()
  vi.doMock('../../src/rbac/service', () => ({
    isAdmin: vi.fn().mockResolvedValue(false),
    userHasPermission: vi.fn().mockResolvedValue(false),
    listUserPermissions: vi.fn().mockImplementation(async (userId: string) => args.userPermissionMap?.[userId] ?? []),
    invalidateUserPerms: vi.fn(),
    getPermCacheStatus: vi.fn(),
  }))

  const { poolManager } = await import('../../src/integration/db/connection-pool')
  const { univerMetaRouter } = await import('../../src/routes/univer-meta')
  const mockPool = createMockPool(args.queryHandler, args.userPermissionMap)
  vi.spyOn(poolManager, 'get').mockReturnValue(mockPool as any)

  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    req.user = {
      id: 'user_sheet_acl_1',
      role: args.requestRole,
      permissions: args.requestPermissions,
      roles: args.tokenRoles ?? [],
      perms: args.tokenPerms ?? [],
    }
    next()
  })
  app.use('/api/multitable', univerMetaRouter())
  return { app, mockPool }
}

function undefinedTableError(tableName: string) {
  return Object.assign(new Error(`relation "${tableName}" does not exist`), { code: '42P01' })
}

function undefinedColumnError(columnName: string) {
  return Object.assign(new Error(`column ${columnName} does not exist`), { code: '42703' })
}

describe('Multitable sheet-scoped permissions API', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.resetModules()
  })

  test('narrows context and record actions when sheet permission is read-only', async () => {
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:write', 'comments:write'],
      queryHandler: async (sql, params) => {
        if (sql.includes('FROM meta_sheets s') && sql.includes('LEFT JOIN meta_bases')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Orders', description: 'Ops records' }],
          }
        }
        if (sql.includes('FROM meta_bases') && sql.includes('WHERE id = $1')) {
          expect(params).toEqual(['base_ops'])
          return {
            rows: [{ id: 'base_ops', name: 'Ops Base', icon: 'table', color: '#1677ff', owner_id: 'owner_1', workspace_id: 'workspace_1' }],
          }
        }
        if (sql.includes('FROM meta_sheets') && sql.includes('WHERE base_id = $1')) {
          expect(params).toEqual(['base_ops'])
          return {
            rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Orders', description: 'Ops records' }],
          }
        }
        if (sql.includes('FROM spreadsheet_permissions')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return {
            rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:read' }],
          }
        }
        if (sql.includes('FROM meta_views') && sql.includes('WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'view_grid', sheet_id: 'sheet_ops', name: 'Grid', type: 'grid', filter_info: {}, sort_info: {}, group_info: {}, hidden_field_ids: [], config: {} }],
          }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'fld_name', name: 'Name', type: 'string', property: {}, order: 1 }],
          }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Orders', description: 'Ops records' }],
          }
        }
        if (sql.includes('SELECT id, sheet_id, version, data, created_by, locked, locked_by, locked_at FROM meta_records WHERE id = $1')) {
          expect(params).toEqual(['rec_1'])
          return {
            rows: [unlockedRecordFixture({
              id: 'rec_1',
              sheet_id: 'sheet_ops',
              version: 3,
              data: { fld_name: 'Order A' },
              created_by: null,
            })],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const contextResponse = await request(app)
      .get('/api/multitable/context')
      .query({ sheetId: 'sheet_ops' })
      .expect(200)

    expect(contextResponse.body.data.capabilities).toEqual({
      canRead: true,
      canCreateRecord: false,
      canEditRecord: false,
      canDeleteRecord: false,
      canManageFields: false,
      canManageSheetAccess: false,
      canManageViews: false,
      canComment: true,
      canManageAutomation: false,
      canExport: true,
      canSendNotification: false,
      canSubmitApproval: false,
      pitResetEnabled: false, // T8-2: flag-off default ⇒ false (this actor is also not a sheet-admin, so false regardless)
      sheetRevertEnabled: false, // interim revert-execute master gate: flag-off default ⇒ false (also not a sheet-admin, so false regardless)
      personalViewsEnabled: false, // Slice 3: flag-off default ⇒ false (available to all readers when the flag is on)
      canDeleteSheet: false, // scoped spreadsheet:read only, no global schema authority, not a sheet admin
      canCopySheet: false, // copy-sheet S1 (ADR #6094): the base-write lookup is unanswered by this mock ⇒ fail-closed false
    })
    expect(contextResponse.body.data.viewPermissions).toEqual({
      view_grid: {
        canAccess: true,
        canConfigure: false,
        canDelete: false,
      },
    })
    expect(contextResponse.body.data.capabilityOrigin).toEqual({
      source: 'sheet-scope',
      hasSheetAssignments: true,
    })

    const recordResponse = await request(app)
      .get('/api/multitable/records/rec_1')
      .expect(200)

    expect(recordResponse.body.data.rowActions).toEqual({
      canEdit: false,
      canDelete: false,
      canComment: true,
    })
    expect(recordResponse.body.data.capabilities).toMatchObject({
      canRead: true,
      canEditRecord: false,
      canDeleteRecord: false,
    })
    expect(recordResponse.body.data.capabilityOrigin).toEqual({
      source: 'sheet-scope',
      hasSheetAssignments: true,
    })
    expect(mockPool.query).toHaveBeenCalledWith(
      expect.stringContaining('SELECT id, sheet_id FROM meta_records WHERE id = $1 AND sheet_id = $2'),
      ['rec_1', 'sheet_ops'],
    )
  })

  test('allows context when sheet read grant exists without global multitable permission', async () => {
    const { app } = await createApp({
      queryHandler: async (sql, params) => {
        if (sql.includes('FROM meta_sheets s') && sql.includes('LEFT JOIN meta_bases')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Orders', description: 'Ops records' }],
          }
        }
        if (sql.includes('FROM meta_bases') && sql.includes('WHERE id = $1')) {
          expect(params).toEqual(['base_ops'])
          return {
            rows: [{ id: 'base_ops', name: 'Ops Base', icon: 'table', color: '#1677ff', owner_id: 'owner_1', workspace_id: 'workspace_1' }],
          }
        }
        if (sql.includes('FROM meta_sheets') && sql.includes('WHERE base_id = $1')) {
          expect(params).toEqual(['base_ops'])
          return {
            rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Orders', description: 'Ops records' }],
          }
        }
        if (sql.includes('FROM spreadsheet_permissions')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return {
            rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:read' }],
          }
        }
        if (sql.includes('FROM meta_views') && sql.includes('WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'view_grid', sheet_id: 'sheet_ops', name: 'Grid', type: 'grid', filter_info: {}, sort_info: {}, group_info: {}, hidden_field_ids: [], config: {} }],
          }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'fld_name', name: 'Name', type: 'string', property: {}, order: 1 }],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/context')
      .query({ sheetId: 'sheet_ops' })
      .expect(200)

    expect(response.body.data.capabilities).toMatchObject({
      canRead: true,
      canCreateRecord: false,
      canEditRecord: false,
      canDeleteRecord: false,
      canManageFields: false,
      canManageSheetAccess: false,
      canManageViews: false,
      canComment: false,
    })
    expect(response.body.data.capabilityOrigin).toEqual({
      source: 'sheet-grant',
      hasSheetAssignments: true,
    })
    expect(response.body.data.sheet?.id).toBe('sheet_ops')
  })

  test('allows context when sheet write-own grant exists without global multitable permission', async () => {
    const { app } = await createApp({
      queryHandler: async (sql, params) => {
        if (sql.includes('FROM meta_sheets s') && sql.includes('LEFT JOIN meta_bases')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Orders', description: 'Ops records' }],
          }
        }
        if (sql.includes('FROM meta_bases') && sql.includes('WHERE id = $1')) {
          expect(params).toEqual(['base_ops'])
          return {
            rows: [{ id: 'base_ops', name: 'Ops Base', icon: 'table', color: '#1677ff', owner_id: 'owner_1', workspace_id: 'workspace_1' }],
          }
        }
        if (sql.includes('FROM meta_sheets') && sql.includes('WHERE base_id = $1')) {
          expect(params).toEqual(['base_ops'])
          return {
            rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Orders', description: 'Ops records' }],
          }
        }
        if (sql.includes('FROM spreadsheet_permissions')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return {
            rows: [
              { sheet_id: 'sheet_ops', perm_code: 'spreadsheet:read' },
              { sheet_id: 'sheet_ops', perm_code: 'spreadsheet:write-own' },
            ],
          }
        }
        if (sql.includes('FROM meta_views') && sql.includes('WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'view_grid', sheet_id: 'sheet_ops', name: 'Grid', type: 'grid', filter_info: {}, sort_info: {}, group_info: {}, hidden_field_ids: [], config: {} }],
          }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'fld_name', name: 'Name', type: 'string', property: {}, order: 1 }],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/context')
      .query({ sheetId: 'sheet_ops' })
      .expect(200)

    expect(response.body.data.capabilities).toMatchObject({
      canRead: true,
      canCreateRecord: true,
      canEditRecord: true,
      canDeleteRecord: true,
      canManageFields: false,
      canManageSheetAccess: false,
      canManageViews: false,
      canComment: false,
    })
    expect(response.body.data.sheet?.id).toBe('sheet_ops')
  })

  test('rejects context when neither global multitable permission nor sheet grant exists', async () => {
    const { app } = await createApp({
      queryHandler: async (sql, params) => {
        if (sql.includes('FROM meta_sheets s') && sql.includes('LEFT JOIN meta_bases')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Orders', description: 'Ops records' }],
          }
        }
        if (sql.includes('FROM meta_bases') && sql.includes('WHERE id = $1')) {
          expect(params).toEqual(['base_ops'])
          return {
            rows: [{ id: 'base_ops', name: 'Ops Base', icon: 'table', color: '#1677ff', owner_id: 'owner_1', workspace_id: 'workspace_1' }],
          }
        }
        if (sql.includes('FROM meta_sheets') && sql.includes('WHERE base_id = $1')) {
          expect(params).toEqual(['base_ops'])
          return {
            rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Orders', description: 'Ops records' }],
          }
        }
        if (sql.includes('FROM spreadsheet_permissions')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [] }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/context')
      .query({ sheetId: 'sheet_ops' })
      .expect(403)

    expect(response.body).toEqual({
      ok: false,
      error: { code: 'FORBIDDEN', message: 'Insufficient permissions' },
    })
  })

  test('allows view when sheet read grant exists without global multitable permission', async () => {
    const { app } = await createApp({
      queryHandler: async (sql, params) => {
        if (sql.includes('FROM spreadsheet_permissions')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return {
            rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:read', subject_type: 'user' }],
          }
        }
        if (sql.includes('SELECT id, name FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', name: 'Orders' }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'fld_name', name: 'Name', type: 'string', property: {}, order: 1 }],
          }
        }
        if (sql.includes('SELECT id, version, data, locked, locked_by, locked_at FROM meta_records WHERE sheet_id = $1 ORDER BY created_at ASC, id ASC')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [] }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/view')
      .query({ sheetId: 'sheet_ops' })
      .expect(200)

    expect(response.body.data.meta.capabilityOrigin).toEqual({
      source: 'sheet-grant',
      hasSheetAssignments: true,
    })
    expect(response.body.data.meta.permissions.fieldPermissions).toEqual({
      fld_name: {
        visible: true,
        readOnly: true,
      },
    })
    expect(response.body.data.meta.permissions.rowActions).toEqual({
      canEdit: false,
      canDelete: false,
      canComment: false,
    })
  })

  test('allows form and record context when sheet write-own grant exists without global multitable permission', async () => {
    const { app } = await createApp({
      queryHandler: async (sql, params) => {
        if (sql.includes('FROM spreadsheet_permissions')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return {
            rows: [
              { sheet_id: 'sheet_ops', perm_code: 'spreadsheet:read', subject_type: 'user' },
              { sheet_id: 'sheet_ops', perm_code: 'spreadsheet:write-own', subject_type: 'user' },
            ],
          }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Orders', description: null }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'fld_name', name: 'Name', type: 'string', property: {}, order: 1 }],
          }
        }
        if (sql.includes('SELECT id, version, data, created_by FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
          expect(params).toEqual(['rec_owned', 'sheet_ops'])
          return {
            rows: [{ id: 'rec_owned', version: 3, data: { fld_name: 'Mine' }, created_by: 'user_sheet_acl_1' }],
          }
        }
        if (sql.includes('SELECT id, sheet_id, version, data, created_by, locked, locked_by, locked_at FROM meta_records WHERE id = $1')) {
          expect(params).toEqual(['rec_owned'])
          return {
            rows: [unlockedRecordFixture({
              id: 'rec_owned',
              sheet_id: 'sheet_ops',
              version: 3,
              data: { fld_name: 'Mine' },
              created_by: 'user_sheet_acl_1',
            })],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const formResponse = await request(app)
      .get('/api/multitable/form-context')
      .query({ sheetId: 'sheet_ops', recordId: 'rec_owned' })
      .expect(200)

    expect(formResponse.body.data.capabilities).toMatchObject({
      canRead: true,
      canCreateRecord: true,
      canEditRecord: true,
      canDeleteRecord: true,
    })
    expect(formResponse.body.data.rowActions).toEqual({
      canEdit: true,
      canDelete: true,
      canComment: false,
    })

    const recordResponse = await request(app)
      .get('/api/multitable/records/rec_owned')
      .expect(200)

    expect(recordResponse.body.data.capabilities).toMatchObject({
      canRead: true,
      canCreateRecord: true,
      canEditRecord: true,
      canDeleteRecord: true,
    })
    expect(recordResponse.body.data.rowActions).toEqual({
      canEdit: true,
      canDelete: true,
      canComment: false,
    })
  })

  test('rejects view, form-context, and record context when neither global multitable permission nor sheet grant exists', async () => {
    const { app } = await createApp({
      queryHandler: async (sql, params) => {
        if (sql.includes('FROM spreadsheet_permissions')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [] }
        }
        if (sql.includes('SELECT id, sheet_id, version, data, created_by, locked, locked_by, locked_at FROM meta_records WHERE id = $1')) {
          expect(params).toEqual(['rec_1'])
          return {
            rows: [unlockedRecordFixture({
              id: 'rec_1',
              sheet_id: 'sheet_ops',
              version: 1,
              data: { fld_name: 'Blocked' },
              created_by: 'user_sheet_acl_2',
            })],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    await request(app)
      .get('/api/multitable/view')
      .query({ sheetId: 'sheet_ops' })
      .expect(403)

    await request(app)
      .get('/api/multitable/form-context')
      .query({ sheetId: 'sheet_ops' })
      .expect(403)

    await request(app)
      .get('/api/multitable/records/rec_1')
      .expect(403)
  })

  test('rejects create, patch, delete, and form submit when sheet permission is read-only', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:write', 'comments:write'],
      queryHandler: async (sql, params) => {
        if (sql.includes('FROM spreadsheet_permissions')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return {
            rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:read' }],
          }
        }
        if (sql.includes('SELECT id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops' }] }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_form_ops'])
          return {
            rows: [{ id: 'view_form_ops', sheet_id: 'sheet_ops', name: 'Form', type: 'form', filter_info: {}, sort_info: {}, group_info: {}, hidden_field_ids: [], config: {} }],
          }
        }
        if (
          sql.includes('SELECT id, sheet_id FROM meta_records WHERE id = $1')
          || sql.includes('SELECT id, sheet_id, created_by, locked, locked_by, created_at, updated_at FROM meta_records WHERE id = $1')
        ) {
          expect(params).toEqual(['rec_1'])
          return {
            rows: [unlockedRecordFixture({
              id: 'rec_1',
              sheet_id: 'sheet_ops',
              created_by: 'user_sheet_acl_2',
              created_at: '2026-01-01T00:00:00.000Z',
              updated_at: '2026-01-01T00:00:00.000Z',
            })],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const createResponse = await request(app)
      .post('/api/multitable/records')
      .send({ sheetId: 'sheet_ops', data: { fld_name: 'Blocked create' } })
      .expect(403)
    expect(createResponse.body).toEqual({
      ok: false,
      error: { code: 'FORBIDDEN', message: 'Insufficient permissions' },
    })

    const patchResponse = await request(app)
      .patch('/api/multitable/records/rec_1')
      .send({ data: { fld_name: 'Blocked patch' } })
      .expect(403)
    expect(patchResponse.body).toEqual({
      ok: false,
      error: { code: 'FORBIDDEN', message: 'Insufficient permissions' },
    })

    const deleteResponse = await request(app)
      .delete('/api/multitable/records/rec_1')
      .expect(403)
    expect(deleteResponse.body).toEqual({
      ok: false,
      error: { code: 'FORBIDDEN', message: 'Insufficient permissions' },
    })

    const submitResponse = await request(app)
      .post('/api/multitable/views/view_form_ops/submit')
      .send({ data: { fld_name: 'Blocked submit' } })
      .expect(403)
    expect(submitResponse.body).toEqual({
      ok: false,
      error: { code: 'FORBIDDEN', message: 'Insufficient permissions' },
    })
  })

  test('returns owner-scoped row action overrides when sheet permission is write-own', async () => {
    const { app } = await createApp({
      tokenPerms: ['comments:write'],
      queryHandler: async (sql, params) => {
        if (sql.includes('FROM spreadsheet_permissions')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return {
            rows: [
              { sheet_id: 'sheet_ops', perm_code: 'spreadsheet:read' },
              { sheet_id: 'sheet_ops', perm_code: 'spreadsheet:write-own' },
            ],
          }
        }
        if (sql.includes('SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_grid_owner'])
          return {
            rows: [{ id: 'view_grid_owner', sheet_id: 'sheet_ops', name: 'Owner Grid', type: 'grid', filter_info: {}, sort_info: {}, group_info: {}, hidden_field_ids: [], config: {} }],
          }
        }
        if (sql.includes('SELECT id, name FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', name: 'Ops' }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'fld_name', name: 'Name', type: 'string', property: {}, order: 1 }],
          }
        }
        if (
          sql.includes('SELECT id, version, data, COUNT(*) OVER()::int AS total')
          || sql.includes('SELECT id, version, data, locked, locked_by, locked_at FROM meta_records WHERE sheet_id = $1 ORDER BY created_at ASC, id ASC')
        ) {
          expect(params?.[0]).toBe('sheet_ops')
          return {
            rows: [
              unlockedRecordFixture({ id: 'rec_owned', version: 1, data: { fld_name: 'Mine' }, total: 2 }),
              unlockedRecordFixture({ id: 'rec_foreign', version: 1, data: { fld_name: 'Theirs' }, total: 2 }),
            ],
          }
        }
        if (sql.includes('SELECT id, created_by FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])')) {
          expect(params).toEqual(['sheet_ops', ['rec_owned', 'rec_foreign']])
          return {
            rows: [
              { id: 'rec_owned', created_by: 'user_sheet_acl_1' },
              { id: 'rec_foreign', created_by: 'user_sheet_acl_2' },
            ],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/view')
      .query({ viewId: 'view_grid_owner' })
      .expect(200)

    expect(response.body.data.meta.permissions.rowActions).toEqual({
      canEdit: false,
      canDelete: false,
      canComment: true,
    })
    expect(response.body.data.meta.permissions.rowActionOverrides).toEqual({
      rec_owned: {
        canEdit: true,
        canDelete: true,
        canComment: true,
      },
    })
  })

  test('returns record-specific row actions and rejects foreign patch/delete when sheet permission is write-own without global multitable permission', async () => {
    const { app } = await createApp({
      tokenPerms: ['comments:write'],
      queryHandler: async (sql, params) => {
        if (sql.includes('FROM spreadsheet_permissions')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return {
            rows: [
              { sheet_id: 'sheet_ops', perm_code: 'spreadsheet:read' },
              { sheet_id: 'sheet_ops', perm_code: 'spreadsheet:write-own' },
            ],
          }
        }
        if (
          sql.includes('SELECT id, sheet_id, version, data, created_by, locked, locked_by, locked_at FROM meta_records WHERE id = $1')
          || sql.includes('SELECT id, sheet_id, version, data FROM meta_records WHERE id = $1')
        ) {
          const recordId = String(params?.[0] ?? '')
          return {
            rows: [unlockedRecordFixture({
              id: recordId,
              sheet_id: 'sheet_ops',
              version: recordId === 'rec_owned' ? 3 : 4,
              data: { fld_name: recordId === 'rec_owned' ? 'Mine' : 'Theirs' },
              created_by: recordId === 'rec_owned' ? 'user_sheet_acl_1' : 'user_sheet_acl_2',
            })],
          }
        }
        if (
          sql.includes('SELECT id, sheet_id, created_by, locked, locked_by, created_at, updated_at FROM meta_records WHERE id = $1')
          || sql.includes('SELECT id, sheet_id FROM meta_records WHERE id = $1')
        ) {
          const recordId = String(params?.[0] ?? '')
          return {
            rows: [unlockedRecordFixture({
              id: recordId,
              sheet_id: 'sheet_ops',
              created_by: recordId === 'rec_owned' ? 'user_sheet_acl_1' : 'user_sheet_acl_2',
              created_at: '2026-01-01T00:00:00.000Z',
              updated_at: '2026-01-01T00:00:00.000Z',
            })],
          }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'fld_name', name: 'Name', type: 'string', property: {}, order: 1 }],
          }
        }
        if (
          sql.includes('SELECT id, version, data, created_by, locked, locked_by FROM meta_records WHERE id = $1 AND sheet_id = $2 FOR UPDATE')
          || sql.includes('SELECT id, version, created_by FROM meta_records WHERE id = $1 AND sheet_id = $2 FOR UPDATE')
        ) {
          const recordId = String(params?.[0] ?? '')
          return {
            rows: [unlockedRecordFixture({
              id: recordId,
              version: recordId === 'rec_owned' ? 3 : 4,
              data: { fld_name: recordId === 'rec_owned' ? 'Mine' : 'Theirs' },
              created_by: recordId === 'rec_owned' ? 'user_sheet_acl_1' : 'user_sheet_acl_2',
            })],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const ownedResponse = await request(app)
      .get('/api/multitable/records/rec_owned')
      .expect(200)
    expect(ownedResponse.body.data.rowActions).toEqual({
      canEdit: true,
      canDelete: true,
      canComment: true,
    })

    const foreignResponse = await request(app)
      .get('/api/multitable/records/rec_foreign')
      .expect(200)
    expect(foreignResponse.body.data.rowActions).toEqual({
      canEdit: false,
      canDelete: false,
      canComment: true,
    })

    const patchResponse = await request(app)
      .patch('/api/multitable/records/rec_foreign')
      .send({ data: { fld_name: 'Blocked patch' } })
      .expect(403)
    expect(patchResponse.body).toEqual({
      ok: false,
      error: { code: 'FORBIDDEN', message: 'Record editing is not allowed for this row' },
    })

    const deleteResponse = await request(app)
      .delete('/api/multitable/records/rec_foreign')
      .expect(403)
    expect(deleteResponse.body).toEqual({
      ok: false,
      error: { code: 'FORBIDDEN', message: 'Record deletion is not allowed for this row' },
    })
  })

  test('allows create, form submit, patch, and own delete when sheet permission is write-own without global multitable permission', async () => {
    const records = new Map<string, { id: string; sheetId: string; version: number; data: Record<string, unknown>; createdBy: string | null }>([
      ['rec_owned', { id: 'rec_owned', sheetId: 'sheet_ops', version: 3, data: { fld_name: 'Mine' }, createdBy: 'user_sheet_acl_1' }],
    ])

    const { app } = await createApp({
      tokenPerms: ['comments:write'],
      queryHandler: async (sql, params) => {
        if (sql.includes('FROM spreadsheet_permissions')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return {
            rows: [
              { sheet_id: 'sheet_ops', perm_code: 'spreadsheet:read', subject_type: 'user' },
              { sheet_id: 'sheet_ops', perm_code: 'spreadsheet:write-own', subject_type: 'user' },
            ],
          }
        }
        if (sql.includes('SELECT id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops' }] }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_form_ops'])
          return {
            rows: [{
              id: 'view_form_ops',
              sheet_id: 'sheet_ops',
              name: 'Ops Form',
              type: 'form',
              filter_info: {},
              sort_info: {},
              group_info: {},
              hidden_field_ids: [],
              config: {},
            }],
          }
        }
        if (sql.includes('SELECT id, type, property FROM meta_fields WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'fld_name', type: 'string', property: {} }],
          }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'fld_name', name: 'Name', type: 'string', property: {}, order: 1 }],
          }
        }
        if (sql.includes('SELECT id, name, type, property FROM meta_fields WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'fld_name', name: 'Name', type: 'string', property: {} }],
          }
        }
        if (sql.includes('INSERT INTO meta_records (id, sheet_id, data, version, created_by')) {
          const [recordId, sheetId, dataJson] = params as [string, string, string]
          const createdBy = String(params?.[3] ?? '')
          const next = {
            id: recordId,
            sheetId,
            version: 1,
            data: JSON.parse(dataJson),
            createdBy,
          }
          records.set(recordId, next)
          return { rows: [{ id: recordId, version: 1 }] }
        }
        if (
          sql.includes('SELECT id, version, data, locked, locked_by, locked_at FROM meta_records WHERE id = $1 AND sheet_id = $2')
          || sql.includes('SELECT id, version, data FROM meta_records WHERE id = $1 AND sheet_id = $2')
        ) {
          const recordId = String(params?.[0] ?? '')
          expect(params?.[1]).toEqual('sheet_ops')
          const row = records.get(recordId)
          return {
            rows: row ? [unlockedRecordFixture({ id: row.id, version: row.version, data: row.data })] : [],
          }
        }
        if (
          sql.includes('SELECT id, version, data, created_by, locked, locked_by FROM meta_records WHERE sheet_id = $1 AND id = $2 FOR UPDATE')
          || sql.includes('SELECT id, version, created_by FROM meta_records WHERE sheet_id = $1 AND id = $2 FOR UPDATE')
        ) {
          expect(params?.[0]).toEqual('sheet_ops')
          const recordId = String(params?.[1] ?? '')
          const row = records.get(recordId)
          return {
            rows: row
              ? [unlockedRecordFixture({ id: row.id, version: row.version, data: row.data, created_by: row.createdBy })]
              : [],
          }
        }
        if (
          sql.includes('SELECT id, version, data, created_by, locked, locked_by FROM meta_records WHERE id = $1 AND sheet_id = $2 FOR UPDATE')
          || sql.includes('SELECT id, version, created_by FROM meta_records WHERE id = $1 AND sheet_id = $2 FOR UPDATE')
        ) {
          expect(params?.[1]).toEqual('sheet_ops')
          const recordId = String(params?.[0] ?? '')
          const row = records.get(recordId)
          return {
            rows: row
              ? [unlockedRecordFixture({ id: row.id, version: row.version, data: row.data, created_by: row.createdBy })]
              : [],
          }
        }
        if (sql.includes('UPDATE meta_records') && sql.includes('WHERE sheet_id = $2 AND id = $3')) {
          const patch = JSON.parse(String(params?.[0] ?? '{}')) as Record<string, unknown>
          const recordId = String(params?.[2] ?? '')
          const row = records.get(recordId)
          if (!row) return { rows: [] }
          row.version += 1
          row.data = { ...row.data, ...patch }
          records.set(recordId, row)
          return { rows: [{ version: row.version }] }
        }
        if (sql.includes('UPDATE meta_records') && sql.includes('WHERE id = $2 AND sheet_id = $3')) {
          const patch = JSON.parse(String(params?.[0] ?? '{}')) as Record<string, unknown>
          const recordId = String(params?.[1] ?? '')
          const row = records.get(recordId)
          if (!row) return { rows: [] }
          row.version += 1
          row.data = { ...row.data, ...patch }
          records.set(recordId, row)
          return { rows: [{ version: row.version }] }
        }
        if (sql.includes('SELECT record_id FROM meta_links WHERE foreign_record_id = ANY($1::text[])')) {
          expect(params).toEqual([['rec_owned']])
          return { rows: [] }
        }
        if (sql.includes('SELECT id, sheet_id, created_by, locked, locked_by, created_at, updated_at FROM meta_records WHERE id = $1')) {
          expect(params).toEqual(['rec_owned'])
          const row = records.get('rec_owned')
          return {
            rows: row
              ? [unlockedRecordFixture({
                  id: row.id,
                  sheet_id: row.sheetId,
                  created_by: row.createdBy,
                  created_at: '2026-01-01T00:00:00.000Z',
                  updated_at: '2026-01-01T00:00:00.000Z',
                })]
              : [],
          }
        }
        if (sql.includes('SELECT id, sheet_id FROM meta_records WHERE id = $1')) {
          expect(params).toEqual(['rec_owned'])
          const row = records.get('rec_owned')
          return {
            rows: row ? [{ id: row.id, sheet_id: row.sheetId }] : [],
          }
        }
        if (
          sql.includes('SELECT id, sheet_id, version, data FROM meta_records WHERE id = $1 FOR UPDATE')
          || sql.includes('SELECT id, sheet_id, version FROM meta_records WHERE id = $1 FOR UPDATE')
        ) {
          expect(params).toEqual(['rec_owned'])
          const row = records.get('rec_owned')
          return {
            rows: row ? [{ id: row.id, sheet_id: row.sheetId, version: row.version, data: row.data }] : [],
          }
        }
        if (sql.includes('DELETE FROM meta_links WHERE record_id = $1 OR foreign_record_id = $1')) {
          expect(params).toEqual(['rec_owned'])
          return { rows: [] }
        }
        if (sql.includes('SELECT base_id FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ base_id: 'base_ops' }] }
        }
        if (sql.includes('INSERT INTO meta_records_trash')) {
          expect(params?.slice(0, 3)).toEqual(['rec_owned', 'sheet_ops', 'base_ops'])
          return { rows: [], rowCount: 1 }
        }
        if (sql.includes('DELETE FROM meta_records WHERE id = $1')) {
          expect(params).toEqual(['rec_owned'])
          records.delete('rec_owned')
          return { rows: [] }
        }
        // D-1c slice ① (ratified 2026-07-13): form-submit CREATE/EDIT now emit a same-txn revision (the
        // fix — this route previously mutated meta_records with no revision at all).
        if (sql.includes('INSERT INTO meta_record_revisions')) {
          return { rows: [] }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const createResponse = await request(app)
      .post('/api/multitable/records')
      .send({ sheetId: 'sheet_ops', data: { fld_name: 'Created via grid' } })
      .expect(200)
    expect(createResponse.body.data.record).toMatchObject({
      version: 1,
      data: { fld_name: 'Created via grid' },
    })

    const submitResponse = await request(app)
      .post('/api/multitable/views/view_form_ops/submit')
      .send({ data: { fld_name: 'Created via form' } })
      .expect(200)
    expect(submitResponse.body.data.mode).toBe('create')
    expect(submitResponse.body.data.record).toMatchObject({
      version: 1,
      data: { fld_name: 'Created via form' },
    })

    const patchResponse = await request(app)
      .post('/api/multitable/patch')
      .send({
        sheetId: 'sheet_ops',
        changes: [{
          recordId: 'rec_owned',
          fieldId: 'fld_name',
          value: 'Mine updated',
          expectedVersion: 3,
        }],
      })
      .expect(200)
    expect(patchResponse.body.data.updated).toEqual([{ recordId: 'rec_owned', version: 4 }])
    expect(records.get('rec_owned')?.data).toEqual({ fld_name: 'Mine updated' })

    const directPatchResponse = await request(app)
      .patch('/api/multitable/records/rec_owned')
      .send({ data: { fld_name: 'Mine updated directly' }, expectedVersion: 4 })
      .expect(200)
    expect(directPatchResponse.body.data.record).toMatchObject({
      id: 'rec_owned',
      version: 5,
      data: { fld_name: 'Mine updated directly' },
    })
    expect(records.get('rec_owned')?.data).toEqual({ fld_name: 'Mine updated directly' })

    const deleteResponse = await request(app)
      .delete('/api/multitable/records/rec_owned')
      .expect(200)
    expect(deleteResponse.body).toEqual({
      ok: true,
      data: { deleted: 'rec_owned' },
    })
    expect(records.has('rec_owned')).toBe(false)
  })

  test('rejects field, view, person preset, and sheet management when sheet permission is read-only', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:write'],
      queryHandler: async (sql, params) => {
        if (sql.includes('FROM spreadsheet_permissions')) {
          if (JSON.stringify(params) === JSON.stringify(['user_sheet_acl_1', ['sheet_ops']])) {
            return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:read' }] }
          }
        }
        if (sql.includes('SELECT id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops' }] }
        }
        if (sql.includes('SELECT id FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops' }] }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('SELECT id, sheet_id FROM meta_fields WHERE id = $1')) {
          expect(params).toEqual(['fld_title'])
          return { rows: [{ id: 'fld_title', sheet_id: 'sheet_ops' }] }
        }
        if (sql.includes('SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_grid'])
          return {
            rows: [{ id: 'view_grid', sheet_id: 'sheet_ops', name: 'Grid', type: 'grid', filter_info: {}, sort_info: {}, group_info: {}, hidden_field_ids: [], config: {} }],
          }
        }
        if (sql.includes('SELECT id, sheet_id FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_grid'])
          return { rows: [{ id: 'view_grid', sheet_id: 'sheet_ops' }] }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const responses = [
      await request(app).post('/api/multitable/fields').send({ sheetId: 'sheet_ops', name: 'Blocked Field', type: 'string' }),
      await request(app).post('/api/multitable/person-fields/prepare').send({ sheetId: 'sheet_ops' }),
      await request(app).patch('/api/multitable/fields/fld_title').send({ name: 'Blocked rename' }),
      await request(app).delete('/api/multitable/fields/fld_title'),
      await request(app).post('/api/multitable/views').send({ sheetId: 'sheet_ops', name: 'Blocked View', type: 'grid' }),
      await request(app).patch('/api/multitable/views/view_grid').send({ name: 'Blocked view rename' }),
      await request(app).delete('/api/multitable/views/view_grid'),
    ]

    for (const response of responses) {
      expect(response.status).toBe(403)
      expect(response.body).toEqual({
        ok: false,
        error: { code: 'FORBIDDEN', message: 'Insufficient permissions' },
      })
    }

    // The sheet delete is refused too — split out only because its refusal now NAMES the authority
    // that would be accepted instead of the generic 'Insufficient permissions'. Same 403, more useful.
    const sheetDelete = await request(app).delete('/api/multitable/sheets/sheet_ops')
    expect(sheetDelete.status).toBe(403)
    expect(sheetDelete.body.error.code).toBe('FORBIDDEN')
    expect(sheetDelete.body.error.message).toContain('multitable:manage-schema')
  })

  test('lists fields and views when sheet permission is read-only without global multitable permission', async () => {
    const { app } = await createApp({
      queryHandler: async (sql, params) => {
        if (sql.includes('FROM spreadsheet_permissions')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:read', subject_type: 'user' }] }
        }
        if (sql.includes('SELECT id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops' }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'fld_title', name: 'Title', type: 'string', property: {}, order: 0 }] }
        }
        if (sql.includes('SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE sheet_id = $1 ORDER BY created_at ASC LIMIT 200')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [
              {
                id: 'view_grid',
                sheet_id: 'sheet_ops',
                name: 'Grid',
                type: 'grid',
                filter_info: {},
                sort_info: {},
                group_info: {},
                hidden_field_ids: [],
                config: {},
              },
            ],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const fieldsResponse = await request(app)
      .get('/api/multitable/fields')
      .query({ sheetId: 'sheet_ops' })
      .expect(200)

    expect(fieldsResponse.body.data.fields).toEqual([
      { id: 'fld_title', name: 'Title', type: 'string', property: {}, order: 0 },
    ])

    const viewsResponse = await request(app)
      .get('/api/multitable/views')
      .query({ sheetId: 'sheet_ops' })
      .expect(200)

    expect(viewsResponse.body.data.views).toEqual([
      {
        id: 'view_grid',
        sheetId: 'sheet_ops',
        name: 'Grid',
        type: 'grid',
        filterInfo: {},
        sortInfo: {},
        groupInfo: {},
        hiddenFieldIds: [],
        config: {},
      },
    ])
  })

  test('allows field and view management when sheet permission is write without global multitable permission', async () => {
    const fields = new Map<string, any>([
      ['fld_title', { id: 'fld_title', sheet_id: 'sheet_ops', name: 'Title', type: 'string', property: {}, order: 0 }],
      ['fld_priority', { id: 'fld_priority', sheet_id: 'sheet_ops', name: 'Priority', type: 'string', property: {}, order: 1 }],
      ['fld_person_user_id', { id: 'fld_person_user_id', sheet_id: 'sheet_people', name: 'User ID', type: 'string', property: {}, order: 0 }],
      ['fld_person_name', { id: 'fld_person_name', sheet_id: 'sheet_people', name: 'Name', type: 'string', property: {}, order: 1 }],
      ['fld_person_email', { id: 'fld_person_email', sheet_id: 'sheet_people', name: 'Email', type: 'string', property: {}, order: 2 }],
      ['fld_person_avatar', { id: 'fld_person_avatar', sheet_id: 'sheet_people', name: 'Avatar URL', type: 'string', property: {}, order: 3 }],
    ])
    const views = new Map<string, any>([
      ['view_grid', { id: 'view_grid', sheet_id: 'sheet_ops', name: 'Grid', type: 'grid', filter_info: {}, sort_info: {}, group_info: {}, hidden_field_ids: [], config: {} }],
    ])

    const fieldsForSheet = (sheetId: string) =>
      Array.from(fields.values())
        .filter((field) => field.sheet_id === sheetId)
        .sort((a, b) => Number(a.order ?? 0) - Number(b.order ?? 0) || String(a.id).localeCompare(String(b.id)))

    const viewsForSheet = (sheetId: string) =>
      Array.from(views.values()).filter((view) => view.sheet_id === sheetId)

    const { app } = await createApp({
      queryHandler: async (sql, params) => {
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:write', subject_type: 'user' }] }
        }
        if (sql.includes('FROM meta_sheets s') && sql.includes('LEFT JOIN meta_bases')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }],
          }
        }
        if (sql.includes('FROM meta_bases') && sql.includes('WHERE id = $1')) {
          expect(params).toEqual(['base_ops'])
          return {
            rows: [{ id: 'base_ops', name: 'Ops Base', icon: 'table', color: '#1677ff', owner_id: 'owner_1', workspace_id: 'workspace_1' }],
          }
        }
        if (sql.includes('FROM meta_sheets') && sql.includes('WHERE base_id = $1')) {
          expect(params).toEqual(['base_ops'])
          return {
            rows: [
              { id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null },
              { id: 'sheet_people', base_id: 'base_ops', name: 'People', description: '__metasheet_system:people__' },
            ],
          }
        }
        if (sql.includes('SELECT id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops' }] }
        }
        if (sql.includes('SELECT id FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops' }] }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          const sheetId = String(params?.[0] ?? '')
          if (sheetId === 'sheet_ops') {
            return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
          }
          if (sheetId === 'sheet_people') {
            return { rows: [{ id: 'sheet_people', base_id: 'base_ops', name: 'People', description: '__metasheet_system:people__' }] }
          }
          throw new Error(`Unexpected sheet lookup: ${sheetId}`)
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC LIMIT 500')) {
          const sheetId = String(params?.[0] ?? '')
          return { rows: fieldsForSheet(sheetId) }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC')) {
          const sheetId = String(params?.[0] ?? '')
          return { rows: fieldsForSheet(sheetId) }
        }
        if (sql.includes('SELECT id, name, type, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC')) {
          const sheetId = String(params?.[0] ?? '')
          return {
            rows: fieldsForSheet(sheetId).map((field) => ({
              id: field.id,
              name: field.name,
              type: field.type,
              order: field.order,
            })),
          }
        }
        if (sql.includes('SELECT COALESCE(MAX("order"), -1) AS max_order FROM meta_fields WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          const rows = fieldsForSheet('sheet_ops')
          return { rows: [{ max_order: rows.length > 0 ? rows[rows.length - 1]?.order ?? -1 : -1 }] }
        }
        if (sql.includes('INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")')) {
          const [id, sheetId, name, type, propertyJson, order] = params as [string, string, string, string, string, number]
          const row = {
            id,
            sheet_id: sheetId,
            name,
            type,
            property: JSON.parse(propertyJson),
            order,
          }
          fields.set(id, row)
          return { rows: [{ id, name, type, property: row.property, order }] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE id = $1')) {
          const fieldId = String(params?.[0] ?? '')
          const row = fields.get(fieldId)
          return { rows: row ? [{ id: row.id, name: row.name, type: row.type, property: row.property, order: row.order }] : [] }
        }
        if (sql.includes('SELECT id, sheet_id FROM meta_fields WHERE id = $1')) {
          const fieldId = String(params?.[0] ?? '')
          const row = fields.get(fieldId)
          return { rows: row ? [{ id: row.id, sheet_id: row.sheet_id }] : [] }
        }
        if (sql.includes('SELECT id, sheet_id, name, type, property, "order" FROM meta_fields WHERE id = $1')) {
          const fieldId = String(params?.[0] ?? '')
          const row = fields.get(fieldId)
          return { rows: row ? [{ ...row }] : [] }
        }
        if (sql.includes('UPDATE meta_fields\n           SET name = $2, type = $3, property = $4::jsonb, "order" = $5, updated_at = now()')) {
          const [fieldId, name, type, propertyJson, order] = params as [string, string, string, string, number]
          const row = fields.get(fieldId)
          if (!row) return { rows: [] }
          row.name = name
          row.type = type
          row.property = JSON.parse(propertyJson)
          row.order = order
          fields.set(fieldId, row)
          return { rows: [{ id: row.id, name: row.name, type: row.type, property: row.property, order: row.order }] }
        }
        if (sql.includes('FROM meta_views') && sql.includes('WHERE sheet_id = $1') && sql.includes('ORDER BY created_at ASC')) {
          const sheetId = String(params?.[0] ?? '')
          return { rows: viewsForSheet(sheetId) }
        }
        if (sql.includes('INSERT INTO meta_views (id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config)')) {
          const [id, sheetId, name, type, filterJson, sortJson, groupJson, hiddenJson, configJson] = params as [string, string, string, string, string, string, string, string, string]
          views.set(id, {
            id,
            sheet_id: sheetId,
            name,
            type,
            filter_info: JSON.parse(filterJson),
            sort_info: JSON.parse(sortJson),
            group_info: JSON.parse(groupJson),
            hidden_field_ids: JSON.parse(hiddenJson),
            config: JSON.parse(configJson),
          })
          return { rows: [] }
        }
        if (sql.includes('SELECT id, sheet_id, name, type, filter_info, sort_info, group_info, hidden_field_ids, config FROM meta_views WHERE id = $1')) {
          const viewId = String(params?.[0] ?? '')
          const row = views.get(viewId)
          return { rows: row ? [{ ...row }] : [] }
        }
        if (
          sql.includes('UPDATE meta_views')
          && sql.includes('SET name = $2')
          && sql.includes('config = $8::jsonb')
          && sql.includes('WHERE id = $1')
        ) {
          const [viewId, name, type, filterJson, sortJson, groupJson, hiddenJson, configJson] = params as [string, string, string, string, string, string, string, string]
          const row = views.get(viewId)
          if (!row) return { rows: [] }
          row.name = name
          row.type = type
          row.filter_info = JSON.parse(filterJson)
          row.sort_info = JSON.parse(sortJson)
          row.group_info = JSON.parse(groupJson)
          row.hidden_field_ids = JSON.parse(hiddenJson)
          row.config = JSON.parse(configJson)
          views.set(viewId, row)
          return { rows: [] }
        }
        // #5807: the People sync reads only id + name from users.
        if (sql.includes('SELECT id, name') && sql.includes('FROM users')) {
          return { rows: [] }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const contextResponse = await request(app)
      .get('/api/multitable/context')
      .query({ sheetId: 'sheet_ops' })
      .expect(200)

    expect(contextResponse.body.data.capabilities).toMatchObject({
      canRead: true,
      canCreateRecord: true,
      canEditRecord: true,
      canDeleteRecord: true,
      canManageFields: true,
      canManageSheetAccess: false,
      canManageViews: true,
    })

    const fieldsResponse = await request(app)
      .get('/api/multitable/fields')
      .query({ sheetId: 'sheet_ops' })
      .expect(200)
    expect(fieldsResponse.body.data.fields).toHaveLength(2)

    const createFieldResponse = await request(app)
      .post('/api/multitable/fields')
      .send({ sheetId: 'sheet_ops', name: 'Status', type: 'string' })
      .expect(201)
    expect(createFieldResponse.body.data.field).toMatchObject({
      name: 'Status',
      type: 'string',
    })

    const preparePeopleResponse = await request(app)
      .post('/api/multitable/person-fields/prepare')
      .send({ sheetId: 'sheet_ops' })
      .expect(200)
    expect(preparePeopleResponse.body.data).toEqual({
      targetSheet: {
        id: 'sheet_people',
        baseId: 'base_ops',
        name: 'People',
        description: '__metasheet_system:people__',
      },
      fieldProperty: {
        foreignSheetId: 'sheet_people',
        limitSingleRecord: true,
        refKind: 'user',
      },
    })

    const updateFieldResponse = await request(app)
      .patch('/api/multitable/fields/fld_title')
      .send({ name: 'Ticket Title' })
      .expect(200)
    expect(updateFieldResponse.body.data.field).toMatchObject({
      id: 'fld_title',
      name: 'Ticket Title',
    })

    const viewsResponse = await request(app)
      .get('/api/multitable/views')
      .query({ sheetId: 'sheet_ops' })
      .expect(200)
    expect(viewsResponse.body.data.views).toHaveLength(1)

    const createViewResponse = await request(app)
      .post('/api/multitable/views')
      .send({ sheetId: 'sheet_ops', name: 'Board', type: 'kanban' })
      .expect(201)
    expect(createViewResponse.body.data.view).toMatchObject({
      name: 'Board',
      type: 'kanban',
      sheetId: 'sheet_ops',
    })

    const updateViewResponse = await request(app)
      .patch('/api/multitable/views/view_grid')
      .send({ name: 'Main Grid' })
      .expect(200)
    expect(updateViewResponse.body.data.view).toMatchObject({
      id: 'view_grid',
      name: 'Main Grid',
      type: 'grid',
    })

    const deleteSheetResponse = await request(app)
      .delete('/api/multitable/sheets/sheet_ops')
      .expect(403)
    expect(deleteSheetResponse.body).toEqual({
      ok: false,
      error: { code: 'FORBIDDEN', message: 'Insufficient permissions' },
    })
  })

  test('lists sheet permission entries and permission candidates for sheet admins', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read'],
      userPermissionMap: {
        user_alpha: ['multitable:read'],
      },
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('FROM spreadsheet_permissions sp') && sql.includes('GROUP BY sp.subject_type, sp.subject_id')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [
              {
                subject_type: 'user',
                subject_id: 'user_alpha',
                permission_codes: ['spreadsheet:read'],
                user_name: 'Alpha User',
                user_email: 'alpha@example.com',
                user_is_active: true,
              },
              {
                subject_type: 'member-group',
                subject_id: '3e9c4bc7-13c2-4d12-8b52-9f0d62045d3c',
                permission_codes: ['spreadsheet:write'],
                group_name: 'North Region',
                group_description: 'Regional operations team',
              },
              {
                subject_type: 'role',
                subject_id: 'role_ops_writer',
                permission_codes: ['spreadsheet:admin'],
                role_name: 'Ops Writers',
              },
            ],
          }
        }
        if (sql.includes('WITH user_candidates AS') && sql.includes('role_candidates AS')) {
          expect(params).toEqual(['sheet_ops', '', '%', 20])
          return {
            rows: [
              {
                subject_type: 'user',
                subject_id: 'user_alpha',
                user_name: 'Alpha User',
                user_email: 'alpha@example.com',
                user_is_active: true,
                permission_codes: ['spreadsheet:read'],
              },
              {
                subject_type: 'member-group',
                subject_id: '3e9c4bc7-13c2-4d12-8b52-9f0d62045d3c',
                group_name: 'North Region',
                group_description: 'Regional operations team',
                member_count: 12,
                user_is_active: true,
                permission_codes: ['spreadsheet:write'],
              },
              {
                subject_type: 'role',
                subject_id: 'role_ops_writer',
                user_is_active: true,
                role_name: 'Ops Writers',
                permission_codes: ['spreadsheet:admin'],
              },
            ],
          }
        }
        if (sql.includes('SELECT permission_code FROM role_permissions WHERE role_id = $1')) {
          expect(params).toEqual(['role_ops_writer'])
          return { rows: [{ permission_code: 'multitable:write' }] }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const listResponse = await request(app)
      .get('/api/multitable/sheets/sheet_ops/permissions')
      .expect(200)

    expect(listResponse.body.data.items).toEqual([
      {
        subjectType: 'user',
        subjectId: 'user_alpha',
        accessLevel: 'read',
        permissions: ['spreadsheet:read'],
        label: 'Alpha User',
        subtitle: 'alpha@example.com',
        isActive: true,
      },
      {
        subjectType: 'member-group',
        subjectId: '3e9c4bc7-13c2-4d12-8b52-9f0d62045d3c',
        accessLevel: 'write',
        permissions: ['spreadsheet:write'],
        label: 'North Region',
        subtitle: 'Regional operations team',
        isActive: true,
      },
      {
        subjectType: 'role',
        subjectId: 'role_ops_writer',
        accessLevel: 'admin',
        permissions: ['spreadsheet:admin'],
        label: 'Ops Writers',
        subtitle: 'role_ops_writer',
        isActive: true,
      },
    ])

    const candidatesResponse = await request(app)
      .get('/api/multitable/sheets/sheet_ops/permission-candidates')
      .query({ q: '' })
      .expect(200)

    expect(candidatesResponse.body.data).toEqual({
      items: [
        {
          subjectType: 'user',
          subjectId: 'user_alpha',
          label: 'Alpha User',
          subtitle: 'alpha@example.com',
          isActive: true,
          accessLevel: 'read',
        },
        {
          subjectType: 'member-group',
          subjectId: '3e9c4bc7-13c2-4d12-8b52-9f0d62045d3c',
          label: 'North Region',
          subtitle: 'Regional operations team',
          isActive: true,
          accessLevel: 'write',
        },
        {
          subjectType: 'role',
          subjectId: 'role_ops_writer',
          label: 'Ops Writers',
          subtitle: 'role_ops_writer',
          isActive: true,
          accessLevel: 'admin',
        },
      ],
      total: 3,
      limit: 20,
      query: '',
    })
  })

  test('prefers direct user grants over inherited role grants when resolving effective sheet access', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:write', 'comments:write'],
      queryHandler: async (sql, params) => {
        if (sql.includes('FROM meta_sheets s') && sql.includes('LEFT JOIN meta_bases')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Orders', description: 'Ops records' }],
          }
        }
        if (sql.includes('FROM meta_bases') && sql.includes('WHERE id = $1')) {
          expect(params).toEqual(['base_ops'])
          return {
            rows: [{ id: 'base_ops', name: 'Ops Base', icon: 'table', color: '#1677ff', owner_id: 'owner_1', workspace_id: 'workspace_1' }],
          }
        }
        if (sql.includes('FROM meta_sheets') && sql.includes('WHERE base_id = $1')) {
          expect(params).toEqual(['base_ops'])
          return {
            rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Orders', description: 'Ops records' }],
          }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return {
            rows: [
              { sheet_id: 'sheet_ops', perm_code: 'spreadsheet:read', subject_type: 'user' },
              { sheet_id: 'sheet_ops', perm_code: 'spreadsheet:write', subject_type: 'role' },
            ],
          }
        }
        if (sql.includes('FROM meta_views') && sql.includes('WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'view_grid', sheet_id: 'sheet_ops', name: 'Grid', type: 'grid', filter_info: {}, sort_info: {}, group_info: {}, hidden_field_ids: [], config: {} }],
          }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'fld_name', name: 'Name', type: 'string', property: {}, order: 1 }],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/context')
      .query({ sheetId: 'sheet_ops' })
      .expect(200)

    expect(response.body.data.capabilities).toMatchObject({
      canRead: true,
      canCreateRecord: false,
      canEditRecord: false,
      canDeleteRecord: false,
      canManageFields: false,
      canManageSheetAccess: false,
      canManageViews: false,
      canComment: true,
    })
  })

  test('derives effective sheet access from member-group grants', async () => {
    const { app } = await createApp({
      tokenPerms: [],
      queryHandler: async (sql, params) => {
        if (sql.includes('FROM meta_sheets s') && sql.includes('LEFT JOIN meta_bases')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Orders', description: 'Ops records' }],
          }
        }
        if (sql.includes('FROM meta_bases') && sql.includes('WHERE id = $1')) {
          expect(params).toEqual(['base_ops'])
          return {
            rows: [{ id: 'base_ops', name: 'Ops Base', icon: 'table', color: '#1677ff', owner_id: 'owner_1', workspace_id: 'workspace_1' }],
          }
        }
        if (sql.includes('FROM meta_sheets') && sql.includes('WHERE base_id = $1')) {
          expect(params).toEqual(['base_ops'])
          return {
            rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Orders', description: 'Ops records' }],
          }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return {
            rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:write', subject_type: 'member-group' }],
          }
        }
        if (sql.includes('FROM meta_views') && sql.includes('WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'view_grid', sheet_id: 'sheet_ops', name: 'Grid', type: 'grid', filter_info: {}, sort_info: {}, group_info: {}, hidden_field_ids: [], config: {} }],
          }
        }
        if (sql.includes('SELECT id, name, type, property, \"order\" FROM meta_fields WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{ id: 'fld_name', name: 'Name', type: 'string', property: {}, order: 1 }],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/context')
      .query({ sheetId: 'sheet_ops' })
      .expect(200)

    expect(response.body.data.capabilities).toMatchObject({
      canRead: true,
      canCreateRecord: true,
      canEditRecord: true,
      canDeleteRecord: true,
      canManageFields: true,
      canManageViews: true,
    })
    expect(response.body.data.capabilityOrigin).toEqual({
      source: 'sheet-grant',
      hasSheetAssignments: true,
    })
  })

  test('filters permission candidates that lack global multitable access', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read'],
      userPermissionMap: {
        user_allowed: ['multitable:write'],
      },
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('WITH user_candidates AS') && sql.includes('role_candidates AS')) {
          expect(params).toEqual(['sheet_ops', '', '%', 20])
          return {
            rows: [
              {
                subject_type: 'user',
                subject_id: 'user_allowed',
                user_name: 'Allowed User',
                user_email: 'allowed@example.com',
                user_is_active: true,
                permission_codes: [],
              },
              {
                subject_type: 'user',
                subject_id: 'user_scope_only',
                user_name: 'Scope Only User',
                user_email: 'scope@example.com',
                user_is_active: true,
                permission_codes: ['spreadsheet:read'],
              },
              {
                subject_type: 'member-group',
                subject_id: '3e9c4bc7-13c2-4d12-8b52-9f0d62045d3c',
                group_name: 'North Region',
                group_description: null,
                member_count: 12,
                user_is_active: true,
                permission_codes: [],
              },
              {
                subject_type: 'role',
                subject_id: 'role_allowed',
                role_name: 'Allowed Role',
                user_is_active: true,
                permission_codes: [],
              },
              {
                subject_type: 'role',
                subject_id: 'role_scope_only',
                role_name: 'Scope Only Role',
                user_is_active: true,
                permission_codes: ['spreadsheet:read'],
              },
            ],
          }
        }
        if (sql.includes('SELECT permission_code FROM role_permissions WHERE role_id = $1')) {
          if (params?.[0] === 'role_allowed') return { rows: [{ permission_code: 'multitable:read' }] }
          if (params?.[0] === 'role_scope_only') return { rows: [] }
          throw new Error(`Unexpected role permission lookup: ${params?.[0]}`)
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/sheets/sheet_ops/permission-candidates')
      .expect(200)

    expect(response.body.data).toEqual({
      items: [
        {
          subjectType: 'user',
          subjectId: 'user_allowed',
          label: 'Allowed User',
          subtitle: 'allowed@example.com',
          isActive: true,
          accessLevel: null,
        },
        {
          subjectType: 'member-group',
          subjectId: '3e9c4bc7-13c2-4d12-8b52-9f0d62045d3c',
          label: 'North Region',
          subtitle: '12 members',
          isActive: true,
          accessLevel: null,
        },
        {
          subjectType: 'role',
          subjectId: 'role_allowed',
          label: 'Allowed Role',
          subtitle: 'role_allowed',
          isActive: true,
          accessLevel: null,
        },
      ],
      total: 3,
      limit: 20,
      query: '',
    })
  })

  test('lists form-share candidates with DingTalk binding status for person recipients', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:write'],
      userPermissionMap: {
        user_linked: ['multitable:read'],
        user_bound_only: ['multitable:read'],
        user_unbound: ['multitable:read'],
      },
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [] }
        }
        if (sql.includes('WITH user_candidates AS') && sql.includes('role_candidates AS')) {
          // #5795: a term is required; the route asks for one row past its page (hasMore probe).
          expect(params).toEqual(['sheet_ops', 'e', '%e%', 21])
          return {
            rows: [
              {
                subject_type: 'user',
                subject_id: 'user_linked',
                user_name: 'Linked User',
                user_email: 'linked@example.com',
                user_is_active: true,
                permission_codes: [],
              },
              {
                subject_type: 'user',
                subject_id: 'user_bound_only',
                user_name: 'Bound Only',
                user_email: 'bound@example.com',
                user_is_active: true,
                permission_codes: [],
              },
              {
                subject_type: 'user',
                subject_id: 'user_unbound',
                user_name: 'Unbound User',
                user_email: 'unbound@example.com',
                user_is_active: true,
                permission_codes: [],
              },
              {
                subject_type: 'member-group',
                subject_id: '3e9c4bc7-13c2-4d12-8b52-9f0d62045d3c',
                group_name: 'North Region',
                group_description: null,
                member_count: 12,
                user_is_active: true,
                permission_codes: [],
              },
            ],
          }
        }
        if (sql.includes('FROM user_external_identities')) {
          expect(params).toEqual([['user_linked', 'user_bound_only', 'user_unbound'], 'dingtalk'])
          return { rows: [{ local_user_id: 'user_bound_only' }] }
        }
        if (sql.includes('FROM directory_account_links l') && sql.includes('JOIN directory_accounts a')) {
          expect(params).toEqual([['user_linked', 'user_bound_only', 'user_unbound'], 'dingtalk'])
          return { rows: [{ local_user_id: 'user_linked' }] }
        }
        if (sql.includes('FROM user_external_auth_grants')) {
          expect(params).toEqual([['user_linked', 'user_bound_only', 'user_unbound'], 'dingtalk'])
          return {
            rows: [
              { local_user_id: 'user_linked', enabled: true },
              { local_user_id: 'user_bound_only', enabled: false },
            ],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/sheets/sheet_ops/form-share-candidates?q=e')
      .expect(200)

    expect(response.body.data).toEqual({
      items: [
        {
          subjectType: 'user',
          subjectId: 'user_linked',
          label: 'Linked User',
          subtitle: 'linked@example.com',
          isActive: true,
          accessLevel: null,
          dingtalkBound: true,
          dingtalkGrantEnabled: true,
          dingtalkPersonDeliveryAvailable: true,
        },
        {
          subjectType: 'user',
          subjectId: 'user_bound_only',
          label: 'Bound Only',
          subtitle: 'bound@example.com',
          isActive: true,
          accessLevel: null,
          dingtalkBound: true,
          dingtalkGrantEnabled: false,
          dingtalkPersonDeliveryAvailable: false,
        },
        {
          subjectType: 'user',
          subjectId: 'user_unbound',
          label: 'Unbound User',
          subtitle: 'unbound@example.com',
          isActive: true,
          accessLevel: null,
          dingtalkBound: false,
          dingtalkGrantEnabled: false,
          dingtalkPersonDeliveryAvailable: false,
        },
        {
          subjectType: 'member-group',
          subjectId: '3e9c4bc7-13c2-4d12-8b52-9f0d62045d3c',
          label: 'North Region',
          subtitle: '12 members',
          isActive: true,
          accessLevel: null,
          dingtalkBound: null,
          dingtalkGrantEnabled: null,
          dingtalkPersonDeliveryAvailable: null,
        },
      ],
      total: 4,
      limit: 20,
      query: 'e',
      hasMore: false,
      requiresQuery: false,
      minQueryLength: 1,
    })
  })

  test('sets sheet permission access levels through the authoring endpoint', async () => {
    const deleteCalls: Array<unknown[] | undefined> = []
    const insertCalls: Array<unknown[] | undefined> = []

    const { app } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('SELECT id FROM users WHERE id = $1')) {
          expect(params).toEqual(['user_target'])
          return { rows: [{ id: 'user_target' }] }
        }
        if (sql.includes('DELETE FROM spreadsheet_permissions') && sql.includes('subject_type = $2')) {
          deleteCalls.push(params)
          return { rows: [], rowCount: 2 }
        }
        if (sql.includes('INSERT INTO spreadsheet_permissions(sheet_id, user_id, subject_type, subject_id, perm_code)')) {
          insertCalls.push(params)
          return { rows: [], rowCount: 1 }
        }
        if (sql.includes('FROM spreadsheet_permissions sp') && sql.includes('GROUP BY sp.subject_type, sp.subject_id')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{
              subject_type: 'user',
              subject_id: 'user_target',
              permission_codes: ['spreadsheet:write-own'],
              user_name: 'Target User',
              user_email: 'target@example.com',
              user_is_active: true,
            }],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .put('/api/multitable/sheets/sheet_ops/permissions/user/user_target')
      .send({ accessLevel: 'write-own' })
      .expect(200)

    expect(deleteCalls).toEqual([[
      'sheet_ops',
      'user',
      'user_target',
      [
        'spreadsheet:read',
        'spreadsheet:write',
        'spreadsheet:write-own',
        'spreadsheet:admin',
        'spreadsheets:read',
        'spreadsheets:write',
        'spreadsheets:write-own',
        'spreadsheets:admin',
        'multitable:read',
        'multitable:write',
        'multitable:write-own',
        'multitable:admin',
      ],
    ]])
    expect(insertCalls).toEqual([['sheet_ops', 'user_target', 'user', 'user_target', 'spreadsheet:write-own']])
    expect(response.body.data).toEqual({
      subjectType: 'user',
      subjectId: 'user_target',
      accessLevel: 'write-own',
      entry: {
        subjectType: 'user',
        subjectId: 'user_target',
        accessLevel: 'write-own',
        permissions: ['spreadsheet:write-own'],
        label: 'Target User',
        subtitle: 'target@example.com',
        isActive: true,
      },
    })
  })

  test('sets sheet permission access levels for member groups through the authoring endpoint', async () => {
    const deleteCalls: Array<unknown[] | undefined> = []
    const insertCalls: Array<unknown[] | undefined> = []

    const { app } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('SELECT id FROM platform_member_groups WHERE id::text = $1')) {
          expect(params).toEqual(['3e9c4bc7-13c2-4d12-8b52-9f0d62045d3c'])
          return { rows: [{ id: '3e9c4bc7-13c2-4d12-8b52-9f0d62045d3c' }] }
        }
        if (sql.includes('DELETE FROM spreadsheet_permissions') && sql.includes('subject_type = $2')) {
          deleteCalls.push(params)
          return { rows: [], rowCount: 2 }
        }
        if (sql.includes('INSERT INTO spreadsheet_permissions(sheet_id, user_id, subject_type, subject_id, perm_code)')) {
          insertCalls.push(params)
          return { rows: [], rowCount: 1 }
        }
        if (sql.includes('FROM spreadsheet_permissions sp') && sql.includes('GROUP BY sp.subject_type, sp.subject_id')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{
              subject_type: 'member-group',
              subject_id: '3e9c4bc7-13c2-4d12-8b52-9f0d62045d3c',
              permission_codes: ['spreadsheet:write'],
              group_name: 'North Region',
              group_description: 'Regional operations team',
            }],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .put('/api/multitable/sheets/sheet_ops/permissions/member-group/3e9c4bc7-13c2-4d12-8b52-9f0d62045d3c')
      .send({ accessLevel: 'write' })
      .expect(200)

    expect(deleteCalls).toEqual([[
      'sheet_ops',
      'member-group',
      '3e9c4bc7-13c2-4d12-8b52-9f0d62045d3c',
      [
        'spreadsheet:read',
        'spreadsheet:write',
        'spreadsheet:write-own',
        'spreadsheet:admin',
        'spreadsheets:read',
        'spreadsheets:write',
        'spreadsheets:write-own',
        'spreadsheets:admin',
        'multitable:read',
        'multitable:write',
        'multitable:write-own',
        'multitable:admin',
      ],
    ]])
    expect(insertCalls).toEqual([['sheet_ops', null, 'member-group', '3e9c4bc7-13c2-4d12-8b52-9f0d62045d3c', 'spreadsheet:write']])
    expect(response.body.data).toEqual({
      subjectType: 'member-group',
      subjectId: '3e9c4bc7-13c2-4d12-8b52-9f0d62045d3c',
      accessLevel: 'write',
      entry: {
        subjectType: 'member-group',
        subjectId: '3e9c4bc7-13c2-4d12-8b52-9f0d62045d3c',
        accessLevel: 'write',
        permissions: ['spreadsheet:write'],
        label: 'North Region',
        subtitle: 'Regional operations team',
        isActive: true,
      },
    })
  })

  test('keeps sheet permission authoring available for sheet admins without global multitable share', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read'],
      userPermissionMap: {
        user_candidate: ['multitable:read'],
      },
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('FROM meta_sheets s') && sql.includes('LEFT JOIN meta_bases')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM meta_bases') && sql.includes('WHERE id = $1')) {
          expect(params).toEqual(['base_ops'])
          return { rows: [{ id: 'base_ops', name: 'Ops Base', icon: 'table', color: '#1677ff', owner_id: 'owner_1', workspace_id: 'workspace_1' }] }
        }
        if (sql.includes('FROM meta_sheets') && sql.includes('WHERE base_id = $1')) {
          expect(params).toEqual(['base_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM meta_views') && sql.includes('WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [] }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [] }
        }
        if (sql.includes('FROM spreadsheet_permissions sp') && sql.includes('GROUP BY sp.subject_type, sp.subject_id')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{
              subject_type: 'user',
              subject_id: 'user_target',
              permission_codes: ['spreadsheet:admin'],
              user_name: 'Target User',
              user_email: 'target@example.com',
              user_is_active: true,
            }],
          }
        }
        if (sql.includes('WITH user_candidates AS') && sql.includes('role_candidates AS')) {
          expect(params).toEqual(['sheet_ops', '', '%', 20])
          return {
            rows: [{
              subject_type: 'user',
              subject_id: 'user_candidate',
              user_name: 'Candidate User',
              user_email: 'candidate@example.com',
              user_is_active: true,
              permission_codes: [],
            }],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const [contextResponse, permissionsResponse, candidatesResponse] = await Promise.all([
      request(app).get('/api/multitable/context').query({ sheetId: 'sheet_ops' }).expect(200),
      request(app).get('/api/multitable/sheets/sheet_ops/permissions').expect(200),
      request(app).get('/api/multitable/sheets/sheet_ops/permission-candidates').query({ q: '' }).expect(200),
    ])

    expect(contextResponse.body.data.capabilities).toMatchObject({
      canManageFields: true,
      canManageSheetAccess: true,
    })
    expect(permissionsResponse.body.data.items).toEqual([
      {
        subjectType: 'user',
        subjectId: 'user_target',
        accessLevel: 'admin',
        permissions: ['spreadsheet:admin'],
        label: 'Target User',
        subtitle: 'target@example.com',
        isActive: true,
      },
    ])
    expect(candidatesResponse.body.data).toEqual({
      items: [
        {
          subjectType: 'user',
          subjectId: 'user_candidate',
          label: 'Candidate User',
          subtitle: 'candidate@example.com',
          isActive: true,
          accessLevel: null,
        },
      ],
      total: 1,
      limit: 20,
      query: '',
    })
  })

  test('rejects write-own grants for role subjects', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('SELECT id FROM roles WHERE id = $1')) {
          expect(params).toEqual(['role_ops_writer'])
          return { rows: [{ id: 'role_ops_writer' }] }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .put('/api/multitable/sheets/sheet_ops/permissions/role/role_ops_writer')
      .send({ accessLevel: 'write-own' })
      .expect(400)

    expect(response.body).toEqual({
      ok: false,
      error: { code: 'VALIDATION_ERROR', message: 'write-own is only supported for direct user grants' },
    })
  })

  test('rejects sheet permission authoring for write-own scoped users', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:write', 'multitable:share'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:write-own', subject_type: 'user' }] }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const responses = [
      await request(app).get('/api/multitable/sheets/sheet_ops/permissions'),
      await request(app).get('/api/multitable/sheets/sheet_ops/permission-candidates'),
      await request(app).put('/api/multitable/sheets/sheet_ops/permissions/user/user_target').send({ accessLevel: 'read' }),
    ]

    for (const response of responses) {
      expect(response.status).toBe(403)
      expect(response.body).toEqual({
        ok: false,
        error: { code: 'FORBIDDEN', message: 'Insufficient permissions' },
      })
    }
  })

  test('rejects sheet permission authoring when sheet permission is write even if global multitable share exists', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:share'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:write', subject_type: 'user' }] }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const responses = await Promise.all([
      request(app).get('/api/multitable/sheets/sheet_ops/permissions'),
      request(app).get('/api/multitable/sheets/sheet_ops/permission-candidates'),
      request(app).put('/api/multitable/sheets/sheet_ops/permissions/user/user_target').send({ accessLevel: 'read' }),
    ])

    for (const response of responses) {
      expect(response.status).toBe(403)
      expect(response.body).toEqual({
        ok: false,
        error: { code: 'FORBIDDEN', message: 'Insufficient permissions' },
      })
    }
  })

  test('sets sheet permission admin access levels through the authoring endpoint', async () => {
    const deleteCalls: Array<unknown[] | undefined> = []
    const insertCalls: Array<unknown[] | undefined> = []

    const { app } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('SELECT id FROM users WHERE id = $1')) {
          expect(params).toEqual(['user_target'])
          return { rows: [{ id: 'user_target' }] }
        }
        if (sql.includes('DELETE FROM spreadsheet_permissions') && sql.includes('subject_type = $2')) {
          deleteCalls.push(params)
          return { rows: [], rowCount: 1 }
        }
        if (sql.includes('INSERT INTO spreadsheet_permissions(sheet_id, user_id, subject_type, subject_id, perm_code)')) {
          insertCalls.push(params)
          return { rows: [], rowCount: 1 }
        }
        if (sql.includes('FROM spreadsheet_permissions sp') && sql.includes('GROUP BY sp.subject_type, sp.subject_id')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [{
              subject_type: 'user',
              subject_id: 'user_target',
              permission_codes: ['spreadsheet:admin'],
              user_name: 'Target User',
              user_email: 'target@example.com',
              user_is_active: true,
            }],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .put('/api/multitable/sheets/sheet_ops/permissions/user/user_target')
      .send({ accessLevel: 'admin' })
      .expect(200)

    expect(deleteCalls).toEqual([[
      'sheet_ops',
      'user',
      'user_target',
      [
        'spreadsheet:read',
        'spreadsheet:write',
        'spreadsheet:write-own',
        'spreadsheet:admin',
        'spreadsheets:read',
        'spreadsheets:write',
        'spreadsheets:write-own',
        'spreadsheets:admin',
        'multitable:read',
        'multitable:write',
        'multitable:write-own',
        'multitable:admin',
      ],
    ]])
    expect(insertCalls).toEqual([['sheet_ops', 'user_target', 'user', 'user_target', 'spreadsheet:admin']])
    expect(response.body.data).toEqual({
      subjectType: 'user',
      subjectId: 'user_target',
      accessLevel: 'admin',
      entry: {
        subjectType: 'user',
        subjectId: 'user_target',
        accessLevel: 'admin',
        permissions: ['spreadsheet:admin'],
        label: 'Target User',
        subtitle: 'target@example.com',
        isActive: true,
      },
    })
  })

  // F21 deletion half — the AUTHORITY here is unchanged, only the MECHANISM is.
  //
  // The route's gate moved from `canManageViews` to `canManageFields`, which closes the GLOBAL
  // `multitable:write` operator's hole. It does not close this one, deliberately: a sheet-scoped FULL
  // WRITE grant already confers `canManageFields` ON THAT SHEET through
  // `applyContextSheetSchemaWriteGrant` (sheet-capabilities.ts) — sheet-scoped full write IS schema
  // authority for that sheet, and #5357 left that intact. So a sheet-scoped admin still deletes, as
  // before, and this test still asserts a 200.
  //
  // What DID change is the write: `deleted_at` instead of `DELETE FROM meta_sheets`, with the sheet's
  // records and inbound links left in place for `POST /sheets/:sheetId/restore`.
  test('allows sheet delete when sheet permission is admin without global multitable write, and the delete is soft', async () => {
    const softDeleteParams: unknown[][] = []
    const { app } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops' }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('UPDATE meta_sheets SET deleted_at = now()')) {
          softDeleteParams.push([...(params ?? [])])
          return { rows: [], rowCount: 1 }
        }
        // Managed-sheet guard (src/multitable/sheet-delete-guard.ts): an ordinary sheet has no
        // plugin registry row and no server-owned system_kind, so the guard lets the delete through.
        if (sql.includes('FROM plugin_multitable_object_registry')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [] }
        }
        // Column-tolerant form (#6089 B1 fix): `isSystemManagedSheet` now reads `system_kind` via
        // `to_jsonb(meta_sheets) ->> 'system_kind'`, the same tolerant shape every other reader in
        // univer-meta.ts already uses, so a database without the column does not 500 the route.
        if (sql.includes("to_jsonb(meta_sheets) ->> 'system_kind'") && sql.includes('FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ system_kind: null, description: null }] }
        }
        // Nothing may be destroyed: an unhandled SQL throws in this harness, so a route that still
        // issued `DELETE FROM meta_sheets` / `DELETE FROM meta_links` would fail here rather than pass.
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .delete('/api/multitable/sheets/sheet_ops')
      .expect(200)

    expect(response.body).toEqual({
      ok: true,
      data: { deleted: 'sheet_ops' },
    })
    expect(softDeleteParams).toEqual([['sheet_ops']])
  })

  test('rejects records summary when sheet permission has no read access', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL')) {
          expect(params).toEqual(['sheet_locked'])
          return { rows: [{ id: 'sheet_locked' }] }
        }
        if (sql.includes('FROM spreadsheet_permissions')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_locked']])
          return {
            rows: [{ sheet_id: 'sheet_locked', perm_code: 'spreadsheet:comment' }],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/records-summary')
      .query({ sheetId: 'sheet_locked' })
      .expect(403)

    expect(response.body).toEqual({
      ok: false,
      error: { code: 'FORBIDDEN', message: 'Insufficient permissions' },
    })
  })

  test('allows records summary when sheet read grant exists without global multitable permission', async () => {
    const { app } = await createApp({
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL')) {
          expect(params).toEqual(['sheet_open'])
          return { rows: [{ id: 'sheet_open' }] }
        }
        if (sql.includes('FROM spreadsheet_permissions')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_open']])
          return {
            rows: [{ sheet_id: 'sheet_open', perm_code: 'spreadsheet:read', subject_type: 'user' }],
          }
        }
        if (
          sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC')
          || sql.includes('SELECT id, name, type FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC')
        ) {
          expect(params).toEqual(['sheet_open'])
          return {
            rows: [sql.includes('property')
              ? { id: 'fld_title', name: 'Title', type: 'string', property: {}, order: 1 }
              : { id: 'fld_title', name: 'Title', type: 'string' }],
          }
        }
        if (sql.includes('SELECT id, data FROM meta_records WHERE sheet_id = $1 ORDER BY created_at ASC, id ASC')) {
          expect(params).toEqual(['sheet_open'])
          return {
            rows: [
              { id: 'rec_1', data: { fld_title: 'Alpha' } },
              { id: 'rec_2', data: { fld_title: 'Beta' } },
            ],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/records-summary')
      .query({ sheetId: 'sheet_open' })
      .expect(200)

    expect(response.body.data.records).toEqual([
      { id: 'rec_1', display: 'Alpha' },
      { id: 'rec_2', display: 'Beta' },
    ])
    expect(response.body.data.page).toMatchObject({
      offset: 0,
      limit: 50,
      total: 2,
      hasMore: false,
    })
  })

  test('rejects link options when target sheet permission has no read access', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, sheet_id, name, type, property FROM meta_fields WHERE id = $1')) {
          expect(params).toEqual(['fld_vendor_link'])
          return {
            rows: [{
              id: 'fld_vendor_link',
              sheet_id: 'sheet_source',
              name: 'Vendor',
              type: 'link',
              property: { foreignSheetId: 'sheet_target' },
            }],
          }
        }
        if (sql.includes('FROM spreadsheet_permissions')) {
          if (JSON.stringify(params) === JSON.stringify(['user_sheet_acl_1', ['sheet_source']])) {
            return { rows: [{ sheet_id: 'sheet_source', perm_code: 'spreadsheet:read' }] }
          }
          if (JSON.stringify(params) === JSON.stringify(['user_sheet_acl_1', ['sheet_target']])) {
            return { rows: [{ sheet_id: 'sheet_target', perm_code: 'spreadsheet:comment' }] }
          }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          if (params?.[0] === 'sheet_source') {
            return { rows: [{ id: 'sheet_source', base_id: 'base_ops', name: 'Orders', description: null }] }
          }
          expect(params).toEqual(['sheet_target'])
          return { rows: [{ id: 'sheet_target', base_id: 'base_ops', name: 'Vendors', description: null }] }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/fields/fld_vendor_link/link-options')
      .expect(403)

    expect(response.body).toEqual({
      ok: false,
      error: { code: 'FORBIDDEN', message: 'Insufficient permissions' },
    })
  })

  test('allows link options when source and target sheets are readable via sheet grants', async () => {
    const { app } = await createApp({
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, sheet_id, name, type, property FROM meta_fields WHERE id = $1')) {
          expect(params).toEqual(['fld_vendor_link'])
          return {
            rows: [{
              id: 'fld_vendor_link',
              sheet_id: 'sheet_source',
              name: 'Vendor',
              type: 'link',
              property: { foreignSheetId: 'sheet_target' },
            }],
          }
        }
        if (sql.includes('FROM spreadsheet_permissions')) {
          if (JSON.stringify(params) === JSON.stringify(['user_sheet_acl_1', ['sheet_source']])) {
            return { rows: [{ sheet_id: 'sheet_source', perm_code: 'spreadsheet:read', subject_type: 'user' }] }
          }
          if (JSON.stringify(params) === JSON.stringify(['user_sheet_acl_1', ['sheet_target']])) {
            return { rows: [{ sheet_id: 'sheet_target', perm_code: 'spreadsheet:write-own', subject_type: 'user' }] }
          }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          if (params?.[0] === 'sheet_source') {
            return { rows: [{ id: 'sheet_source', base_id: 'base_ops', name: 'Orders', description: null }] }
          }
          expect(params).toEqual(['sheet_target'])
          return { rows: [{ id: 'sheet_target', base_id: 'base_ops', name: 'Vendors', description: null }] }
        }
        if (sql.includes('SELECT id, name, type FROM meta_fields WHERE sheet_id = $1 ORDER BY "order" ASC, id ASC')) {
          expect(params).toEqual(['sheet_target'])
          return {
            rows: [{ id: 'fld_vendor_name', name: 'Vendor Name', type: 'string' }],
          }
        }
        if (sql.includes('SELECT id, data FROM meta_records WHERE sheet_id = $1 ORDER BY created_at ASC, id ASC')) {
          expect(params).toEqual(['sheet_target'])
          return {
            rows: [
              { id: 'vendor_1', data: { fld_vendor_name: 'Acme' } },
              { id: 'vendor_2', data: { fld_vendor_name: 'Globex' } },
            ],
          }
        }
        // F5: link-options now resolves the FOREIGN sheet's allowed-field set (loadFieldsForSheet + field_permissions; no denials here).
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          return { rows: [{ id: 'fld_vendor_name', name: 'Vendor Name', type: 'string', property: {}, order: 1 }] }
        }
        if (sql.includes('field_permissions')) {
          return { rows: [] }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/fields/fld_vendor_link/link-options')
      .expect(200)

    expect(response.body.data.targetSheet).toEqual({
      id: 'sheet_target',
      baseId: 'base_ops',
      name: 'Vendors',
      description: null,
    })
    expect(response.body.data.records).toEqual([
      { id: 'vendor_1', display: 'Acme' },
      { id: 'vendor_2', display: 'Globex' },
    ])
  })

  test('allows lookup, rollup, and link summaries when foreign sheet is readable via direct sheet grant', async () => {
    const { app } = await createApp({
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, sheet_id, version, data, created_by, locked, locked_by, locked_at FROM meta_records WHERE id = $1')) {
          expect(params).toEqual(['rec_order_1'])
          return {
            rows: [unlockedRecordFixture({
              id: 'rec_order_1',
              sheet_id: 'sheet_orders',
              version: 4,
              data: { fld_name: 'Order A' },
              created_by: 'user_sheet_acl_1',
            })],
          }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          if (params?.[0] === 'sheet_vendors') {
            return {
              rows: [{ id: 'sheet_vendors', base_id: 'base_ops', name: 'Vendors', description: null }],
            }
          }
          expect(params).toEqual(['sheet_orders'])
          return {
            rows: [{ id: 'sheet_orders', base_id: 'base_ops', name: 'Orders', description: null }],
          }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          if (params?.[0] === 'sheet_orders') {
            return {
              rows: [
                { id: 'fld_name', name: 'Name', type: 'string', property: {}, order: 1 },
                { id: 'fld_vendor_link', name: 'Vendor', type: 'link', property: { foreignSheetId: 'sheet_vendors' }, order: 2 },
                { id: 'fld_vendor_name_lookup', name: 'Vendor Name', type: 'lookup', property: { linkFieldId: 'fld_vendor_link', targetFieldId: 'fld_vendor_name' }, order: 3 },
                { id: 'fld_vendor_score_rollup', name: 'Vendor Score', type: 'rollup', property: { linkFieldId: 'fld_vendor_link', targetFieldId: 'fld_vendor_score', aggregation: 'max' }, order: 4 },
              ],
            }
          }
          if (params?.[0] === 'sheet_vendors') {
            return {
              rows: [
                { id: 'fld_vendor_name', name: 'Vendor Name', type: 'string', property: {}, order: 1 },
                { id: 'fld_vendor_score', name: 'Vendor Score', type: 'number', property: {}, order: 2 },
              ],
            }
          }
        }
        if (sql.includes('FROM meta_links') && sql.includes('record_id = ANY($2::text[])')) {
          expect(params).toEqual([['fld_vendor_link'], ['rec_order_1']])
          return { rows: [{ field_id: 'fld_vendor_link', record_id: 'rec_order_1', foreign_record_id: 'vendor_1' }] }
        }
        if (sql.includes('SELECT id, data FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])')) {
          if (params?.[0] === 'sheet_vendors') {
            expect(params).toEqual(['sheet_vendors', ['vendor_1']])
            return {
              rows: [{ id: 'vendor_1', data: { fld_vendor_name: 'Acme', fld_vendor_score: 9 } }],
            }
          }
        }
        if (sql.includes('FROM spreadsheet_permissions')) {
          if (JSON.stringify(params) === JSON.stringify(['user_sheet_acl_1', ['sheet_orders']])) {
            return { rows: [{ sheet_id: 'sheet_orders', perm_code: 'spreadsheet:read' }] }
          }
          if (JSON.stringify(params) === JSON.stringify(['user_sheet_acl_1', ['sheet_vendors']])) {
            return { rows: [{ sheet_id: 'sheet_vendors', perm_code: 'spreadsheet:write-own' }] }
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/records/rec_order_1')
      .expect(200)

    expect(response.body.ok).toBe(true)
    expect(response.body.data.record).toMatchObject({
      id: 'rec_order_1',
      version: 4,
      data: {
        fld_name: 'Order A',
        fld_vendor_link: ['vendor_1'],
        fld_vendor_name_lookup: ['Acme'],
        fld_vendor_score_rollup: 9,
      },
    })
    expect(response.body.data.linkSummaries).toEqual({
      fld_vendor_link: [{ id: 'vendor_1', display: 'Acme' }],
    })
  })

  test('redacts lookup, rollup, and link summaries when foreign sheet permission has no read access', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, sheet_id, version, data, created_by, locked, locked_by, locked_at FROM meta_records WHERE id = $1')) {
          expect(params).toEqual(['rec_order_1'])
          return {
            rows: [unlockedRecordFixture({
              id: 'rec_order_1',
              sheet_id: 'sheet_orders',
              version: 4,
              data: { fld_name: 'Order A' },
              created_by: 'user_sheet_acl_1',
            })],
          }
        }
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_orders'])
          return {
            rows: [{ id: 'sheet_orders', base_id: 'base_ops', name: 'Orders', description: null }],
          }
        }
        if (sql.includes('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
          if (params?.[0] === 'sheet_orders') {
            return {
              rows: [
                { id: 'fld_name', name: 'Name', type: 'string', property: {}, order: 1 },
                { id: 'fld_vendor_link', name: 'Vendor', type: 'link', property: { foreignSheetId: 'sheet_vendors' }, order: 2 },
                { id: 'fld_vendor_name_lookup', name: 'Vendor Name', type: 'lookup', property: { linkFieldId: 'fld_vendor_link', targetFieldId: 'fld_vendor_name' }, order: 3 },
                { id: 'fld_vendor_score_rollup', name: 'Vendor Score', type: 'rollup', property: { linkFieldId: 'fld_vendor_link', targetFieldId: 'fld_vendor_score', aggregation: 'max' }, order: 4 },
              ],
            }
          }
          if (params?.[0] === 'sheet_vendors') {
            throw new Error('foreign field lookup should not run when target sheet is unreadable')
          }
        }
        if (sql.includes('FROM meta_links') && sql.includes('record_id = ANY($2::text[])')) {
          expect(params).toEqual([['fld_vendor_link'], ['rec_order_1']])
          return { rows: [{ field_id: 'fld_vendor_link', record_id: 'rec_order_1', foreign_record_id: 'vendor_1' }] }
        }
        if (sql.includes('SELECT id, data FROM meta_records WHERE sheet_id = $1 AND id = ANY($2::text[])')) {
          if (params?.[0] === 'sheet_vendors') {
            throw new Error('foreign record lookup should not run when target sheet is unreadable')
          }
        }
        if (sql.includes('FROM spreadsheet_permissions')) {
          if (JSON.stringify(params) === JSON.stringify(['user_sheet_acl_1', ['sheet_orders']])) {
            return { rows: [{ sheet_id: 'sheet_orders', perm_code: 'spreadsheet:read' }] }
          }
          if (JSON.stringify(params) === JSON.stringify(['user_sheet_acl_1', ['sheet_vendors']])) {
            return { rows: [{ sheet_id: 'sheet_vendors', perm_code: 'spreadsheet:comment' }] }
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/records/rec_order_1')
      .expect(200)

    expect(response.body.ok).toBe(true)
    expect(response.body.data.record).toMatchObject({
      id: 'rec_order_1',
      version: 4,
      data: {
        fld_name: 'Order A',
        fld_vendor_link: ['vendor_1'],
        fld_vendor_name_lookup: [],
        fld_vendor_score_rollup: null,
      },
    })
    expect(response.body.data.linkSummaries).toEqual({
      fld_vendor_link: [],
    })
  })

  test('rejects lookup field creation when foreign sheet permission has no read access', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read', 'multitable:write'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL')) {
          expect(params).toEqual(['sheet_source'])
          return { rows: [{ id: 'sheet_source' }] }
        }
        if (sql.includes('FROM spreadsheet_permissions')) {
          if (JSON.stringify(params) === JSON.stringify(['user_sheet_acl_1', ['sheet_source']])) {
            return { rows: [{ sheet_id: 'sheet_source', perm_code: 'spreadsheet:write' }] }
          }
          if (JSON.stringify(params) === JSON.stringify(['user_sheet_acl_1', ['sheet_target']])) {
            return { rows: [{ sheet_id: 'sheet_target', perm_code: 'spreadsheet:comment' }] }
          }
        }
        if (sql.includes('SELECT id, type, property FROM meta_fields WHERE sheet_id = $1 AND id = $2')) {
          expect(params).toEqual(['sheet_source', 'fld_vendor_link'])
          return {
            rows: [{
              id: 'fld_vendor_link',
              type: 'link',
              property: { foreignSheetId: 'sheet_target' },
            }],
          }
        }
        if (sql.includes('SELECT id FROM meta_fields WHERE sheet_id = $1 AND id = $2')) {
          expect(params).toEqual(['sheet_target', 'fld_vendor_name'])
          return { rows: [{ id: 'fld_vendor_name' }] }
        }
        if (sql.includes('INSERT INTO meta_fields')) {
          throw new Error('field insert should not run when foreign sheet is unreadable')
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .post('/api/multitable/fields')
      .send({
        sheetId: 'sheet_source',
        name: 'Vendor Name',
        type: 'lookup',
        property: { linkFieldId: 'fld_vendor_link', targetFieldId: 'fld_vendor_name' },
      })
      .expect(403)

    expect(response.body).toEqual({
      ok: false,
      error: { code: 'FORBIDDEN', message: 'Insufficient permissions to read linked sheet: sheet_target' },
    })
  })

  test('filters sheet listings to directly granted readable sheets without requiring global multitable read', async () => {
    const { app } = await createApp({
      tokenPerms: [],
      queryHandler: async (sql, params) => {
        if (sql.includes("SELECT id, base_id, name, description, (to_jsonb(meta_sheets) ->> 'system_kind') AS system_kind FROM meta_sheets WHERE deleted_at IS NULL ORDER BY created_at ASC LIMIT 200")) {
          return {
            rows: [
              { id: 'sheet_allowed', base_id: 'base_allowed', name: 'Visible Orders', description: 'Ops records' },
              { id: 'sheet_blocked', base_id: 'base_blocked', name: 'Hidden Payroll', description: 'Payroll records' },
              { id: 'sheet_people', base_id: 'base_system', name: 'People', description: '__metasheet_system:people__' },
            ],
          }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_allowed', 'sheet_blocked']])
          return {
            rows: [
              { sheet_id: 'sheet_allowed', perm_code: 'spreadsheet:read', subject_type: 'user' },
              { sheet_id: 'sheet_blocked', perm_code: 'spreadsheet:comment', subject_type: 'user' },
            ],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/sheets')
      .expect(200)

    expect(response.body.data.sheets).toEqual([
      {
        id: 'sheet_allowed',
        baseId: 'base_allowed',
        name: 'Visible Orders',
        description: 'Ops records',
      },
    ])
  })

  test.each([false, true])('filters base listings to directly readable sheets (counts=%s)', async (counts) => {
    const { app } = await createApp({
      tokenPerms: [],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT DISTINCT rp.record_id')) return { rows: [{ record_id: 'hidden_row' }] }
        if (sql.includes('SELECT conditional_read_rules')) return { rows: [] }
        if (sql.startsWith('SET TRANSACTION')) return { rows: [] }
        if (sql.includes('GROUP BY sheet_id') && sql.includes('FROM meta_records')) {
          expect(sql).toContain('NOT (id = ANY($2::text[]))')
          expect(params).toEqual([['sheet_allowed'], ['hidden_row']])
          return { rows: [{ sheet_id: 'sheet_allowed', total: '12' }] }
        }
        if (sql.includes('SELECT id, name, icon, color, owner_id, workspace_id') && sql.includes('FROM meta_bases')) {
          return {
            rows: [
              { id: 'base_allowed', created_at: '2026-01-01', creator_name: 'Lee', name: 'Visible Base', icon: 'table', color: '#1677ff', owner_id: 'owner_1', workspace_id: 'workspace_1' },
              { id: 'base_blocked', name: 'Hidden Base', icon: 'lock', color: '#f5222d', owner_id: 'owner_2', workspace_id: 'workspace_1' },
              { id: 'base_system', name: 'System Base', icon: 'users', color: '#722ed1', owner_id: 'owner_3', workspace_id: 'workspace_1' },
            ],
          }
        }
        if (sql.includes("FROM meta_sheets WHERE deleted_at IS NULL AND base_id = ANY")) {
          return {
            rows: [
              { id: 'sheet_allowed', base_id: 'base_allowed', name: 'Visible Orders', description: 'Ops records', row_level_read_permissions_enabled: true },
              { id: 'sheet_blocked', base_id: 'base_blocked', name: 'Hidden Payroll', description: 'Payroll records' },
              { id: 'sheet_people', base_id: 'base_system', name: 'People', description: '__metasheet_system:people__' },
            ],
          }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_allowed', 'sheet_blocked']])
          return {
            rows: [
              { sheet_id: 'sheet_allowed', perm_code: 'spreadsheet:read', subject_type: 'user' },
              { sheet_id: 'sheet_blocked', perm_code: 'spreadsheet:comment', subject_type: 'user' },
            ],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/bases').query({ includeRecordCounts: String(counts) })
      .expect(200)

    expect(response.body.data.bases).toEqual([
      {
        id: 'base_allowed',
        createdAt: '2026-01-01',
        creatorName: 'Lee',
        ...(counts ? { recordCount: 12 } : {}),
        name: 'Visible Base',
        icon: 'table',
        color: '#1677ff',
        ownerId: 'owner_1',
        workspaceId: 'workspace_1',
      },
    ])
  })

  test('lists record permissions with hydrated member-group labels', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('SELECT id FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
          expect(params).toEqual(['record_1', 'sheet_ops'])
          return { rows: [{ id: 'record_1' }] }
        }
        if (sql.includes('FROM record_permissions rp') && sql.includes('LEFT JOIN platform_member_groups g')) {
          expect(params).toEqual(['sheet_ops', 'record_1'])
          return {
            rows: [
              {
                id: 'perm_group',
                sheet_id: 'sheet_ops',
                record_id: 'record_1',
                subject_type: 'member-group',
                subject_id: '3e9c4bc7-13c2-4d12-8b52-9f0d62045d3c',
                access_level: 'write',
                created_at: new Date('2026-04-18T11:30:00.000Z'),
                group_name: 'North Region',
                group_description: 'Regional operations team',
              },
            ],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/sheets/sheet_ops/records/record_1/permissions')
      .expect(200)

    expect(response.body.data.items).toEqual([
      {
        id: 'perm_group',
        sheetId: 'sheet_ops',
        recordId: 'record_1',
        subjectType: 'member-group',
        subjectId: '3e9c4bc7-13c2-4d12-8b52-9f0d62045d3c',
        accessLevel: 'write',
        label: 'North Region',
        subtitle: 'Regional operations team',
        isActive: true,
        createdAt: '2026-04-18T11:30:00.000Z',
      },
    ])
  })

  test('lists field permissions with hydrated member-group labels', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('FROM field_permissions fp') && sql.includes('LEFT JOIN platform_member_groups g')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [
              {
                id: 'field_perm_1',
                sheet_id: 'sheet_ops',
                field_id: 'fld_title',
                subject_type: 'member-group',
                subject_id: 'group_north',
                visible: true,
                read_only: true,
                group_name: 'North Region',
                group_description: 'Regional operations team',
              },
            ],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/sheets/sheet_ops/field-permissions')
      .expect(200)

    expect(response.body.data.items).toEqual([
      {
        id: 'field_perm_1',
        sheetId: 'sheet_ops',
        fieldId: 'fld_title',
        subjectType: 'member-group',
        subjectId: 'group_north',
        subjectLabel: 'North Region',
        subjectSubtitle: 'Regional operations team',
        isActive: true,
        visible: true,
        readOnly: true,
      },
    ])
  })

  test('lists view permissions with hydrated member-group labels', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, sheet_id FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_ops'])
          return { rows: [{ id: 'view_ops', sheet_id: 'sheet_ops' }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('FROM meta_view_permissions vp') && sql.includes('LEFT JOIN platform_member_groups g')) {
          expect(params).toEqual(['view_ops'])
          return {
            rows: [
              {
                id: 'view_perm_1',
                view_id: 'view_ops',
                subject_type: 'member-group',
                subject_id: 'group_north',
                permission: 'admin',
                group_name: 'North Region',
                group_description: 'Regional operations team',
              },
            ],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/views/view_ops/permissions')
      .expect(200)

    expect(response.body.data.items).toEqual([
      {
        id: 'view_perm_1',
        viewId: 'view_ops',
        subjectType: 'member-group',
        subjectId: 'group_north',
        subjectLabel: 'North Region',
        subjectSubtitle: 'Regional operations team',
        isActive: true,
        permission: 'admin',
        createdAt: '',
      },
    ])
  })

  test('lists field permissions when the optional member-group directory table is absent', async () => {
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('FROM field_permissions fp') && sql.includes('LEFT JOIN platform_member_groups g')) {
          throw undefinedTableError('platform_member_groups')
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/sheets/sheet_ops/field-permissions')
      .expect(200)

    expect(response.body.data.items).toEqual([])
    const fieldPermissionCalls = mockPool.query.mock.calls.filter(([sql]) => String(sql).includes('FROM field_permissions fp'))
    expect(fieldPermissionCalls).toHaveLength(2)
    expect(String(fieldPermissionCalls[0]?.[0])).toContain('LEFT JOIN platform_member_groups g')
    expect(String(fieldPermissionCalls[1]?.[0])).not.toContain('LEFT JOIN platform_member_groups g')
  })

  test('lists field permissions when the optional member-group directory schema is older', async () => {
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('FROM field_permissions fp') && sql.includes('LEFT JOIN platform_member_groups g')) {
          throw undefinedColumnError('g.description')
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/sheets/sheet_ops/field-permissions')
      .expect(200)

    expect(response.body.data.items).toEqual([])
    const fieldPermissionCalls = mockPool.query.mock.calls.filter(([sql]) => String(sql).includes('FROM field_permissions fp'))
    expect(fieldPermissionCalls).toHaveLength(2)
    expect(String(fieldPermissionCalls[0]?.[0])).toContain('LEFT JOIN platform_member_groups g')
    expect(String(fieldPermissionCalls[1]?.[0])).not.toContain('LEFT JOIN platform_member_groups g')
  })

  // roles 表没有 description 列（zzzz20260208100000 起只有 id/name/created_at/updated_at，
  // 后续唯一的 ALTER 只加 approval_usable）。主查询不得再探它：一次查询就要拿到结果，
  // 且必须保留 platform_member_groups JOIN，成员组主体才会显示组名而不是裸 UUID。
  test('lists field permissions in one query and labels member groups by name', async () => {
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('FROM field_permissions fp')) {
          expect(params).toEqual(['sheet_ops'])
          return {
            rows: [
              {
                id: 'fp_1',
                sheet_id: 'sheet_ops',
                field_id: 'fld_amount',
                subject_type: 'member-group',
                subject_id: '11111111-2222-3333-4444-555555555555',
                visible: true,
                read_only: false,
                created_at: new Date('2026-09-01T00:00:00.000Z'),
                user_name: null,
                user_email: null,
                user_is_active: null,
                role_name: null,
                role_description: null,
                group_name: '备料组',
                group_description: '备料一线',
              },
            ],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup - no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/sheets/sheet_ops/field-permissions')
      .expect(200)

    expect(response.body.data.items).toEqual([
      {
        id: 'fp_1',
        sheetId: 'sheet_ops',
        fieldId: 'fld_amount',
        subjectType: 'member-group',
        subjectId: '11111111-2222-3333-4444-555555555555',
        subjectLabel: '备料组',
        subjectSubtitle: '备料一线',
        isActive: true,
        visible: true,
        readOnly: false,
      },
    ])
    const fieldPermissionCalls = mockPool.query.mock.calls.filter(([sql]) => String(sql).includes('FROM field_permissions fp'))
    expect(fieldPermissionCalls).toHaveLength(1)
    expect(String(fieldPermissionCalls[0]?.[0])).not.toContain('r.description')
    expect(String(fieldPermissionCalls[0]?.[0])).toContain('LEFT JOIN platform_member_groups g')
  })

  // 中文 locale（222 测试机 lc_messages=Chinese (Simplified)_China.936）下 PG 的散文是
  // 「字段 g.description 不存在」，英文整句匹配不到，守卫必须靠 SQLSTATE 42703 判定。
  test('falls back for member-group hydration when PostgreSQL reports the missing column in Chinese', async () => {
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('FROM field_permissions fp') && sql.includes('LEFT JOIN platform_member_groups g')) {
          throw Object.assign(new Error('字段 g.description 不存在'), { code: '42703' })
        }
        if (sql.includes('FROM field_permissions fp')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [] }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup - no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/sheets/sheet_ops/field-permissions')
      .expect(200)

    expect(response.body.data.items).toEqual([])
    const fieldPermissionCalls = mockPool.query.mock.calls.filter(([sql]) => String(sql).includes('FROM field_permissions fp'))
    expect(fieldPermissionCalls).toHaveLength(2)
    expect(String(fieldPermissionCalls[0]?.[0])).toContain('LEFT JOIN platform_member_groups g')
    expect(String(fieldPermissionCalls[1]?.[0])).not.toContain('LEFT JOIN platform_member_groups g')
  })

  // getDbNotReadyMessage 也必须先看 SQLSTATE:中文 locale 下缺表的散文是「关系 "x" 不存在」,
  // 英文匹配漏判会把 pre-migration 的 DB 变成 500(而不是可自愈的 503 DB_NOT_READY)。
  test('answers 503 DB_NOT_READY when the missing meta table is reported in Chinese', async () => {
    const { app } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql) => {
        if (sql.includes('FROM meta_sheets WHERE id = $1')) {
          throw Object.assign(new Error('关系 "meta_sheets" 不存在'), { code: '42P01' })
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/sheets/sheet_ops/field-permissions')
      .expect(503)

    expect(response.body.error.code).toBe('DB_NOT_READY')
  })

  test('lists view permissions when the optional member-group directory table is absent', async () => {
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, sheet_id FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_ops'])
          return { rows: [{ id: 'view_ops', sheet_id: 'sheet_ops' }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('FROM meta_view_permissions vp') && sql.includes('LEFT JOIN platform_member_groups g')) {
          throw undefinedTableError('platform_member_groups')
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/views/view_ops/permissions')
      .expect(200)

    expect(response.body.data.items).toEqual([])
    const viewPermissionCalls = mockPool.query.mock.calls.filter(([sql]) => String(sql).includes('FROM meta_view_permissions vp'))
    expect(viewPermissionCalls).toHaveLength(2)
    expect(String(viewPermissionCalls[0]?.[0])).toContain('LEFT JOIN platform_member_groups g')
    expect(String(viewPermissionCalls[1]?.[0])).not.toContain('LEFT JOIN platform_member_groups g')
  })

  test('lists view permissions when the optional member-group directory schema is older', async () => {
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, sheet_id FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_ops'])
          return { rows: [{ id: 'view_ops', sheet_id: 'sheet_ops' }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('FROM meta_view_permissions vp') && sql.includes('LEFT JOIN platform_member_groups g')) {
          throw undefinedColumnError('g.description')
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/views/view_ops/permissions')
      .expect(200)

    expect(response.body.data.items).toEqual([])
    const viewPermissionCalls = mockPool.query.mock.calls.filter(([sql]) => String(sql).includes('FROM meta_view_permissions vp'))
    expect(viewPermissionCalls).toHaveLength(2)
    expect(String(viewPermissionCalls[0]?.[0])).toContain('LEFT JOIN platform_member_groups g')
    expect(String(viewPermissionCalls[1]?.[0])).not.toContain('LEFT JOIN platform_member_groups g')
  })

  test('lists view permissions in one query and labels member groups by name', async () => {
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, sheet_id FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_ops'])
          return { rows: [{ id: 'view_ops', sheet_id: 'sheet_ops' }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('FROM meta_view_permissions vp')) {
          expect(params).toEqual(['view_ops'])
          return {
            rows: [
              {
                id: 'vp_1',
                view_id: 'view_ops',
                subject_type: 'member-group',
                subject_id: '11111111-2222-3333-4444-555555555555',
                permission: 'read',
                created_at: new Date('2026-09-01T00:00:00.000Z'),
                created_by: 'user_sheet_acl_1',
                user_name: null,
                user_email: null,
                user_is_active: null,
                role_name: null,
                role_description: null,
                group_name: '备料组',
                group_description: '备料一线',
              },
            ],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup - no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/views/view_ops/permissions')
      .expect(200)

    expect(response.body.data.items).toEqual([
      {
        id: 'vp_1',
        viewId: 'view_ops',
        subjectType: 'member-group',
        subjectId: '11111111-2222-3333-4444-555555555555',
        subjectLabel: '备料组',
        subjectSubtitle: '备料一线',
        isActive: true,
        permission: 'read',
        createdAt: '2026-09-01T00:00:00.000Z',
      },
    ])
    const viewPermissionCalls = mockPool.query.mock.calls.filter(([sql]) => String(sql).includes('FROM meta_view_permissions vp'))
    expect(viewPermissionCalls).toHaveLength(1)
    expect(String(viewPermissionCalls[0]?.[0])).not.toContain('r.description')
    expect(String(viewPermissionCalls[0]?.[0])).toContain('LEFT JOIN platform_member_groups g')
  })

  test('lists record permissions when the optional member-group directory table is absent', async () => {
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('SELECT id FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
          expect(params).toEqual(['record_1', 'sheet_ops'])
          return { rows: [{ id: 'record_1' }] }
        }
        if (sql.includes('FROM record_permissions rp') && sql.includes('LEFT JOIN platform_member_groups g')) {
          throw undefinedTableError('platform_member_groups')
        }
        if (sql.includes('FROM record_permissions rp') && !sql.includes('LEFT JOIN platform_member_groups g')) {
          expect(params).toEqual(['sheet_ops', 'record_1'])
          return { rows: [] }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/sheets/sheet_ops/records/record_1/permissions')
      .expect(200)

    expect(response.body.data.items).toEqual([])
    const recordPermissionCalls = mockPool.query.mock.calls.filter(([sql]) => String(sql).includes('FROM record_permissions rp'))
    expect(recordPermissionCalls).toHaveLength(2)
    expect(String(recordPermissionCalls[0]?.[0])).toContain('LEFT JOIN platform_member_groups g')
    expect(String(recordPermissionCalls[1]?.[0])).not.toContain('LEFT JOIN platform_member_groups g')
  })

  test('lists record permissions in one query and labels member groups by name', async () => {
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('SELECT id FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
          expect(params).toEqual(['record_1', 'sheet_ops'])
          return { rows: [{ id: 'record_1' }] }
        }
        if (sql.includes('FROM record_permissions rp')) {
          expect(params).toEqual(['sheet_ops', 'record_1'])
          return {
            rows: [
              {
                id: 'rp_1',
                sheet_id: 'sheet_ops',
                record_id: 'record_1',
                subject_type: 'member-group',
                subject_id: '11111111-2222-3333-4444-555555555555',
                access_level: 'read',
                created_at: new Date('2026-09-01T00:00:00.000Z'),
                created_by: 'user_sheet_acl_1',
                user_name: null,
                user_email: null,
                user_is_active: null,
                role_name: null,
                role_description: null,
                group_name: '备料组',
                group_description: '备料一线',
              },
            ],
          }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup - no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/sheets/sheet_ops/records/record_1/permissions')
      .expect(200)

    expect(response.body.data.items).toEqual([
      {
        id: 'rp_1',
        sheetId: 'sheet_ops',
        recordId: 'record_1',
        subjectType: 'member-group',
        subjectId: '11111111-2222-3333-4444-555555555555',
        accessLevel: 'read',
        label: '备料组',
        subtitle: '备料一线',
        isActive: true,
        createdAt: '2026-09-01T00:00:00.000Z',
      },
    ])
    const recordPermissionCalls = mockPool.query.mock.calls.filter(([sql]) => String(sql).includes('FROM record_permissions rp'))
    expect(recordPermissionCalls).toHaveLength(1)
    expect(String(recordPermissionCalls[0]?.[0])).not.toContain('r.description')
    expect(String(recordPermissionCalls[0]?.[0])).toContain('LEFT JOIN platform_member_groups g')
  })

  test('lists record permissions when the optional member-group directory schema is older', async () => {
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          expect(params).toEqual(['user_sheet_acl_1', ['sheet_ops']])
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('SELECT id FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
          expect(params).toEqual(['record_1', 'sheet_ops'])
          return { rows: [{ id: 'record_1' }] }
        }
        if (sql.includes('FROM record_permissions rp') && sql.includes('LEFT JOIN platform_member_groups g')) {
          throw undefinedColumnError('g.description')
        }
        if (sql.includes('FROM record_permissions rp') && !sql.includes('LEFT JOIN platform_member_groups g')) {
          expect(params).toEqual(['sheet_ops', 'record_1'])
          return { rows: [] }
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        // A: approval-projection read-guard lookup — no projection sheet in this test
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/sheets/sheet_ops/records/record_1/permissions')
      .expect(200)

    expect(response.body.data.items).toEqual([])
    const recordPermissionCalls = mockPool.query.mock.calls.filter(([sql]) => String(sql).includes('FROM record_permissions rp'))
    expect(recordPermissionCalls).toHaveLength(2)
    expect(String(recordPermissionCalls[0]?.[0])).toContain('LEFT JOIN platform_member_groups g')
    expect(String(recordPermissionCalls[1]?.[0])).not.toContain('LEFT JOIN platform_member_groups g')
  })

  // 边界(负向,与 tests/unit/multitable-permission-subject-hydration.test.ts 同形):
  // 降级白名单只覆盖成员组目录(platform_member_groups 的表/name/description 列)。
  // 主查询报的是别的标识符缺列(这里用 r.name)说明是查询本身/schema 另有问题,必须原样抛,
  // 500 收场;绝不能静默改跑第二条降级 SQL 把问题掩盖掉。
  test('does not degrade field-permission hydration when the missing column is NOT a member-group column', async () => {
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('FROM field_permissions fp')) throw undefinedColumnError('r.name')
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/sheets/sheet_ops/field-permissions')
      .expect(500)

    expect(response.body.error.code).toBe('INTERNAL_ERROR')
    const fieldPermissionCalls = mockPool.query.mock.calls.filter(([sql]) => String(sql).includes('FROM field_permissions fp'))
    expect(fieldPermissionCalls).toHaveLength(1)
  })

  // 同上,中文 locale 的同一条边界:译文变了,标识符没变,判定结果也不能变。
  test('does not degrade field-permission hydration for a Chinese-reported non-member-group missing column', async () => {
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('FROM field_permissions fp')) {
          throw Object.assign(new Error('字段 r.name 不存在'), { code: '42703' })
        }
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/sheets/sheet_ops/field-permissions')
      .expect(500)

    expect(response.body.error.code).toBe('INTERNAL_ERROR')
    const fieldPermissionCalls = mockPool.query.mock.calls.filter(([sql]) => String(sql).includes('FROM field_permissions fp'))
    expect(fieldPermissionCalls).toHaveLength(1)
  })

  test('does not degrade view-permission hydration when the missing column is NOT a member-group column', async () => {
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, sheet_id FROM meta_views WHERE id = $1')) {
          expect(params).toEqual(['view_ops'])
          return { rows: [{ id: 'view_ops', sheet_id: 'sheet_ops' }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('FROM meta_view_permissions vp')) throw undefinedColumnError('r.name')
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/views/view_ops/permissions')
      .expect(500)

    expect(response.body.error.code).toBe('INTERNAL_ERROR')
    const viewPermissionCalls = mockPool.query.mock.calls.filter(([sql]) => String(sql).includes('FROM meta_view_permissions vp'))
    expect(viewPermissionCalls).toHaveLength(1)
  })

  test('does not degrade record-permission hydration when the missing column is NOT a member-group column', async () => {
    const { app, mockPool } = await createApp({
      tokenPerms: ['multitable:read'],
      queryHandler: async (sql, params) => {
        if (sql.includes('SELECT id, base_id, name, description FROM meta_sheets WHERE id = $1')) {
          expect(params).toEqual(['sheet_ops'])
          return { rows: [{ id: 'sheet_ops', base_id: 'base_ops', name: 'Ops', description: null }] }
        }
        if (sql.includes('FROM spreadsheet_permissions') && sql.includes('sheet_id = ANY')) {
          return { rows: [{ sheet_id: 'sheet_ops', perm_code: 'spreadsheet:admin', subject_type: 'user' }] }
        }
        if (sql.includes('SELECT id FROM meta_records WHERE id = $1 AND sheet_id = $2')) {
          expect(params).toEqual(['record_1', 'sheet_ops'])
          return { rows: [{ id: 'record_1' }] }
        }
        if (sql.includes('FROM record_permissions rp')) throw undefinedColumnError('r.name')
        { const cr = configRevisionNoop(sql); if (cr) return cr }
        if (/FROM meta_sheets WHERE id = ANY[\s\S]*base_id/i.test(sql)) return { rows: [] }
        throw new Error(`Unhandled SQL in test: ${sql}`)
      },
    })

    const response = await request(app)
      .get('/api/multitable/sheets/sheet_ops/records/record_1/permissions')
      .expect(500)

    expect(response.body.error.code).toBe('INTERNAL_ERROR')
    const recordPermissionCalls = mockPool.query.mock.calls.filter(([sql]) => String(sql).includes('FROM record_permissions rp'))
    expect(recordPermissionCalls).toHaveLength(1)
  })
})
