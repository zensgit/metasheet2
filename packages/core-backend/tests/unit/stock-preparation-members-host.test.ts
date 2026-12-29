/**
 * 备料「成员与权限」(S5b, R-39) — the HOST WIRING of the members port: the real dependencies the
 * port is built with. The guards themselves are driven by stock-preparation-members.test.ts against
 * counting fakes; this file proves the fakes stand for the right host primitives.
 *
 *   SW-01 query / transaction go to db/pg (the pool; a transaction client for writes).
 *   SW-02 isPlatformAdmin is rbac/service.ts `isAdmin` (the DB admin role) and NOTHING ELSE — no read
 *         of the legacy `users.is_admin` / `users.role` columns, no token claim.
 *   SW-03 listEffectivePermissions DROPS the actor's permission memo before reading — the grantor
 *         bound (invariant 1) reads CURRENT codes, never a cached list.
 *   SW-04 hasEffectiveNamespaceAdmission is namespace-admission.ts `userHasEffectiveNamespaceAccess`.
 *   SW-05 resolveReadableSheetIds is permission-service.ts `resolveReadableSheetIds` with an access
 *         snapshot built from the same two rbac reads — after dropping the actor's memo (S3).
 *   SW-06 auditLog is audit/audit.ts `auditLog`.
 *   SW-07 the switch is read from process.env on every call.
 *   SW-08 resolveWritableSheetIds (S2, S3) drops the memo, then asks the grid's capability resolver
 *         per sheet and admits only a LIVE sheet on which the actor holds everything `spreadsheet:write`
 *         confers (create + edit + delete any record — not write-own only — fields, views, notify).
 *         On a registered project sheet the resolver marks clamped (option B, owner 2026-10-29) the field /
 *         view bits are not required — nobody but a platform admin holds or receives them there.
 *   SW-09 (lock redesign) handed the transaction's query, every decision dependency runs on THAT
 *         connection: `isAdmin` with an executor over it, `listUserPermissions` and
 *         `userHasEffectiveNamespaceAccess` with it, the capability resolver with it — the pool is not
 *         touched; through the port, a write's in-lock decision is made that way.
 *   SW-10 boundGrantLockWaits is the G1 service's lock bound: inside it the bound is in force.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  strict: false,
  poolQuery: vi.fn(),
  transaction: vi.fn(),
  isAdmin: vi.fn(),
  listUserPermissions: vi.fn(),
  invalidateUserPerms: vi.fn(),
  userHasEffectiveNamespaceAccess: vi.fn(),
  resolveReadableSheetIds: vi.fn(),
  resolveSheetCapabilitiesForAccess: vi.fn(),
  auditLog: vi.fn(),
  order: [] as string[],
}))

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mocks.strict,
}))
vi.mock('../../src/db/pg', () => ({ query: mocks.poolQuery, transaction: mocks.transaction }))
vi.mock('../../src/rbac/service', () => ({
  isAdmin: mocks.isAdmin,
  listUserPermissions: mocks.listUserPermissions,
  invalidateUserPerms: mocks.invalidateUserPerms,
}))
vi.mock('../../src/rbac/namespace-admission', async () => ({
  ...(await vi.importActual<typeof import('../../src/rbac/namespace-admission')>('../../src/rbac/namespace-admission')),
  userHasEffectiveNamespaceAccess: mocks.userHasEffectiveNamespaceAccess,
}))
vi.mock('../../src/multitable/permission-service', () => ({
  resolveReadableSheetIds: mocks.resolveReadableSheetIds,
  resolveSheetCapabilitiesForAccess: mocks.resolveSheetCapabilitiesForAccess,
  // The write-own row policy, transcribed (pure in permission-service.ts; pinned by its own suite).
  requiresOwnWriteRowPolicy: (scope: { hasAssignments?: boolean; canWrite?: boolean; canWriteOwn?: boolean } | undefined, isAdminRole: boolean) =>
    !isAdminRole && !!scope?.hasAssignments && !!scope.canWriteOwn && !scope.canWrite,
}))
vi.mock('../../src/audit/audit', () => ({ auditLog: mocks.auditLog }))

import { createStockPrepMembersHostDeps, createStockPrepMembersHostPort } from '../../src/services/stock-preparation-members-host'
import { currentStockPreparationProjectSheetGrantLockTimeoutMs } from '../../src/services/stock-preparation-project-sheet-grants'

const ENV = 'STOCK_PREP_MEMBERS_PAGE_ENABLED'
/** Everything a `spreadsheet:write` sheet grant confers (applyContextSheetSchemaWriteGrant). */
const FULL = { canRead: true, canCreateRecord: true, canEditRecord: true, canDeleteRecord: true, canManageFields: true, canManageViews: true, canSendNotification: true }

describe('stock-prep members port — host wiring (S5b, R-39)', () => {
  afterEach(() => {
    mocks.strict = false
    delete process.env[ENV]
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.order.length = 0
    process.env[ENV] = 'true'
    mocks.invalidateUserPerms.mockImplementation((userId: string) => { mocks.order.push(`invalidate:${userId}`) })
    mocks.listUserPermissions.mockImplementation(async (userId: string) => { mocks.order.push(`list:${userId}`); return ['stock-prep:admin'] })
    mocks.isAdmin.mockResolvedValue(false)
    mocks.userHasEffectiveNamespaceAccess.mockResolvedValue(true)
    mocks.resolveReadableSheetIds.mockImplementation(async (_req: unknown, _query: unknown, sheetIds: string[]) => { mocks.order.push('readable'); return new Set(sheetIds) })
    mocks.resolveSheetCapabilitiesForAccess.mockImplementation(async (_query: unknown, sheetId: string) => {
      mocks.order.push(`capabilities:${sheetId}`)
      return { capabilities: { ...FULL }, sheetLiveness: 'live', sheetScope: { hasAssignments: true, canRead: true, canWrite: true, canWriteOwn: false, canAdmin: false } }
    })
    mocks.auditLog.mockResolvedValue(undefined)
    mocks.poolQuery.mockImplementation(async (sql: string) => {
      const text = sql.replace(/\s+/g, ' ')
      if (text.includes('AS held FROM user_roles')) return { rows: [{ held: 1 }], rowCount: 1 }
      if (text.includes('AS configured')) return { rows: [{ configured: true }], rowCount: 1 }
      if (text.includes('AS permissions FROM roles r')) return { rows: [{ id: 'stock-prep_c_0a1b2c3d', name: 'x', permissions: ['stock-prep:read'] }], rowCount: 1 }
      if (text.includes('SELECT user_id FROM user_roles WHERE role_id')) return { rows: [], rowCount: 0 }
      if (text.includes('COUNT(*)')) return { rows: [{ c: 0 }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    })
    mocks.transaction.mockImplementation(async (handler: (client: { query: typeof mocks.poolQuery }) => Promise<unknown>) => handler({
      query: vi.fn(async (sql: string) => {
        const text = sql.replace(/\s+/g, ' ')
        mocks.order.push(`tx:${text.slice(0, 30)}`)
        if (text.startsWith('SELECT code FROM permissions')) return { rows: [{ code: 'stock-prep:read' }], rowCount: 1 }
        if (text.includes('AS held FROM user_roles')) return { rows: [{ held: 1 }], rowCount: 1 }
        if (text.includes('AS configured')) return { rows: [{ configured: true }], rowCount: 1 }
        if (text.startsWith('SELECT id FROM roles WHERE id = $1 FOR UPDATE')) return { rows: [{ id: 'stock-prep_c_0a1b2c3d' }], rowCount: 1 }
        if (text.startsWith('INSERT INTO roles')) return { rows: [{ id: 'x' }], rowCount: 1 }
        if (text.includes('AS permissions FROM roles r')) return { rows: [{ id: 'stock-prep_c_0a1b2c3d', name: 'x', permissions: ['stock-prep:read'] }], rowCount: 1 }
        if (text.includes('COUNT(*)')) return { rows: [{ c: 0 }], rowCount: 1 }
        return { rows: [], rowCount: 0 }
      }) as never,
    }))
  })

  it('SW-01..04, SW-06: a create runs the DB admin check, the fresh grantor read, the admission check, a pool transaction and the audit writer', async () => {
    const port = createStockPrepMembersHostPort()
    const result = await port.createCustomRole({ actorId: 'u_delegated', name: '甲', permissionCodes: ['stock-prep:read'] })
    expect(result.roleId).toMatch(/^stock-prep_c_[0-9a-f]{8}$/)
    expect(mocks.isAdmin).toHaveBeenCalledWith('u_delegated')
    expect(mocks.userHasEffectiveNamespaceAccess).toHaveBeenCalledWith('u_delegated', 'stock-prep')
    // SW-03: the memo is dropped BEFORE the codes are read.
    expect(mocks.order.slice(0, 2)).toEqual(['invalidate:u_delegated', 'list:u_delegated'])
    expect(mocks.poolQuery).toHaveBeenCalled()
    expect(mocks.transaction).toHaveBeenCalledTimes(1)
    expect(mocks.auditLog).toHaveBeenCalledTimes(1)
    expect(mocks.auditLog.mock.calls[0][0]).toMatchObject({ actorId: 'u_delegated', actorType: 'user', action: 'create', resourceType: 'role' })
  })

  it('SW-02: the platform-admin decision is the DB admin role and nothing else — no legacy users column is read', async () => {
    const deps = createStockPrepMembersHostDeps()
    mocks.isAdmin.mockResolvedValueOnce(true)
    await expect(deps.isPlatformAdmin('u_x')).resolves.toBe(true)
    await expect(deps.isPlatformAdmin('u_y')).resolves.toBe(false)
    expect(mocks.isAdmin.mock.calls).toEqual([['u_x'], ['u_y']])
    expect(mocks.poolQuery).not.toHaveBeenCalled()
  })

  it('SW-05: readability is the grid resolver, with a FRESH snapshot of the actor\'s permissions and DB admin flag', async () => {
    const deps = createStockPrepMembersHostDeps()
    const readable = await deps.resolveReadableSheetIds('u_delegated', ['sheet_a'])
    expect(Array.from(readable)).toEqual(['sheet_a'])
    // S3: the memo is dropped BEFORE the snapshot is read.
    expect(mocks.order).toEqual(['invalidate:u_delegated', 'list:u_delegated', 'readable'])
    const [req, query, sheetIds, access] = mocks.resolveReadableSheetIds.mock.calls[0]
    expect(req).toBeUndefined()
    expect(typeof query).toBe('function')
    expect(sheetIds).toEqual(['sheet_a'])
    expect(access).toEqual({ userId: 'u_delegated', permissions: ['stock-prep:admin'], isAdminRole: false })
  })

  it('SW-08: writability is the grid capability resolver per sheet — a live sheet with full record write only, fresh snapshot', async () => {
    const deps = createStockPrepMembersHostDeps()
    const answers: Record<string, unknown> = {
      sheet_full: { capabilities: { ...FULL }, sheetLiveness: 'live', sheetScope: { hasAssignments: true, canRead: true, canWrite: true, canWriteOwn: false, canAdmin: false } },
      sheet_global: { capabilities: { ...FULL }, sheetLiveness: 'live' },
      sheet_read_only: { capabilities: { ...FULL, canCreateRecord: false, canEditRecord: false, canDeleteRecord: false }, sheetLiveness: 'live', sheetScope: { hasAssignments: true, canRead: true, canWrite: false, canWriteOwn: false, canAdmin: false } },
      sheet_write_own: { capabilities: { ...FULL }, sheetLiveness: 'live', sheetScope: { hasAssignments: true, canRead: true, canWrite: false, canWriteOwn: true, canAdmin: false } },
      sheet_no_delete: { capabilities: { ...FULL, canDeleteRecord: false }, sheetLiveness: 'live' },
      // A global record-write code without schema management (no `multitable:manage-schema`): the
      // grant would hand out field / view management the grantor does not hold.
      sheet_no_schema: { capabilities: { ...FULL, canManageFields: false }, sheetLiveness: 'live' },
      sheet_no_views: { capabilities: { ...FULL, canManageViews: false }, sheetLiveness: 'live' },
      // Option B (owner 2026-10-29, R-66 ②): a registered project sheet where the resolver took field / view
      // management away from every non-admin. The grant confers neither bit there, so the bound does not ask
      // for them — but every record bit and notify still are required (the next two answers stay refused).
      sheet_project_clamped: { capabilities: { ...FULL, canManageFields: false, canManageViews: false }, sheetLiveness: 'live', stockPrepProjectSheetSchemaClamped: true },
      sheet_project_clamped_no_delete: { capabilities: { ...FULL, canManageFields: false, canManageViews: false, canDeleteRecord: false }, sheetLiveness: 'live', stockPrepProjectSheetSchemaClamped: true },
      sheet_project_clamped_no_notify: { capabilities: { ...FULL, canManageFields: false, canManageViews: false, canSendNotification: false }, sheetLiveness: 'live', stockPrepProjectSheetSchemaClamped: true },
      sheet_no_notify: { capabilities: { ...FULL, canSendNotification: false }, sheetLiveness: 'live' },
      sheet_unreadable: { capabilities: { ...FULL, canRead: false }, sheetLiveness: 'live' },
      sheet_deleted: { capabilities: { ...FULL }, sheetLiveness: 'deleted' },
      sheet_absent: { capabilities: { ...FULL }, sheetLiveness: 'absent' },
    }
    mocks.resolveSheetCapabilitiesForAccess.mockImplementation(async (_query: unknown, sheetId: string) => { mocks.order.push(`capabilities:${sheetId}`); return answers[sheetId] })
    const ids = Object.keys(answers)
    const writable = await deps.resolveWritableSheetIds('u_delegated', [...ids, 'sheet_full'])
    expect(Array.from(writable).sort()).toEqual(['sheet_full', 'sheet_global', 'sheet_project_clamped'])
    // S3: the memo is dropped BEFORE the snapshot is read; one capability read per distinct sheet.
    expect(mocks.order).toEqual(['invalidate:u_delegated', 'list:u_delegated', ...ids.map((id) => `capabilities:${id}`)])
    const [query, sheetId, access] = mocks.resolveSheetCapabilitiesForAccess.mock.calls[0]
    expect(typeof query).toBe('function')
    expect(sheetId).toBe('sheet_full')
    expect(access).toEqual({ userId: 'u_delegated', permissions: ['stock-prep:admin'], isAdminRole: false })
  })

  it('SW-05/08 through the port: a project-sheet grant asks the WRITE resolver (not readability) before any G1 call', async () => {
    const port = createStockPrepMembersHostPort()
    const granted: string[] = []
    await port.grantCustomRoleProjectSheets({
      actorId: 'u_delegated',
      roleId: 'stock-prep_c_0a1b2c3d',
      resolveTargets: async () => [{ sheetId: 'sheet_a', grant: async () => { granted.push('sheet_a'); return { granted: true } } }],
    })
    expect(mocks.resolveReadableSheetIds).not.toHaveBeenCalled()
    // Once as the fast check, once again under the locks.
    expect(mocks.resolveSheetCapabilitiesForAccess).toHaveBeenCalledTimes(2)
    expect(granted).toEqual(['sheet_a'])
  })

  it('carries the verified session organization through reads and both project-sheet grant checks in strict mode', async () => {
    const port = createStockPrepMembersHostPort()
    const actor = { actorId: 'u_delegated', authenticatedTenantId: 'org-a' }
    const roleId = 'stock-prep_c_0a1b2c3d'
    const run = mocks.poolQuery.getMockImplementation()!
    mocks.poolQuery.mockImplementation(async (sql: string) => sql.includes('SELECT subject_id AS role_id')
      ? { rows: [{ role_id: roleId, sheet_id: 'sheet_a' }], rowCount: 1 }
      : run(sql))
    for (const strict of [false, true]) {
      mocks.strict = strict
      await port.describe(actor)
      await port.grantCustomRoleProjectSheets({
        ...actor, roleId,
        resolveTargets: async () => [{ sheetId: 'sheet_a', grant: async () => ({ granted: true }) }],
      })
      const expected = {
        userId: actor.actorId, permissions: ['stock-prep:admin'], isAdminRole: false,
        ...(strict ? { authenticatedTenantId: actor.authenticatedTenantId } : {}),
      }
      expect(mocks.resolveReadableSheetIds.mock.calls.at(-1)?.[3]).toEqual(expected)
      expect(mocks.resolveSheetCapabilitiesForAccess.mock.calls.slice(-2).map((call) => call[2])).toEqual([expected, expected])
    }
  })

  it('SW-09: handed the transaction query, every decision dependency runs on that connection, and the port hands it in-lock', async () => {
    const deps = createStockPrepMembersHostDeps()
    const txStatements: string[] = []
    const txQuery = vi.fn(async (sql: string) => {
      txStatements.push(sql.replace(/\s+/g, ' ').trim().slice(0, 40))
      return { rows: [{ ok: 1 }], rowCount: 1 }
    })
    // isAdmin gets an executor that IS the transaction query (same statement, same parameters).
    await deps.isPlatformAdmin('u_x', txQuery)
    const executor = mocks.isAdmin.mock.calls.at(-1)?.[1] as (sql: string, params?: unknown[]) => Promise<unknown>
    expect(typeof executor).toBe('function')
    await executor('SELECT 1 AS probe', ['p'])
    expect(txQuery).toHaveBeenLastCalledWith('SELECT 1 AS probe', ['p'])
    // listUserPermissions / userHasEffectiveNamespaceAccess are handed the transaction query itself,
    // and the memo is NOT dropped on that path (the read bypasses it).
    mocks.order.length = 0
    await deps.listEffectivePermissions('u_x', txQuery)
    expect(mocks.listUserPermissions).toHaveBeenLastCalledWith('u_x', txQuery)
    expect(mocks.order).toEqual(['list:u_x'])
    await deps.hasEffectiveNamespaceAdmission('u_x', 'stock-prep', txQuery)
    expect(mocks.userHasEffectiveNamespaceAccess).toHaveBeenLastCalledWith('u_x', 'stock-prep', txQuery)
    // The capability resolver runs on the transaction query, with a snapshot read on it.
    await deps.resolveWritableSheetIds('u_x', ['sheet_a'], txQuery)
    expect(mocks.resolveSheetCapabilitiesForAccess.mock.calls.at(-1)?.[0]).toBe(txQuery)
    expect(mocks.listUserPermissions).toHaveBeenLastCalledWith('u_x', txQuery)
    expect(mocks.poolQuery).not.toHaveBeenCalled()

    // Through the port: the in-lock decision is handed the transaction client's query.
    vi.clearAllMocks()
    mocks.isAdmin.mockResolvedValue(false)
    mocks.userHasEffectiveNamespaceAccess.mockResolvedValue(true)
    mocks.listUserPermissions.mockResolvedValue(['stock-prep:admin'])
    mocks.resolveSheetCapabilitiesForAccess.mockResolvedValue({ capabilities: { ...FULL }, sheetLiveness: 'live' })
    mocks.auditLog.mockResolvedValue(undefined)
    const port = createStockPrepMembersHostPort()
    await port.grantCustomRoleProjectSheets({
      actorId: 'u_delegated',
      roleId: 'stock-prep_c_0a1b2c3d',
      resolveTargets: async () => [{ sheetId: 'sheet_a', grant: async () => ({ granted: true }) }],
    })
    const inLockAdmission = mocks.userHasEffectiveNamespaceAccess.mock.calls.filter((call) => typeof call[2] === 'function')
    expect(inLockAdmission, 'the in-lock admission check got the transaction query').toHaveLength(1)
    expect(mocks.isAdmin.mock.calls.filter((call) => typeof call[1] === 'function'), 'the in-lock admin check and the in-lock snapshot').toHaveLength(2)
    // Which connection each capability read was handed: probe each executor once.
    const targetsOf: string[] = []
    for (const call of mocks.resolveSheetCapabilitiesForAccess.mock.calls) {
      const poolBefore = mocks.poolQuery.mock.calls.length
      const txBefore = mocks.order.filter((entry) => entry.startsWith('tx:SELECT 2 AS probe')).length
      await (call[0] as (sql: string) => Promise<unknown>)('SELECT 2 AS probe')
      targetsOf.push(mocks.poolQuery.mock.calls.length > poolBefore ? 'pool' : mocks.order.filter((entry) => entry.startsWith('tx:SELECT 2 AS probe')).length > txBefore ? 'tx' : '?')
    }
    expect(targetsOf, 'the fast check on the pool, the in-lock check on the transaction').toEqual(['pool', 'tx'])
  })

  it('SW-10: boundGrantLockWaits is the G1 service\'s lock bound — in force inside, gone after', async () => {
    const deps = createStockPrepMembersHostDeps()
    expect(currentStockPreparationProjectSheetGrantLockTimeoutMs()).toBeNull()
    await expect(deps.boundGrantLockWaits(5000, async () => currentStockPreparationProjectSheetGrantLockTimeoutMs())).resolves.toBe(5000)
    expect(currentStockPreparationProjectSheetGrantLockTimeoutMs()).toBeNull()
  })

  it('SW-07: the switch is read from process.env per call', async () => {
    const port = createStockPrepMembersHostPort()
    process.env[ENV] = 'TRUE'
    await expect(port.describe({ actorId: 'u_delegated' })).rejects.toMatchObject({ status: 404, code: 'STOCK_PREP_MEMBERS_PAGE_DISABLED' })
    expect(mocks.poolQuery).not.toHaveBeenCalled()
    delete process.env[ENV]
  })
})
